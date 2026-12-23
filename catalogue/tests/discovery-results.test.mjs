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
  assert.equal(throne[0].title, "Throne of Glass");
  assert.equal(throne[0].language, "en");
  const german = throne.find(hit => hit.title === "Die Erwählte");
  assert.equal(german.language, "de");
  assert.deepEqual(german.providers, ["bookbeat", "audible"]);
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

test("A court keeps dramatizations and their segments separate after late standard editions", () => {
  const accept = createSearchSession("A court");
  const novel = {title:"A Court of Mist and Fury", authors:"Sarah J. Maas", language:"English",
    sequence:"2", series:"A Court of Thorns and Roses"};
  const first = {...novel, title:novel.series, sequence:"1"};
  const drama = n => ({...novel, title:novel.title + " (" + n + " of 2) [Dramatized Adaptation]",
    sequence:String(n+2)});
  const stage = providers => accept({query:"A court",providers}).discover;
  const initial = stage({storytel:results(drama(2), drama(1))});
  const rows = stage({bookbeat:results({...drama(1),title:drama(1).title + ": A Court of Thorns and Roses 2",
      availability:"purchase",url:"https://bookbeat.com/drama"},
    {...novel,availability:"purchase",url:"https://bookbeat.com/paid"},
    {...novel,availability:"included",url:"https://bookbeat.com/included"}, first),
    google:results({...novel,language:null,series:"",sequence:null}),
    audible:results({...novel,language:"en",title:novel.title+" (10th Anniversary Recording)"})});
  assert.deepEqual(rows.map(b=>b.title),[first.title,novel.title,drama(1).title,drama(2).title]);
  assert.deepEqual(rows.map(b=>b.sequence),["1","2","2","2"]);
  assert.deepEqual(rows.slice(2).map(b=>b.key),initial.map(b=>b.key));
  assert.equal(rows[1].availability[0].status,"included");
  assert.equal(rows[2].availability[0].status,"purchase");
  assert.equal(rows[3].availability.length,1);
});

test("Audible discovery uses the same credit and subscription states as detailed lookup", () => {
  const products = [{title:"Novel",asin:"123"}, {title:"Novel",asin:"456",is_ayce:true}];
  assert.deepEqual(candidates("audible",{products}).map(b=>b.availability),["credit","included"]);
});

test("series labels follow the edition, not the first provider", () => {
  const title = "A Court of Silver Flames", series = "A Court of Thorns and Roses";
  const item = { title, authors:"Sarah J. Maas", language:"en", series, sequence:"5" };
  const { discover } = mergeSearch("A Court", {
    bookbeat:results({...item, series:"Das Reich der sieben Höfe"}),
    audible:results(item), storytel:results(item),
  });
  assert.equal(discover.length,1);
  assert.equal(discover[0].series,series);
  assert.equal(discover[0].language,"en");
  assert.equal(discover[0].sequence,"5");
});

test("Audible keyword fallback matches the volume subtitle and rejects siblings and translations", async t => {
  const series = "Das Reich der sieben Höfe", author = "Sarah J. Maas";
  const titles = ["Dornen und Rosen","Flammen und Finsternis"];
  const { json } = catalogueClient();
  let products;
  t.mock.method(globalThis,"fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.storytel.net") return Response.json({items:[]});
    if (url.hostname === "search-api.bookbeat.com") return Response.json({_embedded:{books:[]}});
    assert.equal(url.hostname,"api.audible.de");
    if (url.searchParams.has("title")) return Response.json({products:[]});
    if (url.searchParams.has("keywords")) return Response.json({products});
    return Response.json({product:{}});
  });
  for (const [i,title] of titles.entries()) {
    const sequence = String(i+1);
    const record = {title:series, subtitle:title, asin:"B000RIGHT"+i, authors:[{name:author}],
      language:"german", series:[{title:series,sequence}]};
    products = [{...record,asin:"B000WRONG1",language:"english"},
      {...record,asin:"B000WRONG2",series:[{title:series,sequence:String(2-i)}]},
      {...record,asin:"B000WRONG3",subtitle:titles[1-i]},
      {...record,asin:"B000WRONG4",subtitle:title+" [Dramatized Adaptation]"}];
    const request = () => json("/availability","POST",{title,author,language:"de",series,sequence});
    assert.equal((await request()).audible.status,"not_found");
    products.push(record);
    assert.equal(candidates("audible",{products:[record]})[0].title,title);
    assert.equal((await request()).audible.url,"https://www.audible.de/pd/"+record.asin);
  }
});

test("a discovery ASIN survives title search misses and is verified before saving", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  const { json, request } = catalogueClient(db);
  const title = "A Court of Mist and Fury", author = "Sarah J. Maas", asin = "B000RIGHT2";
  const series = "A Court of Thorns and Roses";
  t.mock.method(globalThis,"fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.storytel.net") return Response.json({items:[]});
    if (url.hostname === "search-api.bookbeat.com") return Response.json({_embedded:{books:[]}});
    if (url.pathname.endsWith("/"+asin)) return Response.json({product:{
      title, asin, language:"english", authors:[{name:author}], series:[{title:series,sequence:"2"}]
    }});
    return Response.json({products:[]});
  });
  const body = {title, author, language:"en", series, sequence:"2", audibleAsin:asin};
  assert.equal((await json("/availability","POST",{...body,language:"de"})).audible.status,"not_found");
  const { receipt, audible } = await json("/availability","POST",body);
  assert.equal(audible.status,"found");
  const added = await request("/catalogue","POST",{title,author,lang:"en",publisher:"",receipt});
  assert.equal(added.status,201);
  assert.equal(db.prepare("SELECT url FROM book_availability WHERE provider='audible'").get().url,
    "https://www.audible.de/pd/"+asin);
});

test("the first volume can share its series title and be outside Audible's first ten hits", async t => {
  const title = "A Court of Thorns and Roses", author = "Sarah J. Maas";
  const product = { title, subtitle:"Book One", authors:[{name:author}], language:"english",
    asin:"B000RIGHT1", series:[{title,sequence:"1"}] };
  assert.equal(candidates("audible",{products:[product]})[0].title,title);
  const hits = Array.from({length:10},(_,i) => ({...product, asin:"B000WRONG"+i,
    title:i % 2 ? title+" [Dramatized Adaptation]" : title, subtitle:"",
    series:[{title,sequence:i % 2 ? "1" : "2"}]}));
  const calls = [];
  t.mock.method(globalThis,"fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.storytel.net") return Response.json({items:[]});
    if (url.hostname === "search-api.bookbeat.com") return Response.json({_embedded:{books:[]}});
    if (url.pathname.endsWith(product.asin)) return Response.json({product});
    const params = url.searchParams;
    calls.push(params);
    return Response.json({products:[...hits, product].slice(0,Number(params.get("num_results")))});
  });
  const result = await catalogueClient().json("/availability","POST",{
    title,author,language:"en",series:title,sequence:"1",
  });
  assert.equal(calls.length,2);
  assert.equal(calls[1].get("author"),author);
  assert.equal(result.audible.url,"https://www.audible.de/pd/"+product.asin);
});

test("German edition with an English display title resolves only the unique German series volume", async t => {
  const { json } = catalogueClient();
  const author = "Sarah J. Maas", title = "A Court of Thorns and Roses";
  const name = "Das Reich der sieben Höfe";
  const body = { title,author,language:"de",series:name+"-Reihe",sequence:"1" };
  const lookup = async () => (await json("/availability","POST",body)).audible;
  const de = {title:"Dornen und Rosen",language:"german",authors:[{name:author}],
    asin:"B000RIGHT1",series:[{title:name,sequence:"1"}]};
  const records = [
    {...de,asin:"B07955S95F",title,language:"english"},
    {...de,asin:"B000OTHER1",series:[{title:name,sequence:"2"}]},
    {...de,asin:"B000OTHER2",subtitle:"[Dramatized Adaptation]"},
    {...de,asin:"B000OTHER3",series:[{title:"Another series",sequence:"1"}]},
    {...de,asin:"B000OTHER4",authors:[{name:"Someone Else"}]},
  ];
  t.mock.method(globalThis,"fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "api.storytel.net") return Response.json({items:[]});
    if (url.hostname === "search-api.bookbeat.com") return Response.json({_embedded:{books:[]}});
    if (url.pathname.endsWith(de.asin)) return Response.json({product:de});
    return Response.json({products:url.searchParams.get("keywords") === name ? records : [records[0]]});
  });
  assert.equal((await lookup()).status,"not_found");
  records.push(de);
  assert.equal((await lookup()).url,"https://www.audible.de/pd/"+de.asin);
  records.push({...de,asin:"B000OTHER5"});
  assert.equal((await lookup()).status,"not_found");
});

test("A court title hits outrank Shadowed Wings even when its series is embedded in the raw title", () => {
  const query = "A court";
  const accept = createSearchSession(query);
  const series = "A Court of Darkness and Shadows";
  const shadow = {title:series+" 1: Shadowed Wings", series, authors:"Karen A. Moon", language:"de"};
  const court = {title:"A Court of Silver Flames", sequence:"5", authors:"Sarah J. Maas", language:"en"};
  accept({query, providers:{storytel:results(shadow)}});
  const rows = accept({query,providers:{audible:results(court,{...court,title:"Inside a court of magic"})}}).discover;
  assert.deepEqual(rows.map(b=>b.title),[court.title,"Inside a court of magic","Shadowed Wings"]);
});

test("late title matches beat exact series labels in both sections without volume numbers", () => {
  const query = "Winter";
  const accept = createSearchSession(query);
  const series = {...book,series:query};
  const title = {...book,title:"Winter Town"};
  accept({query,providers:{storytel:results(series)},matches:[{...series,id:"one",authors:"Other"}]});
  const next = accept({query,providers:{google:results(title)},matches:[{...title,id:"two",authors:"Other"}]});
  for (const rows of [next.library,next.discover]) assert.deepEqual(rows.map(b=>b.title),[title.title,series.title]);
});

test("short article queries require a visible title phrase and respect explicit umlauts", () => {
  const dont = { ...book, title:"Don't Love Me", series:"Die Don't Love Me-Reihe", authors:"Lena Kiefer" };
  const names = { ...book, title:"Die Damen", authors:"Marc Raabe" };
  const providers = {storytel:results(dont, names, book, {...book,title:"Melodie der Nacht"})};
  const owned = [{...dont,id:"wrong"},{...book,id:"right"}];
  const short = mergeSearch("Die D",providers,owned);
  assert.deepEqual(short.library.map(b=>b.bookId),["right"]);
  assert.deepEqual(short.discover.map(b=>b.title),["Die Damen"]);
  assert.deepEqual(mergeSearch("Die Dä",providers).discover.map(b=>b.title),["Die Dämmerung"]);
  assert.equal(mergeSearch("Don't",providers).discover[0].title,dont.title);
});

test("filter explicit suggestions before returning provider data and keep romance and saved books", () => {
  const item = {title:"Die dauergeile Stiefmutter",language:"de",authors:["A"],formats:[{type:"abook"}]};
  const safe = {...item,title:"Die Stiefmutter",genres:["Romance"]};
  const items = [item,{...safe,isErotic:true},{...safe,seriesInfo:{name:"Erotische Geschichten"}},
    {...safe,genres:[{name:"Erotik"}]},safe];
  assert.deepEqual(candidates("storytel",{items}).map(b=>b.title),[safe.title]);
  assert.equal(candidates("google",{items:[{volumeInfo:{title:"Hidden",categories:["Fiction / Erotica"]}}]}).length,0);
  assert.equal(candidates("audible",{products:[{title:"Hidden",subtitle:"Erotic Stories"}]}).length,0);
  assert.equal(candidates("bookbeat",{_embedded:{books:[{title:item.title,audiobookisbn:"123"}]}}).length,0);
  const explicit = {...item,authors:"A"};
  const hit = mergeSearch("Die", {storytel:results(explicit)},[{...explicit,id:"saved"}]);
  assert.equal(hit.library.length,1);
  assert.equal(hit.discover.length,0);
  assert.equal(mergeSearch("Die", {},[{...explicit,id:"hidden",series_only:1}]).discover.length,0);
});
