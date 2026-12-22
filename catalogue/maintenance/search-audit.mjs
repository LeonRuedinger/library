// Node 22+. Public discovery searches only. No library, D1 or detail requests.
import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

const silver = /silver (?:and )?poison|elixier der lugen/;
const bakery = /gingerbread bakery/;
const cases = [
  ["partial", "Silver & Poi", silver, /anne luck/],
  ["series", "Silver & Poison", silver, /anne luck/],
  ["full", "Silver & Poison – Das Elixier der Lügen", /elixier der lugen/, /anne luck/],
  ["typo", "Das Elixier der Lüge", /elixier der lugen/, /anne luck/],
  ["author", "Anne Lück", /anne luck/],
  ["partial", "Die Damme", /die dammerung/, /marc raabe/],
  ["full", "Die Dämmerung", /die dammerung/, /marc raabe/],
  ["series", "Throne of Glass", /throne of glass/, /sarah j maas/],
  ["partial", "The Gingerbr", bakery, /laurie gilmore/],
  ["full", "The Gingerbread Bakery", bakery, /laurie gilmore/],
  ["typo", "Gingerbred Bakery", bakery, /laurie gilmore/],
  ["author", "Laurie Gilmore", /laurie gilmore/],
];

const sources = {
  google: ["https://www.googleapis.com/books/v1/volumes", q => ({
    q, maxResults: 10, country: "DE", printType: "books",
    fields: "totalItems,items(volumeInfo(title,subtitle,authors,language,industryIdentifiers))",
  })],
  audible: ["https://api.audible.de/1.0/catalog/products", keywords => ({
    keywords, num_results: 10, products_sort_by: "Relevance", response_groups: "contributors,media,product_attrs,product_desc,product_extended_attrs,series",
  })],
  bookbeat: ["https://search-api.bookbeat.com/api/appsearch/books", query => ({
    query, market: 49, v: 20, limit: 10, offset: 0, includeErotic: false,
  })],
  storytel: ["https://api.storytel.net/search/client/web", query => ({
    query, store: "STHP-DE", searchFor: "books", includeFormats: "abook,ebook",
  })],
};

function names(value) {
  return [value].flat().map(x => typeof x === "string" ? x : x?.name || x?.displayname || x?.displayName)
    .filter(Boolean).join(", ");
}

export function candidates(provider, data) {
  const items = provider === "audible" ? data.products : provider === "bookbeat" ? data._embedded?.books
    : provider === "google" && data.totalItems === 0 ? [] : data.items;
  if (!Array.isArray(items)) throw Error("Unexpected response");
  return items.filter(item => {
    if (provider === "bookbeat") return item.audiobookisbn;
    if (provider === "storytel") return item.formats?.some(f => f.type === "abook");
    return true;
  }).slice(0, 10).map(item => {
    const b = item.volumeInfo ?? item;
    const authors = names(b.authors) || names(b._embedded?.authors) || names(b.author) ||
      names(b._embedded?.contributors?.filter(c => /^authors?$/i.test(c.role ?? c.type)));
    const series = [b.series].flat().map(s => s?.title || s?.name).filter(Boolean).join(", ");
    return { title: [b.title, b.subtitle].filter(Boolean).join(" – "), authors, language: b.language, series };
  });
}

// A lexical proxy for discovery relevance, never an edition or availability check.
function normalized(value) {
  return value.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

export function rank(items, kind, expected, author) {
  const index = items.findIndex(b => {
    const value = kind === "author" ? b.authors : kind === "series" ? b.title + " " + b.series : b.title;
    return expected.test(normalized(value)) && (!author || author.test(normalized(b.authors)));
  });
  return index < 0 ? null : index + 1;
}

export async function probe(provider, [kind, query, expected, author], key) {
  const [base, params] = sources[provider];
  const term = ["bookbeat", "storytel"].includes(provider)
    ? query.replace(/[^\p{L}\p{N}]+/gu, " ").trim() : query;
  const url = new URL(base);
  url.search = new URLSearchParams(params(term));
  const headers = { Accept: "application/json", "User-Agent": "library-audiobook-lookup/1.0" };
  if (provider === "google" && key) headers["X-Goog-Api-Key"] = key;
  const row = { provider, kind, query };
  const start = performance.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(6000), redirect: "error" });
    row.status = res.status;
    if (!res.ok) {
      row.error = "HTTP " + res.status;
      await res.body?.cancel();
    } else {
      const items = candidates(provider, await res.json());
      if (items.length && items.every(item => !item.title.trim())) row.error = "Missing titles";
      Object.assign(row, { count: items.length, rank: rank(items, kind, expected, author), top: items.slice(0, 3) });
    }
  } catch (e) {
    row.error = e.message === "Unexpected response" ? e.message : e.cause?.code || e.name;
  }
  row.ms = Math.round(performance.now() - start);
  return row;
}

export function summarize(rows) {
  const ok = rows.filter(r => !r.error);
  const latency = ok.map(r => r.ms).sort((a,b) => a-b);
  const percentile = p => latency[Math.ceil(p * latency.length) - 1] ?? null;
  return { attempted: rows.length, successful: ok.length, top3: ok.filter(r => r.rank && r.rank <= 3).length,
    top10: ok.filter(r => r.rank).length, medianMs: percentile(.5), p90Ms: percentile(.9),
    errors: rows.filter(r => r.error).map(r => r.error) };
}

async function audit() {
  const only = process.argv[2];
  if (only && !Object.hasOwn(sources, only)) throw Error("Choose google, audible, bookbeat or storytel");
  const file = resolve(only ? `search-audit-${only}.jsonl` : "search-audit.jsonl");
  const key = process.env.GOOGLE_BOOKS_API_KEY;
  writeFileSync(file, "");
  console.log("Writing", file, "· Google Books key", key ? "supplied" : "absent");
  const results = Object.fromEntries((only ? [only] : Object.keys(sources)).map(name => [name, []]));
  const stopped = new Set();
  for (const test of cases) {
    const active = Object.keys(results).filter(name => !stopped.has(name));
    if (!active.length) break;
    console.log("Searching", test[1]);
    await Promise.all(active.map(async name => {
      const row = await probe(name, test, key);
      const rows = results[name];
      rows.push(row);
      appendFileSync(file, JSON.stringify(row) + "\n");
      console.log(" ", name, row.ms + "ms", row.error || "rank " + (row.rank ?? "–"));
      if ([401,403,429].includes(row.status) || (row.error && rows.at(-2)?.error)) {
        stopped.add(name);
        console.log("  Pausing", name, "for the rest of this run.");
      }
    }));
    if (test !== cases.at(-1)) await pause(500);
  }
  const summary = Object.fromEntries(Object.entries(results).map(([name, rows]) => [name, summarize(rows)]));
  appendFileSync(file, JSON.stringify({ summary }) + "\n");
  console.table(summary);
  console.log("Saved", file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await audit();
