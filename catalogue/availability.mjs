import { genreData, chooseGenre, storytelGenres } from "./genres.mjs";
import { audiobookTitle, recording, audibleVolume } from "../static/js/audiobook-title.mjs";

const MATCH_THRESHOLD = 0.80;

const AUDIBLE_API = "https://api.audible.de/1.0/catalog/products";

const API_GROUPS = [
  "contributors",
  "media",
  "product_attrs",
  "product_desc",
  "product_extended_attrs",
  "product_plan_details",
  "product_plans",
  "product_plans",
  "rating",
  "rating",
  "series"
];

async function audibleApiProducts(title, signal, keywords = false, author = "") {
  let lastError;

  for (const groups of [
    [...API_GROUPS, "product_images"],
    API_GROUPS,
    API_GROUPS.slice(0, 5),
    API_GROUPS.slice(0, 3)
  ]) {
    const params = new URLSearchParams({
      [keywords ? "keywords" : "title"]: title,
      ...(author && { author }),
      num_results: author ? "40" : "10",
      products_sort_by: "Relevance",
      response_groups: groups.join(",")
    });

    try {
      const response = await fetch(
        `${AUDIBLE_API}?${params}`,
        {
          headers: {
            "User-Agent": "library-audiobook-lookup/1.0",
            "Accept": "application/json"
          },
          signal
        }
      );

      if (!response.ok) {
        if ([400, 422].includes(response.status)) {
          lastError = new Error(
            `Audible rejected response groups: HTTP ${response.status}`
          );
          continue;
        }

        throw new Error(`Audible API returned HTTP ${response.status}`);
      }

      const data = await response.json();

      if (!Array.isArray(data.products)) {
        throw new Error("Unexpected Audible API response.");
      }

      return data.products;

    } catch (error) {
      if (error.name === "TimeoutError") {
        throw new Error("Audible API request timed out.");
      }

      if (error.message?.includes("rejected response groups")) {
        lastError = error;
        continue;
      }

      throw error;
    }
  }

  throw lastError || new Error("Audible API request failed.");
}

async function audibleApiProductData(asin, signal) {
  const params = new URLSearchParams({
    response_groups: [...API_GROUPS, "category_ladders"].join(",")
  });

  const response = await fetch(
    `${AUDIBLE_API}/${encodeURIComponent(asin)}?${params}`,
    {
      headers: {
        "User-Agent": "Audible/3.0",
        "Accept": "application/json"
      },
      signal
    }
  );

  if (!response.ok) {
    throw new Error(`Audible product lookup returned HTTP ${response.status}`);
  }

  const data = await response.json();
  return data.product;
}

async function audibleApiProductDetails(asin, signal, verified) {
  const product = verified ?? await audibleApiProductData(asin, signal);
  const seriesList = Array.isArray(product?.series)
    ? product.series
    : [product?.series];

  const series = seriesList.find(item => item?.title);

  return {
    series: series ? {
      title: series.title,
      sequence: series.sequence ?? null,
      asin: series.asin || null,
    } : null,
    genreLabels: genreData((Array.isArray(product?.category_ladders) ? product.category_ladders : [])
      .flatMap(group => group?.ladder ?? [])).genreLabels,
    description: providerDescription(product),
  };
}

async function audibleSeriesMembers(bookAsin, signal) {
  const params = new URLSearchParams({
    similarity_type: "InTheSameSeries", num_results: "50",
    response_groups: "product_attrs,contributors,product_plans",
  });
  const headers = { Accept: "application/json", "User-Agent": "library-audiobook-lookup/1.0" };
  const list = await fetch(`${AUDIBLE_API}/${encodeURIComponent(bookAsin)}/sims?${params}`, { headers, signal });
  if (!list.ok) throw new Error(`Audible same-series lookup returned HTTP ${list.status}`);
  const { similar_products: similar } = await list.json();
  if (!Array.isArray(similar)) throw new Error("Unexpected Audible same-series response.");
  const byAsin = new Map(similar.filter(item => /^[A-Z0-9]{10}$/i.test(item?.asin ?? "") && item.asin !== bookAsin)
    .map(item => [item.asin, item]));
  if (!byAsin.size) return [];

  const asins = [...byAsin.keys()];
  const productQuery = new URLSearchParams({
    asins: asins.join(","), response_groups: [...API_GROUPS, "product_images"].join(","),
  });
  let products = [];
  try {
    const batch = await fetch(`${AUDIBLE_API}?${productQuery}`, { headers, signal });
    if (batch.ok) {
      const data = await batch.json();
      if (Array.isArray(data.products)) products = data.products.filter(item => byAsin.has(item?.asin));
    }
  } catch (error) {
    console.warn("Audible series batch lookup failed", error.message);
  }

  // The similarity listing can omit titles and part numbers. Keep the fallback bounded.
  const incomplete = asins.filter(asin => !products.some(item => item.asin === asin && item.title && (Array.isArray(item.series) ? item.series.length : item.series)));
  const details = await Promise.allSettled(incomplete.slice(0, 5).map(asin => audibleApiProductData(asin, signal)));
  const metadata = new Map(products.map(item => [item.asin, item]));
  for (const detail of details) {
    if (detail.status === "fulfilled" && byAsin.has(detail.value?.asin)) {
      metadata.set(detail.value.asin, { ...metadata.get(detail.value.asin), ...detail.value });
    }
  }
  return asins.map(asin => ({ ...byAsin.get(asin), ...metadata.get(asin) }));
}

// Empty HAL pages may omit _embedded. Missing data without an explicit
// zero count is still a failed lookup, never evidence of unavailability.
export function bookbeatBooks(data) {
  if (Array.isArray(data?._embedded?.books)) return data._embedded.books;
  if (data?.page?.totalElements === 0 || data?.totalElements === 0) return [];
  throw new Error("Unexpected BookBeat response structure");
}

async function bookbeatApiBooks(title, signal) {
  const params = new URLSearchParams({
    includeErotic: "false",
    limit: "50",
    market: "49",
    offset: "0",
    query: title
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
    v: "20"
  });

  const response = await fetch(
    `https://search-api.bookbeat.com/api/appsearch/books?${params}`,
    {
      headers: {
        "User-Agent": "library-audiobook-lookup/1.0",
        "Accept": "application/json"
      },
      signal
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `BookBeat HTTP ${response.status}: ${text.slice(0, 500)}`
    );
  }

  let data;

  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `BookBeat returned invalid JSON: ${text.slice(0, 500)}`
    );
  }

  return bookbeatBooks(data);
}

async function storytelApiBooks(title, signal) {
  const params = new URLSearchParams({
    query: title
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
    store: "STHP-DE",
    searchFor: "books",
    includeFormats: "abook,ebook"
  });

  const response = await fetch(
    `https://api.storytel.net/search/client/web?${params}`,
    {
      headers: {
        "User-Agent": "library-audiobook-lookup/1.0",
        "Accept": "application/json"
      },
      signal
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `Storytel HTTP ${response.status}: ${text.slice(0, 500)}`
    );
  }

  let data;

  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `Storytel returned invalid JSON: ${text.slice(0, 500)}`
    );
  }

  if (!Array.isArray(data.items) && data.totalItems === 0) return [];
  if (!Array.isArray(data.items)) {
    throw new Error("Unexpected Storytel response structure.");
  }

  return data.items;
}

function audiobookNorm(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function editSimilarity(a, b) {
  if (!a || !b) return 0;

  const previous = Array.from(
    { length: b.length + 1 },
    (_, i) => i
  );

  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;

    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];

      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1)
      );

      diagonal = above;
    }
  }

  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

function titleSimilarity(expected, candidate) {
  const e = audiobookNorm(expected);
  if (!e || !candidate) return 0;

  const variants = [
    candidate,
    candidate.split(/[:\u2013\u2014(\[]| - /)[0]
  ];

  let best = 0;

  for (const variant of variants) {
    const n = audiobookNorm(variant);
    if (!n) continue;

    let similarity = editSimilarity(e, n);

    if (n === e) {
      similarity = 1;
    } else {
      const expectedWords = e.split(" ");
      const candidateWords = new Set(n.split(" "));

      if (expectedWords.every(word => candidateWords.has(word))) {
        similarity = Math.max(similarity, 0.92);
      }
    }

    best = Math.max(best, similarity);
  }

  return best;
}

function authorMatch(author, text) {
  const parts = String(author || "")
    .split(/[;,&]|\s+und\s+|\s+and\s+/i)
    .map(part => part.trim())
    .filter(Boolean);

  if (!parts.length) return 0.5;

  const hay = audiobookNorm(String(text || "").slice(0, 4000));
  const words = hay.split(" ");

  for (const part of parts) {
    const normalized = audiobookNorm(part);
    const surname = normalized.split(" ").pop();

    if (surname.length < 3) continue;

    if (
      hay.includes(surname) ||
      words.some(word =>
        Math.abs(word.length - surname.length) <= 2 &&
        editSimilarity(surname, word) >= 0.85
      )
    ) {
      return 1;
    }
  }

  return 0;
}

const AUDIOBOOK_LANGUAGES = {
  german: "de",
  deutsch: "de",
  english: "en",
  englisch: "en",
  french: "fr",
  französisch: "fr",
  italian: "it",
  italianisch: "it",
  spanish: "es",
  dutch: "nl",
  portuguese: "pt",
  russian: "ru",
  japanese: "ja",
  de: "de",
  en: "en",
  fr: "fr",
  it: "it",
  es: "es",
  nl: "nl",
  pt: "pt",
  ru: "ru",
  ja: "ja"
};

const AUDIOBOOK_JUNK = [
  "zusammenfassung", "summary", "analyse", "analysis",
  "lekturehilfe", "interpretation", "study guide",
  "leseprobe", "hoerspiel", "dramatized", "workbook",
  "zusammengefasst", "in 15 minuten", "buchzusammenfassung"
];

function audiobookScore(expectedTitle, expectedAuthor, expectedLanguage,
                        candidateTitle, candidateLanguage, candidateText, creditedAuthorScore) {
  const titleScore = titleSimilarity(expectedTitle,
    audiobookTitle(candidateTitle, candidateText, candidateLanguage));
  const authorScore = creditedAuthorScore ?? authorMatch(
    expectedAuthor,
    candidateTitle + "\n" + candidateText
  );

  const languageScore =
    expectedLanguage && candidateLanguage
      ? (expectedLanguage === candidateLanguage ? 1 : 0)
      : 0.5;

  let score =
    0.60 * titleScore +
    0.25 * authorScore +
    0.15 * languageScore;

  const candidateNorm = audiobookNorm(candidateTitle);
  const expectedNorm = audiobookNorm(expectedTitle);

  if (
    AUDIOBOOK_JUNK.some(term => candidateNorm.includes(audiobookNorm(term))) &&
    !AUDIOBOOK_JUNK.some(term => expectedNorm.includes(audiobookNorm(term)))
  ) {
    score -= 0.40;
  }

  if (
    expectedLanguage &&
    candidateLanguage &&
    expectedLanguage !== candidateLanguage
  ) {
    score = Math.min(score, 0.59);
  }

  return Math.max(score, 0);
}

function normalizeMatch(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("de")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function authorNames(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap(author => {
    const name = typeof author === "string" ? author
      : author?.displayname || author?.displayName || author?.name || "";
    return name.split(/[;,&]|\s+und\s+|\s+and\s+/i).map(part => part.trim()).filter(Boolean);
  });
}

function isExactAuthor(author, candidates) {
  const normalizeAuthor = name => normalizeMatch(name)
    .replace(/\b(?:[a-z] ){1,}[a-z]\b/g, initials => initials.replaceAll(" ", ""));
  const expected = [...new Set(authorNames(author).map(normalizeAuthor).filter(Boolean))].sort();
  const actual = [...new Set(authorNames(candidates).map(normalizeAuthor).filter(Boolean))].sort();
  return expected.length > 0 && expected.length === actual.length &&
    expected.every((name, index) => name === actual[index]);
}

function closeName(a, b) {
  return a === b || (Math.min(a.length, b.length) >= 5 && editSimilarity(a, b) >= 0.8);
}

function matchesCreditedAuthors(author, credits) {
  function similarName(left, right) {
    const expected = audiobookNorm(left).split(" ");
    const actual = audiobookNorm(right).split(" ");
    const surname = expected.pop();
    const creditedSurname = actual.pop();
    if (!surname || !creditedSurname || !closeName(surname, creditedSurname)) return false;
    if (!expected.length || !actual.length) return surname === creditedSurname && !expected.length;
    const compactInitials = (given, other) => given.length === 1 && given[0].length === other.length &&
      given[0] === other.map(word => word[0]).join("");
    return compactInitials(expected, actual) || compactInitials(actual, expected) ||
      (expected.length === actual.length && expected.every((name, index) => {
        const credited = actual[index];
        return closeName(name, credited) ||
          ((name.length === 1 || credited.length === 1) && name[0] === credited[0]);
      }));
  }
  const expected = authorNames(author);
  const credited = authorNames(credits);
  return expected.length > 0 && expected.every(name => credited.some(credit => similarName(name, credit)));
}

function rankMatches(a, b) {
  return Number(b.exactTitle && b.exactAuthor) - Number(a.exactTitle && a.exactAuthor) ||
    Number(b.exactTitle) - Number(a.exactTitle) || b.score - a.score;
}

export const PROVIDER_HOSTS = {
  audible: "audible.de",
  bookbeat: "bookbeat.com",
  storytel: "storytel.com",
};

export function providerLink(provider, result) {
  if (result.status !== "found" || !result.url) return null;
  try {
    const url = new URL(result.url);
    const host = PROVIDER_HOSTS[provider];
    if (url.protocol === "https:" && !url.username && !url.password &&
        (url.hostname === host || url.hostname.endsWith("." + host))) {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
}

const COVER_HOSTS = {
  audible: ["media-amazon.com", "ssl-images-amazon.com", "audible.com", "audible.de"],
  bookbeat: ["bookbeat.com", "bookbeat.se", "prod-bb-images.akamaized.net"],
  storytel: ["storytel.com", "storytel.net"],
};

export function providerCoverUrl(value, providers = Object.keys(COVER_HOSTS)) {
  if (typeof value !== "string") return null;
  const address = value.replace(/^http:\/\//i, "https://");
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const hosts = providers.flatMap(provider => COVER_HOSTS[provider]);
  return hosts.some(host => url.hostname === host || url.hostname.endsWith("." + host))
    ? url.href : null;
}

export function providerDescription(...records) {
  for (const record of records) {
    if (!record) continue;
    for (const value of [record.publisher_summary, record.merchandising_summary,
      record.description, record.descriptionPlain, record.summary, record.synopsis,
      record.bookDescription, record.longDescription, record.presentation,
      record._embedded?.description]) {
      const text = typeof value === "string" ? value : value?.value || value?.text || value?.long;
      if (typeof text === "string" && text.trim()) return text.trim().slice(0, 1600);
    }
  }
  return null;
}

export function coverFrom(provider, ...records) {
  for (const record of records) {
    if (!record) continue;
    const values = [
      record.coverUrl, record.coverurl, record.coverImageUrl, record.coverimageurl,
      record.imageUrl, record.imageurl, record.image_url, record.cover, record.image,
      record.coverImage, record.coverimage, record.coverArt, record.coverart,
      record._links?.cover?.href, record._links?.image?.href,
      ...Object.values(record.product_images ?? {}).reverse(),
      ...Object.values(record.images ?? {}),
    ];
    for (const item of values) {
      const url = providerCoverUrl(typeof item === "string" ? item
        : item?.url || item?.href || item?.src, [provider]);
      if (url) return url;
    }
  }
  return null;
}

function audibleApiScored(products, title, author, expectedLanguage, seriesAsin) {
  const results = [];

  const normalizedTitle = normalizeMatch(title);

  for (const product of products) {
    if (
      !product.asin ||
      ["podcast", "episode", "ebook", "e-book", "kindle"].includes(
        String(product.content_type || "").toLowerCase()
      )
    ) {
      continue;
    }

    const names = key =>
      (product[key] || [])
        .filter(item => item && typeof item === "object")
        .map(item => item.name || "")
        .filter(Boolean)
        .join(", ");

    const series = Array.isArray(product.series)
      ? product.series.find(item => seriesAsin && item?.asin === seriesAsin) ?? product.series.find(item => item?.title)
      : product.series;
    const volume = audibleVolume(product.title, product.subtitle, series);
    const candidateTitle = normalizeMatch(product.title) === normalizedTitle &&
      normalizeMatch(series?.title) !== normalizedTitle ? product.title : volume;
    const candidateLanguage =
      AUDIOBOOK_LANGUAGES[String(product.language || "").toLowerCase()] || null;

    const candidateText = [
      names("authors"),
      names("narrators"),
      product.publisher_name || ""
    ].join(" ");

    const plans = JSON.stringify(product.plans || "").toLowerCase();
    const included = Boolean(product.is_ayce) || plans.includes("rodizio");

    let note = included ? "Plus catalog (Premium Plus)" : "";

    if (String(product.format_type || "").toLowerCase() === "abridged") {
      note += note ? " · abridged" : "abridged";
    }

    const authors = (product.authors ?? []).filter(item => !/\s[—–-]\s+(?:translator|übersetzer(?:in)?)$/iu.test(item?.name ?? ""));
    results.push({
      asin: product.asin,
      title: candidateTitle,
      lang: product.language,
      exactTitle: normalizeMatch(candidateTitle) === normalizedTitle,
      exactAuthor: isExactAuthor(author, authors),
      cover: coverFrom("audible", product),
      description: providerDescription(product),
      url: `https://www.audible.de/pd/${encodeURIComponent(product.asin)}`,
      durationMinutes: Number(product.runtime_length_min) > 0
        ? Number(product.runtime_length_min)
        : null,
      language: candidateLanguage,
      rating: Number(product.rating?.overall_distribution?.average_rating) > 0
        ? Number(product.rating.overall_distribution.average_rating)
        : null,
      ratingCount: Number(product.rating?.overall_distribution?.num_ratings) || 0,
      series: series?.title
        ? {
            title: series.title,
            sequence: series.sequence || null,
            asin: series.asin || null
          }
        : null,
      score: audiobookScore(
        title,
        author,
        expectedLanguage,
        candidateTitle,
        candidateLanguage,
        candidateText
      ),
      status: included ? "included" : "credit",
      note
    });
  }

  return results.sort(rankMatches);
}

export function bookbeatPlan(book) {
  if (book.audiobooksinglesale === null) return "included";
  return Object.hasOwn(book, "audiobooksinglesale") ? "purchase" : "unknown";
}

function bookbeatApiScored(books, title, author, expectedLanguage) {
  const results = [];

  const normalizedTitle = normalizeMatch(title);

  for (const book of books) {
    // Only consider actual audiobook editions.
    if (!book.audiobookisbn) continue;

    const candidateTitle = book.title || "";
    const candidateLanguage =
      AUDIOBOOK_LANGUAGES[String(book.language || "").toLowerCase()] || null;

    const namedAuthors = authorNames(book.authors ?? book._embedded?.authors);
    const creditedAuthors = (book._embedded?.contributors ?? []).filter(person =>
      /^authors?$/i.test(person.role ?? person.type ?? "")
    );
    const authors = namedAuthors.length ? namedAuthors
      : creditedAuthors.length ? creditedAuthors : book.author;
    const candidateText = [
      ...authorNames(authors),
      ...(book._embedded?.contributors || [])
        .map(person => person.displayname || "")
    ].join(" ");

    const score = audiobookScore(
      title,
      author,
      expectedLanguage,
      candidateTitle,
      candidateLanguage,
      candidateText
    );

    const status = bookbeatPlan(book);

    results.push({
      id: book.id,
      title: candidateTitle,
      lang: book.language,
      exactTitle: normalizeMatch(candidateTitle) === normalizedTitle,
      exactAuthor: isExactAuthor(author, authors),
      cover: coverFrom("bookbeat", book),
      description: providerDescription(book),
      url: book.shareurl || book.shareUrl,
      durationMinutes: Number(book.audiobooklength) > 0 ? Number(book.audiobooklength) / 60 : null,
      rating: Number(book.grade) > 0 ? Number(book.grade) : null,
      series: book.series?.name
        ? {
            title: book.series.name,
            sequence: book.series.partnumber ?? null,
            id: seriesId(book.series.id)
          }
        : null,
      score,
      status
    });
  }

  return results.sort(rankMatches);
}

async function bookbeatApiBookDetails(id, signal) {
  const response = await fetch(
    `https://edge.bookbeat.com/api/books/49/${encodeURIComponent(id)}`,
    {
      headers: {
        "User-Agent": "library-audiobook-lookup/1.0",
        "Accept": "application/json"
      },
      signal
    }
  );

  if (!response.ok) {
    throw new Error(`BookBeat details HTTP ${response.status}`);
  }

  const data = await response.json();

  return {
    ...genreData(data.genres ?? data.book?.genres),
    availability: bookbeatPlan(data.book ?? data),
    url: providerLink("bookbeat", {status:"found", url:data.book?.shareurl || data.book?.shareUrl || data.shareurl || data.shareUrl}),
    cover: coverFrom("bookbeat", data),
    description: providerDescription(data, data.book),
    durationMinutes: Number(data.audiobooklength) > 0
      ? Number(data.audiobooklength) / 60
      : null
  };
}

function storytelApiScored(items, title, author, expectedLanguage) {
  const results = [];

  const normalizedTitle = normalizeMatch(title);

  for (const item of items) {
    const candidateTitle = item.title || "";
    const candidateLanguage =
      AUDIOBOOK_LANGUAGES[String(item.language || "").toLowerCase()] || null;

    const formats = (item.formats || [])
      .filter(format => format.type === "abook");

    if (!formats.length) continue;

    const authors = authorNames(item.authors);
    const authorMatches = matchesCreditedAuthors(author, authors);
    const surname = name => audiobookNorm(name).split(" ").at(-1);
    const wrongAuthor = authors.length > 0 && authorNames(author).some(name =>
      !authors.some(credit => closeName(surname(name), surname(credit))));
    const score = audiobookScore(
      title, author, expectedLanguage, candidateTitle, candidateLanguage, authors.join(" "),
      Number(authorMatches)
    );

    for (const format of formats) {
      const released = (format.availabilityInfo || []).filter(info => info.isReleased !== false);
      const status = released.some(info => info.type === "subscription") ? "included"
        : released.some(info => info.type === "purchase") ? "purchase" : "unknown";

      results.push({
        title: candidateTitle,
        lang: item.language,
        exactTitle: normalizeMatch(candidateTitle) === normalizedTitle,
        exactAuthor: isExactAuthor(author, item.authors),
        authorMatches,
        wrongAuthor,
        cover: coverFrom("storytel", format, item),
        description: providerDescription(format, item),
        url: item.shareUrl || item.shareurl,
        durationMinutes: (
          Number(item.duration?.hours || 0) * 60 +
          Number(item.duration?.minutes || 0) +
          Number(item.duration?.seconds || 0) / 60
        ) || null,
        rating: Number(item.averageRating) > 0
          ? Number(item.averageRating)
          : null,
        series: item.seriesInfo?.name
          ? {
              title: item.seriesInfo.name,
              sequence: item.seriesInfo.orderInSeries ?? null,
              id: seriesId(item.seriesInfo.id)
            }
          : null,
        score,
        status
      });
    }
  }

  return results.sort(rankMatches);
}

function audibleTitleAlias(title) {
  const segments = title.split(/[:：]|\.\s+/u);
  if (segments.length < 2) return null;
  const alias = normalizeMatch(segments.at(-1));
  return alias.length >= 8 && alias.includes(" ") ? alias : null;
}

// Print metadata can join a series name and its volume title without punctuation.
async function volumeMatches(provider, records, title, author, language, signal, trace) {
  function report(query, rows, scored, reason) {
    trace?.push({ query, returned: rows.length, scored: scored.length,
      candidates: scored.slice(0, 3).map(m => ({
        title: String(m.title).slice(0, 160), language: m.lang, score: +m.score.toFixed(3),
        exactAuthor: m.exactAuthor, reason: reason(m)
      })) });
  }
  const [search, score] = SERIES_SEARCH[provider];
  const requested = recording(title);
  function sameRecording(candidate) {
    const edition = recording(candidate.title);
    return edition.dramatized === requested.dramatized && edition.label === requested.label;
  }
  const matches = score(records, title, author, language).filter(sameRecording);
  report(title, records, matches, m => m.authorMatches === false ? "author" :
    m.score < MATCH_THRESHOLD ? "score < 0.80" : "passed");
  if (language !== "de" || !author || matches.some(m =>
    m.score >= MATCH_THRESHOLD && m.authorMatches !== false)) return matches;

  const volume = title.match(/^.+\s&\s.+?\s(?:[-–—:]\s*)?((?:Das|Der|Die)\s+\S+\s+.+)$/u)?.[1];
  if (!volume) return matches;
  const full = normalizeMatch(title);
  const suffix = normalizeMatch(volume);
  const series = normalizeMatch(title.slice(0, -volume.length));
  // Some providers repeat the series and number around the volume title.
  // Strip only matching labels, e.g. "Series, Band 1: Title (Series, 1)".
  function numberedVolume(m) {
    const name = normalizeMatch(m.title).replace(/ (?:ungekürzt|vollständige lesung|das hörbuch)$/u, "");
    if (!name.startsWith(series + " ")) return null;
    const match = name.slice(series.length + 1).match(/^(?:band |teil )?(\d+) (.+)$/u);
    if (!match) return null;
    const repeated = " " + series + " " + match[1];
    const part = match[2].endsWith(repeated) ? match[2].slice(0, -repeated.length) : match[2];
    // Allow a final inflection such as Lüge/Lügen only on a long matching subtitle.
    if (part === suffix || (suffix.length >= 12 && (part === suffix + "n" || suffix === part + "n"))) {
      return part;
    }
    return null;
  }
  function rejection(m) {
    if (!m.url) return "missing URL";
    if (!m.exactAuthor) return "author";
    if (AUDIOBOOK_LANGUAGES[String(m.lang).toLowerCase()] !== language) return "language";
    if (m.score < MATCH_THRESHOLD) return "score < 0.80";
    const name = normalizeMatch(m.title).replace(/ (?:ungekürzt|vollständige lesung|das hörbuch)$/u, "");
    if (name === suffix || name === full || numberedVolume(m)) return null;
    return "volume title";
  }
  function editions(items, query) {
    const scored = score(items, volume, author, language).filter(sameRecording);
    for (const m of scored) {
      const part = numberedVolume(m);
      if (part && m.exactAuthor && AUDIOBOOK_LANGUAGES[String(m.lang).toLowerCase()] === language) {
        m.score = Math.max(m.score, audiobookScore(volume, author, language, part, language, "", 1));
      }
    }
    scored.sort(rankMatches);
    report(query, items, scored, m => rejection(m) ?? "passed");
    return scored.filter(m => !rejection(m));
  }
  const existing = editions(records, volume + " (rescore)");
  const found = existing.length ? existing : editions(await search(volume, signal), volume);
  return [...found, ...matches];
}

// A localized edition can keep the original print title while its recording
// uses a translated title. Only trust an unambiguous numbered series match.
async function audibleSeriesVolume(context, title, author, language, signal, trace) {
  const name = context?.series?.replace(/(?:\s*[-–—]\s*|\s+)(?:reihe|serie|series|hörbuchreihe)$/iu, "").trim();
  const number = value => /^\d+(?:[.,]\d+)?$/.test(value) ? Number(String(value).replace(",", ".")) : NaN;
  const volume = number(context?.sequence);
  const requested = recording(title);
  if (!name || !volume || requested.dramatized || requested.segment ||
      normalizeMatch(name) === normalizeMatch(title)) return;
  const products = await audibleApiProducts(name, signal, true, author);
  const key = value => normalizeMatch(value).replace(/ (?:reihe|serie|series|hörbuchreihe)$/u, "");
  const rows = audibleApiScored(products, title, author, language).filter(m =>
    m.exactAuthor && m.language === language && m.series && key(m.series.title) === key(name));
  const eligible = rows.filter(m => {
    const product = products.find(p => p.asin === m.asin);
    const text = [product.title, product.subtitle].filter(Boolean).join(" ");
    const edition = recording(text);
    return number(m.series.sequence) === volume && !edition.dramatized && !edition.segment &&
      !AUDIOBOOK_JUNK.some(term => audiobookNorm(text).includes(audiobookNorm(term))) &&
      !/\b(?:box set|sammelband|anthology|omnibus|full cast|graphicAudio)\b/iu.test(text);
  });
  const conflict = rows.some(m => m.exactTitle && number(m.series.sequence) !== volume);
  const unique = new Set(eligible.map(m => m.asin));
  trace?.push({ query:name, volume, returned:products.length, conflict,
    candidates:rows.slice(0,10).map(m => ({title:m.title, sequence:m.series.sequence, language:m.lang})) });
  if (!conflict && unique.size === 1) return eligible[0];
}

async function lookupAudible(title, author, expectedLanguage, signal, trace, context) {
  try {
    const products = await audibleApiProducts(title, signal);
    const matches = await volumeMatches("audible", products, title, author, expectedLanguage, signal, trace);

    const compatible = match => !context?.sequence || !match.series?.sequence ||
      recording(title).dramatized || Number(context.sequence) === Number(match.series.sequence);
    let best = matches.find(match => compatible(match) && match.score >= MATCH_THRESHOLD);
    const rejected = matches[0];
    const verifiedVolume = m => compatible(m) && m.exactTitle && m.exactAuthor &&
      m.language === expectedLanguage && m.score >= MATCH_THRESHOLD;
    // The browser supplies a hint, never a trusted link. Verify against Audible
    // before putting a discovery hit in the signed availability receipt.
    let verified;
    if (!best && context?.audibleAsin && author && expectedLanguage) {
      const product = await audibleApiProductData(context.audibleAsin, signal).catch(() => null);
      if (product?.asin === context.audibleAsin) {
        best = audibleApiScored([product], title, author, expectedLanguage).find(verifiedVolume);
        if (best) verified = product;
      }
    }
    // Title search misses subtitles. Repeat the keyword search used in discovery
    // and require an exact volume, credited author, language and recording.
    const firstVolume = Number(context?.sequence) === 1;
    if (!best && (context?.series || firstVolume) && author && expectedLanguage) {
      // A series title can fill the first page with sequels and split recordings.
      // Scope the retry by author instead of repeating the same ten candidates.
      const sharedTitle = normalizeMatch(title) === normalizeMatch(context.series);
      const query = !context.series || normalizeMatch(title).startsWith(normalizeMatch(context.series))
        ? title : context.series + " " + title;
      const extra = await audibleApiProducts(query, signal, true, firstVolume || sharedTitle ? author : "");
      const candidates = audibleApiScored(extra, title, author, expectedLanguage);
      best = candidates.find(verifiedVolume);
      trace?.push({ query, returned: extra.length, scored: candidates.length, matched: !!best,
        candidates:candidates.slice(0, 6).map(m => ({ title:m.title, language:m.lang,
          sequence:m.series?.sequence, exactAuthor:m.exactAuthor, exactTitle:m.exactTitle,
          compatible:compatible(m), score:+m.score.toFixed(3) })) });
    }
    let matchedAlias = false;
    const alias = audibleTitleAlias(title);
    if ((!best || best.score < MATCH_THRESHOLD) && alias && expectedLanguage) {
      const alternate = await audibleApiProducts(alias, signal);
      const candidates = audibleApiScored([...products, ...alternate], alias, author, expectedLanguage);
      const edition = candidates.find(candidate => {
        const candidateTitle = normalizeMatch(candidate.title)
          .replace(/ (?:ungekürzt|unabridged|vollständige lesung|das hörbuch)$/u, "");
        return compatible(candidate) && candidate.exactAuthor && candidate.language === expectedLanguage &&
          (candidateTitle === alias || candidateTitle.endsWith(" " + alias));
      });
      if (edition) {
        best = edition;
        matchedAlias = true;
      }
    }

    if (!best && context?.series && author && expectedLanguage) {
      best = await audibleSeriesVolume(context, title, author, expectedLanguage, signal, trace);
    }
    if (!best) {
      return {
        status: "not_found",
        score: rejected?.score ?? null,
        message: rejected ? "No candidate met the match threshold." : "No candidates found."
      };

    } else {
      let genreLabels;
      let series = best.series;
      let description = best.description;

      try {
        const details = await audibleApiProductDetails(best.asin, signal, verified);
        genreLabels = details.genreLabels;
        series = details.series || series;
        description = details.description || description;
      } catch (error) {
        console.warn(
          "Audible series lookup failed:",
          error?.message || String(error)
        );
      }
      return {
        status: "found",
        genreLabels,
        exactMatch: matchedAlias || (best.exactTitle && best.exactAuthor),
        title: best.title,
        language: best.lang,
        url: best.url,
        cover: best.cover,
        description,
        durationMinutes: best.durationMinutes,
        rating: best.rating,
        series,
        ratingCount: best.ratingCount,
        score: matchedAlias ? Math.max(best.score, MATCH_THRESHOLD) : best.score,
        availability: best.status,
        note: best.note
      };
    }
  } catch (error) {
    trace?.push({ error: signal.aborted ? "timeout" :
      String(error?.message).match(/HTTP [0-9]{3}/)?.[0] ?? "request or response error" });
    console.error("Audible availability lookup failed:", error?.message || String(error));
    return {
      status: "unknown",
      reason: signal.aborted ? "timeout" : String(error?.message).match(/HTTP [0-9]{3}/)?.[0],
      message: "Audible could not be checked."
    };
  }
}

async function lookupStorytel(title, author, expectedLanguage, signal, trace) {
  try {
    const items = await storytelApiBooks(title, signal);
    const matches = await volumeMatches("storytel", items, title, author, expectedLanguage, signal, trace);

    const best = matches.find(match => match.authorMatches && match.score >= MATCH_THRESHOLD);
    if (!best) {
      const confirmed = new Set(matches.filter(match => match.authorMatches).map(match => match.url));
      const rejectedUrls = [...new Set(matches.filter(match =>
        match.exactTitle && match.wrongAuthor && match.url && !confirmed.has(match.url)).map(match => match.url))];
      return {
        status: "not_found",
        score: matches[0]?.score ?? null,
        message: "No audiobook matched both title and credited author.",
        rejectedUrls,
      };
    } else {
      return {
        status: "found",
        exactMatch: best.exactTitle && best.exactAuthor,
        title: best.title,
        language: best.lang,
        url: best.url,
        cover: best.cover,
        description: best.description,
        durationMinutes: best.durationMinutes,
        rating: best.rating,
        series: best.series,
        score: best.score,
        availability: best.status
      };
    }
  } catch (error) {
    trace?.push({ error: signal.aborted ? "timeout" :
      String(error?.message).match(/HTTP [0-9]{3}/)?.[0] ?? "request or response error" });
    console.error("Storytel availability lookup failed:", error?.message || String(error));
    return {
      status: "unknown",
      reason: signal.aborted ? "timeout" : String(error?.message).match(/HTTP [0-9]{3}/)?.[0],
      message: "Storytel could not be checked."
    };
  }
}

async function lookupBookbeat(title, author, expectedLanguage, signal, trace) {
  try {
    const books = await bookbeatApiBooks(title, signal);
    const matches = await volumeMatches("bookbeat", books, title, author, expectedLanguage, signal, trace);

    const best = matches.find(match => match.score >= MATCH_THRESHOLD) ?? matches[0];

    if (!best || best.score < MATCH_THRESHOLD) {
      return {
        status: "not_found",
        score: best?.score ?? null,
        message: best ? "No candidate met the match threshold." : "No candidates found."
      };
    } else {
      let genreIds, genreLabels;
      let durationMinutes = best.durationMinutes;
      let cover = best.cover;
      let description = best.description;
      try {
        const details = await bookbeatApiBookDetails(best.id, signal);
        ({genreIds, genreLabels} = details);
        if (best.status === "unknown") best.status = details.availability;
        best.url ||= details.url;
        durationMinutes = details.durationMinutes ?? durationMinutes;
        cover ||= details.cover;
        description = details.description || description;
      } catch (error) {
        console.warn(
          "BookBeat duration lookup failed:",
          error?.message || String(error)
        );
      }
      return {
        status: "found",
        genreIds, genreLabels,
        exactMatch: best.exactTitle && best.exactAuthor,
        title: best.title,
        language: best.lang,
        url: best.url,
        cover,
        description,
        durationMinutes,
        rating: best.rating,
        series: best.series,
        score: best.score,
        availability: best.status
      };
    }
  } catch (error) {
    trace?.push({ error: signal.aborted ? "timeout" :
      String(error?.message).match(/HTTP [0-9]{3}/)?.[0] ?? "request or response error" });
    console.error("BookBeat availability lookup failed:", error?.message || String(error));
    return {
      status: "unknown",
      reason: signal.aborted ? "timeout" : String(error?.message).match(/HTTP [0-9]{3}/)?.[0],
      message: "BookBeat could not be checked."
    };
  }
}

const SERIES_SEARCH = {
  audible: [audibleApiProducts, audibleApiScored],
  storytel: [storytelApiBooks, storytelApiScored],
  bookbeat: [bookbeatApiBooks, bookbeatApiScored],
};

export async function lookupSeriesEdition(provider, book, expectedSeries, signal) {
  const language = AUDIOBOOK_LANGUAGES[book.lang.toLowerCase()];
  if (!language) return null;
  const [search, score] = SERIES_SEARCH[provider];
  const fullTitle = normalizeMatch(book.title);
  const subtitle = audibleTitleAlias(book.title);
  const searchedSeriesId = expectedSeries?.asin ?? expectedSeries?.id;
  for (const query of new Set([book.title, subtitle].filter(Boolean))) {
    const results = await search(query, signal).catch(() => []);
    const candidates = score(results, book.title, book.author, language, expectedSeries?.asin)
      .filter(candidate => {
        const name = normalizeMatch(candidate.title)
          .replace(/ (?:ungekürzt|unabridged|vollständige lesung|das hörbuch)$/u, "");
        return candidate.url && candidate.exactAuthor &&
          AUDIOBOOK_LANGUAGES[String(candidate.lang ?? "").toLowerCase()] === language &&
          (name === fullTitle || name === subtitle);
      });
    if (!candidates.length) continue;
    const inSeries = candidates.filter(candidate => searchedSeriesId &&
      String(candidate.series?.asin ?? candidate.series?.id) === String(searchedSeriesId));
    const matches = inSeries.length ? inSeries : candidates;
    return matches.find(candidate => candidate.status === "included") ??
      matches.find(candidate => ["credit", "purchase"].includes(candidate.status)) ?? matches[0];
  }
  return null;
}

export async function lookupAvailability(title, author, language, seriesMatches = {}, diagnostics = false, context) {
  const expectedLanguage = Object.hasOwn(AUDIOBOOK_LANGUAGES, language)
    ? AUDIOBOOK_LANGUAGES[language] : null;
  const lookupTitle = audiobookTitle(title, author, expectedLanguage);
  const signal = AbortSignal.timeout(22000);
  const traces = diagnostics ? { audible: [], storytel: [], bookbeat: [] } : {};
  const [audible, storytel, bookbeat] = await Promise.all([
    seriesMatches.audible ?? lookupAudible(lookupTitle, author, expectedLanguage, signal, traces.audible, context),
    seriesMatches.storytel ?? lookupStorytel(lookupTitle, author, expectedLanguage, signal, traces.storytel),
    seriesMatches.bookbeat ?? lookupBookbeat(lookupTitle, author, expectedLanguage, signal, traces.bookbeat),
  ]);
  const results = { audible, storytel, bookbeat };
  if (storytel.status === "found" && !storytel.genreLabels && chooseGenre({bookbeat}) === null) {
    storytel.genreLabels = await storytelGenres(storytel.url,signal).catch(() => []);
  }
  for (const [key, trace] of Object.entries(traces)) {
    if (results[key].status !== "found") results[key].trace = trace;
  }
  return results;
}

function seriesId(value) {
  const id = typeof value === "string" || typeof value === "number" ? String(value) : "";
  return /^\d+$/.test(id) ? id : null;
}

export const SERIES_PROVIDER_ORDER = ["bookbeat", "audible", "storytel"];

// Reuse provider search and audiobook filtering, then require an explicit series match.
export async function discoverAudiobookSeries(book, seeds) {
  const signal = AbortSignal.timeout(12000);
  const language = AUDIOBOOK_LANGUAGES[book.lang.toLowerCase()];
  const firstSeries = SERIES_PROVIDER_ORDER.map(provider => seeds[provider]).find(Boolean);
  return Promise.all(SERIES_PROVIDER_ORDER.map(async provider => {
    const [search, score] = SERIES_SEARCH[provider];
    const series = seeds[provider] ?? firstSeries;
    const expected = normalizeMatch(series.title);
    const filter = items => score(items, book.title, book.author, language, provider === "audible" ? seeds.audible?.asin : undefined).filter(candidate => {
      const number = String(candidate.series?.sequence ?? "").trim();
      const candidateLanguage = AUDIOBOOK_LANGUAGES[String(candidate.lang ?? "").toLowerCase()];
      const saved = seeds[provider];
      const savedId = provider === "audible" ? saved?.asin : seriesId(saved?.id);
      const candidateId = provider === "audible" ? candidate.series?.asin : candidate.series?.id;
      const sameSeries = savedId
        ? savedId === candidateId
        : normalizeMatch(candidate.series?.title) === expected;
      return candidate.title && candidate.url && /^\d+(?:[.,]\d+)?$/.test(number)
        && Number.isFinite(Number(number.replace(",", ".")))
        && (candidate.exactAuthor || (savedId && savedId === candidateId))
        && (!language || !candidateLanguage || language === candidateLanguage) && sameSeries;
    });
    const siblings = provider === "audible" && /^[A-Z0-9]{10}$/i.test(seeds.audible?.bookAsin ?? "")
      ? audibleSeriesMembers(seeds.audible.bookAsin, signal).then(filter).catch(error => {
        console.warn("Audible same-series lookup failed", error.message);
        return [];
      }) : Promise.resolve([]);
    const queries = [...new Set([series.title, firstSeries.title, series.title.split(/[:：]/u)[0].trim()])]
      .filter(Boolean);
    const searches = queries.map(title => search(title, signal));
    const responses = await Promise.allSettled(searches);
    const matching = responses.flatMap(response => response.status === "fulfilled" ? filter(response.value) : []);
    if (provider === "bookbeat") {
      const numbers = new Set(matching.map(part => Number(String(part.series.sequence).replace(",", "."))));
      const last = Math.max(...numbers);
      // A sparse series-title result can omit earlier editions; search the author as a second route.
      if ((!numbers.size || (Number.isInteger(last) && last > numbers.size)) && book.author) {
        const byAuthor = await search(book.author, signal).then(filter).catch(() => []);
        matching.push(...byAuthor);
      }
    }
    for (const response of responses) {
      if (response.status === "rejected") console.warn("Series lookup failed", provider, response.reason?.message);
    }
    const roster = await siblings;
    const rosterUrls = new Set(roster.map(part => part.url));
    return { provider, parts: [...roster, ...matching.filter(part => !rosterUrls.has(part.url))] };
  }));
}
