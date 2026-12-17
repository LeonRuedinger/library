import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { catalogueClient } from "./client.mjs";
import { classify, chooseGenre, storytelGenres } from "../genres.mjs";
import { plan } from "../maintenance/backfill-genres.mjs";

const schema = readFileSync(new URL("../schema.sql",import.meta.url),"utf8");
const found = (...genreLabels) => ({status:"found",genreLabels});
test("prefer specific BookBeat IDs, skip umbrella labels, separate conflicting fallbacks", () => {
  assert.equal(classify([], [20,22,98]),"Romantasy");
  assert.equal(classify([], [12,13,15]),"Thriller");
  assert.equal(classify([], [73,158]),"Drama");
  assert.equal(classify(["Young Adult","Science Fiction & Fantasy"]),null);
  const audible=found("Thriller"), storytel=found("Krimis");
  assert.equal(chooseGenre({audible,storytel}),null);
  assert.equal(chooseGenre({audible,storytel,bookbeat:found("Fantasy")}).source,"bookbeat");
  assert.equal(chooseGenre({audible,storytel:found("Spannung")}).source,"audible");
  assert.equal(chooseGenre({storytel}).genre,"Krimi");
});

test("Storytel reads only the linked book's structured genre", async t => {
  const mock=t.mock.method(globalThis,"fetch",async()=>new Response(
    '<script type="application/ld+json">[{"@type":"Book","url":"/de/books/book-142","genre":"Fantasy"},{"@type":"Book","url":"/de/books/book-42","genre":"Horror"}]</script>'));
  const signal = AbortSignal.timeout(2000);
  assert.deepEqual(await storytelGenres("https://www.storytel.com/de/books/book-42",signal),["Horror"]);
  assert.deepEqual(await storytelGenres("https://badstorytel.com/de/books/book-42",signal),[]);
  assert.equal(mock.mock.callCount(),1);
});

test("BookBeat IDs and source survive reading edits, manual overrides and explicit clears survive retries", async t => {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(schema);
  db.exec(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state,archived,finished)
    VALUES('sample','key','Test Book','Test Author','','de',1,'checked',1,'2025-01-01')`);
  const {request,json}=catalogueClient(db);
  const path="/catalogue/sample";
  const metadata={title:"Test Book", author:"Test Author", lang:"de", publisher:"", description:""};
  t.mock.method(globalThis,"fetch",async url=>{
    switch(new URL(url).hostname){
      case "search-api.bookbeat.com":return Response.json({_embedded:{books:[{...metadata,id:42,
        language:"de",audiobookisbn:"123",shareurl:"https://www.bookbeat.com/de/book/42"}]}});
      case "edge.bookbeat.com":return Response.json({genres:[{genreid:20},{genreid:22}]});
      case "api.audible.de":return Response.json({products:[]});
      case "api.storytel.net":return Response.json({items:[]});
      default:return new Response(null,{status:404});
    }
  });
  const refresh=async()=>{
    await request(path+"/availability?force=1","POST");
    return (await json(path)).book;
  };
  assert.equal((await refresh()).genre,"Romantasy");
  assert.equal(db.prepare("SELECT bookbeat_genre_ids FROM books").get().bookbeat_genre_ids,"[20,22]");
  const stats={finished:"2025-01-01",buyer:"her",minutes:null,pages:451,genre:"Romantasy",genreChanged:false};
  assert.equal((await json(path,"PATCH",{readingStats:stats})).book.genre_source,"bookbeat");
  await json(path,"PATCH",{readingStats:{...stats,genreChanged:true,genre:"RomCom"}});
  assert.equal((await refresh()).genre,"RomCom");
  await json(path,"PATCH",{metadata:{...metadata,genre:""}});
  const book=await refresh();
  assert.equal(book.genre,null);
  assert.equal(book.genre_source,"manual");
  assert.equal(book.pages,451);
});

test("backfill skips stale links, is repeatable and protects more recent user edits",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    db.exec(schema);
    db.exec(`INSERT INTO books(id,normalized_key,title,author,publisher,lang,sort_order,lookup_state)
      VALUES('one','key','Test','Author','','de',1,'checked');
      INSERT INTO book_availability(book_id,provider,url) VALUES('one','bookbeat','https://www.bookbeat.com/de/book/13');`);
    const report={summary:{stopped:{}},books:[{id:"one",title:"Test",author:"Author",lang:"de",
      bookbeat:{id:"42",labels:["Fantasy"]}}]};
    const edge={summary:{},books:[{id:"42",fields:{genres:'[{"genreid":20,"name":"Fantasy"}]'}}]};
    const sql=plan(report,edge).statements.join("\n");
    const genre=()=>db.prepare("SELECT genre FROM books").get().genre;
    db.exec(sql);
    assert.equal(genre(),null);
    db.exec("UPDATE book_availability SET url='https://www.bookbeat.com/de/book/test-42';");
    db.exec(sql);
    assert.equal(genre(),"Fantasy");
    db.exec("UPDATE books SET genre='Drama',genre_source='manual'");
    db.exec(sql);
    assert.equal(genre(),"Drama");
  } finally {db.close();}
});
