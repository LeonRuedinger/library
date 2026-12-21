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

test("retry saves the reported German series listings and preserves a removed Audible URL", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { catalogueClient } = await import("./client.mjs");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const print = "Silver & Poison - Das Elixier der Lüge";
  db.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state)
    VALUES('silver','silver',?,?,'','de',1,'checked')`).run(print, author);
  const removedUrl = "https://www.audible.de/pd/B000000001";
  db.prepare(`INSERT INTO book_availability(book_id,provider,status,lookup_state_json)
    VALUES('silver','audible','unavailable',?)`).run(JSON.stringify({status:"manual_removed",removedUrl}));
  const listing = "Silver & Poison, Band 1: Das Elixier der Lügen (Silver & Poison, 1)";
  const record = {title:listing, author, authors:[{name:author}], language:"de"};
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    switch (url.hostname) {
      case "api.audible.de": return Response.json(url.searchParams.has("title") ?
        {products:[{title:print, language:"german", authors:record.authors, asin:"B000000001"}]} : {product:{}});
      case "search-api.bookbeat.com": return Response.json({_embedded:{books:[{
        ...record, language:"German", audiobookisbn:"1", id:1, audiobooksinglesale:null,
        shareurl:"https://www.bookbeat.com/de/book/1"}]}});
      case "edge.bookbeat.com": return Response.json({audiobooklength:3600});
      case "api.storytel.net": return Response.json({items:[{...record,
        formats:[{type:"abook", availabilityInfo:[{type:"subscription"}]}],
        shareUrl:"https://www.storytel.com/de/books/test-1"}]});
      default: return new Response(null,{status:404});
    }
  });
  const { request,json } = catalogueClient(db);
  await request("/catalogue/silver/availability","POST");
  const { availability } = await json("/catalogue/silver");
  assert.deepEqual(availability.filter(row => row.url).map(row => row.provider), ["bookbeat","storytel"]);
  const audible = availability.find(row => row.provider === "audible");
  assert.equal(audible.url, null);
  assert.equal(audible.removedUrl, removedUrl);
  await request("/catalogue/silver/availability?force=1", "POST");
  const refreshed = await json("/catalogue/silver");
  assert.equal(refreshed.availability.find(row => row.provider === "audible").url, removedUrl);
  record.title = listing.replace("Elixier der Lügen","Feuer der Wahrheit");
  const rejected = await lookupAvailability(title,author,"de");
  assert.equal(rejected.storytel.status,"not_found");
  assert.equal(rejected.bookbeat.status,"not_found");
});
