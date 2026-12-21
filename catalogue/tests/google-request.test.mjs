import { test } from "node:test";
import assert from "node:assert/strict";
import { requestBooks } from "../maintenance/google-request.mjs";

test("daily limits stop immediately without printing the key", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({error:{message:"Queries per day exceeded for secret-test-key"}},
      {status:429, headers:{"Retry-After":"60"}}));
  await assert.rejects(requestBooks("https://example.test", "secret-test-key", assert.fail),
    /Queries per day exceeded for \[redacted\]/);
  assert.equal(mock.mock.callCount(), 1);
});
test("temporary limit honors Retry-After then returns the same query", async t => {
  const waits = [];
  t.mock.method(globalThis, "fetch", async () => waits.length ?
    Response.json({totalItems:0}) : new Response("",{status:429,headers:{"Retry-After":"42"}}));
  assert.deepEqual(await requestBooks("https://example.test", null, ms => waits.push(ms)), {totalItems:0});
  assert.deepEqual(waits,[42000]);
});
test("unexplained anonymous 429 gives setup instructions", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("",{status:429}));
  await assert.rejects(requestBooks("https://example.test", null, assert.fail), /GOOGLE_BOOKS_API_KEY/);
});
