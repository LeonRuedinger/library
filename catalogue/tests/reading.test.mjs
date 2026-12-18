import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { catalogueClient } from "./client.mjs";
import { calendarDay, period, runtime, trophyCabinet } from "../../static/js/reading-tracker.mjs";

const sql = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");

test("migration keeps existing IDs and partial dates without guessing historical buyers", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE books(id TEXT PRIMARY KEY, finished TEXT); INSERT INTO books VALUES('old','2023-02')");
  db.exec(sql("migrations/0004_reading_tracker.sql"));
  assert.deepEqual({...db.prepare("SELECT * FROM books").get()},
    {id:"old", finished:"2023-02", pages:null, genre:null, buyer:null, minutes:null});
});

test("reading goals and stats require login, validate input and survive shelf reloads", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql("schema.sql"));
  db.exec(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state)
    VALUES('book-one','book|author','Book','Author','','de',1,'checked')`);
  const {request,json} = catalogueClient(db);
  const path = "/catalogue/book-one";
  const goal = {year:2024,goal:30};
  assert.equal((await request("/reading-goals","POST",goal,false)).status,401);
  assert.equal((await request("/reading-goals","POST",{...goal,goal:0})).status,400);
  await json("/reading-goals","POST",goal);
  await json("/reading-goals","POST",{...goal,goal:31});
  const readingStats = {finished:"2024-02-29",minutes:521,pages:354,genre:"Krimi",buyer:"her"};
  assert.equal((await request(path,"PATCH",{readingStats})).status,404);
  const {book} = await json(path,"PATCH",{archived:true});
  assert.equal(book.finished,calendarDay());
  assert.equal(book.buyer,"him");
  assert.equal((await request(path,"PATCH",{readingStats},false)).status,401);
  for (const invalid of [{finished:"2023-02-29"},{finished:"9999-12-01"},{pages:-1},{minutes:1.5},{buyer:"other"}]) {
    assert.equal((await request(path,"PATCH",{readingStats:{...readingStats,...invalid}})).status,400);
  }
  await json(path,"PATCH",{readingStats});
  const {books,goals} = await json("/catalogue?archived=1");
  assert.deepEqual(goals,[{year:2024,goal:31}]);
  for (const [key,value] of Object.entries(readingStats)) assert.equal(books[0][key],value);
  assert.equal((await json(path,"PATCH",{archived:true})).book.finished,readingStats.finished);
  assert.equal((await json(path,"PATCH",{reading:true})).book.finished,null);
  assert.equal((await json("/catalogue?archived=1")).books.length,0);
});

test("an ISBN addition to Gelesen retains pages and genre when reusing a hidden series record",async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql("schema.sql"));
  db.exec(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state,series_only)
    VALUES('book-two','next|author','Next','Author','','de',1,'checked',1)`);
  const {json} = catalogueClient(db);
  const {book} = await json("/catalogue","POST",{title:"Next",author:"Author",lang:"de",archived:true,pages:123,genre:"Fantasy"});
  assert.deepEqual([book.id,book.pages,book.genre,book.finished,book.buyer],["book-two",123,"Fantasy",calendarDay(),"him"]);
});

test("month-end targets, same-day comparisons and lifetime totals respect completion dates", () => {
  const books = ["2024-01-30","2024-08-20","2025-01","2025-02-13","2025-08-01",null].map(finished=>({finished}));
  const now = "2025-08-10";
  const stats = period(books,2025,30,now);
  assert.equal(stats.delta,2);
  assert.equal(stats.needed,17);
  assert.equal(stats.points[7].total,3);
  assert.equal(stats.points[8].future,true);
  assert.equal(period(books,2025,12,now).points[1].won,true);
  assert.equal(period(books,2024,12,now).needed,null);
  const all = period(books,null,null,now);
  assert.equal(all.selected.length,6);
  assert.equal(all.missing,1);
  assert.deepEqual(all.points.map(p=>[p.count,p.total]),[[2,2],[3,5]]);
  assert.equal(calendarDay(new Date("2025-12-31T23:30:00Z")),"2026-01-01");
});

test("count full runtime once, preferring manual edits and then BookBeat", () => {
  const book = {availability:[{provider:"audible",durationMinutes:400},{provider:"bookbeat",durationMinutes:390}]};
  assert.equal(runtime(book),390);
  assert.equal(runtime({...book,minutes:412}),412);
});

test("new books added directly to Gelesen are dated and counted only once",async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(sql("schema.sql"));
  t.mock.method(globalThis,"fetch",async () => Response.json({}));
  const {json,request} = catalogueClient(db);
  const fields = {title:"April",author:"Author",lang:"de",archived:true,pages:231,genre:"Novel"};
  const {book} = await json("/catalogue","POST",fields);
  assert.deepEqual([book.finished,book.pages,book.genre,book.buyer],[calendarDay(),231,"Novel","him"]);
  assert.equal((await request("/catalogue","POST",fields)).status,409);
  assert.equal((await json("/catalogue?archived=1")).books.length,1);
});

test("cabinet counts independent monthly trophies and cumulative annual cups",()=>{
  const books = ["2024-12","2025-01","2025-01","2025-04","2026-01","2026-01",null]
    .map(finished=>({finished}));
  const goals = new Map([[2024,1],[2025,12],[2026,2],[2027,1]]);
  const result = trophyCabinet(books,goals,"2026-03-10");
  assert.deepEqual(result.seasons.map(s=>s.season),[2026,2025,2024]);
  assert.equal(result.cups,2);
  assert.equal(result.trophies,4);
  assert.deepEqual(result.seasons[0].months.map(m=>m.n),[1]);
  assert.deepEqual(result.seasons[1].months,[{n:1,count:2,target:1},{n:4,count:1,target:1}]);
  goals.set(2026,30);
  assert.equal(trophyCabinet(books,goals,"2026-03-10").cups,1);
  assert.deepEqual(trophyCabinet(books,new Map()),{seasons:[],cups:0,trophies:0});
});

test("month trophies ignore annual surplus and deficit, while the pace reflects both",()=>{
  const feb = january => period([...Array(january).fill({finished:"2026-01"}),
    {finished:"2026-02"}],2026,24,"2026-02-20");
  assert.equal(feb(5).points[1].won,false);
  assert.equal(feb(5).needed,-2);
  assert.equal(feb(0).needed,3);
  const behind = period(Array(2).fill({finished:"2026-02"}),2026,24,"2026-02-20");
  assert.equal(behind.points[1].won,true);
  assert.equal(behind.needed,2);
  const targets = period([],2026,30,"2026-12-31").points.map(p=>p.target);
  assert.deepEqual(targets,[3,2,3,2,3,2,3,2,3,2,3,2]);
  assert.equal(period([],2026,1,"2026-12-31").points.some(p=>p.won),false);
});
