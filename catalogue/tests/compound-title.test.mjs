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
