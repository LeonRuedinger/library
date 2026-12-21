import {existsSync,readFileSync,writeFileSync,renameSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {snapshot} from "./page-audit.mjs";
import {validISBN,pageCount} from "../../static/js/isbn-pages.mjs";

const norm = s => String(s ?? "").normalize("NFKD").toLowerCase().replace(/ß/g,"ss").replace(/[^\p{L}\p{N}]/gu,"");
const author = s => norm(s.replace(/^([^,]+),\s*(.+)$/,"$2 $1"));
const lang = s => ({ger:"de",deu:"de",eng:"en",fre:"fr",fra:"fr",spa:"es",ita:"it"})[s] ?? s;
const unique = a => [...new Set(a.filter(Boolean))];
function isbn13(value) {
  const code = String(value).split(/[([]/)[0].replace(/[\s-]/g,"");
  if (validISBN(code)) return code;
  if (!/^\d{9}[\dX]$/.test(code) ||
    [...code].reduce((n,c,i)=>n+(c==="X"?10:Number(c))*(10-i),0)%11) return null;
  const base = "978"+code.slice(0,9);
  return Array.from({length:10},(_,i)=>base+i).find(validISBN);
}
function extent(value) {
  const match = /^(?:[ivxlcdm]+,?\s*)?\[?(\d{1,5})\]?\s*(?:Seiten|S\.|pages|p\.)(?:\s*[,;:+].*)?$/i.exec(value?.trim());
  return match && pageCount({pageCount:Number(match[1])});
}
const digital = /online.ressource|elektronische ressource|hörbuch|audio|tonträger|kindle|e-?book|electronic|digital|epub|pdf|braille|compact disc/i;
function decode(s) {
  return s.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi,(_,v)=>
    v[0]==="#" ? String.fromCodePoint(v[1]==="x"?parseInt(v.slice(2),16):Number(v.slice(1))) :
      ({amp:"&",lt:"<",gt:">",quot:'"',apos:"'"})[v]).trim();
}
// MARC21 XML may use a default namespace or a prefix. Select the inner
// bibliographic record by its leader, never the outer SRU record wrapper.
export function dnbRecords(xml) {
  const source = xml.replace(/<(\/?)[\w.-]+:/g,"<$1");
  const count = source.match(/<numberOfRecords\b[^>]*>\s*(\d+)/)?.[1];
  if (/<diagnostic\b/.test(source) || !count) throw Error("DNB SRU: "+(source.match(/<message[^>]*>([^<]+)/)?.[1] ?? "unexpected XML"));
  const records = [];
  for (const [,leader,body] of source.matchAll(/<leader[^>]*>([^<]*)<\/leader>([\s\S]*?)<\/record>/g)) {
    const fields = {};
    for (const [,tag,data] of body.matchAll(/<datafield\b[^>]*\btag=["'](\d+)["'][^>]*>([\s\S]*?)<\/datafield>/g)) {
      for (const [,code,text] of data.matchAll(/<subfield\b[^>]*\bcode=["'](.)["'][^>]*>([^<]*)<\/subfield>/g))
        (fields[tag+code] ??= []).push(decode(text));
    }
    const f = key => fields[key]?.[0] ?? "";
    const control = tag => body.match(new RegExp('<controlfield[^>]*tag=["\x27]'+tag+'["\x27][^>]*>([^<]*)'))?.[1] ?? "";
    const fixed = control("008");
    const print = leader[6]==="a" && !["o","s","q"].includes(fixed[23]) &&
      (!f("338b") || f("338b")==="nc") && !digital.test([f("245h"),f("300a"),f("337a"),f("338a")].join(" "));
    records.push({id:control("001"),title:[f("245a"),f("245n"),f("245p")].filter(Boolean).join(" "),
      subtitle:f("245b"),authors:fields["100a"] ?? fields["700a"] ?? [],
      language:lang(f("041a") || fixed.slice(35,38)),publisher:f("264b") || f("260b"),
      isbns:unique((fields["020a"]??[]).map(isbn13)),extent:f("300a"),pages:print?extent(f("300a")):null});
  }
  if (Number(count)>0 && !records.length) throw Error("DNB returned records without readable MARC XML");
  return records;
}

export function olRecord(data,authors=[]) {
  const format = data.physical_format ?? "";
  const print = !digital.test(format+" "+(data.pagination??""));
  return {id:data.key,title:data.title,subtitle:data.subtitle,authors,
    language:lang(data.languages?.[0]?.key?.split("/").pop()),publisher:data.publishers?.[0],
    isbns:unique([...(data.isbn_13??[]),...(data.isbn_10??[])].map(isbn13)),
    format, pages:print ? pageCount({pageCount:data.number_of_pages}) ?? extent(data.pagination) : null};
}

export function matches(book,record) {
  if (book.isbn) return record.isbns.includes(book.isbn);
  if (!book.author || !record.authors.some(a=>author(a)===author(book.author)) || record.language!==book.lang) return false;
  const title = norm(book.title);
  return title===norm(record.title+" "+(record.subtitle??"")) ||
    (title===norm(record.title) && !/\b(?:band|teil|vol\.?|volume|book)\s*\d|\b\d+\b/i.test(record.subtitle??""));
}

function result(book,records) {
  const matched = records.filter(r=>matches(book,r));
  const candidates = matched.filter(r=>r.pages).map(r=>({...r,
    publisherMatch:Boolean(book.publisher && norm(book.publisher)===norm(r.publisher))}));
  return {returned:records.length,matched:matched.length,candidates};
}

async function dnb(book,get) {
  const url = new URL("https://services.dnb.de/sru/dnb");
  const clean = s => s.replace(/["\\]/g," ");
  const query = book.isbn ? "num="+book.isbn :
    `tit="${clean(book.title)}" and per="${clean(book.author.split(/\s+/).at(-1))}"`;
  url.search = new URLSearchParams({version:"1.1",operation:"searchRetrieve",query,
    maximumRecords:"30",recordSchema:"MARC21-xml"});
  return result(book,dnbRecords(await get(url)));
}

async function openLibrary(book,get) {
  const base = "https://openlibrary.org";
  if (book.isbn) {
    const data = await get(base+"/isbn/"+book.isbn+".json",true);
    return result(book,data?[olRecord(data)]:[]);
  }
  const language = {de:"ger",en:"eng",fr:"fre",es:"spa",it:"ita"}[book.lang];
  const clean = s => s.replace(/["\\]/g," ");
  const query = new URLSearchParams({
    q:`title:"${clean(book.title)}" author:"${clean(book.author)}"` + (language ? " language:"+language : ""),
    limit:"5",
    fields:"key,title,author_name,editions,editions.key,editions.title,editions.language",
    lang:book.lang});
  const search = await get(base+"/search.json?"+query);
  if (!Array.isArray(search.docs)) throw Error("Unexpected Open Library search response");
  const targets = new Map();
  for (const work of search.docs) {
    const authors = work.author_name??[];
    if (!authors.some(a=>author(a)===author(book.author))) continue;
    if (!work.editions?.docs) throw Error("Open Library omitted editions");
    for (const ed of work.editions.docs) {
      const key = ed.key?.split("/").pop();
      if (/^OL\d+M$/.test(key) && (!ed.language?.length || ed.language.some(l=>lang(l)===book.lang)))
        targets.set(key,authors);
    }
  }
  const records = [];
  for (const [key,authors] of [...targets].slice(0,4)) {
    const data = await get(base+"/books/"+key+".json",true);
    if (data) records.push(olRecord(data,authors));
  }
  return {...result(book,records),works:search.docs.length,availableEditions:targets.size};
}

const sources = {dnb,openLibrary};
const names = [...Object.keys(sources),"google"];
function google(row) {
  if (!row) return undefined;
  const candidates = row.status==="exact_isbn" ? [{pages:row.pages,isbns:[row.isbn]}] :
    (row.editions??[]).map(e=>({pages:e.pages,isbns:unique([isbn13(e.isbn)])}));
  return {candidates};
}

export function compare(row) {
  const values = names.map(name=>row[name]?.candidates??[]);
  const counts = unique(values.flat().map(c=>c.pages));
  if (counts.length>1) return "conflict";
  if (!counts.length) return "unresolved";
  if (row.isbn && values.flat().some(c=>c.isbns.includes(row.isbn))) return "exactISBN";
  for (const isbn of unique(values.flat().flatMap(c=>c.isbns))) {
    if (values.filter(list=>list.some(c=>c.isbns.includes(isbn))).length>=2) return "sameEdition";
  }
  return "review";
}

export function summarize(rows) {
  const stats = {total:rows.length,providers:{},overlap:{},decisions:{},additionalToGoogle:0,
    existingDisagreements:0,highConfidence:0};
  for (const name of names) {
    const checked = rows.filter(r=>r[name]?.candidates);
    const hits = checked.filter(r=>r[name].candidates.length);
    stats.providers[name] = {checked:checked.length,errors:rows.filter(r=>r[name]?.error).length,
      hits:hits.length,percentOfChecked:checked.length?+(100*hits.length/checked.length).toFixed(1):null};
  }
  for (const row of rows) {
    const decision = compare(row);
    stats.decisions[decision]=(stats.decisions[decision]??0)+1;
    const hits = names.filter(n=>row[n]?.candidates?.length);
    const group = hits.join("+") || "none";
    stats.overlap[group]=(stats.overlap[group]??0)+1;
    if (row.google?.candidates?.length===0 && hits.length) stats.additionalToGoogle++;
    if (row.pages && hits.some(n=>row[n].candidates.every(c=>c.pages!==row.pages))) stats.existingDisagreements++;
    if (["exactISBN","sameEdition"].includes(decision) && row.dnb?.candidates && row.openLibrary?.candidates)
      stats.highConfidence++;
  }
  return stats;
}

function reader(provider) {
  let next = 0;
  return async (url,allowMissing=false) => {
    await delay(Math.max(0,next-Date.now()));
    next = Date.now() + (provider === "dnb" ? 2500 : 1100);
    const response = await fetch(url,{headers:{"User-Agent":"LibraryEditionAudit/1.0 (https://github.com/LeonRuedinger/library)"},
      signal:AbortSignal.timeout(15000)});
    if (allowMissing && response.status===404) return null;
    if (!response.ok) throw Error("HTTP "+response.status);
    return provider==="dnb"?response.text():response.json();
  };
}

const key = b=>JSON.stringify([b.id,b.title,b.author,b.lang,b.publisher,b.isbn??null]);
function previous(path) {
  if (!existsSync(path)) return new Map();
  return new Map(JSON.parse(readFileSync(path,"utf8")).rows.map(r=>[key(r),r]));
}

export async function audit(books,output="edition-audit.json",googleFile="page-review.json",get=reader) {
  const prior = previous(output), saved = previous(googleFile);
  const rows = books.map(book=>{
    const old = prior.get(key(book));
    const row = {...book,google:google(saved.get(key(book)))};
    for (const name of Object.keys(sources)) if (old?.[name]?.candidates) row[name]=old[name];
    return row;
  });
  const stopped = {};
  function save() {
    const summary = {all:summarize(rows),missing:summarize(rows.filter(r=>r.pages==null)),stopped};
    writeFileSync(output+".tmp",JSON.stringify({summary,rows},null,2));
    renameSync(output+".tmp",output);
    return summary;
  }
  save();
  await Promise.all(Object.entries(sources).map(async ([name,lookup])=>{
    const request = get(name);
    let errors=0;
    for (const [i,row] of rows.entries()) {
      if (row[name]) continue;
      try {
        row[name]=await lookup(row,request);
        errors=0;
      } catch (e) {
        row[name]={error:e.message};
        if (++errors>=3 || /HTTP (429|403|401)/.test(e.message)) stopped[name]=e.message;
      }
      row.decision=compare(row);
      save();
      console.error(name,(i+1)+"/"+rows.length,row[name].error??row[name].candidates.length+" candidates");
      if (stopped[name]) break;
    }
  }));
  for (const row of rows) row.decision=compare(row);
  return save();
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  console.error("Reading D1. Results are saved to edition-audit.json after each book and provider.");
  const summary=await audit(snapshot());
  console.log(JSON.stringify(summary,null,2));
  if (Object.keys(summary.stopped).length) process.exitCode=1;
}
