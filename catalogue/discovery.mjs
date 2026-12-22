import { validISBN } from "../static/js/isbn-pages.mjs";

export const sources = {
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
    const series = [b.series ?? b.seriesInfo].flat().map(s => s?.title || s?.name).filter(Boolean).join(", ");
    const title = [b.title, b.subtitle].filter(Boolean).join(" – ");
    const entry = { title, authors, language: b.language, series };
    if (provider === "google") {
      const isbn = b.industryIdentifiers?.find(id => id.type === "ISBN_13")?.identifier;
      if (validISBN(isbn)) entry.isbn = isbn;
    }
    const sequence = b.seriesInfo?.orderInSeries ?? b.series?.partnumber ?? b.series?.[0]?.sequence;
    if (sequence != null) entry.sequence = String(sequence);
    return entry;
  });
}

export function discoveryRequest(provider, query, key) {
  const [base, params] = sources[provider];
  const term = ["bookbeat", "storytel"].includes(provider)
    ? query.replace(/[^\p{L}\p{N}]+/gu, " ").trim() : query;
  const url = new URL(base);
  url.search = new URLSearchParams(params(term));
  const headers = { Accept: "application/json", "User-Agent": "library-audiobook-lookup/1.0" };
  if (provider === "google" && key) headers["X-Goog-Api-Key"] = key;
  return { url, headers };
}

// Per-isolate bounds. Only public catalogue candidates are retained.
const cache = new Map();
const cooldown = new Map();

async function lookup(provider, query, key) {
  const { url, headers } = discoveryRequest(provider, query, key);
  const id = url.href;
  const cached = cache.get(id);
  if (cached?.expires > Date.now()) return { status: "ok", items: cached.items };
  const remaining = cooldown.get(provider) - Date.now();
  if (remaining > 0) return { status: "limited", retryAfter: Math.ceil(remaining / 1000), items: [] };
  try {
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(3000) });
    if (response.status === 429) {
      const retry = response.headers.get("Retry-After");
      const seconds = /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry) - Date.now()) / 1000;
      const retryAfter = Math.max(1, Math.ceil(seconds || 60));
      cooldown.set(provider, Date.now() + retryAfter * 1000);
      return { status: "limited", retryAfter, items: [] };
    }
    if (!response.ok) return { status: "unavailable", items: [] };
    const raw = candidates(provider, await response.json());
    const items = raw.filter(item => item.title.trim());
    if (raw.length && !items.length) return { status: "unavailable", items: [] };
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(id, { expires: Date.now() + 300000, items });
    return { status: "ok", items };
  } catch (error) {
    return { status: error.name === "TimeoutError" ? "timeout" : "unavailable", items: [] };
  }
}

// GET /search?q=Silver%20%26%20Poi&providers=storytel,audible
// The client can add providers in stages without repeating previous searches.
export async function searchBooks(url, env, json) {
  const query = (url.searchParams.get("q") || "").trim().replace(/\s+/gu, " ");
  const providers = [...new Set((url.searchParams.get("providers") ?? "storytel").split(","))];
  if (query.length > 200 || (query.match(/[\p{L}\p{N}]/gu) || []).length < 3) {
    return json({ error: "Enter at least three letters or digits and at most 200 characters." }, 400);
  }
  if (providers.some(name => !Object.hasOwn(sources, name))) {
    return json({ error: "Unknown search provider." }, 400);
  }
  const groups = await Promise.all(providers.map(async name =>
    [name, await lookup(name, query, env.GOOGLE_BOOKS_API_KEY)]));
  return json({ query, providers: Object.fromEntries(groups) });
}
