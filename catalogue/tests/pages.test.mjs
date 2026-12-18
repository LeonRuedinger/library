import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {catalogueClient} from "./client.mjs";
import {classify,statements,reviewPage} from "../maintenance/page-audit.mjs";
import {editionPages,validISBN} from "../../static/js/isbn-pages.mjs";

const isbn = "9780747532699";
const book = {id:"test",title:"A's Book",author:"Author",lang:"de",publisher:"Pub",isbn:null};
const item = (pageCount,identifier=isbn) => ({volumeInfo:{pageCount,title:book.title,
  authors:[book.author],language:book.lang,industryIdentifiers:[{type:"ISBN_13",identifier}]}});
const sql = name => readFileSync(new URL("../"+name,import.meta.url),"utf8");

test("exact edition lookup ignores invalid, conflicting and unrelated page counts",()=>{
  assert.equal(validISBN(isbn),true);
  assert.equal(validISBN("9780747532698"),false);
  assert.equal(editionPages([item(777,"9780261102217"),item(0),item(215)],isbn),215);
  assert.equal(editionPages([item(302),item(303)],isbn),null);
  assert.equal(editionPages([item(0),item("90"),item(100001)],isbn),null);
});

test("Worker saves scanned editions, retries missing counts, and tolerates Google downtime",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(sql("schema.sql"));
  let calls=0;
  t.mock.method(globalThis,"fetch",async url=>{
    if (new URL(url).searchParams.get("q")==="isbn:"+isbn) {
      calls++;
      if (calls===2) throw Error("offline");
      return Response.json({items:[item(123)]});
    }
    return Response.json({});
  });
  const {request,json}=catalogueClient(db);
  const fields={title:"Book",author:"Author",lang:"de",isbn};
  assert.equal((await request("/catalogue","POST",{...fields,isbn:"123"})).status,400);
  const added=await json("/catalogue","POST",{...fields,pages:240});
  assert.equal(added.book.isbn,isbn);
  assert.equal(added.book.pages,240);
  assert.equal(calls,0);
  const retry=await json("/catalogue","POST",{...fields,title:"Second"});
  assert.equal(retry.book.pages,123);
  const missing=await json("/catalogue","POST",{...fields,title:"Third"});
  assert.equal(missing.book.pages,null);
  assert.equal(missing.book.isbn,isbn);
});

test("legacy editions need review and backfill never overwrites later edits",t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE books(id,title,author,lang,publisher,pages,series_only)");
  db.prepare("INSERT INTO books VALUES(?,?,?,?,?,NULL,0)").run(book.id,book.title,book.author,book.lang,book.publisher);
  db.exec(sql("migrations/0008_isbn.sql"));
  const row={...book,...classify(book,[item(200),item(201)])};
  assert.equal(row.status,"conflict");
  assert.equal(classify({...book,lang:"en"},[item(200)]).status,"no_match");
  assert.equal(classify({...book,isbn},[item(200)]).status,"exact_isbn");
  assert.equal(classify(book,[item(200)]).status,"review");
  assert.deepEqual(statements([row]),[]);
  const [update]=statements([{...row,approved:true,pages:201}]);
  assert.equal(db.prepare(update).run().changes,1);
  assert.equal(db.prepare(update).run().changes,0);
  db.exec("UPDATE books SET pages=NULL,title='Changed'");
  assert.equal(db.prepare(update).run().changes,0);
  assert.ok(!reviewPage([{...row,title:"</script><img>"}]).includes("</script><img>"));
});
