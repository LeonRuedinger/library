import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { catalogueClient } from "./client.mjs";

test("discovery requires authentication and validates parameters before contacting providers", async t => {
  const { request } = catalogueClient();
  const upstream = t.mock.method(globalThis, "fetch", () => { throw Error("Unexpected request"); });
  assert.equal((await request("/search?q=Silver", "GET", undefined, false)).status, 401);
  assert.equal((await request("/search?q=Silver", "POST")).status, 405);
  for (const q of ["S&!", "a".repeat(201), "Silver&providers=constructor", "Silver&providers=google,other"]) {
    assert.equal((await request("/search?q=" + q)).status, 400);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test("all discovery providers use Worker-compatible redirects and reject 3xx responses", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  t.after(() => db.close());
  const { json } = catalogueClient(db);
  const redirects = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    redirects.push(options.redirect);
    return Response.redirect("https://example.invalid/");
  });
  const { providers } = await json("/search?q=Court&providers=storytel,audible,bookbeat,google");
  assert.deepEqual(redirects, ["manual", "manual", "manual", "manual"]);
  for (const result of Object.values(providers)) assert.equal(result.status, "unavailable");
});

test("Storytel suggestions are cached and independent of later providers", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  t.after(() => db.close());
  const { json } = catalogueClient(db);
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url.hostname);
    if (url.hostname === "api.storytel.net") {
      assert.equal(url.searchParams.get("query"), "Silver Poi");
      return Response.json({ items: [{ title: "Silver & Poison", authors: ["Anne Lück"],
        formats: [{ type: "abook" }], seriesInfo: { name: "Silver & Poison", orderInSeries: 1 } }] });
    }
    if (url.hostname === "api.audible.de") throw new DOMException("Slow", "TimeoutError");
    if (url.hostname === "search-api.bookbeat.com") return new Response(null,
      { status: 429, headers: { "Retry-After": "30" } });
    return Response.json({ items: [{ volumeInfo: { title: "Silver & Poison",
      industryIdentifiers: [{ type: "ISBN_13", identifier: "9780306406157" }] } }] });
  });
  const path = "/search?q=Silver%20%26%20Poi";
  const first = await json(path);
  assert.deepEqual(calls, ["api.storytel.net"]);
  assert.equal(first.providers.storytel.items[0].sequence, "1");
  const { providers } = await json(path + "&providers=storytel,audible,google,bookbeat,google");
  assert.deepEqual(providers.storytel, first.providers.storytel);
  assert.equal(providers.audible.status, "timeout");
  assert.equal(providers.google.items[0].isbn, "9780306406157");
  assert.equal(providers.bookbeat.status, "limited");
  const next = await json("/search?q=Silver&providers=bookbeat");
  assert.equal(next.providers.bookbeat.status, "limited");
  assert.equal(calls.length, 4);
});

test("retry uses signed results for completed providers and recovers missing BookBeat plan details", async t => {
  const calls = [];
  const { json } = catalogueClient();
  const body = {title:"Shadowed Wings",author:"Karen A. Moon",language:"de"};
  let attempt = 0;
  t.mock.method(globalThis,"fetch", async input => {
    const host = new URL(input).hostname;
    calls.push(host);
    if (host === "api.audible.de") return Response.json({products:[]});
    if (host === "api.storytel.net") return Response.json({totalItems:0});
    if (host === "edge.bookbeat.com") return Response.json({audiobooksinglesale:null});
    if (++attempt === 1) return new Response(null,{status:503});
    return Response.json({_embedded:{books:[{...body,id:123,audiobookisbn:"123",
      shareUrl:"https://www.bookbeat.com/de/book/123"}]}});
  });
  const first = await json("/availability","POST",body);
  assert.equal(first.bookbeat.status,"unknown");
  assert.equal(first.storytel.status,"not_found");
  calls.length = 0;
  const next = await json("/availability","POST",{...body,retryReceipt:first.receipt});
  assert.deepEqual(calls,["search-api.bookbeat.com","edge.bookbeat.com"]);
  assert.equal(next.bookbeat.availability,"included");
  assert.equal(next.audible.status,"not_found");
  calls.length = 0;
  await json("/availability","POST",{...body,title:"Different",retryReceipt:next.receipt});
  assert.ok(calls.includes("api.audible.de"));
});

test("BookBeat needs explicit evidence before treating a missing list as empty", async () => {
  const { bookbeatBooks } = await import("../availability.mjs");
  assert.deepEqual(bookbeatBooks({page:{totalElements:0}}),[]);
  assert.throws(() => bookbeatBooks({error:"offline"}));
});
