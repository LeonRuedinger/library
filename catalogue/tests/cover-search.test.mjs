import test from "node:test";
import assert from "node:assert/strict";
import { catalogueClient } from "./client.mjs";

test("cover picker returns distinct matching covers and skips duplicate provider searches", async t => {
  const calls = [];
  const thumbnail = "https://books.google.com/books/content?id=one";
  t.mock.method(globalThis, "fetch", async address => {
    const host = new URL(address).hostname;
    calls.push(host);
    if (host === "www.googleapis.com") {
      const item = (title, url) => ({ volumeInfo: { title, imageLinks: { thumbnail: url } } });
      return Response.json({ items: [
        item("Example", thumbnail), item("Example", thumbnail),
        item("Other", thumbnail + "2"), item("Example", "https://example.com/image.jpg"),
      ] });
    }
    return Response.json({ docs: [{ title: "Example", cover_i: 42 }, { title: "Other", cover_i: 43 }] });
  });
  const result = await catalogueClient().json("/cover-search?title=Example&providers=skip");
  assert.deepEqual(calls, ["www.googleapis.com", "openlibrary.org"]);
  assert.equal(result.cover, thumbnail);
  assert.deepEqual(result.covers.map(item => item.cover), [thumbnail,
    "https://covers.openlibrary.org/b/id/42-M.jpg?default=false"]);
});
