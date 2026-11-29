import { lookupAvailability, providerCoverUrl } from "./availability.mjs";
import { bookKey } from "./book-key.mjs";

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
  id, title, author, publisher, lang, description, finished,
  cover_ref, archived, checked_at, lookup_state
`;
const BOOK_INPUT = { title: 250, author: 200, publisher: 200, lang: 20 };
const UPLOADED_COVER = "d1:jpeg";
const MAX_COVER_BYTES = 512 * 1024;
const JPEG_PREFIX = "data:image/jpeg;base64,";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,23}$/;

const PROVIDER_HOSTS = {
  audible: "audible.de",
  bookbeat: "bookbeat.com",
  storytel: "storytel.com",
};
const PROVIDER_STATUSES = new Set(["buy", "credit", "included", "purchase"]);

function providerLink(provider, result) {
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

function detailAvailability({ lookup_state_json: snapshot, ...provider }) {
  if (!snapshot || !provider.url) return provider;
  let result;
  try {
    result = JSON.parse(snapshot);
  } catch {
    return provider;
  }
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

function availabilityStatements(db, bookId, results, attemptedAt) {
  let incomplete = false;

  const updates = Object.entries(results).map(([provider, result]) => {
    const url = providerLink(provider, result);
    const failed = result.status === "unknown" || (result.status === "found" && !url);
    incomplete ||= failed;
    const status = url && PROVIDER_STATUSES.has(result.availability) ? result.availability
      : result.status === "not_found" ? "none" : null;

    return db.prepare(
      `INSERT INTO book_availability (book_id, provider, url, status, note, lookup_state_json)
       SELECT id, ?, ?, ?, ?, ? FROM books WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?)
       ON CONFLICT (book_id, provider) DO UPDATE SET
         url = COALESCE(excluded.url, book_availability.url),
         status = CASE WHEN excluded.url IS NULL AND book_availability.url IS NOT NULL
                  THEN book_availability.status ELSE excluded.status END,
         note = CASE WHEN excluded.url IS NULL AND book_availability.url IS NOT NULL
                THEN book_availability.note ELSE excluded.note END,
         lookup_state_json = CASE
           WHEN excluded.url IS NULL AND book_availability.url IS NOT NULL
                AND json_valid(book_availability.lookup_state_json)
                AND json_extract(book_availability.lookup_state_json, '$.status') = 'found'
           THEN book_availability.lookup_state_json ELSE excluded.lookup_state_json END`
    ).bind(provider, url, status, url ? result.note ?? null : null,
      JSON.stringify({ ...result, ts: attemptedAt }), bookId, attemptedAt);
  });

  updates.push(db.prepare(
    `UPDATE books SET checked_at = ?, lookup_state = ?
     WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?)`
  ).bind(attemptedAt, incomplete ? "pending" : "checked", bookId, attemptedAt));
  return updates;
}

async function lookupFirstPublication(book) {
  if (!book.author) return null;
  const url = new URL("https://openlibrary.org/search.json");
  url.search = new URLSearchParams({
    title: book.title, author: book.author, limit: "5", fields: "title,author_name,first_publish_year",
  });
  try {
    const response = await fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const { docs } = await response.json();
    const expected = bookKey(book.title, book.author);
    const match = (docs ?? []).find(work => Number.isInteger(work.first_publish_year) &&
      work.first_publish_year >= 1 && work.first_publish_year <= new Date().getUTCFullYear() &&
      work.author_name?.some(author => bookKey(work.title, author) === expected));
    return match?.first_publish_year ?? null;
  } catch {
    return null;
  }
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

async function newPublicationYear(db, book) {
  const current = await readFirstPublication(db, book.id);
  // An empty row is eligible for enrichment once the optional table has been applied.
  return current === null ? lookupFirstPublication(book) : null;
}

function publicationStatement(db, book, year) {
  return db.prepare(
    `INSERT INTO book_publication (book_id, first_published_year)
     SELECT id, ? FROM books WHERE id = ?
     ON CONFLICT (book_id) DO NOTHING`
  ).bind(year, book.id);
}

async function refreshAvailability(db, book) {
  const attemptedAt = new Date().toISOString();
  const [results, year] = await Promise.all([
    lookupAvailability(book.title, book.author, book.lang.toLowerCase()),
    newPublicationYear(db, book),
  ]);
  const statements = availabilityStatements(db, book.id, results, attemptedAt);
  if (year) statements.unshift(publicationStatement(db, book, year));
  await db.batch(statements);
}

function scheduleAvailability(ctx, db, book) {
  ctx.waitUntil(refreshAvailability(db, book).catch(error => {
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
        return json({ cover: source.href, title: volumeInfo.title, source: "Google Books" });
      }
    }
  } catch (error) {
    googleFailed = true;
    console.warn("Google Books cover search failed:", error.message);
  }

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

  const openLibrary = new URL("https://openlibrary.org/search.json");
  openLibrary.search = new URLSearchParams({ title, fields: "title,cover_i", limit: "10" });
  if (author) openLibrary.searchParams.set("author", author);
  try {
    const data = await coverSearchResults(openLibrary);
    for (const book of data.docs ?? []) {
      if (matchesTitle(book.title) && Number.isSafeInteger(book.cover_i) && book.cover_i > 0) {
        return json({
          cover: `https://covers.openlibrary.org/b/id/${book.cover_i}-M.jpg?default=false`,
          title: book.title, source: "Open Library",
        });
      }
    }
    if (!googleFailed) return json({ error: "No cover found for this title." }, 404);
  } catch (error) {
    console.warn("Open Library cover search failed:", error.message);
  }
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowedOrigin = env.FRONTEND_ORIGIN || "http://localhost:8000";
    const headers = new Headers({
      "Cache-Control": "no-store",
      "Vary": "Origin",
    });

    function json(data, status = 200) {
      return Response.json(data, { status, headers });
    }

    if (origin && origin !== allowedOrigin) {
      return json({ error: "Origin not allowed." }, 403);
    }

    if (origin) {
      headers.set("Access-Control-Allow-Origin", allowedOrigin);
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

    const detail = url.pathname.match(/^\/catalogue\/([^/]+)$/);
    const refresh = url.pathname.match(/^\/catalogue\/([^/]+)\/availability$/);
    const storedCover = url.pathname.match(/^\/catalogue\/([^/]+)\/cover$/);
    const coverProxy = url.pathname === "/cover";
    const coverSearch = url.pathname === "/cover-search";
    const standalone = url.pathname === "/availability";
    if (url.pathname !== "/catalogue" && !detail && !refresh && !standalone && !storedCover && !coverProxy && !coverSearch) {
      return json({ error: "Not found." }, 404);
    }
    if (!await requireAdmin(request, env)) {
      return json({ error: "Login required." }, 401);
    }
    const methods = detail ? ["GET", "PATCH", "DELETE"]
      : refresh || standalone ? ["POST"]
      : storedCover || coverProxy || coverSearch ? ["GET"] : ["GET", "POST"];
    if (!methods.includes(request.method)) {
      headers.set("Allow", [...methods, "OPTIONS"].join(", "));
      return json({ error: "Method not allowed." }, 405);
    }
    if (coverProxy) return downloadCover(url, headers, json);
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
      const results = await lookupAvailability(metadata.title, metadata.author, metadata.lang);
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

      if (refresh) {
        const id = refresh[1];
        if (!ID_PATTERN.test(id)) return json({ error: "Book not found." }, 404);
        const book = await env.CATALOGUE_DB.prepare(
          "SELECT id, title, author, lang FROM books WHERE id = ?"
        ).bind(id).first();
        if (!book) return json({ error: "Book not found." }, 404);
        scheduleAvailability(ctx, env.CATALOGUE_DB, book);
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
        const { title, author, publisher, lang } = fields;
        const id = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
        let jpeg;
        try {
          jpeg = coverData(body.cover);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
        const db = env.CATALOGUE_DB;
        const insert = db.prepare(
          `INSERT INTO books (
             id, normalized_key, title, author, publisher, lang, cover_ref, sort_order, created_at, lookup_state
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM books), ?, 'pending')
           ON CONFLICT (normalized_key) DO NOTHING
           RETURNING ${BOOK_FIELDS}`
        ).bind(id, bookKey(title, author), title, author, publisher, lang,
          jpeg ? UPLOADED_COVER : null, new Date().toISOString());
        const preview = await readSignedPayload(body.receipt, env.ADMIN_TOKEN_SECRET, "availability-preview");
        const reuse = preview && preview.metadata.title === title && preview.metadata.author === author &&
          preview.metadata.lang === lang.toLowerCase();
        const statements = [insert];
        if (jpeg) {
          statements.push(db.prepare(
            "INSERT INTO book_covers (book_id, jpeg) SELECT id, ? FROM books WHERE id = ?"
          ).bind(jpeg, id));
        }
        if (reuse) {
          statements.push(...availabilityStatements(db, id, preview.results, preview.checkedAt));
          statements.push(db.prepare(`SELECT ${BOOK_FIELDS} FROM books WHERE id = ?`).bind(id));
        }
        const batch = await db.batch(statements);
        if (!batch[0].results.length) return json({ error: "Book already exists." }, 409);
        const book = (reuse ? batch.at(-1) : batch[0]).results[0];
        if (!reuse) {
          scheduleAvailability(ctx, db, book);
        } else {
          ctx.waitUntil(newPublicationYear(db, book).then(year => {
            if (year) return publicationStatement(db, book, year).run();
          }).catch(error => console.error("Could not save first publication year", book.id, error.message)));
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
          if (typeof body?.archived !== "boolean") {
            return json({ error: "archived must be true or false." }, 400);
          }
          const book = await env.CATALOGUE_DB.prepare(
            `UPDATE books SET archived = ? WHERE id = ? RETURNING ${BOOK_FIELDS}`
          ).bind(Number(body.archived), id).first();
          if (!book) return json({ error: "Book not found." }, 404);
          return json({ book });
        }
        if (request.method === "DELETE") {
          const deleted = await env.CATALOGUE_DB.prepare(
            "DELETE FROM books WHERE id = ? RETURNING id"
          ).bind(id).first();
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
        return json({
          book: { ...book, first_published_year: firstPublishedYear ?? null },
          availability: availability.map(detailAvailability),
        });
      }

      const archived = url.searchParams.get("archived") ?? "0";
      if (archived !== "0" && archived !== "1") {
        return json({ error: "archived must be 0 or 1." }, 400);
      }
      const [{ results: books }, { results: availability }] = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(
          `SELECT ${BOOK_FIELDS} FROM books WHERE archived = ? ORDER BY sort_order DESC, id`
        ).bind(Number(archived)),
        env.CATALOGUE_DB.prepare(
          `SELECT a.book_id, a.provider, a.url, a.status
           FROM book_availability a JOIN books b ON a.book_id = b.id
           WHERE b.archived = ? ORDER BY a.book_id, a.provider`
        ).bind(Number(archived)),
      ]);
      const availabilityByBook = new Map();
      for (const { book_id, ...provider } of availability) {
        if (!availabilityByBook.has(book_id)) availabilityByBook.set(book_id, []);
        availabilityByBook.get(book_id).push(provider);
      }
      return json({ books: books.map(book => ({
        ...book,
        availability: availabilityByBook.get(book.id) || [],
      })) });
    } catch {
      return json({ error: "Catalogue unavailable." }, 503);
    }
  },
};
