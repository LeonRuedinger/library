import test from "node:test";
import assert from "node:assert/strict";
import { candidates, rank, probe, summarize } from "../maintenance/search-audit.mjs";

test("discovery measures title, series and author separately across search formats", () => {
  const title = "Das Elixier der Lügen";
  const book = { title, authors: [{ name: "Anne Lück" }], series: [{ title: "Silver & Poison" }] };
  const audible = candidates("audible", { products: [book] });
  assert.equal(rank(audible, "author", /anne luck/), 1);
  assert.equal(rank(audible, "series", /silver poison/), 1);
  assert.equal(rank(audible, "full", /silver poison/), null);
  const google = candidates("google", { items: [{ volumeInfo: { title: "Silver & Poison", subtitle: title } }] });
  assert.equal(rank(google, "full", /elixier der lugen/), 1);
  assert.deepEqual(candidates("google", { totalItems: 0 }), []);
  assert.throws(() => candidates("google", {}), /Unexpected/);
  const bb = candidates("bookbeat", { _embedded: { books: [book,
    { title, audiobookisbn: "1", _embedded: { authors: [{ displayname: "Anne Lück" }] } }] } });
  assert.equal(bb.length, 1);
  assert.equal(bb[0].authors, "Anne Lück");
  const st = candidates("storytel", { items: [book, { ...book, formats: [{ type: "abook" }] }] });
  assert.equal(st.length, 1);
});

test("quota failures remain distinct from misses and keys only go to Google", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url.hostname, options.headers["X-Goog-Api-Key"]]);
    return url.hostname === "www.googleapis.com" ? new Response("private", { status: 429 })
      : Response.json({ products: [] });
  });
  const rows = await Promise.all(["google", "audible"].map(name => probe(name, ["partial", "Silver", /silver/], "private")));
  assert.deepEqual(calls, [["www.googleapis.com", "private"], ["api.audible.de", undefined]]);
  assert.ok(!JSON.stringify(rows).includes("private"));
  assert.equal(rows[0].error, "HTTP 429");
  assert.equal(rows[1].rank, null);
  assert.deepEqual(summarize([...rows, { ms: 100, rank: 2 }, { ms: 120, rank: 5 }]).successful, 3);
  assert.equal(summarize(rows).medianMs, rows[1].ms);
});

test("homonyms require the intended author and missing titles flag an invalid probe", async t => {
  const items = ["Marvin Becker", "Marc Raabe"].map(authors => ({ title: "Die Dämmerung", authors }));
  assert.equal(rank(items, "full", /die dammerung/, /marc raabe/), 2);
  t.mock.method(globalThis, "fetch", async url => {
    assert.ok(url.searchParams.get("response_groups").includes("product_desc"));
    return Response.json({ products: [{ authors: [{ name: "Anne Lück" }] }] });
  });
  const result = await probe("audible", ["author", "Anne Lück", /anne luck/]);
  assert.equal(result.error, "Missing titles");
  assert.equal(summarize([result]).successful, 0);
});
