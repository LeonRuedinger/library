import { audibleVolume } from "../static/js/audiobook-title.mjs";
import { mergeSearch } from "../static/js/discovery-results.mjs";
import { coverFrom, providerDescription, providerLink } from "./availability.mjs";
import { genreData } from "./genres.mjs";
import { validISBN, pageCount } from "../static/js/isbn-pages.mjs";

export const sources = {
  google: ["https://www.googleapis.com/books/v1/volumes", q => ({
    q, maxResults: 10, country: "DE", printType: "books",
    fields: "totalItems,items(volumeInfo(title,subtitle,authors,language,industryIdentifiers,imageLinks,pageCount,publisher,publishedDate,description))",
  })],
  audible: ["https://api.audible.de/1.0/catalog/products", keywords => ({
    keywords, num_results: 10, products_sort_by: "Relevance", response_groups: "contributors,media,product_attrs,product_desc,product_extended_attrs,series,product_images,rating,product_plans",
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

function audioFields(provider, book) {
  const format = provider === "storytel" ? book.formats.find(f => f.type === "abook") : null;
  const fields = {
    cover: coverFrom(provider, format, book),
    description: providerDescription(format, book),
    availability: "unknown",
  };
  if (provider === "storytel") {
    const plans = (format.availabilityInfo || []).filter(p => p.isReleased !== false);
    if (plans.some(p => p.type === "subscription")) fields.availability = "included";
    else if (plans.some(p => p.type === "purchase")) fields.availability = "purchase";
    const { hours = 0, minutes = 0, seconds = 0 } = book.duration || {};
    fields.durationMinutes = Number(hours) * 60 + Number(minutes) + Number(seconds) / 60;
    fields.rating = Number(book.averageRating);
  } else if (provider === "bookbeat") {
    if (Object.hasOwn(book, "audiobooksinglesale")) {
      fields.availability = book.audiobooksinglesale === null ? "included" : "purchase";
    }
    fields.durationMinutes = Number(book.audiobooklength) / 60;
    fields.rating = Number(book.grade);
  } else {
    fields.availability = book.is_ayce || JSON.stringify(book.plans || "").toLowerCase().includes("rodizio")
      ? "included" : "credit";
    fields.rating = Number(book.rating?.overall_distribution?.average_rating);
    fields.durationMinutes = Number(book.runtime_length_min);
  }
  for (const field of ["durationMinutes", "rating"]) {
    if (!Number.isFinite(fields[field]) || fields[field] <= 0) delete fields[field];
  }
  const url = provider === "audible" && book.asin ? "https://www.audible.de/pd/" + encodeURIComponent(book.asin)
    : book.shareUrl || book.shareurl;
  fields.url = providerLink(provider, { status:"found", url });
  const labels = provider === "audible" ? book.category_ladders?.flatMap(group => group.ladder || []) : book.genres;
  return { ...fields, ...genreData(labels) };
}

function printFields(book) {
  const isbn = book.industryIdentifiers?.find(id => id.type === "ISBN_13")?.identifier;
  const fields = { publisher:book.publisher, publishedDate:book.publishedDate, description:providerDescription(book) };
  if (validISBN(isbn)) {
    fields.isbn = isbn;
    fields.pages = pageCount(book);
  }
  const url = book.imageLinks?.thumbnail || book.imageLinks?.smallThumbnail;
  if (url && URL.canParse(url)) {
    const image = new URL(url);
    if (["http:", "https:"].includes(image.protocol) && image.hostname === "books.google.com" &&
        image.pathname === "/books/content" && !image.port && !image.username && !image.password) {
      image.protocol = "https:";
      fields.cover = image.href;
    }
  }
  return fields;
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
    const membership = [b.series ?? b.seriesInfo].flat().find(s => s?.title || s?.name);
    const series = membership?.title || membership?.name || "";
    const title = provider === "audible" && series
      ? audibleVolume(b.title, b.subtitle, membership)
      : [b.title, b.subtitle].filter(Boolean).join(" – ");
    const entry = { title, authors, language: b.language, series };
    Object.assign(entry, provider === "google" ? printFields(b) : audioFields(provider, b));
    const sequence = b.seriesInfo?.orderInSeries ?? b.series?.partnumber ?? membership?.sequence;
    if (sequence != null) entry.sequence = String(sequence);
    return entry;
  });
}

export function discoveryRequest(provider, query, key) {
  const [base, params] = sources[provider];
  const digits = query.replace(/[\s-]/g, "");
  const term = provider === "google" && validISBN(digits) ? "isbn:" + digits
    : ["bookbeat", "storytel"].includes(provider)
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
    // workerd rejects "error" without fetch_redirect_error. Manual keeps credentials
    // on the original host and the !response.ok check rejects redirects.
    const options = { headers, redirect: "manual", signal: AbortSignal.timeout(3000) };
    let response = await fetch(url, options);
    if (provider === "audible" && [400, 422].includes(response.status)) {
      // Some markets reject optional image, rating and plan response groups.
      await response.body?.cancel();
      url.searchParams.set("response_groups", "contributors,media,product_attrs,product_desc,product_extended_attrs,series");
      response = await fetch(url, options);
    }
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
  const defaultSource = validISBN(query.replace(/[\s-]/g, "")) ? "google" : "storytel";
  const providers = [...new Set((url.searchParams.get("providers") ?? defaultSource).split(","))];
  if (query.length > 200 || (query.match(/[\p{L}\p{N}]/gu) || []).length < 3) {
    return json({ error: "Enter at least three letters or digits and at most 200 characters." }, 400);
  }
  if (providers.some(name => !Object.hasOwn(sources, name))) {
    return json({ error: "Unknown search provider." }, 400);
  }
  const [groups, library] = await Promise.all([
    Promise.all(providers.map(async name => [name, await lookup(name, query, env.GOOGLE_BOOKS_API_KEY)])),
    shelfIndex(env.CATALOGUE_DB),
  ]);
  if (!library) return json({ error: "Catalogue unavailable." }, 503);
  const responses = Object.fromEntries(groups);
  const results = mergeSearch(query, responses, library);
  // Only return local records needed to reconcile this stage in the browser.
  const ids = new Set([...results.library, ...results.discover].map(row => row.bookId));
  return json({ query, providers: responses, results, matches: library.filter(row => ids.has(row.id)) });
}

// No metadata refresh, writes, or cached user data. Series-only books can be activated.
async function shelfIndex(db) {
  try {
    const { results } = await db.prepare(`
      SELECT id, title, author, lang, isbn, pages, genre, cover_ref, archived, reading, series_only,
        (SELECT json_extract(lookup_state_json, '$.series')
           FROM book_availability WHERE book_id = books.id AND url IS NOT NULL
           AND CASE WHEN json_valid(lookup_state_json) THEN json_extract(lookup_state_json, '$.series.title') END IS NOT NULL
           ORDER BY CASE provider WHEN 'bookbeat' THEN 0 WHEN 'storytel' THEN 1 ELSE 2 END LIMIT 1) AS series_json
      FROM books ORDER BY series_only, id`).all();
    return results.map(({ series_json, ...book }) => {
      const series = series_json ? JSON.parse(series_json) : null;
      return { ...book, series: series?.title, sequence: series?.sequence };
    });
  } catch {
    return null;
  }
}
