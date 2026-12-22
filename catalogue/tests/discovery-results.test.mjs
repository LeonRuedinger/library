import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { catalogueClient } from "./client.mjs";
import { mergeSearch, createSearchSession } from "../../static/js/discovery-results.mjs";
import { candidates } from "../discovery.mjs";

// First candidates from the original audit and the corrected Audible run.
const audit = JSON.parse(readFileSync(new URL("./fixtures/search.json", import.meta.url)));
const silver = audit["Silver & Poison – Das Elixier der Lügen"];
const book = { title:"Die Dämmerung", authors:"Marc Raabe", language:"de" };
const results = (...items) => ({ status:"ok", items });

test("four provider title formats merge and find the existing misspelled entry", () => {
  const { library, discover } = mergeSearch("Silver & Poi", silver, [{
    id:"abc", title:"Silver & Poison - Das Elixier der Lüge", author:"Anne Lück", lang:"de", reading:1,
  }]);
  assert.equal(discover.length, 0);
  assert.equal(library.length, 1);
  const [hit] = library;
  assert.equal(hit.providers.length, 4);
  assert.equal(hit.sequence, "1");
  assert.equal(hit.title, "Das Elixier der Lügen");
  assert.equal(hit.series, "Silver & Poison");
  assert.equal(hit.shelf, "reading");
  assert.equal(hit.action, "open");
  assert.equal(hit.bookId, "abc");
});

test("German series results, translator credits and homonyms from the audit", () => {
  const { discover } = mergeSearch("Die Dämmerung", audit["Die Dämmerung"]);
  assert.equal(discover.length, 2);
  assert.equal(discover[0].author, "Marc Raabe");
  assert.equal(discover[0].providers.length, 3);
  assert.equal(discover[1].author, "Marvin Becker");
  const throne = mergeSearch("Throne of Glass", audit["Throne of Glass"]).discover;
  assert.equal(throne.length, 3);
  assert.equal(throne[0].title, "Die Erwählte");
  assert.equal(throne[0].language, "de");
  assert.deepEqual(throne[0].providers, ["bookbeat", "audible"]);
  assert.ok(throne.some(hit => hit.language === "en"));
  const bakery = mergeSearch("Gingerbred Bakery", audit["The Gingerbread Bakery"]).discover;
  assert.equal(bakery.length, 1);
  assert.equal(bakery[0].providers.length, 4);
  assert.equal(bakery[0].sequence, "5");
  assert.equal(bakery[0].series, "Dream Harbor");
});

test("incompatible authors, languages, volumes, collections and missing evidence stay separate", () => {
  for (const change of [{authors:"Tad Williams"}, {language:"en"}, {sequence:2}, {authors:""},
    {title:"Die Dämmerung – Sammelband"}, {series:"Other"}]) {
    const first = {...book, sequence:1, series:"Art Mayer"};
    assert.equal(mergeSearch("Dämmerung", { audible:results(first),
      storytel:results({...first,...change}) }).discover.length, 2, JSON.stringify(change));
  }
  const items = [3,1,2].map(sequence => ({ ...book, series:"Art Mayer", sequence }));
  const rows = mergeSearch("Art Mayer", {storytel:results(...items, {...book,series:"Art Mayer"})}).discover;
  assert.deepEqual(rows.map(row => row.sequence), ["1","2","3",null]);
});

test("ratings count providers once and ISBN-specific pages do not cross editions", () => {
  const providers = {
    bookbeat:results({...book, rating:5, durationMinutes:120, cover:"audio", genreIds:[20]}, {...book, rating:2}),
    audible:results({...book, rating:4, durationMinutes:125}),
    google:results({...book, isbn:"9780306406157", pages:320, cover:"print"},
      {...book, isbn:"9783161484100", pages:440, cover:"other"}),
  };
  const [hit] = mergeSearch("Marc Raabe", providers).discover;
  assert.equal(hit.rating, 4.5);
  assert.deepEqual(hit.durationMinutes, {min:120,max:125});
  assert.equal(hit.genre, "Fantasy");
  assert.equal(hit.cover, "print");
  assert.equal(hit.pages,null);
  assert.equal(hit.editions.length,2);
  const [exact] = mergeSearch("978-3-16-148410-0",providers).discover;
  assert.equal(exact.pages,440);
  assert.equal(exact.cover,"other");
  assert.equal(mergeSearch("Dämmerung",providers,[{ ...book, id:"own", isbn:"9780131103627" }]).library[0].pages,null);
});

test("late matches enrich rows without moving them and stale queries are ignored", () => {
  const accept = createSearchSession("Die");
  const first = accept({query:"Die",providers:{storytel:results({...book,title:"Die Nacht"},book)}});
  const next = accept({query:"Die",providers:{bookbeat:results({...book,rating:4.7},{...book,title:"Die Sonne"})}});
  assert.deepEqual(first.discover.map(row=>row.key),next.discover.slice(0,2).map(row=>row.key));
  assert.equal(next.discover[1].rating,4.7);
  assert.equal(next.discover.length,3);
  assert.equal(accept({query:"Other",providers:{}}), next);
});

test("Worker reads all shelves and hidden volumes without modifying the catalogue", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  for (const [i,id] of ["sub","read","done","hidden"].entries()) {
    db.prepare(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,
      lookup_state,reading,archived,series_only) VALUES (?,?,?,'Marc Raabe','','de',0,'checked',?,?,?)`)
      .run(id,id,i === 2 ? book.title : "Titel " + i,Number(i===1),Number(i===2),Number(i===3));
  }
  db.exec(`INSERT INTO book_availability(book_id,provider,url,lookup_state_json)
    VALUES ('done','bookbeat','https://www.bookbeat.com/de/1','{"series":{"title":"Art Mayer","sequence":2}}');
    PRAGMA query_only=ON`);
  t.mock.method(globalThis,"fetch", async () => Response.json({ items:[{...book,formats:[{type:"abook"}]}] }));
  const { json } = catalogueClient(db);
  const stage = await json("/search?q=Marc%20Raabe");
  assert.deepEqual(stage.results.library.map(x=>x.shelf).sort(), ["active","archive","reading"]);
  assert.equal(stage.results.library.find(x=>x.bookId==="done").sequence, "2");
  assert.equal(stage.results.discover[0].bookId,"hidden");
  assert.equal(stage.results.discover[0].action,"add");
  assert.equal(stage.results.library.find(x=>x.bookId==="done").providers[0],"storytel");
});

test("candidate metadata stays provisional and cover and provider domains are checked", () => {
  const [a] = candidates("storytel",{items:[{...book, averageRating:4.3, duration:{hours:1,minutes:5},
    shareUrl:"https://bad.example/book", formats:[{type:"abook", availabilityInfo:[{type:"subscription"}]}]}]});
  assert.equal(a.availability,"included");
  assert.equal(a.durationMinutes,65);
  assert.equal(a.url,null);
  const [b] = candidates("google",{items:[{volumeInfo:{...book, pageCount:250,imageLinks:{thumbnail:"https://bad.example/x"}}}]});
  assert.equal(b.pages,undefined);
  assert.equal(b.cover,undefined);
});

test("ISBN searches use Google directly and recover an owned edition with a different title", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  db.exec(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state,isbn)
    VALUES('own','key','Alternate title','Marc Raabe','','de',0,'checked','9780306406157')`);
  const urls = [];
  t.mock.method(globalThis,"fetch", async url => {
    urls.push(url);
    return Response.json({ items:[{volumeInfo:{...book, authors:["Marc Raabe"],pageCount:230,
      industryIdentifiers:[{type:"ISBN_13",identifier:"9780306406157"}]}}] });
  });
  const reply = await catalogueClient(db).json("/search?q=978-0-306-40615-7");
  assert.equal(urls.length,1);
  assert.equal(urls[0].searchParams.get("q"),"isbn:9780306406157");
  assert.equal(reply.results.library[0].pages,230);
  assert.equal(reply.results.discover.length,0);
});

test("title prefix outranks author, then language and multi-source support break ties", () => {
  const a = {...book,title:"Winter Town"};
  const b = {...book,title:"Winter Light"};
  const c = {...book,title:"Winter Days",language:"en"};
  const author = {...book,authors:"Winter Tales",title:"Clouds"};
  const exact = {...book,title:"Winter"};
  const rows = mergeSearch("Winter",{storytel:results(author,c,a,b,exact),audible:results(b)}).discover;
  assert.deepEqual(rows.map(row=>row.title),["Winter","Winter Light","Winter Town","Winter Days","Clouds"]);
});
