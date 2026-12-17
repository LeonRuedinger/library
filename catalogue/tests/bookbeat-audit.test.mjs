import { allLinksSql } from "../maintenance/bookbeat-audit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { sql, bookbeatId, inspectBook, audit } from "../maintenance/bookbeat-audit.mjs";

test("D1 audit includes all shelves and unlinked titles but excludes series suggestions", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  for (const id of ["read","reading","unread","hidden"]) {
    db.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state,archived,reading,series_only)
      VALUES(?,?,?,'Anne Lück','','de',1,'checked',?,?,?)`).run(id,id,id,+(id==="read"),+(id==="reading"),+(id==="hidden"));
  }
  db.exec("INSERT INTO book_availability(book_id,provider,url) VALUES('read','audible','other'),('reading','bookbeat','https://www.bookbeat.com/de/book/123')");
  db.exec("PRAGMA query_only=ON");
  const rows = db.prepare(sql).all();
  const combined = db.prepare(allLinksSql).all();
  assert.equal(combined.length,3);
  assert.equal(combined[0].audible,"other");
  assert.equal(combined[1].bookbeat,"https://www.bookbeat.com/de/book/123");
  assert.deepEqual(rows.map(row => row.shelf), ["read","reading","unread"]);
  assert.equal(rows[0].url,null);
  assert.equal(bookbeatId(rows[1].url),"123");
});

test("Edge audit handles duplicates, missing links, multiple categories and rate limits", async () => {
  const url = "https://www.bookbeat.com/de/book/";
  const rows = ["title-12/?x=1","12","13","14",null].map(s => ({lang:"de",url:s && url+s}));
  const result = await audit(rows,async id => id === "12" ?
    inspectBook({id:12, title:"Lüge",_embedded:{genres:[{name:"Fantasy"},{name:"Romance"}]}},id) :
    {status:"http_429"},async()=>{});
  assert.equal(result.summary.attempted,2);
  assert.equal(result.summary.multipleLabels,2);
  assert.deepEqual(result.summary.counts,{ambiguous:2,http_429:1,not_checked:1,no_link:1});
  assert.equal(bookbeatId("https://fakebookbeat.com/de/book/12"),null);
  assert.equal(inspectBook({genreIds:[1,2]},"12").status,"fields_without_labels");
  assert.equal(inspectBook({id:13},"12").status,"id_mismatch");
});

test("checkpoints retain completed results before the next request", async () => {
  const rows = [1,2].map(id => ({lang:"de", url:"https://www.bookbeat.com/de/book/"+id}));
  const saved = [];
  await audit(rows, async () => ({status:"mapped"}), async () => {}, report => saved.push(report));
  assert.deepEqual(saved.map(r => r.summary.attempted), [0,1,2]);
  assert.equal(saved[1].summary.stopped, "in_progress");
  assert.deepEqual(saved[1].books.map(b => b.status), ["mapped","not_checked"]);
  assert.equal(saved[2].summary.stopped, null);
});
