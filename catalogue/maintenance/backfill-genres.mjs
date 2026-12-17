// Offline only. Generate a review list and guarded SQL for a separate D1 import.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chooseGenre } from "../genres.mjs";

const providers = ["bookbeat","audible","storytel"];
const quote = value => "'" + String(value).replaceAll("'","''") + "'";
const norm = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();

export function plan(report, edgeReport) {
  if (Object.keys(report.summary.stopped).length || edgeReport.summary.stopped ||
      report.books.some(b => providers.some(p => b[p]?.status === "not_checked"))) {
    throw Error("Finish both audits first.");
  }
  // Old audit excerpts could end mid-array. Recover IDs only from observed name/ID pairs.
  const dictionary = new Map(), byId = new Map();
  for (const book of edgeReport.books) {
    const observed = [];
    byId.set(book.id,observed);
    for (const [,id,name] of (book.fields?.genres ?? "").matchAll(/"genreid":(\d+),"name":("(?:[^"\\]|\\.)*")/g)) {
      const label = JSON.parse(name);
      observed.push(+id);
      if (!dictionary.has(label)) dictionary.set(label,+id);
      else if (dictionary.get(label) !== +id) dictionary.set(label,null);
    }
  }
  const statements = [], review = [], proposed = [];
  let preserved = 0, unlinked = 0;
  for (const b of report.books) {
    if (!providers.some(p => b[p])) { unlinked++; continue; }
    const ids = [...new Set([...(byId.get(b.bookbeat?.id) ?? []),
      ...(b.bookbeat?.labels ?? []).map(label => dictionary.get(label)).filter(Number.isSafeInteger)])];
    const results = {};
    for (const p of providers) if (b[p]?.labels) {
      results[p] = {status:"found",genreLabels:b[p].labels,genreIds:p==="bookbeat" ? ids : []};
    }
    const choice = chooseGenre(results);
    const item = {title:b.title, author:b.author, shelf:b.shelf};
    const clauses = ["series_only=0", ...["id","title","author","lang"].map(k => k+"="+quote(b[k]))];
    const assignments = [];
    if (!b.genre && !choice) review.push({...item,reason:"Missing or conflicting categories"});
    if (b.genre) preserved++;
    if (ids.length && ids.every(Number.isSafeInteger)) {
      assignments.push("bookbeat_genre_ids=COALESCE(bookbeat_genre_ids,"+quote(JSON.stringify(ids))+")");
    }
    if (!b.genre && choice) {
      const name = b[choice.source].providerTitle;
      const title = norm(b.title);
      const providerTitle = norm(name || "").replace(/\b(?:(?:band|teil) )?\d+ /g,"");
      const mismatch = name && !norm(name).startsWith(title) &&
        !(title.includes(" ") && (" " + providerTitle + " ").includes(" " + title + " "));
      const broad = choice.source === "storytel" && choice.genre === "Romance" &&
        b.storytel.labels.length === 1;
      if (mismatch || broad || (choice.source === "audible" && choice.genre === "Romantasy" &&
          b.storytel?.labels?.includes("Romane"))) {
        review.push({...item,...choice,reason:"Check edition or genre"});
      } else {
        proposed.push({...item,...choice});
        assignments.push("genre="+quote(choice.genre),"genre_source="+quote(choice.source));
        clauses.push("genre IS NULL AND genre_source IS NULL");
      }
    }
    if (!b.genre && !assignments.some(value => value.startsWith("genre="))) {
      assignments.push("genre_source='review'");
      clauses.push("genre IS NULL AND genre_source IS NULL");
    }
    if (!assignments.length) continue;
    for (const p of providers.filter(p => b[p]?.id)) {
      const id = b[p].id;
      if (!/^[a-z0-9]+$/i.test(id)) throw Error("Invalid provider ID");
      const path = "rtrim(substr(url,1,instr(url||'?','?')-1),'/')";
      clauses.push(`EXISTS (SELECT 1 FROM book_availability WHERE book_id=books.id AND provider='${p}' AND (${path} LIKE '%/${id}' OR ${path} LIKE '%-${id}'))`);
    }
    statements.push("UPDATE books SET "+assignments.join(", ")+" WHERE "+clauses.join(" AND ")+";");
  }
  return {statements,proposed,review,preserved,unlinked};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const read = name => JSON.parse(readFileSync(name,"utf8"));
  const {statements,...summary} = plan(read("provider-genres.json"),read("bookbeat-genres.json"));
  writeFileSync("genre-review.json",JSON.stringify(summary,null,2));
  writeFileSync("genre-backfill.sql",statements.join("\n")+"\n");
  console.log({proposed:summary.proposed.length,review:summary.review.length,
    preserved:summary.preserved,unlinked:summary.unlinked});
  console.log("Review genre-review.json before applying genre-backfill.sql. No database changes made.");
}
