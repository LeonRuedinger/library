// Run from the repository root with Node 22+ and Wrangler signed in.
import {execSync} from "node:child_process";
import {renameSync,writeFileSync} from "node:fs";
import {fileURLToPath,pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {requestBooks} from "./google-request.mjs";
import {validISBN,editionPages,pageCount} from "../../static/js/isbn-pages.mjs";

const report = "page-review.json";

const norm = text => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"");
const quote = text => "'" + String(text).replaceAll("'","''") + "'";

export function classify(book, items) {
  if (book.isbn) {
    const pages = editionPages(items,book.isbn);
    return pages ? {status:"exact_isbn",pages} : {status:"missing_or_conflicting"};
  }
  const matches = items.map(i => i.volumeInfo).filter(info =>
    norm(info?.title) === norm(book.title) && norm(book.author) &&
    norm(info?.authors?.join(", ")) === norm(book.author) && info.language === book.lang &&
    pageCount(info));
  if (!matches.length) return {status:"no_match"};
  const counts = [...new Set(matches.map(pageCount))];
  const editions = matches.map(info => ({publisher:info.publisher,date:info.publishedDate,
    isbn:info.industryIdentifiers?.find(i=>i.type==="ISBN_13")?.identifier,pages:info.pageCount}));
  return {status:counts.length===1 ? "review" : "conflict",editions,
    pages:counts.length===1 ? counts[0] : null,approved:false};
}

export function statements(rows) {
  return rows.flatMap(({id,title,author,lang,publisher,isbn,status,pages,approved,editions}) => {
    if (!pageCount({pageCount:pages})) return [];
    const exact = status==="exact_isbn" && validISBN(isbn);
    const reviewed = !isbn && approved===true && ["review","conflict"].includes(status) &&
      editions?.some(e => e.pages===pages);
    if (!exact && !reviewed) return [];
    return [`UPDATE books SET pages=${pages} WHERE id=${quote(id)} AND pages IS NULL AND series_only=0 AND title=${quote(title)} AND author=${quote(author)} AND lang=${quote(lang)} AND publisher=${quote(publisher)} AND isbn ${exact ? "= "+quote(isbn) : "IS NULL"};`];
  });
}

export function reviewPage(rows) {
  const options = rows.map(row => {
    const choices = [...new Set(row.editions?.map(e=>e.pages) ?? [row.pages])].flatMap(pages => {
      const [sql] = statements([{...row,pages,approved:true}]);
      if (!sql) return [];
      const details = (row.editions ?? []).filter(e=>e.pages===pages)
        .map(e=>[e.publisher,e.date,e.isbn].filter(Boolean).join(" · ")).filter(Boolean);
      return [{sql,label:[pages+" Seiten",...details].join(" — ")}];
    });
    return {title:row.title,meta:[row.author,row.lang,row.publisher,row.isbn].filter(Boolean).join(" · "),
      status:row.status,choices};
  });
  return `<!doctype html><html lang="de"><meta charset="utf-8"><title>Seitenzahlen prüfen</title>
<style>body{max-width:860px;margin:auto;padding:1rem;color:#17243a;background:#f4f3ef;font:16px/1.5 system-ui}
h1,h2{font-family:Georgia,serif;margin:0}section,header{padding:1rem;background:#fffdf9;border:1px solid #d5dbe5;border-radius:14px;margin:12px 0}
header{position:sticky;top:0}button{padding:.7rem;border:0;border-radius:8px;background:#1d4ed8;color:white;cursor:pointer;margin:4px}
button:disabled{opacity:.5}label{display:block;padding:.4rem;cursor:pointer}small{color:#526076}</style>
<h1>Seitenzahlen prüfen</h1>
<p>Nur eindeutige ISBN-Treffer sind vorausgewählt. Vergleiche bei anderen Treffern die Ausgabe. Der Download ändert noch keine Daten.</p>
<header><button id="agree">Eindeutige Titel-Treffer auswählen</button><button id="download"></button></header>
<main></main><script>
const rows = ${JSON.stringify(options).replaceAll("<","\\u003c")};
const download = document.querySelector("#download");
const selected = () => [...document.querySelectorAll("input:checked")].map(el=>el.value).filter(Boolean);
function update(){
 const n=selected().length;
 download.disabled=!n;
 download.textContent="SQL herunterladen ("+n+")";
}
function append(parent,tag,text){
 const el=document.createElement(tag);el.textContent=text;parent.append(el);return el;
}
rows.forEach(({title,meta,choices,status},i)=>{
 const box=append(document.querySelector("main"),"section","");
 append(box,"h2",title);
 append(box,"small",meta);
 if(!choices.length){append(box,"p","Keine eindeutige Seitenzahl gefunden.");return}
 [{label:"Überspringen",sql:""},...choices].forEach(({label,sql},j)=>{
   const line=append(box,"label",label);
   const input=document.createElement("input");
   input.type="radio";input.name="book"+i;input.value=sql;
   input.checked=status==="exact_isbn"?j===1:j===0;
   if(status==="review" && j===1) input.className="agreed";
   line.prepend(input);
 });
});
document.querySelector("#agree").onclick=()=>{
 document.querySelectorAll(".agreed").forEach(el=>el.checked=true);update();
};
document.onchange=update;
download.onclick=()=>{
 const link=document.createElement("a");
 link.href=URL.createObjectURL(new Blob([selected().join("\\n")+"\\n"],{type:"text/plain"}));
 link.download="page-backfill.sql";link.click();
 setTimeout(()=>URL.revokeObjectURL(link.href),1000);
};
update();
</script></html>`;
}

export function snapshot() {
  // Only fixed SQL enters the shell. Both queries work before migration 0008.
  function query(sql) {
    const raw = execSync(`npx --yes wrangler@4 d1 execute library-catalogue-dev --remote --json --command "${sql}"`,
      {cwd:fileURLToPath(new URL("../",import.meta.url)),timeout:90000,encoding:"utf8",
       maxBuffer:16*1024*1024,stdio:["ignore","pipe","inherit"]});
    const [result] = JSON.parse(raw.trim());
    if (!result?.success || !Array.isArray(result.results)) throw Error("Unexpected Wrangler response");
    return result.results;
  }
  const migrated = query("PRAGMA table_info(books)").some(c=>c.name==="isbn");
  return query(`SELECT id,title,author,lang,publisher,pages,${migrated?"isbn":"NULL AS isbn"},CASE WHEN archived=1 THEN 'read' WHEN reading=1 THEN 'reading' ELSE 'unread' END AS shelf FROM books WHERE series_only=0 ORDER BY id`);
}

async function main() {
  const mode = process.argv[2] ?? "--coverage";
  if (!["--coverage","--lookup"].includes(mode)) throw Error("Use --coverage or --lookup");
  console.error("Reading remote D1…");
  const books = snapshot();
  const summary = {total:books.length,missing:books.filter(b=>b.pages==null).length,shelves:{},counts:{}};
  for (const b of books) {
    const s = summary.shelves[b.shelf] ??= {total:0,withPages:0,withISBN:0};
    s.total++;
    if (b.pages) s.withPages++;
    if (b.isbn) s.withISBN++;
  }
  console.log(JSON.stringify(summary));
  if (mode==="--coverage") return;
  const key = process.env.GOOGLE_BOOKS_API_KEY?.trim();
  const sample = "9780747532699";
  try {
    const res = await fetch("https://library-google-books.thisamail2.workers.dev/lookup?isbn="+sample,
      {headers:{Origin:"https://leonruedinger.github.io"},signal:AbortSignal.timeout(10000)});
    if (!res.ok) throw Error("HTTP "+res.status);
    const {items=[]} = await res.json();
    summary.proxy = {sample,results:items.length,hasPageCount:items.some(i=>pageCount(i.volumeInfo)),
      exactPages:editionPages(items,sample)};
  } catch (e) { summary.proxy = {error:e.message}; }
  console.log("Lookup Worker sample",summary.proxy);
  const rows = [];
  const save = () => {
    writeFileSync(report+".tmp",JSON.stringify({summary,rows},null,2));
    renameSync(report+".tmp",report);
  };
  const missing = books.filter(b=>b.pages==null);
  save();
  for (const book of missing) {
    const url = new URL("https://www.googleapis.com/books/v1/volumes");
    const phrase = value => value.replaceAll('"'," ");
    url.search = new URLSearchParams({q:book.isbn ? "isbn:"+book.isbn :
      `intitle:"${phrase(book.title)}" inauthor:"${phrase(book.author)}"`,
      maxResults:"40",fields:"totalItems,items(volumeInfo(title,authors,language,pageCount,industryIdentifiers,publisher,publishedDate))"});
    try {
      const data = await requestBooks(url,key);
      const result = classify(book,data.items ?? []);
      rows.push({...book,...result});
      summary.counts[result.status] = (summary.counts[result.status] ?? 0)+1;
      save();
      console.error(rows.length+"/"+missing.length,result.status);
    } catch (e) {
      summary.stopped = e.message;
      save();
      process.exitCode = 1;
      break;
    }
    await delay(400);
  }
  writeFileSync("page-review.html",reviewPage(rows));
  console.log(JSON.stringify(summary));
  console.log("Open page-review.html to review and export SQL.");
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
