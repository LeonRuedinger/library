import { searchBooks } from "./discovery.mjs";
import { validISBN, editionPages } from "../static/js/isbn-pages.mjs";
import { favorites } from "./favorites.mjs";
import { chooseGenre } from "./genres.mjs";
import { genres } from "../static/js/genres.mjs";
import { PROVIDER_HOSTS, providerLink, discoverAudiobookSeries, lookupSeriesEdition, lookupAvailability, providerCoverUrl, SERIES_PROVIDER_ORDER } from "./availability.mjs";
import { deleteCatalogueBook, findRosterBook, loadSeriesRoster, optimizerSeriesMemberships, seriesMembership, seriesWorkKey } from "./series-roster.mjs";
import { bookKey } from "./book-key.mjs";
import { REFRESH_WEEK_MS, runScheduledRefresh } from "./scheduled-refresh.mjs";

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function constantTimeEqual(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);

  let diff = x.length ^ y.length;
  const length = Math.max(x.length, y.length);

  for (let i = 0; i < length; i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }

  return diff === 0;
}

async function signPayload(payload, secret) {
  const encoded = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(payload))
  );

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(encoded)
  );

  return encoded + "." + base64UrlEncode(new Uint8Array(signature));
}

async function readSignedPayload(token, secret, purpose) {
  if (typeof token !== "string" || token.length > 32768 || !secret) return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [payloadPart, signaturePart] = parts;

  let payload;

  try {
    const binary = atob(
      signaturePart.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - signaturePart.length % 4) % 4)
    );

    const signature = Uint8Array.from(
      binary,
      c => c.charCodeAt(0)
    );

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      new TextEncoder().encode(payloadPart)
    );

    if (!valid) return null;

    const decoded = atob(
      payloadPart.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - payloadPart.length % 4) % 4)
    );

    const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }

  if (payload?.purpose !== purpose || !Number.isInteger(payload.exp) ||
      payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

async function requireAdmin(request, env) {
  const authorization = request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    return false;
  }

  const token = authorization.slice(7);

  return Boolean(await readSignedPayload(token, env.ADMIN_TOKEN_SECRET, "library-admin"));
}

const BOOK_FIELDS = `
  id, title, author, publisher, lang, description, finished, isbn, pages, minutes, genre, genre_source, buyer,
  cover_ref, archived, reading, series_only, checked_at, lookup_state
`;
const BOOK_INPUT = { title: 250, author: 200, publisher: 200, lang: 20 };
const UPLOADED_COVER = "d1:jpeg";
const MAX_COVER_BYTES = 512 * 1024;
const JPEG_PREFIX = "data:image/jpeg;base64,";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,23}$/;

const PROVIDER_STATUSES = new Set(["buy", "credit", "included", "purchase"]);

function savedCover(provider, url, snapshotValue) {
  const result = snapshot(snapshotValue);
  return url && providerLink(provider, result) === url ? providerCoverUrl(result.cover, [provider]) : null;
}

function detailAvailability({ lookup_state_json, ...provider }) {
  const result = snapshot(lookup_state_json);
  if (!provider.url) {
    if (result.status === "review") return { ...provider, status: "none" };
    if (result.status === "unknown") return { ...provider, lookupFailed: true };
    return provider;
  }
  if (result.status === "manual_link") return { ...provider, manual: true };
  if (!result || providerLink(provider.provider, result) !== provider.url) return provider;
  const positiveNumber = value => Number.isFinite(value) && value > 0 ? value : null;
  const series = result.series;
  return {
    ...provider,
    durationMinutes: positiveNumber(result.durationMinutes),
    rating: positiveNumber(result.rating),
    series: typeof series?.title === "string" && series.title.trim()
      ? { title: series.title.trim(), sequence: ["number", "string"].includes(typeof series.sequence)
          ? series.sequence : null }
      : null,
  };
}

function availabilityStatements(db, bookId, results, attemptedAt, force = false) {
  let incomplete = false;

  const updates = Object.entries(results).map(([provider, result]) => {
    const url = providerLink(provider, result);
    const failed = result.status === "unknown" || (result.status === "found" && !url);
    incomplete ||= failed;
    const status = url && PROVIDER_STATUSES.has(result.availability) ? result.availability
      : ["not_found", "review"].includes(result.status) ? "none" : null;

    // Only an explicit retry can supersede a manual removal. A provider
    // outage supplies no replacement result, so retain any saved link.
    const update = force && !failed ? `
         url = excluded.url, status = excluded.status, note = excluded.note,
         lookup_state_json = excluded.lookup_state_json` : `
         url = COALESCE(excluded.url, book_availability.url),
         status = CASE WHEN excluded.url IS NULL
                            AND (book_availability.url IS NOT NULL OR book_availability.status = 'unavailable')
                  THEN book_availability.status ELSE excluded.status END,
         note = CASE WHEN excluded.url IS NULL
                          AND (book_availability.url IS NOT NULL OR book_availability.status = 'unavailable')
                THEN book_availability.note ELSE excluded.note END,
         lookup_state_json = CASE
           WHEN excluded.url IS NULL AND book_availability.url IS NOT NULL
                AND json_valid(book_availability.lookup_state_json)
                AND json_extract(book_availability.lookup_state_json, '$.status') IN ('found', 'manual_link')
           THEN book_availability.lookup_state_json ELSE excluded.lookup_state_json END
       WHERE CASE WHEN json_extract(CASE WHEN json_valid(book_availability.lookup_state_json)
                                         THEN book_availability.lookup_state_json END, '$.status') = 'manual_removed'
                  THEN excluded.url IS NOT NULL AND
                       substr(excluded.url || '?', 1, instr(excluded.url || '?', '?') - 1) !=
                       json_extract(book_availability.lookup_state_json, '$.removedUrl')
                  ELSE 1 END`;
    return db.prepare(
      `INSERT INTO book_availability (book_id, provider, url, status, note, lookup_state_json)
       SELECT id, ?, ?, ?, ?, ? FROM books WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?)
       ON CONFLICT (book_id, provider) DO UPDATE SET
         ${update}`
    ).bind(provider, url, status, url ? result.note ?? null : null,
      JSON.stringify({ ...result, ts: attemptedAt }), bookId, attemptedAt);
  });

  const rejectedStorytelUrls = results.storytel?.rejectedUrls;
  if (rejectedStorytelUrls?.length) {
    updates.unshift(db.prepare(
      `UPDATE book_availability SET url = NULL
       WHERE book_id = ? AND provider = 'storytel' AND
         substr(url || '?', 1, instr(url || '?', '?') - 1) IN (
           SELECT substr(value || '?', 1, instr(value || '?', '?') - 1) FROM json_each(?)
         )
         AND EXISTS (SELECT 1 FROM books WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?))`
    ).bind(bookId, JSON.stringify(rejectedStorytelUrls), bookId, attemptedAt));
  }

  // A manual selection (including a deliberate blank) wins over later checks.
  const verified = Object.fromEntries(Object.entries(results).filter(([key,item]) => item && providerLink(key,item)));
  const choice = chooseGenre(verified);
  const ids = verified.bookbeat?.genreIds;
  if (choice || ids?.length) {
    // A lower-priority fallback must not displace a saved primary during an outage.
    const eligible = choice?.source === "bookbeat" ? "(genre_source IN ('bookbeat','audible','storytel') OR (genre_source IS NULL AND genre IS NULL))"
      : choice?.source === "audible" ? "(genre_source IN ('audible','storytel') OR (genre_source IS NULL AND genre IS NULL))"
      : "(genre_source = 'storytel' OR (genre_source IS NULL AND genre IS NULL))";
    updates.push(db.prepare(
      `UPDATE books SET bookbeat_genre_ids = COALESCE(?,bookbeat_genre_ids),
       genre = CASE WHEN ${eligible} THEN COALESCE(?,genre) ELSE genre END,
       genre_source = CASE WHEN ${eligible} THEN COALESCE(?,genre_source) ELSE genre_source END
       WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?)
       AND (? IS NULL OR EXISTS (SELECT 1 FROM book_availability WHERE book_id = books.id AND provider = ? AND url = ?))`
    ).bind(ids?.length ? JSON.stringify(ids) : null, choice?.genre ?? null, choice?.source ?? null,
      bookId,attemptedAt,choice?.source ?? null,choice?.source ?? null,
      choice ? providerLink(choice.source,verified[choice.source]) : null));
  }
  updates.push(db.prepare(
    `UPDATE books SET checked_at = ?, lookup_state = ?
     WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?)`
  ).bind(attemptedAt, incomplete ? "pending" : "checked", bookId, attemptedAt));
  return updates;
}

function descriptionText(value) {
  if (typeof value !== "string") return null;
  return value.replace(/<\/(?:p|div)>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;|&quot;|&#39;|&nbsp;/g, entity => ({
      "&amp;": "&", "&quot;": '"', "&#39;": "'", "&nbsp;": " ",
    })[entity]).trim().slice(0, 4000) || null;
}

function metadataName(value) {
  return bookKey(value ?? "", "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function matchesMetadataAuthor(expected, candidate) {
  const a = metadataName(expected).split(" ");
  const b = metadataName(candidate).split(" ");
  if (a.join(" ") === b.join(" ")) return true;
  if (a.length < 2 || b.length < 2 || a.at(-1) !== b.at(-1)) return false;
  const givenA = a.slice(0, -1);
  const givenB = b.slice(0, -1);
  const initials = words => words.map(word => word[0]).join("");
  if (givenA.length === 1 && givenB.length > 1 && givenA[0] === initials(givenB)) return true;
  if (givenB.length === 1 && givenA.length > 1 && givenB[0] === initials(givenA)) return true;
  return initials(givenA) === initials(givenB);
}

async function metadataResponse(url) {
  try {
    const response = await fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(3000) });
    if (response.ok) return await response.json();
  } catch {
    // The book and its listening links remain usable when a metadata source fails.
  }
  return null;
}

function matchedProviderDescription(results) {
  const candidates = Object.values(results ?? {}).filter(result => result.status === "found");
  candidates.sort((a, b) => Number(b.exactMatch) - Number(a.exactMatch) || b.score - a.score);
  for (const result of candidates) {
    const text = descriptionText(result.description);
    if (text) return text;
  }
  return null;
}

function isSingleTypo(expected, candidate) {
  const a = Array.from(expected);
  const b = Array.from(candidate);
  if (a.length < 8 || Math.abs(a.length - b.length) > 1) return false;
  const mismatch = a.findIndex((character, index) => character !== b[index]);
  if (mismatch === -1) return b.length === a.length + 1;
  const left = a.slice(mismatch).join("");
  const right = b.slice(mismatch).join("");
  return (a.length >= b.length && left.slice(1) === right.slice(a.length === b.length ? 1 : 0))
    || (b.length > a.length && left === right.slice(1));
}

async function lookupCanonicalMetadata(db, book) {
  const title = metadataName(book.title);
  const surname = metadataName(book.author).split(" ").at(-1);
  const search = new URL("https://openlibrary.org/search.json");
  search.search = new URLSearchParams({
    title: book.title, author: surname, limit: "10",
    fields: "title,author_name,editions,editions.title,editions.language",
  });
  if (/^[a-z]{2,3}$/i.test(book.lang)) search.searchParams.set("lang", book.lang);
  const data = await metadataResponse(search);
  const works = Array.isArray(data?.docs) ? data.docs : [];
  const closeTitles = new Map();
  const closeAuthors = new Map();
  const foldAuthor = value => metadataName(value).normalize("NFD").replace(/\p{M}/gu, "");
  const expectedAuthor = foldAuthor(book.author);
  for (const work of works) {
    const authors = (Array.isArray(work?.author_name) ? work.author_name : [])
      .filter(value => typeof value === "string" && value.trim() && value.trim().length <= BOOK_INPUT.author);
    const matchedAuthors = authors.filter(value => foldAuthor(value) === expectedAuthor ||
      matchesMetadataAuthor(book.author, value));
    const author = matchedAuthors.length === 1 ? matchedAuthors[0].trim() : book.author;
    const editions = Array.isArray(work?.editions?.docs) ? work.editions.docs : [];
    for (const value of [...editions.map(edition => edition?.title), work?.title]) {
      if (typeof value !== "string" || !value.trim() || value.trim().length > BOOK_INPUT.title) continue;
      const candidate = metadataName(value);
      const correction = { title: value.trim(), author, source: "Open Library" };
      if (candidate === title && matchedAuthors.length) return correction;
      if (candidate === title && authors.length === 1 && isSingleTypo(expectedAuthor, foldAuthor(authors[0]))) {
        closeAuthors.set(foldAuthor(authors[0]), { ...correction, author: authors[0].trim() });
      }
      if (matchedAuthors.length === 1 && foldAuthor(author) === expectedAuthor && isSingleTypo(title, candidate)) {
        closeTitles.set(candidate, correction);
      }
    }
  }
  // Open Library can return only the original work title for a translated edition.
  const google = new URL("https://www.googleapis.com/books/v1/volumes");
  google.search = new URLSearchParams({
    q: `intitle:"${book.title.replaceAll('"', " ")}" inauthor:"${surname}"`,
    maxResults: "10", fields: "items(volumeInfo(title,authors))",
  });
  if (/^[a-z]{2}$/i.test(book.lang)) google.searchParams.set("langRestrict", book.lang.toLowerCase());
  const googleData = await metadataResponse(google);
  const volumes = Array.isArray(googleData?.items) ? googleData.items : [];
  for (const { volumeInfo } of volumes.filter(Boolean)) {
    const value = typeof volumeInfo?.title === "string" ? volumeInfo.title.trim() : "";
    if (!value || value.length > BOOK_INPUT.title || metadataName(value) !== title) continue;
    const authors = Array.isArray(volumeInfo.authors) ? volumeInfo.authors : [];
    const matches = authors.filter(author => typeof author === "string" &&
      author.trim().length <= BOOK_INPUT.author &&
      (foldAuthor(author) === expectedAuthor || matchesMetadataAuthor(book.author, author)));
    if (matches.length === 1) return { title: value, author: matches[0].trim(), source: "Google Books" };
  }
  if (closeAuthors.size === 1) return closeAuthors.values().next().value;
  const { results } = await db.prepare(
    "SELECT provider, url, lookup_state_json FROM book_availability WHERE book_id = ? ORDER BY provider"
  ).bind(book.id).all();
  for (const row of results) {
    const result = snapshot(row.lookup_state_json);
    if (typeof result.title === "string" && result.title.trim().length <= BOOK_INPUT.title &&
        row.url && providerLink(row.provider, result) === row.url && metadataName(result.title) === title) {
      return { title: result.title.trim(), author: book.author, source: row.provider };
    }
  }
  if (closeTitles.size === 1) return closeTitles.values().next().value;
  return null;
}

async function googleDescription(book, title, matchesAuthor) {
  const google = new URL("https://www.googleapis.com/books/v1/volumes");
  const phrase = text => text.replaceAll('"', " ");
  google.search = new URLSearchParams({
    q: `intitle:"${phrase(book.title)}" inauthor:"${phrase(book.author)}"`,
    maxResults: "5", fields: "items(volumeInfo(title,authors,description))",
  });
  const data = await metadataResponse(google);
  const editions = Array.isArray(data?.items) ? data.items : [];
  const edition = editions.map(item => item?.volumeInfo).find(item => item?.description &&
    metadataName(item.title) === title && matchesAuthor(item.authors));
  return descriptionText(edition?.description);
}

async function lookupBibliography(book, needYear, providerResults, isbnDescription) {
  let description = book.description || matchedProviderDescription(providerResults) || descriptionText(isbnDescription);
  if (!book.author || (description && !needYear)) return { description };
  const title = metadataName(book.title);
  const matchesAuthor = authors => Array.isArray(authors) &&
    authors.some(author => matchesMetadataAuthor(book.author, author));
  const search = new URL("https://openlibrary.org/search.json");
  search.search = new URLSearchParams({
    title: book.title, author: book.author, limit: "5",
    fields: "key,title,author_name,first_publish_year,editions,editions.title,editions.language",
  });
  if (/^[a-z]{2,3}$/i.test(book.lang)) search.searchParams.set("lang", book.lang);
  const [openLibrary, google] = await Promise.all([
    metadataResponse(search),
    description ? null : googleDescription(book, title, matchesAuthor),
  ]);
  const works = Array.isArray(openLibrary?.docs) ? openLibrary.docs : [];
  const work = works.find(item => matchesAuthor(item?.author_name) &&
    (metadataName(item.title) === title || (Array.isArray(item.editions?.docs) &&
      item.editions.docs.some(edition => metadataName(edition?.title) === title))));
  const year = work?.first_publish_year;
  const firstPublishedYear = needYear && Number.isInteger(year) && year >= 1 &&
    year <= new Date().getUTCFullYear() ? year : null;

  description ||= google;
  if (!description && /^\/works\/OL[1-9]\d*W$/.test(work?.key ?? "")) {
    const data = await metadataResponse(new URL(work.key + ".json", "https://openlibrary.org"));
    description = descriptionText(data?.description?.value ?? data?.description);
  }
  return { year: firstPublishedYear, description };
}

async function readFirstPublication(db, id) {
  try {
    return await db.prepare("SELECT first_published_year FROM book_publication WHERE book_id = ?")
      .bind(id).first("first_published_year");
  } catch (error) {
    if (/no such table: book_publication/i.test(error.message)) return undefined;
    throw error;
  }
}

async function bibliographyStatements(db, book, results, isbnDescription) {
  const current = await readFirstPublication(db, book.id);
  const { year, description } = await lookupBibliography(book, current === null, results, isbnDescription);
  const statements = [];
  if (year) {
    statements.push(db.prepare(
      `INSERT INTO book_publication (book_id, first_published_year)
       SELECT id, ? FROM books WHERE id = ? ON CONFLICT (book_id) DO NOTHING`
    ).bind(year, book.id));
  }
  if (description && !book.description) {
    statements.push(db.prepare(
      "UPDATE books SET description = ? WHERE id = ? AND NULLIF(TRIM(description), '') IS NULL"
    ).bind(description, book.id));
  }
  return statements;
}

async function refreshAvailability(db, book, isbnDescription, diagnostics, force) {
  const attemptedAt = new Date().toISOString();
  const results = await lookupAvailability(book.title, book.author, book.lang.toLowerCase(), {}, diagnostics);
  const bibliography = await bibliographyStatements(db, book, results, isbnDescription);
  await db.batch([...bibliography, ...availabilityStatements(db, book.id, results, attemptedAt, force)]);
  await saveDiscoveredSeries(db, book, results);
}

async function saveDiscoveredSeries(db, book, results) {
  const availability = Object.entries(results).flatMap(([provider, result]) => {
    const url = providerLink(provider, result);
    return url ? [{ provider, url, series: result.series }] : [];
  });
  if (!availability.some(entry => entry.series?.title)) return;
  try {
    await loadSeriesRoster(db, book, availability,
      knownParts => catalogueSeries(db, book, true, knownParts), { save: true, refresh: false });
  } catch (error) {
    console.warn("Could not initialize series", book.id, error.message);
  }
}

function shelfFields(body, required = false) {
  const { archived, reading } = body ?? {};
  if ([archived, reading].some(value => value !== undefined && typeof value !== "boolean") ||
      (archived && reading) || (required && archived === undefined && reading === undefined)) return null;
  return [Number(archived === true), Number(reading === true)];
}

function today() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
}

function validCompletion(date) {
  if (typeof date !== "string" || !/^[1-9]\d{3}-\d{2}(-\d{2})?$/.test(date) || date > today()) return false;
  const day = date.length === 7 ? date + "-01" : date;
  const parsed = new Date(day);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(day);
}

function validCount(n, max) {
  return Number.isInteger(n) && n > 0 && n <= max;
}

async function activateSeriesBook(db, id, shelf, metadata = {}) {
  return db.prepare(
    `UPDATE books SET series_only = 0, archived = ?, reading = ?,
                      finished = ?, buyer = ?, pages = COALESCE(pages, CASE WHEN isbn IS NULL OR isbn = ? THEN ? END),
                      isbn = COALESCE(isbn, ?), genre = COALESCE(genre, ?),
                      sort_order = (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM books)
     WHERE id = ? AND series_only = 1 RETURNING ${BOOK_FIELDS}`
  ).bind(...shelf, shelf[0] ? today() : null, shelf[0] ? "him" : null,
    metadata.isbn ?? null, metadata.pages ?? null, metadata.isbn ?? null, metadata.genre ?? null, id).first();
}

function snapshot(value) {
  if (!value) return {};
  try {
    return JSON.parse(value) ?? {};
  } catch {
    return {};
  }
}

function recordEdition(discoveries, part, provider, candidate, url) {
  const previous = part.availability.find(entry => entry.provider === provider);
  if (previous?.status === "unavailable" || (previous?.url && previous.url !== url)) return;
  const cover = providerCoverUrl(candidate.cover, [provider]);
  if (cover && !part.cover_urls.includes(cover)) part.cover_urls.push(cover);
  if (previous?.url) return;
  const entry = { provider, url, status: PROVIDER_STATUSES.has(candidate.status) ? candidate.status : null,
    note: candidate.note ?? null };
  if (previous) Object.assign(previous, entry);
  else part.availability.push(entry);
  const results = discoveries.get(part) ?? {};
  results[provider] = {
    status: "found", title: candidate.title, url, cover, availability: entry.status,
    series: candidate.series, description: candidate.description, note: entry.note,
    durationMinutes: candidate.durationMinutes, rating: candidate.rating,
  };
  discoveries.set(part, results);
}

async function checkSeriesEditions(roster, discoveries, seeds, workKey, knownParts, uncheckedOnly, skipCurrentAudible = false) {
  const signal = AbortSignal.timeout(10000);
  const knownByWork = new Map(knownParts.flatMap(part =>
    [part.title, ...Object.values(part.editions ?? {}).map(edition => edition.title)]
      .filter(Boolean).map(title => [workKey(title), part])));
  const checkedAt = new Date().toISOString();
  const resolved = await Promise.all(SERIES_PROVIDER_ORDER.map(async provider => {
    const covered = part => part?.availability.some(entry =>
      entry.provider === provider && (entry.url || entry.status === "unavailable"));
    const missing = roster.map(part => ({ part, checked: uncheckedOnly ? part : knownByWork.get(workKey(part.title)) }))
      .filter(({ part, checked }) => !covered(part) && !covered(checked) &&
        !(part.current && skipCurrentAudible && provider === "audible") &&
        (!uncheckedOnly || !checked?.seriesChecked?.[provider]))
      .sort((a, b) => (a.checked?.seriesChecked?.[provider] ?? "")
        .localeCompare(b.checked?.seriesChecked?.[provider] ?? "") ||
        (a.part.sequence ?? 0) - (b.part.sequence ?? 0))
      .slice(0, 5).map(({ part }) => part);
    const editions = await Promise.all(missing.map(part => lookupSeriesEdition(provider, part, seeds[provider], signal)));
    return { provider, missing, editions };
  }));
  for (const { provider, missing, editions } of resolved) {
    for (const [index, edition] of editions.entries()) {
      const part = missing[index];
      part.seriesChecked = { ...part.seriesChecked, [provider]: checkedAt };
      if (!edition) continue;
      const url = providerLink(provider, { ...edition, status: "found" });
      // One provider edition cannot represent two different volumes.
      if (!url || editions.some((other, i) => i !== index && other?.url === url) ||
          roster.some(part => part.availability.some(entry => entry.provider === provider && entry.url === url))) continue;
      recordEdition(discoveries, part, provider, edition, url);
    }
  }
}

async function continueSeriesDiscovery(book, known) {
  const discoveries = new Map(known.parts.map(part => [part, part.editions]));
  const workKey = title => seriesWorkKey(title, book.author, book.lang);
  await checkSeriesEditions(known.parts, discoveries, {}, workKey, known.parts, true);
  return { ...known, discoveries };
}

async function ownedSeriesBooks(db, book, seeds) {
  const { results } = await db.prepare(
    `SELECT DISTINCT b.id, b.title, b.author, b.lang, b.cover_ref
     FROM books b JOIN book_availability a ON a.book_id = b.id
     WHERE b.id IS NOT ? AND b.series_only = 0
       AND replace(replace(b.author, '.', ''), ' ', '') = replace(replace(?, '.', ''), ' ', '') COLLATE NOCASE
       AND b.lang = ? COLLATE NOCASE AND a.url IS NOT NULL
       AND CASE WHEN json_valid(a.lookup_state_json)
                THEN json_extract(a.lookup_state_json, '$.series.title') END IS NOT NULL
     ORDER BY EXISTS (
       SELECT 1 FROM book_availability other JOIN json_each(?) seed ON seed.key = other.provider
       WHERE other.book_id = b.id AND other.url IS NOT NULL
         AND CASE WHEN json_valid(other.lookup_state_json) THEN
           CAST(COALESCE(json_extract(other.lookup_state_json, '$.series.id'),
                         json_extract(other.lookup_state_json, '$.series.asin')) AS TEXT)
           = CAST(COALESCE(json_extract(seed.value, '$.id'), json_extract(seed.value, '$.asin')) AS TEXT)
         ELSE 0 END
     ) DESC, b.sort_order LIMIT 2`
  ).bind(book.id ?? null, book.author, book.lang, JSON.stringify(seeds)).all();
  return results;
}

async function catalogueSeries(db, book, findSibling = true, knownParts = [], previewRows) {
  const saved = previewRows ?? (await db.prepare(
    "SELECT provider, url, status, lookup_state_json FROM book_availability WHERE book_id = ?"
  ).bind(book.id).all()).results;
  const seeds = {};
  const currentCovers = [];
  const workKey = title => seriesWorkKey(title, book.author, book.lang);
  const currentTitles = new Set([workKey(book.title)]);
  for (const row of saved) {
    const result = snapshot(row.lookup_state_json);
    if (row.url && providerLink(row.provider, result) === row.url && result.series?.title) {
      seeds[row.provider] = { ...result.series };
      if (row.provider === "audible") {
        seeds.audible.bookAsin = new URL(row.url).pathname.match(/\/([A-Z0-9]{10})$/i)?.[1];
      }
      if (result.title) currentTitles.add(workKey(result.title));
      const cover = providerCoverUrl(result.cover, [row.provider]);
      if (cover) currentCovers.push(cover);
    }
  }
  if (!Object.keys(seeds).length) return null;
  const audible = saved.find(row => row.provider === "audible");
  const lookupAudibleSeed = findSibling && !knownParts.length && !audible?.url && audible?.status !== "unavailable";
  const audibleEdition = lookupAudibleSeed
    ? await lookupSeriesEdition("audible", book, null, AbortSignal.timeout(8000)) : null;
  if (audibleEdition?.series) {
    seeds.audible = { ...audibleEdition.series, bookAsin: audibleEdition.asin };
  }
  const preferredProvider = SERIES_PROVIDER_ORDER.find(provider => seeds[provider]);
  if (!preferredProvider) return null;
  const series = seeds[preferredProvider];
  const groups = await discoverAudiobookSeries(book, seeds);
  const position = value => {
    const text = String(value ?? "").trim();
    return /^\d+(?:[.,]\d+)?$/.test(text) ? Number(text.replace(",", ".")) : null;
  };
  const knownCurrent = knownParts.find(part => part.id === book.id ||
    part.keys?.includes(`book:${book.id}`) ||
    part.keys?.includes(`title:${bookKey(book.title, book.author)}`));
  const currentPosition = knownCurrent?.sequence ?? position(series.sequence);
  const parts = new Map();
  const knownByPosition = new Map(knownParts.filter(part => part.sequence != null).map(part => [part.sequence, part]));
  const discoveries = new Map();
  const current = { ...book, sequence: currentPosition, cover_urls: currentCovers,
    availability: saved.map(detailAvailability), current: true };

  if (audibleEdition) recordEdition(discoveries, current, "audible", audibleEdition, audibleEdition.url);
  if (currentPosition !== null) parts.set(currentPosition, current);
  for (const { provider, parts: candidates } of groups) {
    const providerSeries = seeds[provider];
    const providerPosition = position(providerSeries?.sequence);
    // A saved match for this book anchors both providers' numbering.
    const anchored = providerPosition !== null && currentPosition !== null;
    const providerId = providerSeries?.id ?? providerSeries?.asin;
    const offset = anchored && providerId ? currentPosition - providerPosition : 0;
    const aligned = anchored && (providerPosition === currentPosition || Boolean(providerId));
    const sameName = metadataName((providerSeries ?? series).title) === metadataName(series.title);
    if (!aligned && (!sameName || anchored)) continue;
    const knownEnd = Math.max(0, ...parts.keys(), ...knownByPosition.keys());
    for (const candidate of candidates) {
      const url = providerLink(provider, { ...candidate, status: "found" });
      if (!url) continue;
      const candidateId = candidate.series.id ?? candidate.series.asin;
      if (offset && String(candidateId ?? "") !== String(providerId)) continue;
      const sourcePosition = position(candidate.series.sequence);
      if (sourcePosition === null || sourcePosition + offset < 0) continue;
      const candidateTitle = workKey(candidate.title);
      const matching = [...parts.values()].find(part => workKey(part.title) === candidateTitle ||
        Object.values(discoveries.get(part) ?? {}).some(edition => workKey(edition.title) === candidateTitle));
      const sequence = matching?.sequence ?? sourcePosition + offset;
      // A separately numbered provider series can fill a gap inside the known roster.
      if (!matching && offset && sequence > knownEnd) continue;
      const known = offset ? knownByPosition.get(sequence) : null;
      const existing = matching ?? parts.get(sequence) ?? (known && {
        title: known.title, author: known.author, lang: known.lang, sequence, cover_urls: [], availability: [],
      });
      if (currentTitles.has(candidateTitle)) {
        if (current.sequence === null) {
          current.sequence = sequence;
          parts.set(sequence, current);
        }
        recordEdition(discoveries, current, provider, candidate, url);
        continue;
      }
      if ((existing && !matching && (!aligned || offset)) || (!existing && parts.size >= 50)) continue;
      const part = existing ?? {
        title: candidate.title, author: book.author, lang: book.lang, sequence,
        cover_urls: [], availability: [],
      };
      recordEdition(discoveries, part, provider, candidate, url);
      parts.set(sequence, part);
    }
  }
  const related = [...parts.values()].filter(part => !part.current);
  if (related.length) {
    const keysByPart = new Map(related.map(part => [part, [part.title,
      ...Object.values(discoveries.get(part) ?? {}).map(edition => edition.title),
    ].map(title => bookKey(title, part.author))]));
    const keys = [...new Set([...keysByPart.values()].flat())];
    // D1 allows 100 bound parameters per statement.
    const local = new Map();
    for (let offset = 0; offset < keys.length; offset += 100) {
      const chunk = keys.slice(offset, offset + 100);
      const { results } = await db.prepare(
        `SELECT id, normalized_key, cover_ref FROM books WHERE normalized_key IN (${chunk.map(() => "?").join(",")})`
      ).bind(...chunk).all();
      for (const row of results) local.set(row.normalized_key, row);
    }
    for (const [part, partKeys] of keysByPart) {
      const match = partKeys.map(key => local.get(key)).find(Boolean);
      if (match) {
        part.id = match.id;
        part.cover_ref = match.cover_ref;
      }
    }
  }
  if (findSibling) {
    const siblings = await ownedSeriesBooks(db, book, seeds);
    const relatedRosters = await Promise.allSettled(siblings.map(sibling => catalogueSeries(db, sibling, false)));
    for (const response of relatedRosters) {
      if (response.status !== "fulfilled" || !response.value) continue;
      const roster = response.value;
      const anchor = roster.parts.find(part => part.id === book.id ||
        currentTitles.has(workKey(part.title)));
      const sharedSeries = SERIES_PROVIDER_ORDER.some(provider => {
        const own = seeds[provider];
        const sibling = roster.seeds[provider];
        if (!own || !sibling) return false;
        const ownId = own.id ?? own.asin;
        const siblingId = sibling.id ?? sibling.asin;
        return ownId != null && siblingId != null
          ? String(ownId) === String(siblingId)
          : metadataName(own.title) === metadataName(sibling.title);
      });
      if (!anchor && !sharedSeries) continue;
      if (anchor?.sequence != null && current.sequence != null && anchor.sequence !== current.sequence) continue;

      for (const part of roster.parts) {
        if (part.sequence == null) continue;
        const isCurrent = part === anchor || part.id === book.id;
        const target = isCurrent ? current : parts.get(part.sequence);
        if (!target) {
          const relatedPart = { ...part, current: false };
          parts.set(part.sequence, relatedPart);
          const results = roster.discoveries.get(part);
          if (results) discoveries.set(relatedPart, results);
          continue;
        }
        const sameBook = isCurrent || (target.id && target.id === part.id) ||
          workKey(target.title) === workKey(part.title) ||
          target.availability.some(entry => entry.url && part.availability.some(other =>
            other.provider === entry.provider && other.url === entry.url));
        if (!sameBook) continue;
        target.cover_urls = [...new Set([...target.cover_urls, ...part.cover_urls])];
        target.id ??= part.id;
        target.cover_ref ??= part.cover_ref;
        for (const entry of part.availability) {
          if (!entry.url) continue;
          const index = target.availability.findIndex(saved => saved.provider === entry.provider);
          if (index === -1) target.availability.push(entry);
          else if (!target.availability[index].url && target.availability[index].status !== "unavailable") {
            target.availability[index] = entry;
          }
        }
        const editions = Object.fromEntries(Object.entries(roster.discoveries.get(part) ?? {})
          .filter(([provider, edition]) => target.availability.some(entry =>
            entry.provider === provider && entry.url === edition.url)));
        const results = { ...editions, ...discoveries.get(target) };
        if (Object.keys(results).length) discoveries.set(target, results);
        if (isCurrent && current.sequence === null) {
          current.sequence = part.sequence;
          parts.set(part.sequence, current);
        }
      }
    }
  }
  if (findSibling) {
    for (const known of knownParts) {
      if (known.sequence != null && !parts.has(known.sequence)) {
        const { editions, keys, ...part } = known;
        parts.set(known.sequence, { ...part, cover_urls: [...part.cover_urls], availability: [] });
      }
    }
    const roster = [current, ...[...parts.values()].filter(part => part !== current)];
    if (lookupAudibleSeed) current.seriesChecked = { audible: new Date().toISOString() };
    await checkSeriesEditions(roster, discoveries, seeds, workKey, knownParts, false, lookupAudibleSeed);
  }
  const roster = [...parts.values()].sort((a, b) => a.sequence - b.sequence);
  if (!roster.includes(current)) roster.unshift(current);
  return { title: series.title, preferredProvider, parts: roster, discoveries, seeds };
}

// Discover earlier volumes without adding them to the catalogue.
async function missingVolumePreview(db, preview) {
  const book = { ...preview.metadata, id: null };
  const rows = Object.entries(preview.results).map(([provider, result]) => ({
    provider,
    url: providerLink(provider, result),
    status: result.availability,
    lookup_state_json: JSON.stringify(result),
  }));
  const direct = await loadSeriesRoster(db, book, rows.map(detailAvailability),
    () => catalogueSeries(db, book, false, [], rows), { save: false });
  const current = direct?.parts.find(part => part.current);
  const numberOfEarlierVolumes = current?.sequence == null ? 0 : Math.ceil(current.sequence) - 1;
  const priorVolumes = new Set(direct?.parts.filter(part =>
    Number.isInteger(part.sequence) && part.sequence >= 1 && part.sequence < current?.sequence
  ).map(part => part.sequence));

  let roster = direct;
  let sequence = current?.sequence;
  if (sequence == null || priorVolumes.size < numberOfEarlierVolumes) {
    // A provider can omit series metadata from the scanned edition or return a partial roster.
    // Search from an owned volume as well, and require the scanned work in the resulting roster.
    const workKeys = new Set([book.title, ...Object.values(preview.results)
      .filter(result => result.status === "found").map(result => result.title).filter(Boolean)]
      .map(title => seriesWorkKey(title, book.author, book.lang)));
    const matchingVolumes = candidate => candidate.parts.filter(part => Number.isFinite(part.sequence) &&
      ([part.title, ...Object.values(candidate.discoveries.get(part) ?? {}).map(edition => edition.title)]
        .filter(Boolean).some(title => workKeys.has(seriesWorkKey(title, part.author, part.lang))) ||
        part.availability.some(entry => entry.url && rows.some(row =>
          row.provider === entry.provider && row.url === entry.url))));
    const siblings = await ownedSeriesBooks(db, book, direct?.seeds ?? {});
    const alternatives = await Promise.allSettled(siblings.map(async sibling => {
      const known = await loadSeriesRoster(db, sibling, [], async () => null,
        { save: false, discoverMissing: false });
      if (known && matchingVolumes(known).length === 1) return known;
      return catalogueSeries(db, sibling, false);
    }));
    for (const result of alternatives) {
      if (result.status !== "fulfilled" || !result.value) continue;
      const candidate = result.value;
      const matches = matchingVolumes(candidate);
      if (matches.length !== 1 || (sequence != null && matches[0].sequence !== sequence)) continue;
      const hadSequence = sequence != null;
      sequence = matches[0].sequence;
      if (!hadSequence) {
        roster = candidate;
        continue;
      }
      const positions = new Set(roster.parts.map(part => part.sequence));
      const additional = candidate.parts.filter(part => !positions.has(part.sequence));
      roster = {
        parts: [...roster.parts, ...additional],
        discoveries: new Map([...roster.discoveries, ...additional.map(part =>
          [part, candidate.discoveries.get(part)])]),
      };
    }
  }
  if (!(sequence > 0) || !roster) return null;
  const earlier = roster.parts.filter(part =>
    Number.isFinite(part.sequence) && part.sequence >= 0 && part.sequence < sequence)
    .sort((a, b) => a.sequence - b.sequence);
  if (!earlier.length) return null;

  const candidates = earlier.map(part => ({
    id: part.id ?? null,
    key: bookKey(part.title, part.author),
    availability: part.availability,
  }));
  const saved = await db.prepare(
    `WITH candidates AS (SELECT key AS position, value AS part FROM json_each(?))
     SELECT c.position, b.id, b.title, b.author, b.cover_ref
     FROM candidates c
     LEFT JOIN books b ON b.id = (
       SELECT match.id FROM books match
       WHERE match.id = c.part ->> '$.id' OR match.normalized_key = c.part ->> '$.key' OR EXISTS (
         SELECT 1 FROM book_availability a JOIN json_each(c.part, '$.availability') edition
           ON a.provider = edition.value ->> '$.provider' AND a.url = edition.value ->> '$.url'
         WHERE a.book_id = match.id
       )
       ORDER BY match.series_only, match.id LIMIT 1
     )
     WHERE b.id IS NULL OR b.series_only = 1
     ORDER BY c.position LIMIT 1`
  ).bind(JSON.stringify(candidates)).first();
  if (!saved) return null;
  const part = earlier[saved.position];

  const editions = roster.discoveries.get(part) ?? {};
  const knownAvailability = Object.fromEntries(SERIES_PROVIDER_ORDER.flatMap(provider => {
    const entry = part.availability.find(item => item.provider === provider);
    const edition = editions[provider];
    if (entry?.url) return [[provider, {
      ...(edition?.url === entry.url ? edition : {}),
      status: "found", url: entry.url, availability: entry.status,
    }]];
    return entry?.status === "unavailable" ? [[provider, { status: "not_found" }]] : [];
  }));
  const title = saved.title ?? part.title;
  const author = saved.author ?? part.author;
  const lang = part.lang.toLowerCase();
  const availability = await lookupAvailability(title, author, lang, knownAvailability);
  return {
    id: saved.id ?? part.id ?? null,
    title, author, lang, sequence: part.sequence,
    coverRef: saved.cover_ref ?? part.cover_ref ?? null,
    cover: [...part.cover_urls, ...SERIES_PROVIDER_ORDER.map(provider => availability[provider]?.cover)]
      .map(cover => providerCoverUrl(cover)).find(Boolean) ?? "",
    availability,
  };
}

async function refreshScheduledBook(db, book, now) {
  const attemptedAt = new Date(now).toISOString();
  const results = await lookupAvailability(book.title, book.author, book.lang.toLowerCase());
  const { results: saved } = await db.prepare(
    "SELECT provider, url, lookup_state_json FROM book_availability WHERE book_id = ?"
  ).bind(book.id).all();
  const previous = snapshot(book.outcomes_json);
  const outcomes = {};
  const statements = availabilityStatements(db, book.id, results, attemptedAt);
  for (const [provider, result] of Object.entries(results)) {
    const status = result.status === "found" && !providerLink(provider, result) ? "unknown" : result.status;
    const stored = saved.find(row => row.provider === provider);
    const outcome = { status };
    outcomes[provider] = outcome;
    if (!stored?.url || status === "found") continue;

    const last = previous[provider];
    const checked = snapshot(stored.lookup_state_json);
    const confirmedSinceMiss = checked.status === "found" && Date.parse(checked.ts) > last?.lastMissAt;
    if (last?.url === stored.url && !confirmedSinceMiss) {
      outcome.misses = last.misses;
      outcome.lastMissAt = last.lastMissAt;
      outcome.url = stored.url;
    }
    if (status !== "not_found") continue;

    if (!outcome.lastMissAt || now - outcome.lastMissAt >= REFRESH_WEEK_MS) {
      outcome.misses = (outcome.misses ?? 0) + 1;
      outcome.lastMissAt = now;
    }
    outcome.url = stored.url;
    if (outcome.misses < 3) continue;

    outcome.status = "unavailable";
    delete outcome.url;
    statements.push(db.prepare(
      `UPDATE book_availability SET url = NULL, status = 'unavailable',
         note = 'Not found in three weekly checks', lookup_state_json = ?
       WHERE book_id = ? AND provider = ? AND url = ?
         AND EXISTS (SELECT 1 FROM books WHERE id = ? AND checked_at = ?)`
    ).bind(JSON.stringify({ status: "unavailable", ts: attemptedAt, misses: outcome.misses }),
      book.id, provider, stored.url, book.id, attemptedAt));
  }
  await db.batch(statements);
  return outcomes;
}

function scheduleAvailability(ctx, db, book, isbnDescription, diagnostics = false, force = false) {
  ctx.waitUntil(refreshAvailability(db, book, isbnDescription, diagnostics, force).catch(error => {
    console.error("Could not save catalogue availability", book.id, error.message);
  }));
}

function coverData(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !value.startsWith(JPEG_PREFIX) ||
      value.length > JPEG_PREFIX.length + Math.ceil(MAX_COVER_BYTES / 3) * 4) {
    throw new Error("Cover must be a JPEG of at most 512 KiB.");
  }
  const encoded = value.slice(JPEG_PREFIX.length);
  try {
    const bytes = atob(encoded);
    if (bytes.length <= MAX_COVER_BYTES && bytes.startsWith("\xFF\xD8\xFF") &&
        bytes.endsWith("\xFF\xD9")) return encoded;
  } catch {
    // Reject malformed base64.
  }
  throw new Error("Invalid JPEG cover.");
}

function allowedCover(source) {
  if (source.username || source.password) return false;
  return (source.origin === "https://books.google.com" && source.pathname === "/books/content") ||
    (source.origin === "https://covers.openlibrary.org" && /^\/b\/id\/[1-9]\d*-M\.jpg$/.test(source.pathname)) ||
    Boolean(providerCoverUrl(source.href));
}

async function coverSearchResults(url) {
  const response = await fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function searchCover(url, json) {
  const title = url.searchParams.get("title")?.trim() ?? "";
  const author = url.searchParams.get("author")?.trim() ?? "";
  if (!title || title.length > 250 || author.length > 200) {
    return json({ error: "Enter a valid book title to search for a cover." }, 400);
  }

  const expectedTitle = bookKey(title, "");
  const matchesTitle = value => typeof value === "string" && bookKey(value, "") === expectedTitle;
  const google = new URL("https://www.googleapis.com/books/v1/volumes");
  const phrase = value => value.replaceAll('"', " ");
  const query = `intitle:"${phrase(title)}"` + (author ? ` inauthor:"${phrase(author)}"` : "");
  google.search = new URLSearchParams({
    q: query, maxResults: "10", fields: "items(volumeInfo(title,imageLinks))",
  });

  const options = new Map();
  const result = () => {
    const covers = [...options.values()];
    return json({ ...covers[0], covers });
  };
  let googleFailed = false;
  try {
    const data = await coverSearchResults(google);
    for (const { volumeInfo } of data.items ?? []) {
      const image = volumeInfo?.imageLinks?.thumbnail || volumeInfo?.imageLinks?.smallThumbnail;
      if (!matchesTitle(volumeInfo?.title) || typeof image !== "string") continue;
      const address = image.replace(/^http:\/\//i, "https://");
      let source;
      try {
        source = new URL(address);
      } catch {
        continue;
      }
      if (allowedCover(source)) {
        options.set(source.href, { cover: source.href, title: volumeInfo.title, source: "Google Books" });
      }
    }
  } catch (error) {
    googleFailed = true;
    console.warn("Google Books cover search failed:", error.message);
  }

  // The add dialog already requests provider matches in parallel.
  if (url.searchParams.get("providers") !== "skip") {
    if (options.size) return result();
    const language = url.searchParams.get("lang")?.trim().toLowerCase() ?? "";
    const availability = await lookupAvailability(title, author, language);
    const providers = { audible: "Audible", bookbeat: "BookBeat", storytel: "Storytel" };
    const providerMatches = Object.keys(providers)
      .filter(provider => availability[provider].status === "found" && availability[provider].cover)
      .sort((a, b) => Number(availability[b].exactMatch) - Number(availability[a].exactMatch));
    if (providerMatches.length) {
      const provider = providerMatches[0];
      const { cover, title: matchedTitle } = availability[provider];
      return json({ cover, title: matchedTitle, source: providers[provider] });
    }
  }

  const openLibrary = new URL("https://openlibrary.org/search.json");
  openLibrary.search = new URLSearchParams({ title, fields: "title,cover_i", limit: "10" });
  if (author) openLibrary.searchParams.set("author", author);
  try {
    const data = await coverSearchResults(openLibrary);
    for (const book of data.docs ?? []) {
      if (matchesTitle(book.title) && Number.isSafeInteger(book.cover_i) && book.cover_i > 0) {
        const cover = `https://covers.openlibrary.org/b/id/${book.cover_i}-M.jpg?default=false`;
        options.set(cover, { cover, title: book.title, source: "Open Library" });
      }
    }
    if (!options.size && !googleFailed) return json({ error: "No cover found for this title." }, 404);
  } catch (error) {
    console.warn("Open Library cover search failed:", error.message);
  }
  if (options.size) return result();
  return json({ error: "Could not find a cover online. Try again or select a local image." }, 502);
}

async function downloadCover(url, headers, json) {
  let source;
  try {
    source = new URL(url.searchParams.get("url"));
  } catch {
    return json({ error: "Invalid cover URL." }, 400);
  }
  if (!allowedCover(source)) return json({ error: "Cover source not allowed." }, 403);
  try {
    const response = await fetch(source.href, {
      redirect: "manual",
      headers: { Accept: "image/*" },
      signal: AbortSignal.timeout(10000),
    });
    const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok || !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(type)) {
      return json({ error: "Could not retrieve cover image." }, 502);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        return json({ error: "Cover image is too large." }, 413);
      }
      chunks.push(value);
    }
    headers.set("Content-Type", type);
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(new Blob(chunks), { headers });
  } catch (error) {
    console.warn("Cover retrieval failed:", error.message);
    return json({ error: "Could not retrieve cover image." }, 502);
  }
}

export default {
  async scheduled(_controller, env) {
    if (env.CATALOGUE_REFRESH_ENABLED === "true") {
      await runScheduledRefresh(env.CATALOGUE_DB, (book, now) => refreshScheduledBook(env.CATALOGUE_DB, book, now));
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowedOrigins = [
      env.FRONTEND_ORIGIN || "http://localhost:8000",
      env.PAGES_FRONTEND_ORIGIN,
      "https://schatzisstackofshame.de",
      "https://www.schatzisstackofshame.de",
    ].filter(Boolean);
    const headers = new Headers({
      "Cache-Control": "no-store",
      "Vary": "Origin",
    });

    function json(data, status = 200) {
      return Response.json(data, { status, headers });
    }

    if (origin && !allowedOrigins.includes(origin)) {
      return json({ error: "Origin not allowed." }, 403);
    }

    if (origin) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (url.pathname === "/admin/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD || !env.ADMIN_TOKEN_SECRET) {
        return json({ error: "Login unavailable." }, 503);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid request." }, 400);
      }
      if (typeof body?.password !== "string" ||
          !constantTimeEqual(body.password, env.ADMIN_PASSWORD)) {
        return json({ error: "Invalid password." }, 401);
      }
      const expiresIn = 12 * 60 * 60;
      const token = await signPayload({
        purpose: "library-admin", exp: Math.floor(Date.now() / 1000) + expiresIn,
      }, env.ADMIN_TOKEN_SECRET);
      return json({ success: true, token, expiresIn });
    }

    const favoriteRoute = url.pathname === "/reading-favorites";
    const goalRoute = url.pathname === "/reading-goals";
    const series = url.pathname.match(/^\/catalogue\/([^/]+)\/series$/);
    const detail = url.pathname.match(/^\/catalogue\/([^/]+)$/);
    const canonicalTitle = url.pathname.match(/^\/catalogue\/([^/]+)\/canonical-title$/);
    const about = url.pathname.match(/^\/catalogue\/([^/]+)\/about$/);
    const refresh = url.pathname.match(/^\/catalogue\/([^/]+)\/availability$/);
    const storedCover = url.pathname.match(/^\/catalogue\/([^/]+)\/cover$/);
    const coverProxy = url.pathname === "/cover";
    const discovery = url.pathname === "/search";
    const coverSearch = url.pathname === "/cover-search";
    const standalone = url.pathname === "/availability";
    const missingVolume = url.pathname === "/availability/missing-volume";
    if (!discovery && !favoriteRoute && !goalRoute && url.pathname !== "/catalogue" && !detail && !series && !refresh && !canonicalTitle && !about && !standalone && !missingVolume && !storedCover && !coverProxy && !coverSearch) {
      return json({ error: "Not found." }, 404);
    }
    if (!await requireAdmin(request, env)) {
      return json({ error: "Login required." }, 401);
    }
    const methods = detail ? ["GET", "PATCH", "DELETE"]
      : favoriteRoute || goalRoute || refresh || canonicalTitle || about || standalone || missingVolume ? ["POST"]
      : series ? ["GET", "POST"]
      : discovery || storedCover || coverProxy || coverSearch ? ["GET"] : ["GET", "POST"];
    if (!methods.includes(request.method)) {
      headers.set("Allow", [...methods, "OPTIONS"].join(", "));
      return json({ error: "Method not allowed." }, 405);
    }
    if (coverProxy) return downloadCover(url, headers, json);
    if (discovery) return searchBooks(url, env, json);
    if (coverSearch) return searchCover(url, json);
    if (standalone) {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid request." }, 400);
      }
      const { title, author, language = "" } = body ?? {};
      if (typeof title !== "string" || !title.trim() || title.length > 300 ||
          typeof author !== "string" || !author.trim() || author.length > 300 ||
          typeof language !== "string" || language.length > 20) {
        return json({ error: "Invalid book metadata." }, 400);
      }
      const metadata = { title: title.trim(), author: author.trim(), lang: language.trim().toLowerCase() };
      const checkedAt = new Date().toISOString();
      const seriesPart = await readSignedPayload(body.seriesReceipt, env.ADMIN_TOKEN_SECRET, "series-part");
      const seriesMatches = seriesPart && seriesPart.metadata.title === metadata.title &&
        seriesPart.metadata.author === metadata.author && seriesPart.metadata.lang === metadata.lang
        ? seriesPart.results : undefined;
      const context = {
        series: typeof body.series === "string" && body.series.length <= 300 ? body.series.trim() : null,
        sequence: typeof body.sequence === "string" ? body.sequence : null,
        audibleAsin: typeof body.audibleAsin === "string" && /^[A-Z0-9]{10}$/i.test(body.audibleAsin)
          ? body.audibleAsin : null,
      };
      // Only a signed preview for this same book may supply completed checks.
      const prior = await readSignedPayload(body.retryReceipt, env.ADMIN_TOKEN_SECRET, "availability-preview");
      const completed = { ...seriesMatches };
      if (prior && prior.metadata.title === metadata.title && prior.metadata.author === metadata.author &&
          prior.metadata.lang === metadata.lang) {
        for (const [provider, item] of Object.entries(prior.results)) {
          if (item.status === "not_found" || (providerLink(provider, item) &&
              ["credit", "included", "purchase"].includes(item.availability))) completed[provider] = item;
        }
      }
      const results = await lookupAvailability(metadata.title, metadata.author, metadata.lang, completed, false, context);
      const receipt = await signPayload({
        purpose: "availability-preview", exp: Math.floor(Date.now() / 1000) + 600,
        metadata, checkedAt, results,
      }, env.ADMIN_TOKEN_SECRET);
      return json({ ...results, receipt });
    }

    if (!env.CATALOGUE_DB) {
      return json({ error: "Catalogue unavailable." }, 503);
    }

    try {
      if (favoriteRoute) return await favorites(env.CATALOGUE_DB, await request.json().catch(() => null), today(), json);
      if (goalRoute) {
        const { year, goal } = await request.json().catch(() => null) ?? {};
        if (!validCount(year, 9999) || year < 1000 || !validCount(goal, 9999)) {
          return json({ error: "Invalid reading goal." }, 400);
        }
        await env.CATALOGUE_DB.prepare(
          "INSERT INTO reading_goals(year, goal) VALUES (?, ?) ON CONFLICT(year) DO UPDATE SET goal = excluded.goal"
        ).bind(year, goal).run();
        return json({ year, goal });
      }
      if (missingVolume) {
        const body = await request.json().catch(() => null);
        const preview = await readSignedPayload(body?.receipt, env.ADMIN_TOKEN_SECRET, "availability-preview");
        if (!preview) return json({ error: "Invalid request." }, 400);
        const missing = await missingVolumePreview(env.CATALOGUE_DB, preview);
        if (missing) {
          missing.availability.receipt = await signPayload({
            purpose: "availability-preview", exp: Math.floor(Date.now() / 1000) + 600,
            metadata: { title: missing.title, author: missing.author, lang: missing.lang },
            checkedAt: new Date().toISOString(), results: { ...missing.availability },
          }, env.ADMIN_TOKEN_SECRET);
        }
        return json({ missing });
      }

      if (storedCover) {
        const id = storedCover[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Cover not found." }, 404);
        const row = await env.CATALOGUE_DB.prepare(
          "SELECT jpeg FROM book_covers WHERE book_id = ?"
        ).bind(id).first();
        if (!row) return json({ error: "Cover not found." }, 404);
        headers.set("Content-Type", "image/jpeg");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(Uint8Array.from(atob(row.jpeg), character => character.charCodeAt(0)), { headers });
      }

      if (series) {
        const id = series[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Book not found." }, 404);
        const db = env.CATALOGUE_DB;
        const book = await db.prepare("SELECT id, title, author, lang, cover_ref, archived, reading, series_only FROM books WHERE id = ?")
          .bind(id).first();
        if (!book) return json({ error: "Book not found." }, 404);
        const { results: saved } = await db.prepare(
          "SELECT provider, url, status, note, lookup_state_json FROM book_availability WHERE book_id = ?"
        ).bind(id).all();
        const availability = saved.map(detailAvailability);
        const refresh = request.method === "POST" && url.searchParams.get("refresh") === "1";
        const continueUnchecked = request.method === "POST" && url.searchParams.get("continue") === "1";
        const result = await loadSeriesRoster(db, book, availability,
          (knownParts, roster) => continueUnchecked && !refresh
            ? continueSeriesDiscovery(book, roster) : catalogueSeries(db, book, true, knownParts),
          { save: true, refresh, continueUnchecked: continueUnchecked && !refresh, discoverMissing: false });
        if (!result) return json({ series: null });
        const parts = await Promise.all(result.parts.map(async part => {
          const results = result.discoveries.get(part);
          if (part.current || !results || !Object.keys(results).length) return part;
          const seriesReceipt = await signPayload({
            purpose: "series-part", exp: Math.floor(Date.now() / 1000) + 3600,
            metadata: { title: part.title, author: part.author, lang: part.lang.toLowerCase() },
            covers: part.cover_urls, results,
          }, env.ADMIN_TOKEN_SECRET);
          return { ...part, seriesReceipt };
        }));
        return json({ series: { id: result.id ?? null, title: result.title, parts, pending: Boolean(result.pending) } });
      }

      if (canonicalTitle) {
        const id = canonicalTitle[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Book not found." }, 404);
        const db = env.CATALOGUE_DB;
        const book = await db.prepare("SELECT id, title, author, lang FROM books WHERE id = ?").bind(id).first();
        if (!book) return json({ error: "Book not found." }, 404);
        const candidate = book.author && await lookupCanonicalMetadata(db, book);
        if (!candidate || (candidate.title === book.title && candidate.author === book.author)) {
          return json({ before: book.title, title: book.title, beforeAuthor: book.author, author: book.author, source: candidate?.source ?? null, updated: false });
        }
        let updated = false;
        if (url.searchParams.get("apply") === "1") {
          const key = bookKey(candidate.title, candidate.author);
          const result = await db.prepare(
            `UPDATE books SET title = ?, author = ?, normalized_key = ?
             WHERE id = ? AND title = ? AND author = ?
               AND NOT EXISTS (SELECT 1 FROM books WHERE normalized_key = ? AND id != ?)
             RETURNING id`
          ).bind(candidate.title, candidate.author, key, id, book.title, book.author, key, id).first();
          updated = Boolean(result);
        }
        return json({ before: book.title, beforeAuthor: book.author, ...candidate, updated });
      }

      if (about) {
        const id = about[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Book not found." }, 404);
        const db = env.CATALOGUE_DB;
        const book = await db.prepare("SELECT id, title, author, lang, description FROM books WHERE id = ?")
          .bind(id).first();
        if (!book) return json({ error: "Book not found." }, 404);
        const results = book.description ? null : await lookupAvailability(book.title, book.author, book.lang.toLowerCase());
        const statements = await bibliographyStatements(db, book, results);
        if (statements.length) await db.batch(statements);
        const description = await db.prepare("SELECT description FROM books WHERE id = ?").bind(id).first("description");
        return json({ description });
      }

      if (refresh) {
        const id = refresh[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Book not found." }, 404);
        const book = await env.CATALOGUE_DB.prepare(
          "SELECT id, title, author, lang, description FROM books WHERE id = ?"
        ).bind(id).first();
        if (!book) return json({ error: "Book not found." }, 404);
        scheduleAvailability(ctx, env.CATALOGUE_DB, book, undefined, true, url.searchParams.get("force") === "1");
        return json({ id }, 202);
      }

      if (request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid request." }, 400);
        }

        const fields = {};
        for (const [field, limit] of Object.entries(BOOK_INPUT)) {
          const value = body?.[field] ?? "";
          if (typeof value !== "string" || value.trim().length > limit ||
              (field !== "publisher" && !value.trim())) {
            return json({ error: `Invalid ${field}.` }, 400);
          }
          fields[field] = value.trim();
        }
        if (body.isbn != null && !validISBN(body.isbn)) return json({error:"Invalid ISBN-13."},400);
        const readingMetadata = {
          isbn: body.isbn ?? null,
          pages: validCount(body?.pages, 100000) ? body.pages : null,
          genre: typeof body?.genre === "string" ? body.genre.trim().slice(0, 100) || null : null,
        };
        const shelf = shelfFields(body);
        if (!shelf) return json({ error: "Invalid shelf selection." }, 400);
        const { title, author, publisher, lang } = fields;
        const id = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
        let jpeg;
        try {
          jpeg = coverData(body.cover);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
        const db = env.CATALOGUE_DB;
        const key = bookKey(title, author);
        const exact = await db.prepare("SELECT id, series_only FROM books WHERE normalized_key = ?").bind(key).first();
        const existing = exact ?? await findRosterBook(db, fields);
        // Some proxy responses omit pageCount. Never block saving on a failed lookup.
        if (readingMetadata.isbn && !readingMetadata.pages && (!existing || existing.series_only)) {
          const url = new URL("https://www.googleapis.com/books/v1/volumes");
          url.search = new URLSearchParams({q:"isbn:" + readingMetadata.isbn,
            fields:"items(volumeInfo(industryIdentifiers,pageCount))"});
          const data = await metadataResponse(url);
          readingMetadata.pages = editionPages(data?.items,readingMetadata.isbn);
        }
        if (existing) {
          const promoted = existing.series_only && await activateSeriesBook(db, existing.id, shelf, readingMetadata);
          return promoted ? json({ book: promoted }, 201) : json({ error: "Book already exists." }, 409);
        }
        const preview = await readSignedPayload(body.receipt, env.ADMIN_TOKEN_SECRET, "availability-preview");
        const seriesPart = await readSignedPayload(body.seriesReceipt, env.ADMIN_TOKEN_SECRET, "series-part");
        const matches = receipt => receipt && receipt.metadata.title === title && receipt.metadata.author === author &&
          receipt.metadata.lang === lang.toLowerCase();
        const previewResults = matches(preview) ? preview.results : null;
        const seriesResults = matches(seriesPart) ? seriesPart.results : null;
        const results = previewResults || seriesResults ? { ...previewResults, ...seriesResults } : null;
        if (seriesResults && !previewResults) {
          for (const provider of Object.keys(PROVIDER_HOSTS)) {
            results[provider] ??= { status: "unknown" };
          }
        }
        const checkedAt = seriesResults ? new Date().toISOString() : preview?.checkedAt;
        const discoveredCover = seriesResults && (seriesPart.covers.map(cover => providerCoverUrl(cover)).find(Boolean) ||
          Object.values(results).map(result => providerCoverUrl(result.cover)).find(Boolean));
        const description = results ? matchedProviderDescription(results) || descriptionText(body.description) : null;
        const insert = db.prepare(
          `INSERT INTO books (
             id, normalized_key, title, author, publisher, lang, description, cover_ref, archived, reading,
             finished, buyer, isbn, pages, genre, sort_order, created_at, lookup_state
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM books), ?, 'pending')
           ON CONFLICT (normalized_key) DO NOTHING
           RETURNING ${BOOK_FIELDS}`
        ).bind(id, key, title, author, publisher, lang, description,
          jpeg ? UPLOADED_COVER : discoveredCover || null, ...shelf, shelf[0] ? today() : null,
          shelf[0] ? "him" : null, readingMetadata.isbn, readingMetadata.pages, readingMetadata.genre, new Date().toISOString());
        const statements = [insert];
        if (jpeg) {
          statements.push(db.prepare(
            "INSERT INTO book_covers (book_id, jpeg) SELECT id, ? FROM books WHERE id = ?"
          ).bind(jpeg, id));
        }
        if (results) {
          statements.push(...availabilityStatements(db, id, results, checkedAt));
          statements.push(db.prepare(`SELECT ${BOOK_FIELDS} FROM books WHERE id = ?`).bind(id));
        }
        const batch = await db.batch(statements);
        if (!batch[0].results.length) {
          const hidden = await db.prepare("SELECT id FROM books WHERE normalized_key = ? AND series_only = 1")
            .bind(key).first();
          const promoted = hidden && await activateSeriesBook(db, hidden.id, shelf, readingMetadata);
          if (promoted) return json({ book: promoted }, 201);
          return json({ error: "Book already exists." }, 409);
        }
        const book = (results ? batch.at(-1) : batch[0]).results[0];
        if (!results) {
          scheduleAvailability(ctx, db, book, body.description);
        } else {
          ctx.waitUntil(Promise.all([
            bibliographyStatements(db, book, results, body.description).then(statements => {
              if (statements.length) return db.batch(statements);
            }).catch(error => console.error("Could not save book metadata", book.id, error.message)),
            saveDiscoveredSeries(db, book, results),
          ]));
        }
        return json({ book }, 201);
      }

      if (detail) {
        const id = detail[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Book not found." }, 404);
        if (request.method === "PATCH") {
          let body;
          try {
            body = await request.json();
          } catch {
            return json({ error: "Invalid request." }, 400);
          }
          if (body?.readingStats) {
            const { finished, pages, minutes, genre, buyer } = body.readingStats;
            if (!validCompletion(finished) || (pages !== null && !validCount(pages, 100000)) ||
                (minutes !== null && !validCount(minutes, 600000)) ||
                typeof genre !== "string" || genre.length > 100 || !["him", "her"].includes(buyer)) {
              return json({ error: "Invalid reading data." }, 400);
            }
            const book = await env.CATALOGUE_DB.prepare(
              `UPDATE books SET finished = ?, pages = ?, minutes = ?,
                genre_source = CASE WHEN ? THEN 'manual' ELSE genre_source END,
                genre = CASE WHEN ? THEN ? ELSE genre END, buyer = ?
               WHERE id = ? AND archived = 1 AND series_only = 0 RETURNING ${BOOK_FIELDS}`
            ).bind(finished, pages, minutes, Number(body.readingStats.genreChanged !== false),
              Number(body.readingStats.genreChanged !== false), genre.trim() || null, buyer, id).first();
            return book ? json({ book }) : json({ error: "Book not found." }, 404);
          }
          if (body?.activateSeries === true) {
            const shelf = shelfFields(body);
            if (!shelf) return json({ error: "Invalid shelf selection." }, 400);
            const db = env.CATALOGUE_DB;
            const book = await activateSeriesBook(db, id, shelf) || await db.prepare(
              `SELECT ${BOOK_FIELDS} FROM books WHERE id = ? AND archived = ? AND reading = ? AND series_only = 0`
            ).bind(id, ...shelf).first();
            return book ? json({ book }) : json({ error: "Series book is no longer available to add." }, 404);
          }
          if (body?.metadata) {
            const fields = {};
            for (const [field, limit] of Object.entries({ ...BOOK_INPUT, description: 4000 })) {
              const value = body.metadata[field];
              if (typeof value !== "string" || value.trim().length > limit ||
                  (!["publisher", "description"].includes(field) && !value.trim())) {
                return json({ error: `Invalid ${field}.` }, 400);
              }
              fields[field] = value.trim();
            }
            const selectedGenre = body.metadata.genre;
            if (selectedGenre !== undefined && (typeof selectedGenre !== "string" ||
                (selectedGenre && !Object.hasOwn(genres, selectedGenre)))) return json({error:"Invalid genre."},400);
            const { title, author, publisher, lang, description } = fields;
            const key = bookKey(title, author);
            const db = env.CATALOGUE_DB;
            const removals = body.removeLinks ?? [];
            const linkEdits = body.providerLinks ?? [];
            if (!Array.isArray(removals) || !Array.isArray(linkEdits) ||
                removals.length + linkEdits.length > Object.keys(PROVIDER_HOSTS).length) {
              return json({ error: "Invalid audiobook link selection." }, 400);
            }
            const links = new Map();
            for (const edit of [...linkEdits, ...removals.map(link =>
              ({ provider: link?.provider, previousUrl: link?.url, url: null }))]) {
              const { provider, previousUrl, url: submitted } = edit ?? {};
              if (!Object.hasOwn(PROVIDER_HOSTS, provider) || links.has(provider) ||
                  [previousUrl, submitted].some(url => url !== null && (typeof url !== "string" || url.length > 4000))) {
                return json({ error: "Invalid audiobook link selection." }, 400);
              }
              const value = submitted?.trim();
              const url = value ? providerLink(provider, { status: "found", url: value }) : null;
              if (value && !url) return json({ error: "Enter a valid HTTPS link for the selected provider." }, 400);
              links.set(provider, { previousUrl, url });
            }
            let jpeg;
            try {
              jpeg = coverData(body.cover);
            } catch (error) {
              return json({ error: error.message }, 400);
            }
            const eligible = "id = ? AND NOT EXISTS (SELECT 1 FROM books WHERE normalized_key = ? AND id != ?)";
            const update = db.prepare(
              `UPDATE books SET title = ?, author = ?, publisher = ?, lang = ?, description = ?, normalized_key = ?,
                                genre = CASE WHEN ? THEN ? ELSE genre END,
                                genre_source = CASE WHEN ? THEN 'manual' ELSE genre_source END,
                                cover_ref = COALESCE(?, cover_ref)
               WHERE ${eligible} RETURNING ${BOOK_FIELDS}`
            ).bind(title, author, publisher, lang, description || null, key, Number(selectedGenre !== undefined), selectedGenre || null, Number(selectedGenre !== undefined), jpeg ? UPLOADED_COVER : null, id, key, id);
            const editedAt = new Date().toISOString();
            const changes = [...links].filter(([, { previousUrl, url }]) => previousUrl !== url)
              .map(([provider, { previousUrl, url }]) => {
                const state = url ? { status: "manual_link" }
                  : { status: "manual_removed", removedUrl: previousUrl.split("?")[0] };
                return db.prepare(
                  `INSERT INTO book_availability (book_id, provider, url, status, note, lookup_state_json)
                   SELECT id, ?, ?, ?, NULL, ? FROM books WHERE ${eligible}
                     AND (? IS NULL OR EXISTS (
                       SELECT 1 FROM book_availability WHERE book_id = books.id AND provider = ? AND url = ?
                     ))
                   ON CONFLICT (book_id, provider) DO UPDATE SET
                     url = excluded.url, status = excluded.status, note = NULL,
                     lookup_state_json = excluded.lookup_state_json
                   WHERE book_availability.url IS ?`
                ).bind(provider, url, url ? null : "unavailable", JSON.stringify({ ...state, ts: editedAt }),
                  id, key, id, previousUrl, provider, previousUrl, previousUrl);
              });
            if (jpeg) changes.push(db.prepare(
              `INSERT INTO book_covers (book_id, jpeg)
               SELECT id, ? FROM books WHERE ${eligible}
               ON CONFLICT (book_id) DO UPDATE SET jpeg = excluded.jpeg`
            ).bind(jpeg, id, key, id));
            const book = changes.length
              ? (await db.batch([...changes, update])).at(-1).results[0]
              : await update.first();
            if (book) return json({ book });
            const existing = await db.prepare("SELECT id FROM books WHERE id = ?").bind(id).first();
            return existing ? json({ error: "A book with this title and author already exists." }, 409)
              : json({ error: "Book not found." }, 404);
          }
          const shelf = shelfFields(body, true);
          if (!shelf) return json({ error: "Invalid shelf selection." }, 400);
          const book = await env.CATALOGUE_DB.prepare(
            `UPDATE books SET archived = ?, reading = ?,
              finished = CASE WHEN ? = 0 THEN NULL WHEN archived = 1 THEN finished ELSE ? END,
              buyer = CASE WHEN ? = 1 THEN COALESCE(buyer, 'him') ELSE buyer END
              WHERE id = ? AND series_only = 0 RETURNING ${BOOK_FIELDS}`
          ).bind(...shelf, shelf[0], today(), shelf[0], id).first();
          if (!book) return json({ error: "Book not found." }, 404);
          return json({ book });
        }
        if (request.method === "DELETE") {
          const deleted = await deleteCatalogueBook(env.CATALOGUE_DB, id);
          if (!deleted) return json({ error: "Book not found." }, 404);
          return new Response(null, { status: 204, headers });
        }
        const [{ results: [book] }, { results: availability }] = await env.CATALOGUE_DB.batch([
          env.CATALOGUE_DB.prepare(
            `SELECT ${BOOK_FIELDS} FROM books WHERE id = ?`
          ).bind(id),
          env.CATALOGUE_DB.prepare(
            "SELECT provider, url, status, note, lookup_state_json FROM book_availability WHERE book_id = ? ORDER BY provider"
          ).bind(id),
        ]);
        if (!book) return json({ error: "Book not found." }, 404);
        const firstPublishedYear = await readFirstPublication(env.CATALOGUE_DB, id);
        const providerAvailability = availability.map(row => {
          const entry = detailAvailability(row);
          const saved = snapshot(row.lookup_state_json);
          if (!entry.url && saved.status === "manual_removed") {
            entry.removedUrl = providerLink(row.provider, { status: "found", url: saved.removedUrl });
          }
          return entry;
        });
        const series = await seriesMembership(env.CATALOGUE_DB, book, providerAvailability);
        return json({
          book: { ...book, series, first_published_year: firstPublishedYear ?? null,
            cover_urls: availability.map(row => savedCover(row.provider, row.url, row.lookup_state_json)).filter(Boolean) },
          availability: providerAvailability,
          lookupDetails: availability.filter(row => !row.url).map(row => {
            const result = snapshot(row.lookup_state_json);
            return { provider: row.provider, status: result.status, score: result.score,
              checked: result.ts, trace: result.trace };
          }),
        });
      }

      const optimizer = url.searchParams.get("optimizer") === "1";
      const archived = url.searchParams.get("archived") ?? "0";
      if (archived !== "0" && archived !== "1") {
        return json({ error: "archived must be 0 or 1." }, 400);
      }
      const reading = url.searchParams.get("reading") ?? "0";
      if (!["0", "1"].includes(reading) || (reading === "1" && (archived === "1" || optimizer))) {
        return json({ error: "Invalid shelf selection." }, 400);
      }
      const [{ results: books }, { results: availability }] = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(
          `SELECT ${BOOK_FIELDS} FROM books WHERE archived = ? AND reading = ? AND series_only = 0 ORDER BY sort_order DESC, id`
        ).bind(Number(archived), Number(reading)),
        env.CATALOGUE_DB.prepare(
          `SELECT a.book_id, a.provider, a.url,
                  a.lookup_state_json,
                  CASE WHEN a.url IS NULL AND json_valid(a.lookup_state_json)
                       THEN CASE WHEN json_extract(a.lookup_state_json, '$.status') = 'review'
                                 THEN 'none' ELSE a.status END
                       ELSE a.status END AS status,
                  CASE WHEN json_valid(a.lookup_state_json)
                       THEN json_extract(a.lookup_state_json, '$.cover') END AS cover
           FROM book_availability a JOIN books b ON a.book_id = b.id
           WHERE b.archived = ? AND b.reading = ? AND b.series_only = 0 ORDER BY a.book_id, a.provider`
        ).bind(Number(archived), Number(reading)),
      ]);
      const availabilityByBook = new Map();
      const coversByBook = new Map();
      for (const { book_id, cover, lookup_state_json, ...provider } of availability) {
        if (!availabilityByBook.has(book_id)) availabilityByBook.set(book_id, []);
        if (provider.url && snapshot(lookup_state_json).status === "manual_link") provider.manual = true;
        availabilityByBook.get(book_id).push(optimizer || archived === "1" ? detailAvailability({ ...provider, lookup_state_json }) : provider);
        const image = provider.url && providerCoverUrl(cover, [provider.provider]);
        if (image) {
          if (!coversByBook.has(book_id)) coversByBook.set(book_id, []);
          coversByBook.get(book_id).push(image);
        }
      }
      if (optimizer) {
        const picks = books.map(({ id, title, author, lang, cover_ref }) => ({
          id, title, author, lang, cover_ref, cover_urls: coversByBook.get(id) ?? [],
          availability: availabilityByBook.get(id) ?? [],
        }));
        const memberships = await optimizerSeriesMemberships(env.CATALOGUE_DB, picks);
        return json({ books: picks.map(book => ({ ...book, series: memberships.get(book.id) ?? null })) });
      }
      const goals = archived === "1" ? (await env.CATALOGUE_DB.prepare(
        "SELECT year, goal FROM reading_goals ORDER BY year"
      ).all()).results : undefined;
      return json({ readingShelf: true, goals, books: books.map(book => ({
        ...book,
        availability: availabilityByBook.get(book.id) || [],
        cover_urls: coversByBook.get(book.id) || [],
      })) });
    } catch {
      return json({ error: "Catalogue unavailable." }, 503);
    }
  },
};
