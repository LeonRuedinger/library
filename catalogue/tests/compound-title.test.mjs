import assert from "node:assert/strict";
import { test } from "node:test";
import { lookupAvailability } from "../availability.mjs";

const title = "Silver & Poison Das Elixier der Lüge";
const author = "Anne Lück";
const subtitle = "Das Elixier der Lüge";

for (const valid of [true, false]) {
  test(valid ? "finds Silver & Poison by its volume title on all providers" :
    "rejects a sibling volume and a different author's identical subtitle", async t => {
    t.mock.method(globalThis, "fetch", async input => {
      const url = new URL(input);
      const query = url.searchParams.get("title") ?? url.searchParams.get("query");
      const entries = query === subtitle ? [
        { title: "Das Elixier der Wahrheit", author },
        { title: subtitle, author: "Someone Else" },
        ...(valid ? [{ title: subtitle, author }] : [])
      ] : [];
      const records = entries.map(({ title, author }, i) => ({
        title, author, authors: [{ name: author }], id: i+1, language: "de",
        asin: "B00000000"+i, audiobookisbn: "1", audiobooksinglesale: null,
        shareurl: "https://www.bookbeat.com/de/book/"+i,
        shareUrl: "https://www.storytel.com/de/books/test-"+i,
        formats: [{ type: "abook", availabilityInfo: [{ type: "subscription" }] }]
      }));
      switch (url.hostname) {
        case "api.audible.de": return Response.json(query ?
          { products: records.map(r => ({ ...r, language: "german", title: "Silver & Poison 1 – " + r.title })) } : { product: {} });
        case "search-api.bookbeat.com": return Response.json({ _embedded: { books: records } });
        case "edge.bookbeat.com": return Response.json({ audiobooklength: 3600 });
        case "api.storytel.net": return Response.json({ items: records });
        default: throw Error(url.hostname);
      }
    });
    const results = await lookupAvailability(title, author, "de");
    for (const [provider, result] of Object.entries(results)) {
      assert.equal(result.status, valid ? "found" : "not_found", provider);
      if (valid) assert.match(result.url, /2$/);
    }
  });
}

test("manual retry preserves provider rejection reasons on the book detail page", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { catalogueClient } = await import("./client.mjs");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state)
    VALUES('silver','silver',?,?,'','de',1,'checked')`).run(title, author);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.audible.de") return Response.json({ products: [] });
    if (url.hostname === "api.storytel.net") return new Response(null, {status: 503});
    if (url.hostname === "search-api.bookbeat.com") return Response.json({ _embedded: { books: [
      { title: subtitle, language: "de", author: "Another Author", audiobookisbn: "1",
        shareurl: "https://www.bookbeat.com/de/book/1" }
    ] } });
    return new Response(null, {status: 404});
  });
  const { request,json } = catalogueClient(db);
  assert.equal((await request("/catalogue/silver/availability","POST")).status,202);
  const { lookupDetails } = await json("/catalogue/silver");
  const trace = key => lookupDetails.find(row => row.provider === key).trace.at(-1);
  assert.equal(trace("audible").query, subtitle);
  assert.equal(trace("audible").returned, 0);
  assert.equal(trace("bookbeat").candidates[0].reason, "author");
  assert.equal(trace("storytel").error, "HTTP 503");
});
