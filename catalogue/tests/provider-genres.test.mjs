import {test} from "node:test";
import assert from "node:assert/strict";
import {audit, lookup, providerId, suggestion} from "../maintenance/provider-genres.mjs";

const audible = "https://www.audible.de/pd/Title/B012345678?source=test";
const storytel = "https://www.storytel.com/de/books/test-42";
const bookbeat = "https://www.bookbeat.com/de/book/123";
test("Audible categories come from the linked ASIN and retain ladder structure", async t => {
  assert.equal(providerId("audible",audible),"B012345678");
  assert.equal(providerId("storytel","https://badstorytel.com/de/books/test-42"),null);
  t.mock.method(globalThis,"fetch",async () => Response.json({product:{asin:"B012345678",
    category_ladders:[{ladder:[{id:"1",name:"Krimis & Thriller"},{id:"2",name:"Thriller"}]}]}}));
  const result = await lookup("audible","B012345678");
  assert.deepEqual(result.labels,["Krimis & Thriller","Thriller"]);
  assert.equal(suggestion(result.labels),"Thriller");
  assert.equal((await lookup("audible","B012345679")).status,"id_mismatch");
});
test("Storytel ignores unrelated search results and inspects the linked book's structured data",async t=>{
  t.mock.method(globalThis,"fetch",async url=>url.includes("api.storytel.net") ?
    Response.json({items:[{shareUrl:storytel+"9",genre:"Horror"}]}) :
    new Response('<script type="application/ld+json">{"@type":"Book","genre":["Romantasy","Fantasy"]}</script>'));
  const r = await lookup("storytel","42",{storytel,title:"Test"});
  assert.equal(r.source,"page");
  assert.equal(suggestion(r.labels),"Romantasy");
  assert.equal(r.searchStatus,"no_id_match");
});
test("coverage counts distinct books, keeps existing genres and reports conflicts",async()=>{
  let last;
  const rows = [{title:"A",audible,storytel},{title:"B",bookbeat},{title:"C",genre:"RomCom",audible},
    {title:"D"},{title:"E",storytel},{title:"F",audible},{title:"G",audible:"invalid"}];
  await audit(rows,new Map([["bookbeat:123",{labels:["Fantasy"],status:"mapped"}]]),r=>last=r,
    async p=>({status:"labels",labels:[p==="audible"?"Horror":"Romance"]}),async()=>{});
  assert.equal(last.summary.linked,6);
  assert.equal(last.summary.afterSavedAndBookbeat,4);
  assert.equal(last.summary.storytelOnly,1);
  assert.equal(last.summary.audibleOnly,1);
  assert.deepEqual(last.review,["A","G"]);
});
test("blocked provider does not prevent other lookups", async()=>{
  let last;
  await audit([{audible,storytel},{audible:audible.replace("678","679")}],new Map(),r=>last=r,
    async p=>p==="audible"?{status:"http_429"}:{status:"labels",labels:["Fantasy"]},async()=>{});
  assert.equal(last.summary.stopped.audible,"http_429");
  assert.equal(last.summary.providers.audible.statuses.not_checked,1);
  assert.equal(last.summary.providers.storytel.suggestions,1);
});
