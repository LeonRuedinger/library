import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { readD1, bookbeatId, edge } from "./bookbeat-audit.mjs";
import { googleGenre } from "../../static/js/google-genres.mjs";

const providers = ["bookbeat","audible","storytel"];
export function providerId(provider, raw) {
  if (provider === "bookbeat") return bookbeatId(raw);
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (provider === "audible" && /(^|\.)audible\.de$/i.test(url.hostname)) {
      const asin = url.searchParams.get("asin") || url.pathname.match(/\/(?:pd|dp)\/(?:[^/]+\/)?([a-z0-9]{10})\/?$/i)?.[1];
      if (/^[a-z0-9]{10}$/i.test(asin ?? "")) return asin.toUpperCase();
    }
    if (provider === "storytel" && /(^|\.)storytel\.com$/i.test(url.hostname))
      return url.pathname.match(/\/(?:books?|de\/books?)\/(?:[^/]+-)?(\d+)\/?$/i)?.[1] ?? null;
  } catch {}
  return null;
}

async function get(url, agent = "library-audiobook-lookup/1.0") {
  const res = await fetch(url, {headers:{"User-Agent":agent, Accept:"application/json"},
    signal:AbortSignal.timeout(12000), redirect:"manual"});
  if (!res.ok) throw Error("http_" + res.status);
  return res.json();
}

// Retain category paths and identifiers for analysis, without saving full responses.
export function inspect(record) {
  const labels = new Set(), fields = {};
  function visit(value, path, active) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, path+"[]", active);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        const next = path ? path+"."+key : key;
        const category = /genre|categor|subject|bisac|thema|taxonomy/i.test(key);
        if (category && !active) fields[next] = JSON.stringify(child).slice(0,2000);
        if (category || (active && /^(name|title|label|display_?name|value|text|ladder|items|children|path)$/i.test(key))
            || (!active && /^(formats|metadata|classification|product_attributes)$/i.test(key))) {
          if (!/ids?$|urls?$/i.test(key)) visit(child,next,active || category);
        }
      }
    } else if (active && typeof value === "string" && /\p{L}/u.test(value) &&
      value.length <= 140 && !value.includes("://")) labels.add(value.trim());
  }
  visit(record,"",false);
  return {providerTitle:record.title ?? record.name, keys:Object.keys(record), fields, labels:[...labels],
    status:labels.size ? "labels" : Object.keys(fields).length ? "fields_without_labels" : "no_known_field"};
}

export async function lookup(provider,id,row) {
  if (provider === "bookbeat") return edge(id);
  if (provider === "audible") {
    const data = await get("https://api.audible.de/1.0/catalog/products/"+id+
      "?response_groups=category_ladders,product_attrs","Audible/3.0");
    if (!data?.product) return {status:"unexpected_response"};
    if (data.product.asin && data.product.asin !== id) return {status:"id_mismatch"};
    return inspect(data.product);
  }
  const params = new URLSearchParams({query:row.title.replace(/[^\p{L}\p{N}]+/gu," ").trim(),
    store:"STHP-DE",searchFor:"books",includeFormats:"abook,ebook"});
  const data = await get("https://api.storytel.net/search/client/web?"+params);
  if (!Array.isArray(data?.items)) return {status:"unexpected_response"};
  const match = data.items.find(item => providerId("storytel",item.shareUrl) === id ||
    (!item.shareUrl && String(item.id) === id));
  const result = match ? inspect(match) : {status:"no_id_match", returned:data.items.length};
  if (result.labels?.length) return {...result,source:"search"};
  // Only inspect structured metadata belonging to this book, never recommendations.
  const path = new URL(row.storytel).pathname;
  const page = await fetch("https://www.storytel.com"+path,{redirect:"manual",signal:AbortSignal.timeout(12000)});
  if (!page.ok) return {...result,page:"http_"+page.status};
  const html = await page.text();
  for (const [,body] of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let json;
    try { json = JSON.parse(body); } catch { continue; }
    for (const item of [json?.["@graph"] ?? json].flat()) {
      if (!["Book","Audiobook","AudioBook"].includes(item?.["@type"])) continue;
      if (item.url && providerId("storytel",item.url) !== id) continue;
      const details = inspect(item);
      if (details.labels.length) return {...details,source:"page",searchStatus:result.status};
    }
  }
  return {...result,page:"no_structured_labels"};
}

export function suggestion(labels = []) {
  const has = pattern => labels.some(label => pattern.test(label));
  if (has(/^romantasy$/i)) return "Romantasy";
  if (has(/^(dramen & theaterstücke|plays & playscripts|drama)$/i)) return "Drama";
  if (has(/^(thrillers?|psychothriller)$/i)) return "Thriller";
  if (has(/^(kurzgeschichten|short stories)$/i)) return "Kurzgeschichten";
  if (has(/^(poesie|poetry)$/i)) return "Lyrik";
  if (has(/^true crime$/i)) return "True Crime";
  const specific = labels.filter(label => !/^(crime, thrillers & mystery|fantasy & science fiction|young adult fantasy & sci-fi)$/i.test(label));
  const result = googleGenre({categories:specific});
  if (result.genre || result.status === "ambiguous") return result.genre;
  if (has(/^(klassiker|classics)$/i)) return "Klassiker";
  if (has(/^(zeitgenössische literatur|contemporary novels|samtidsromaner)$/i) && !has(/^historical novels$/i)) return "Gegenwartsliteratur";
  return null;
}

export function report(books, stopped) {
  const linked = books.filter(b => providers.some(p => b[p]));
  const needs = linked.filter(b => !b.genre && !b.bookbeat?.suggestion);
  const summary = {total:books.length, linked:linked.length, stopped, providers:{}};
  for (const p of providers) {
    const rows = linked.filter(b => b[p]);
    const statuses = {};
    for (const b of rows) statuses[b[p].status] = (statuses[b[p].status] || 0)+1;
    summary.providers[p] = {linked:rows.length, labels:rows.filter(b => b[p].labels?.length).length,
      suggestions:rows.filter(b => b[p].suggestion).length, statuses};
  }
  summary.afterSavedAndBookbeat = needs.length;
  summary.audibleOnly = needs.filter(b => b.audible?.suggestion && !b.storytel?.suggestion).length;
  summary.storytelOnly = needs.filter(b => b.storytel?.suggestion && !b.audible?.suggestion).length;
  summary.agree = needs.filter(b => b.audible?.suggestion && b.audible.suggestion === b.storytel?.suggestion).length;
  const conflicts = needs.filter(b => b.audible?.suggestion && b.storytel?.suggestion && b.audible.suggestion !== b.storytel.suggestion);
  const gaps = needs.filter(b => !b.audible?.suggestion && !b.storytel?.suggestion);
  summary.conflicts = conflicts.length;
  summary.noSuggestion = gaps.length;
  return {summary, review:[...conflicts,...gaps].map(b => b.title), books};
}

export async function audit(rows, cache, save, query = lookup, pause = delay) {
  const jobs = new Map(), stopped = {};
  const books = rows.map(row => {
    const {bookbeat,audible,storytel,...book} = row;
    for (const p of providers) {
      if (!row[p]) continue;
      const id = providerId(p,row[p]);
      if (!id) { book[p] = {status:"unrecognized_url"}; continue; }
      const key = p+":"+id;
      if (!jobs.has(key)) jobs.set(key,{p,id,row,result:{id,status:"not_checked"}});
      book[p] = jobs.get(key).result;
    }
    return book;
  });
  const checkpoint = () => save(report(books,{...stopped}));
  checkpoint();
  let checked = 0;
  for (const {p,id,row,result} of jobs.values()) {
    const cached = cache.get(p+":"+id);
    if (!cached && stopped[p]) continue;
    let data = cached;
    if (!data) {
      if (checked++) await pause(500);
      try { data = await query(p,id,row); }
      catch (error) {
        data = {status:/^http_\d+$/.test(error.message) ? error.message : "request_failed",
          error:error.cause?.code ?? error.name};
      }
      const failure = [data.status,data.page].find(s => /^(http_(401|403|429|5\d\d)|request_failed)$/.test(s));
      if (failure) stopped[p] = failure;
    }
    Object.assign(result,data,{id,suggestion:suggestion(data.labels)});
    checkpoint();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = resolve("provider-genres.json");
  const cache = new Map();
  const read = path => existsSync(path) ? JSON.parse(readFileSync(path,"utf8")).books : [];
  for (const b of read("bookbeat-genres.json")) {
    if (b.id && Array.isArray(b.labels)) cache.set("bookbeat:"+b.id,{labels:b.labels,status:b.status,providerTitle:b.providerTitle});
  }
  if (!process.argv.includes("--fresh")) {
    for (const b of read(output)) for (const p of providers) {
      const item = b[p];
      if (item?.labels?.length && !item.page?.startsWith("http_")) cache.set(p+":"+item.id,item);
    }
  }
  console.error("Reading remote D1 with Wrangler (60 second timeout)…");
  let rows;
  try { rows = readD1(true); }
  catch (error) {
    console.error("D1 read failed. Check npx wrangler@4 whoami.",error.code ?? error.message.split("\n")[0]);
    process.exit(1);
  }
  console.error("Saving UTF-8 checkpoints to",output);
  let summary;
  await audit(rows,cache,report => {
    summary = report.summary;
    writeFileSync(output+".tmp",JSON.stringify(report),"utf8");
    renameSync(output+".tmp",output);
    process.stderr.write("\r"+providers.map(p=>{
      const {linked,statuses} = summary.providers[p];
      return p+" "+(linked-(statuses.not_checked||0))+"/"+linked;
    }).join("  "));
  });
  console.error("\n",summary);
  if (Object.keys(summary.stopped).length) process.exitCode = 1;
}
