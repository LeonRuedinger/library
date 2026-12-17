// Read-only Google Books coverage audit. No database or catalogue credentials needed.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { googleGenre } from "../../static/js/google-genres.mjs";

const source = process.argv[2] || fileURLToPath(new URL("advent-books-2026.csv", import.meta.url));
const books = JSON.parse(execFileSync("python3", ["-c", `
import csv,json,sys
with open(sys.argv[1], encoding="utf-8-sig", newline="") as f:
 print(json.dumps([{k:r[k] for k in ("title","author","lang")} for r in csv.DictReader(f)]))
`, source]));
const limit = Number(process.argv[3] ?? 20);
if (!Number.isInteger(limit) || limit < 1) throw Error("Expected a positive sample size");
const n = Math.min(limit, books.length);
const counts = {};
const norm = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
async function lookup({title, author, lang}) {
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.search = new URLSearchParams({
    q: `intitle:"${title.replaceAll('"', " ")}" inauthor:"${author.replaceAll('"', " ")}"`,
    fields: "totalItems,items(volumeInfo(title,authors,language,mainCategory,categories))",
    ...(lang && { langRestrict: lang })
  });
  const response = await fetch(url, { signal: AbortSignal.timeout(10000),
    headers: process.env.GOOGLE_BOOKS_API_KEY ? {"X-Goog-Api-Key":process.env.GOOGLE_BOOKS_API_KEY} : {} });
  if (!response.ok) throw Error("HTTP " + response.status);
  const data = await response.json();
  if (data.totalItems !== 0 && !Array.isArray(data.items)) throw Error("Unexpected Google Books response");
  const matches = (data.items || []).map(item => item.volumeInfo).filter(info =>
    norm(info?.title) === norm(title) && info?.authors?.some(a => norm(a) === norm(author)) &&
    (!lang || info.language === lang));
  if (!matches.length) return {status:"no_exact_match"};
  return googleGenre({categories:matches.flatMap(info => googleGenre(info).labels)});
}
for (let i=0; i<n; i++) {
  const book = books[Math.floor((i + 0.5) * books.length / n)];
  try {
    const result = await lookup(book);
    counts[result.status] = (counts[result.status] || 0) + 1;
    console.log(JSON.stringify({...book,...result}));
  } catch (error) {
    console.error("Audit stopped", error.cause?.code || error.message);
    process.exitCode = 1;
    break;
  }
  if (i+1<n) await delay(500);
}
console.error(JSON.stringify({snapshot: books.length, requested:n, counts}));
