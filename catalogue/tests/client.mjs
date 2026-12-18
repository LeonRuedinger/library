import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../worker.mjs";

export function localD1(sqlite) {
  function prepare(sql, args = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values) => {
        // node:sqlite treats numbered D1 placeholders as named parameters.
        if (!/\?\d+/.test(sql)) return prepare(sql, values);
        const params = Object.fromEntries(values.map((value,i) => ["?" + (i+1),value]));
        return prepare(sql, [params]);
      },
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) }),
      run: async () => ({ meta: statement.run(...args) }),
    };
  }
  return {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export function catalogueClient(sqlite) {
  const secret = "local-test-secret";
  const payload = Buffer.from(JSON.stringify({ purpose: "library-admin",
    exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
  const token = payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
  const env = { ADMIN_TOKEN_SECRET: secret, CATALOGUE_DB: localD1(sqlite) };
  async function request(path, method = "GET", body, authenticated = true) {
    const background = [];
    const response = await worker.fetch(new Request("https://worker.test" + path, { method,
      headers: authenticated ? { Authorization: "Bearer " + token } : {},
      body: body && JSON.stringify(body),
    }), env, { waitUntil: task => background.push(task) });
    await Promise.all(background);
    return response;
  }
  async function json(path, method, body) {
    const response = await request(path, method, body);
    assert.equal(response.status, path === "/catalogue" && method === "POST" ? 201 : 200);
    return response.json();
  }

  return { request, json };
}
