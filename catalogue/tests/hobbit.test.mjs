import assert from "node:assert/strict";
import { test } from "node:test";
import { lookupAvailability } from "../availability.mjs";
import { audiobookTitle } from "../../static/js/audiobook-title.mjs";

test("the German Tolkien ISBN title uses the same lookup as Der Hobbit", async t => {
  const title = "Der Hobbit oder hin und zurück";
  const author = "J.R.R. Tolkien";
  const authors = [{ name: author }];
  assert.equal(audiobookTitle(title, author, "de"), "Der Hobbit");
  assert.equal(audiobookTitle(title, "Another Author", "de"), title);
  const queried = new Set();

  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    const query = url.searchParams.get("title") ?? url.searchParams.get("query") ?? url.searchParams.get("q");
    if (query !== null) {
      queried.add(url.hostname);
      if (query !== "Der Hobbit") return new Response(null, { status: 404 });
    }

    if (url.hostname === "api.audible.de") {
      const wrongLanguage = { title: "Der Hobbit", language: "english", asin: "B000000002", authors };
      const edition = { title: "Der kleine Hobbit", language: "german", asin: "B000000001", authors };
      return Response.json(query ? { products: [wrongLanguage, edition] } : { product: edition });
    }
    if (url.hostname === "search-api.bookbeat.com") {
      return Response.json({ _embedded: { books: [{ title: "Der Hobbit", language: "de",
        id: 1, audiobookisbn: "1", author, audiobooksinglesale: null,
        shareurl: "https://www.bookbeat.com/de/book/1" }] } });
    }
    if (url.hostname === "edge.bookbeat.com") return Response.json({ audiobooklength: 3600 });
    if (url.hostname === "api.storytel.net") {
      return Response.json({ items: [{ title, language: "de", authors,
        formats: [{ type: "abook", availabilityInfo: [{ type: "subscription" }] }],
        shareUrl: "https://www.storytel.com/de/books/der-hobbit-1" }] });
    }
    assert.fail(`Unexpected provider request to ${url.hostname}`);
  });

  const results = await lookupAvailability(title, author, "de");
  assert.equal(queried.size, 3);
  assert.equal(results.audible.url, "https://www.audible.de/pd/B000000001");
  assert.equal(results.bookbeat.status, "found");
  assert.equal(results.storytel.status, "found");
});
