import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { bookKey } from "../book-key.mjs";
import worker from "../worker.mjs";

function localD1(sqlite) {
  function prepare(sql, args = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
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

test("shares a partial provider roster and persists recovered editions across volumes", async t => {
  const author = "J.R.R. Tolkien";
  const title = "Herr der Ringe";
  const subtitles = ["Die Gefährten", "Der Ring geht nach Süden", "Isengarts Verrat", "Der Ring geht nach Osten", "Der Ringkrieg"];
  const bookTitle = index => `${title}: ${subtitles[index]}`;
  const audibleSeries = { title: "Der Herr der Ringe – Hörbuchreihe", asin: "B000SERIES" };
  const audible = subtitles.map((subtitle, index) => ({
    title: index === 4 ? "Der Krieg um den Ring" : subtitle,
    asin: `B000PART0${index + 1}`,
    authors: [{ name: "J. R. R. Tolkien" }],
    language: "german",
    series: [{ ...audibleSeries, sequence: String(index + 1) }],
  }));
  const bookbeat = subtitles.slice(0, 4).map((_, index) => ({
    id: 100 + index,
    title: bookTitle(index),
    author,
    language: "de",
    audiobookisbn: String(index + 1),
    audiobooksinglesale: null,
    shareurl: `https://www.bookbeat.com/de/book/${100 + index}`,
    series: { name: title, id: 42, partnumber: index + 1 },
  }));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "search-api.bookbeat.com") {
      return Response.json({ _embedded: { books: bookbeat } });
    }
    if (url.hostname === "api.storytel.net") return Response.json({ items: [] });
    assert.equal(url.hostname, "api.audible.de");
    if (url.pathname.endsWith("/sims")) return Response.json({ similar_products: [audible[1]] });
    if (url.searchParams.has("asins")) return Response.json({ products: [audible[1]] });
    const query = url.searchParams.get("title");
    if (query === audibleSeries.title) {
      const wrongSeries = { ...audible[4], asin: "B000WRONG5",
        series: [{ ...audibleSeries, asin: "B000WRONGS", sequence: "5" }] };
      return Response.json({ products: [wrongSeries, audible[4]] });
    }
    return Response.json({ products: audible.filter(edition => edition.title.toLowerCase() === query?.toLowerCase()) });
  });

  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sqlite.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, sort_order, lookup_state)
    VALUES ('volume-one', ?, ?, ?, '', 'de', 1, 'checked')`).run(bookKey(bookTitle(0), author), bookTitle(0), author);
  sqlite.prepare(`INSERT INTO book_availability (book_id, provider, url, status, lookup_state_json)
    VALUES ('volume-one', 'bookbeat', ?, 'included', ?)`).run(bookbeat[0].shareurl, JSON.stringify({
      status: "found", url: bookbeat[0].shareurl, title: bookTitle(0),
      series: { title, sequence: 1, id: "42" },
    }));

  const secret = "local-test-secret";
  const payload = Buffer.from(JSON.stringify({ purpose: "library-admin",
    exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
  const token = payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
  const env = { ADMIN_TOKEN_SECRET: secret, CATALOGUE_DB: localD1(sqlite) };
  async function request(path, method = "GET", body, authenticated = true) {
    return worker.fetch(new Request("https://worker.test" + path, { method,
      headers: authenticated ? { Authorization: "Bearer " + token } : {},
      body: body && JSON.stringify(body),
    }), env);
  }
  async function json(path, method, body) {
    const response = await request(path, method, body);
    assert.equal(response.status, 200);
    return response.json();
  }

  assert.equal((await request("/catalogue/volume-one/series", "GET", undefined, false)).status, 401);
  const { series } = await json("/catalogue/volume-one/series?refresh=1", "POST");
  assert.equal(series.title, title);
  assert.deepEqual(series.parts.map(part => part.sequence), [1, 2, 3, 4, 5]);
  assert.deepEqual(series.parts.map(part => part.availability.find(entry => entry.provider === "audible")?.url),
    audible.map(edition => `https://www.audible.de/pd/${edition.asin}`));

  for (const part of series.parts) {
    const { book, availability } = await json(`/catalogue/${part.id}`);
    assert.deepEqual(book.series, { id: series.id, title, sequence: part.sequence });
    assert.equal(Boolean(book.series_only), part.sequence !== 1);
    assert.equal(availability.find(entry => entry.provider === "audible").series.title, audibleSeries.title);

    const other = (await json(`/catalogue/${part.id}/series`)).series;
    assert.equal(other.id, series.id);
    assert.deepEqual(other.parts.map(member => member.id), series.parts.map(member => member.id));
    assert.deepEqual(other.parts.filter(member => member.current).map(member => member.id), [part.id]);
  }

  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), ["volume-one"]);
  assert.deepEqual((await json("/catalogue?archived=1")).books, []);
  const fifth = series.parts.at(-1);
  const refreshed = (await json(`/catalogue/${fifth.id}/series?refresh=1`, "POST")).series;
  assert.equal(refreshed.id, series.id);
  assert.equal(refreshed.title, title);
  assert.deepEqual(refreshed.parts.map(part => part.id), series.parts.map(part => part.id));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM catalogue_series_rosters").get().count, 1);
  await json(`/catalogue/${fifth.id}`, "PATCH", { activateSeries: true });
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), [fifth.id, "volume-one"]);
});
