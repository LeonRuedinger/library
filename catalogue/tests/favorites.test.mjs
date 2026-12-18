import { catalogueClient, localD1 } from "./client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { favorites } from "../favorites.mjs";

test("closed months, catch-up, independent genres and corrected completions", async t => {
  const sql = new DatabaseSync(":memory:");
  for (const path of ["schema.sql","migrations/0006_reading_favorites.sql"])
    sql.exec(readFileSync(new URL("../"+path,import.meta.url),"utf8"));
  t.after(() => sql.close());
  const db = localD1(sql);
  const pick = (scope="",month,bookId,year=2026) =>
    favorites(db,{year,scope,month,bookId},"2026-05-01",(body,status)=>status || body.entries);
  for (const [id,date,genre,archived=1] of [
    ["a","2026-01","Fantasy"],["b","2026-01-31",null],["c","2026-03","Fantasy"],
    ["d","2026-05-01",null],["e","2026-02",null,0],["f","2025-12",null],
    ["g","2026-02-31",null],["h",null,null]
  ]) sql.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,finished,genre,archived,lookup_state)
    VALUES(?,?,'Title','Author','','de',0,?,?,?,'pending')`).run(id,id,date,genre,archived);
  assert.deepEqual((await pick()).map(r=>[r.id,r.winner,r.favorite]),[["a",null,null],["b",null,null],["c","c",null]]);
  assert.equal((await pick("Fantasy"))[0].favorite,"a");
  assert.equal(await pick("Fantasy","2026-01","b"),409);
  assert.equal(await pick("","2026-05","d"),400);
  assert.equal(await pick("","2026-01","c"),409);
  assert.equal((await pick("","2026-01","b"))[0].favorite,"b");
  assert.equal((await pick())[0].favorite,"b");
  assert.equal((await pick("","2026-01","a"))[0].favorite,"a");
  assert.equal((await pick("",undefined,undefined,2025))[0].favorite,"f");
  sql.exec("UPDATE books SET finished='2026-03' WHERE id='a'");
  assert.deepEqual((await pick()).map(r=>r.winner),["b",null,null]);
  assert.equal((await pick())[0].favorite,"b");
  assert.equal((await pick("Fantasy"))[0].favorite,null);
  const {request,json} = catalogueClient(sql);
  const body = {year:2025,scope:""};
  assert.equal((await request("/reading-favorites","POST",body,false)).status,401);
  assert.equal((await json("/reading-favorites","POST",body)).entries[0].favorite,"f");
});

test("duels advance in order, defend, undo, and reconcile changed opponents", async t => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const path of ["schema.sql","migrations/0007_reading_duels.sql"])
    sql.exec(readFileSync(new URL("../"+path,import.meta.url),"utf8"));
  for (const [id,date] of [["a","01"],["b","03"],["c","04"],["d","06"],["e","01"]])
    sql.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,finished,genre,archived,lookup_state)
      VALUES(?,?,'Title','Author','','de',0,?,'Fantasy',1,'pending')`).run(id,id,"2024-"+date);
  const {request} = catalogueClient(sql);
  async function play(body={},status=200) {
    const response = await request("/reading-favorites","POST",{year:2024,scope:"",...body});
    assert.equal(response.status,status);
    return response.json();
  }
  const first = {period:"2024-03",incumbent:"a",challenger:"b",winner:"a"};
  const second = {period:"2024-04",incumbent:"a",challenger:"c",winner:"c"};
  await play({duel:first},409);
  const start = await play({month:"2024-01",bookId:"a"});
  assert.equal(start.entries.find(e=>e.pending).id,"b");
  await play({duel:second},409);
  await play({duel:{...first,winner:"d"}},400);
  assert.deepEqual((await play({duel:first})).last,first);
  await play({duel:first},409);
  assert.equal((await play()).entries[0].since,"2024-01");
  assert.equal((await play({duel:second})).entries[0].favorite,"c");
  assert.equal((await play({scope:"Fantasy"})).last,null);
  await play({duel:{...first,undo:true}},409);
  assert.deepEqual((await play({duel:{...second,undo:true}})).last,first);
  await play({duel:second});
  await play({duel:{period:"2024-06",incumbent:"c",challenger:"d",winner:"c"}});
  assert.equal(sql.prepare("SELECT month FROM yearly_favorites WHERE scope=''").get().month,"2024-04");
  const reset = await play({month:"2024-01",bookId:"e"});
  assert.equal(reset.last,null);
  assert.equal(reset.entries[0].favorite,"e");
  assert.equal(sql.prepare("SELECT count(*) n FROM reading_duels").get().n,0);
});

test("history awards only closed, decided years and counts defenses for each reign", async t => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  for (const [id,date] of [["a","2024-01"],["b","2024-03"],["c","2024-04"],["d","2024-12"],
    ["e","2025-01"],["f","2025-04"],["g","2023-02"],["h","2023-02"]])
    sql.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,finished,genre,archived,lookup_state)
      VALUES(?,?,'Title','Author','','de',0,?,'Fantasy',1,'pending')`).run(id,id,date);
  const db = localD1(sql);
  const run = (body={}) => favorites(db,{year:2024,scope:"",...body},"2025-04-15",x=>x);
  const read = async (scope="") => (await run({history:true,scope})).seasons;
  const [active,open,missing] = await read();
  assert.equal(active.awarded,false);
  assert.equal(active.rounds.length,1);
  assert.equal(open.awarded,false);
  assert.equal(missing.rounds[0].pick,null);
  assert.equal(sql.prepare("SELECT count(*) n FROM monthly_favorites").get().n,0);
  const play = (month,incumbent,challenger,winner,undo=false) =>
    run({duel:{period:"2024-"+month,incumbent,challenger,winner,undo}});
  await play("03","a","b","a");
  assert.equal((await read())[1].defenses,1);
  await play("04","a","c","c");
  assert.equal((await read())[1].defenses,0);
  await play("12","c","d","c");
  const season = (await read())[1];
  assert.equal(season.awarded,true);
  assert.equal(season.since,"2024-04");
  assert.equal(season.defenses,1);
  assert.deepEqual(season.rounds.map(r=>r.champion),["a","a","c","c"]);
  assert.equal((await read("Fantasy"))[1].awarded,false);
  await play("12","c","d","c",true);
  assert.equal((await read())[1].awarded,false);
  await play("12","c","d","c");
  sql.exec("UPDATE books SET finished='2024-02' WHERE id='e'");
  assert.equal((await read())[1].awarded,false);
});
