import { SERIES_PROVIDER_ORDER } from "./availability.mjs";
import { bookKey } from "./book-key.mjs";
import { audiobookTitle } from "../static/js/audiobook-title.mjs";

function providerKey(entry) {
  if (!entry.url || !entry.provider || !URL.canParse(entry.url)) return null;
  const url = new URL(entry.url);
  const path = url.pathname.replace(/\/$/, "");
  const id = entry.provider === "audible"
    ? path.match(/\/([a-z0-9]{10})$/i)?.[1].toUpperCase()
    : path.match(/[-/](\d+)$/)?.[1];
  return `provider:${entry.provider}:${id || url.hostname + path}`;
}

export function seriesWorkKey(title, author, lang) {
  const name = audiobookTitle(title, author, lang.toLowerCase())
    .replace(/\s*[:–—]\s*(?:(?:ein\s+)?(?:kriminalroman|roman|thriller)|(?:a\s+)?(?:novel|thriller))\s*$/iu, "");
  // Some providers put the series title and a printed volume label before the work title.
  const subtitle = name.match(/[.:–—]\s*(?:(?:erster|zweiter|dritter|vierter|fünfter|sechster)\s+(?:teil|band|buch)|(?:teil|band|buch)\s+\d+)\s*[:.\-–—]\s*(.+)$/iu)?.[1];
  return bookKey(subtitle ?? name, author.replace(/[.\s]/gu, ""));
}

function memberKeys(part, editions = {}) {
  const titles = [part.title, ...Object.values(editions).map(edition => edition.title)].filter(Boolean);
  return [...new Set([
    part.id && `book:${part.id}`,
    ...titles.map(title => `title:${bookKey(title, part.author)}`),
    ...titles.map(title => `work:${seriesWorkKey(title, part.author, part.lang)}`),
    ...part.availability.map(providerKey),
  ].filter(Boolean))];
}

function sharesWork(a, b) {
  const overlap = a.keys.filter(key => b.keys.includes(key));
  if (overlap.some(key => key.startsWith("book:") || key.startsWith("provider:"))) return true;
  if (!overlap.length) return false;
  return !SERIES_PROVIDER_ORDER.some(provider => {
    const first = a.editions[provider]?.series;
    const second = b.editions[provider]?.series;
    const id = first?.id ?? first?.asin;
    return id != null && id === (second?.id ?? second?.asin) &&
      first.sequence != null && second.sequence != null &&
      String(first.sequence).replace(",", ".") !== String(second.sequence).replace(",", ".");
  });
}

function hasUncheckedSeriesEditions(parts) {
  return parts.some(part => SERIES_PROVIDER_ORDER.some(provider =>
    !part.seriesChecked?.[provider] &&
    !part.availability.some(entry => entry.provider === provider && (entry.url || entry.status === "unavailable"))));
}

function providerRank(part) {
  const rank = SERIES_PROVIDER_ORDER.findIndex(provider => part.availability.some(entry =>
    entry.provider === provider && entry.url));
  return rank === -1 ? SERIES_PROVIDER_ORDER.length : rank;
}

function combineParts(a, b) {
  const [preferred, alternate] = providerRank(b) < providerRank(a) ? [b, a] : [a, b];
  const availability = new Map(preferred.availability.map(entry => [entry.provider, entry]));
  for (const entry of alternate.availability) {
    const saved = availability.get(entry.provider);
    if (!saved || (!saved.url && saved.status !== "unavailable" && entry.url)) {
      availability.set(entry.provider, entry);
    }
  }
  const editions = {};
  for (const [provider, entry] of availability) {
    const edition = [preferred.editions[provider], alternate.editions[provider]]
      .find(candidate => candidate && candidate.url === entry.url);
    if (edition) editions[provider] = edition;
  }
  const seriesChecked = { ...preferred.seriesChecked };
  for (const [provider, checkedAt] of Object.entries(alternate.seriesChecked ?? {})) {
    if (!seriesChecked[provider] || checkedAt > seriesChecked[provider]) seriesChecked[provider] = checkedAt;
  }
  return {
    ...preferred,
    seriesChecked,
    sequence: preferred.sequence ?? alternate.sequence,
    keys: [...new Set([...preferred.keys, ...alternate.keys])],
    cover_urls: [...new Set([...preferred.cover_urls, ...alternate.cover_urls])],
    availability: [...availability.values()],
    editions,
  };
}

function reconcileRoster(roster) {
  const parts = [];
  for (const saved of roster.parts) {
    let member = { ...saved, keys: [...new Set([...saved.keys, ...memberKeys(saved, saved.editions)])] };
    for (let index = parts.length - 1; index >= 0; index--) {
      if (!sharesWork(parts[index], member)) continue;
      member = combineParts(parts[index], member);
      parts.splice(index, 1);
    }
    parts.push(member);
  }
  return { ...roster, parts: parts.sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1)) };
}

function snapshot(result) {
  return {
    title: result.title,
    preferredProvider: result.preferredProvider,
    parts: result.parts.map(part => {
      const editions = result.discoveries.get(part) ?? {};
      const { current, cover_ref, archived, reading, ...fields } = part;
      return { ...fields, editions, keys: memberKeys(part, editions) };
    }),
  };
}

function mergeRoster(previous, incoming) {
  const parts = [...previous.parts];
  for (const part of incoming.parts) {
    const index = parts.findIndex(old => sharesWork(old, part));
    if (index >= 0) {
      parts[index] = combineParts(parts[index], part);
    } else if (!parts.some(old => old.sequence != null && old.sequence === part.sequence)) {
      parts.push(part);
    }
  }
  const previousRank = SERIES_PROVIDER_ORDER.indexOf(previous.preferredProvider);
  const incomingRank = SERIES_PROVIDER_ORDER.indexOf(incoming.preferredProvider);
  // Older rosters already use the preferred title available when they were saved.
  const preferIncoming = incomingRank >= 0 &&
    (previousRank >= 0 ? incomingRank < previousRank : incomingRank === 0);
  return reconcileRoster({ ...(preferIncoming ? incoming : previous), parts });
}

async function readRoster(db, lang, keys) {
  try {
    return await db.prepare(
      `SELECT id, lang, roster_json, revision, materialized_revision
       FROM catalogue_series_rosters r
       WHERE r.lang = ? AND EXISTS (
         SELECT 1 FROM json_each(r.member_keys) saved JOIN json_each(?) candidate
           ON saved.value = candidate.value OR (
             saved.value LIKE 'title:%' AND candidate.value LIKE 'title:%'
             AND replace(replace(saved.value, '.', ''), ' ', '') =
                 replace(replace(candidate.value, '.', ''), ' ', '')
           )
       )
       ORDER BY CASE json_extract(roster_json, '$.preferredProvider')
                  WHEN 'bookbeat' THEN 0 WHEN 'audible' THEN 1 WHEN 'storytel' THEN 2 ELSE 3 END,
                id LIMIT 1`
    ).bind(lang, JSON.stringify(keys)).first();
  } catch (error) {
    if (/no such table: catalogue_series_rosters/i.test(error.message)) return undefined;
    throw error;
  }
}

async function resolveRosterBooks(db, roster, lang) {
  const aliases = [...new Set(roster.parts.flatMap(part => part.keys))];
  const { results } = await db.prepare(
    `WITH aliases AS (SELECT value FROM json_each(?))
     SELECT id, normalized_key, title, author, cover_ref, archived, reading, series_only, sort_order
     FROM books WHERE lang = ? COLLATE NOCASE AND (
       'book:' || id IN (SELECT value FROM aliases WHERE value LIKE 'book:%')
       OR replace(replace(normalized_key, '.', ''), ' ', '') IN (
         SELECT replace(replace(substr(value, instr(value, ':') + 1), '.', ''), ' ', '')
         FROM aliases WHERE value LIKE 'title:%' OR value LIKE 'work:%'
       )
     )
     ORDER BY series_only, sort_order DESC, id`
  ).bind(JSON.stringify(aliases), lang).all();

  const byAlias = new Map();
  for (const book of results) {
    for (const alias of [`book:${book.id}`, `title:${book.normalized_key}`,
      `work:${seriesWorkKey(book.title, book.author, lang)}`]) {
      if (!byAlias.has(alias)) byAlias.set(alias, book);
    }
  }
  return new Map(roster.parts.map(part => {
    const matches = part.keys.map(alias => byAlias.get(alias)).filter(Boolean);
    return [part, matches.find(book => !book.series_only) ?? matches.find(book => book.sort_order > 0) ?? matches[0]];
  }));
}

async function saveReconciledRoster(db, row) {
  const roster = reconcileRoster(JSON.parse(row.roster_json));
  const rosterJson = JSON.stringify(roster);
  if (rosterJson === row.roster_json) return row;
  const keys = [...new Set(roster.parts.flatMap(part => part.keys))];
  const updated = await db.prepare(
    `UPDATE catalogue_series_rosters SET roster_json = ?, member_keys = ?, revision = revision + 1
     WHERE id = ? AND revision = ?
     RETURNING id, lang, roster_json, revision, materialized_revision`
  ).bind(rosterJson, JSON.stringify(keys), row.id, row.revision).first();
  return updated ?? row;
}

async function materializeRoster(db, row, roster, matches) {
  const records = roster.parts.map(part => ({
    id: /^[a-z0-9][a-z0-9-]{2,23}$/.test(part.id ?? "") ? part.id : null,
    key: bookKey(part.title, part.author),
    title: part.title,
    author: part.author,
    lang: part.lang,
    cover: part.cover_urls[0] ?? null,
    description: Object.values(part.editions).find(edition => edition.description)?.description ?? null,
    aliases: matches.get(part) ? [`book:${matches.get(part).id}`, ...part.keys] : part.keys,
    availability: part.availability.filter(entry => entry.url).map(entry => ({
      ...entry,
      snapshot: part.editions[entry.provider]?.url === entry.url ? part.editions[entry.provider] : null,
    })),
  }));
  const payload = JSON.stringify(records);
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(
      `WITH parts AS (SELECT value AS part FROM json_each(?))
       INSERT INTO books (id, normalized_key, title, author, publisher, lang, description, cover_ref,
                          series_only, sort_order, created_at, checked_at, lookup_state)
       SELECT COALESCE(
                (SELECT part ->> '$.id' WHERE NOT EXISTS (SELECT 1 FROM books WHERE id = part ->> '$.id')),
                lower(hex(randomblob(12)))
              ), part ->> '$.key', part ->> '$.title', part ->> '$.author',
              '', part ->> '$.lang', part ->> '$.description', part ->> '$.cover', 1, 0, ?, ?, 'checked'
       FROM parts
       WHERE EXISTS (SELECT 1 FROM catalogue_series_rosters WHERE id = ? AND revision = ?)
         AND NOT EXISTS (
           SELECT 1 FROM books b JOIN json_each(part -> '$.aliases') alias
           WHERE alias.value = 'book:' || b.id OR alias.value = 'title:' || b.normalized_key
         )
       ON CONFLICT DO NOTHING`
    ).bind(payload, now, now, row.id, row.revision),
    db.prepare(
      `WITH parts AS (SELECT value AS part FROM json_each(?))
       INSERT INTO book_availability (book_id, provider, url, status, note, lookup_state_json)
       SELECT b.id, edition.value ->> '$.provider', edition.value ->> '$.url',
              edition.value ->> '$.status', COALESCE(edition.value ->> '$.snapshot.note', edition.value ->> '$.note'),
              CASE WHEN edition.value ->> '$.snapshot' IS NOT NULL
                   THEN json_set(edition.value -> '$.snapshot', '$.ts', ?) END
       FROM parts JOIN books b ON b.id = (
         SELECT match.id FROM books match JOIN json_each(part -> '$.aliases') alias
         WHERE alias.value = 'book:' || match.id OR alias.value = 'title:' || match.normalized_key
         ORDER BY match.series_only, (alias.key = 0) DESC,
                  (match.normalized_key = part ->> '$.key') DESC, match.id
         LIMIT 1
       )
       JOIN json_each(part -> '$.availability') edition
       WHERE (b.series_only = 1 OR edition.value ->> '$.snapshot' IS NOT NULL)
         AND EXISTS (SELECT 1 FROM catalogue_series_rosters WHERE id = ? AND revision = ?)
       ON CONFLICT (book_id, provider) DO UPDATE SET
         url = excluded.url, status = excluded.status, note = excluded.note,
         lookup_state_json = COALESCE(excluded.lookup_state_json, book_availability.lookup_state_json)
       WHERE book_availability.status IS NOT 'unavailable'
         AND (book_availability.url IS NULL OR book_availability.url = excluded.url
          OR EXISTS (SELECT 1 FROM books WHERE id = excluded.book_id AND series_only = 1 AND sort_order = 0))`
    ).bind(payload, now, row.id, row.revision),
    db.prepare(
      `WITH parts AS (SELECT value AS part FROM json_each(?))
       UPDATE books SET cover_ref = (
         SELECT part ->> '$.cover' FROM parts WHERE part ->> '$.key' = books.normalized_key
       )
       WHERE series_only = 1 AND cover_ref IS NULL
         AND normalized_key IN (SELECT part ->> '$.key' FROM parts WHERE part ->> '$.cover' IS NOT NULL)
         AND EXISTS (SELECT 1 FROM catalogue_series_rosters WHERE id = ? AND revision = ?)`
    ).bind(payload, row.id, row.revision),
    db.prepare(
      `UPDATE catalogue_series_rosters SET materialized_revision = ?
       WHERE id = ? AND revision = ?`
    ).bind(row.revision, row.id, row.revision),
  ]);
}

function matchMember(parts, keys) {
  for (const key of keys) {
    const part = parts.find(member => member.keys.includes(key));
    if (part) return part;
  }
  return null;
}

async function hydrateRoster(db, row, book, savedAvailability, save) {
  const roster = reconcileRoster(JSON.parse(row.roster_json));
  const activeKeys = memberKeys({ ...book, availability: savedAvailability });
  let matches = await resolveRosterBooks(db, roster, row.lang);
  const missing = roster.parts.some(part => !matches.get(part));
  if (save && (missing || row.materialized_revision !== row.revision)) {
    await materializeRoster(db, row, roster, matches);
    if (missing) matches = await resolveRosterBooks(db, roster, row.lang);
  }
  const availableById = new Map();
  const ids = [...new Set([...matches.values()].filter(Boolean).map(match => match.id))];
  if (ids.length) {
    const { results } = await db.prepare(
      `SELECT book_id, provider, url, status, note FROM book_availability
       WHERE book_id IN (SELECT value FROM json_each(?))`
    ).bind(JSON.stringify(ids)).all();
    for (const { book_id, ...entry } of results) {
      if (!availableById.has(book_id)) availableById.set(book_id, []);
      availableById.get(book_id).push(entry);
    }
  }
  const discoveries = new Map();
  const currentMember = matchMember(roster.parts, activeKeys);
  const parts = roster.parts.map(member => {
    const { editions, keys, id, seriesChecked, ...part } = member;
    const current = member === currentMember;
    const match = matches.get(member) ?? (current ? book : null);
    if (match) {
      part.id = match.id;
      part.cover_ref = match.cover_ref;
      part.archived = match.archived;
      part.reading = match.reading;
      part.series_only = Boolean(match.series_only);
      part.title = match.title;
      part.author = match.author;
    }
    if (current) part.current = true;
    const entries = new Map(part.availability.map(entry => [entry.provider, entry]));
    const live = availableById.get(match?.id) ?? [];
    const detailed = current && match?.id === book.id
      ? new Map(savedAvailability.map(entry => [entry.provider, entry])) : new Map();
    for (const entry of live) {
      if (entry.url || entry.status === "unavailable" || !entries.has(entry.provider)) {
        const previous = detailed.get(entry.provider);
        entries.set(entry.provider, previous?.url === entry.url ? { ...previous, ...entry } : entry);
      }
    }
    part.availability = [...entries.values()];
    discoveries.set(part, editions);
    return part;
  });
  const pending = hasUncheckedSeriesEditions(parts.map((part, index) => ({
    ...part, seriesChecked: roster.parts[index].seriesChecked,
  })));
  return { id: row.id, title: roster.title, parts, discoveries, pending };
}

// Keep membership checks and deletion in the same D1 batch as the explicit delete.
const SERIES_MEMBERSHIP = `
  WITH members AS (
    SELECT r.id AS roster_id, b.id AS book_id, b.series_only
    FROM catalogue_series_rosters r
    JOIN books b ON b.lang = r.lang COLLATE NOCASE
    WHERE EXISTS (
      SELECT 1 FROM json_each(r.member_keys) alias
      WHERE alias.value IN ('book:' || b.id, 'title:' || b.normalized_key)
        OR (substr(alias.value, 1, instr(alias.value, ':')) IN ('title:', 'work:')
            AND substr(alias.value, instr(alias.value, ':') + 1,
                       instr(alias.value, '|') - instr(alias.value, ':')) =
                substr(b.normalized_key, 1, instr(b.normalized_key, '|'))
            AND replace(replace(substr(alias.value, instr(alias.value, '|') + 1), '.', ''), ' ', '') =
                replace(replace(substr(b.normalized_key, instr(b.normalized_key, '|') + 1), '.', ''), ' ', ''))
    ) OR EXISTS (
      SELECT 1 FROM json_each(r.roster_json, '$.parts') part
      JOIN json_each(part.value, '$.availability') edition
      JOIN book_availability a ON a.book_id = b.id AND a.provider = edition.value ->> '$.provider'
                               AND a.url = edition.value ->> '$.url'
    )
  ),
  empty_rosters AS (
    SELECT m.roster_id FROM members m WHERE m.book_id = ?1 AND m.series_only = 0
    AND NOT EXISTS (
      SELECT 1 FROM members other WHERE other.roster_id = m.roster_id
        AND other.series_only = 0 AND other.book_id != m.book_id
    )
  ),
  retained_book AS (
    SELECT member.book_id FROM members member
    JOIN members kept ON kept.roster_id = member.roster_id
    WHERE member.book_id = ?1 AND kept.book_id != ?1 AND kept.series_only = 0
  )
`;

export async function deleteCatalogueBook(db, id) {
  const remove = db.prepare("DELETE FROM books WHERE id = ? RETURNING id").bind(id);
  try {
    const [, , retained, deleted] = await db.batch([
      db.prepare(`${SERIES_MEMBERSHIP}
        DELETE FROM books WHERE series_only = 1 AND id IN (
          SELECT book_id FROM members WHERE roster_id IN empty_rosters
        ) AND id NOT IN (
          SELECT book_id FROM members WHERE roster_id NOT IN empty_rosters
        )`).bind(id),
      db.prepare(`${SERIES_MEMBERSHIP}
        DELETE FROM catalogue_series_rosters WHERE id IN empty_rosters`).bind(id),
      db.prepare(`${SERIES_MEMBERSHIP}
        UPDATE books SET series_only = 1, archived = 0, reading = 0 WHERE id IN retained_book RETURNING id`).bind(id),
      db.prepare(`${SERIES_MEMBERSHIP}
        DELETE FROM books WHERE id = ?1 AND id NOT IN retained_book RETURNING id`).bind(id),
    ]);
    return retained.results[0] ?? deleted.results[0] ?? null;
  } catch (error) {
    if (/no such table: catalogue_series_rosters/i.test(error.message)) return remove.first();
    throw error;
  }
}

export async function findRosterBook(db, book) {
  const lang = book.lang.toLowerCase();
  const keys = memberKeys({ ...book, availability: [] });
  const row = await readRoster(db, lang, keys);
  if (!row) return null;
  const roster = reconcileRoster(JSON.parse(row.roster_json));
  for (const key of keys) {
    const matches = roster.parts.filter(part => part.keys.includes(key));
    if (matches.length > 1) return null;
    if (matches.length === 1) return (await resolveRosterBooks(db, roster, lang)).get(matches[0]) ?? null;
  }
  return null;
}

export async function seriesMembership(db, book, availability) {
  const keys = memberKeys({ ...book, availability });
  const row = await readRoster(db, book.lang.toLowerCase(), keys);
  if (!row) return null;
  const roster = reconcileRoster(JSON.parse(row.roster_json));
  const part = matchMember(roster.parts, keys);
  return part ? { id: row.id, title: roster.title, sequence: part.sequence } : null;
}

export async function loadSeriesRoster(db, book, availability, discover, { save, refresh, continueUnchecked = false, discoverMissing = true }) {
  const lang = book.lang.toLowerCase();
  const keys = memberKeys({ ...book, availability });
  const existing = await readRoster(db, lang, keys);
  const known = existing ? reconcileRoster(JSON.parse(existing.roster_json)) : null;
  if (existing && !refresh && (!continueUnchecked || !hasUncheckedSeriesEditions(known.parts))) {
    const row = save ? await saveReconciledRoster(db, existing) : existing;
    return hydrateRoster(db, row, book, availability, save);
  }
  if (!existing && (continueUnchecked || (!discoverMissing && !refresh))) return null;

  const result = await discover(known?.parts ?? [], known);
  if (existing === undefined || !save || !result || !result.parts.length) {
    return existing ? hydrateRoster(db, existing, book, availability, save) : result;
  }

  const incoming = reconcileRoster(snapshot(result));
  const incomingKeys = [...new Set(incoming.parts.flatMap(part => part.keys))];
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = await readRoster(db, lang, [...keys, ...incomingKeys]);
    if (latest) {
      const merged = mergeRoster(reconcileRoster(JSON.parse(latest.roster_json)), incoming);
      const aliases = [...new Set(merged.parts.flatMap(part => part.keys))];
      const update = await db.prepare(
        `UPDATE catalogue_series_rosters SET roster_json = ?, member_keys = ?, revision = revision + 1
         WHERE id = ? AND revision = ? AND EXISTS (SELECT 1 FROM books WHERE id = ?)`
      ).bind(JSON.stringify(merged), JSON.stringify(aliases), latest.id, latest.revision, book.id).run();
      if (update.meta.changes) break;
    } else {
      const providerIds = incomingKeys.filter(key => key.startsWith("provider:"));
      const identity = JSON.stringify([lang, (providerIds.length ? providerIds : incomingKeys).sort()]);
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
      const id = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
      const aliases = JSON.stringify(incomingKeys);
      const insert = await db.prepare(
        `INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM books WHERE id = ?) AND NOT EXISTS (
           SELECT 1 FROM catalogue_series_rosters r WHERE r.lang = ? AND EXISTS (
             SELECT 1 FROM json_each(r.member_keys) saved JOIN json_each(?) candidate
               ON saved.value = candidate.value
           )
         ) ON CONFLICT (id) DO NOTHING`
      ).bind(id, lang, aliases, JSON.stringify(incoming), book.id, lang, aliases).run();
      if (insert.meta.changes) break;
    }
  }
  const stored = await readRoster(db, lang, keys);
  return stored ? hydrateRoster(db, stored, book, availability, save) : result;
}

export async function optimizerSeriesMemberships(db, books) {
  let rows;
  try {
    ({ results: rows } = await db.prepare(
      `SELECT id, lang, roster_json FROM catalogue_series_rosters
       ORDER BY CASE json_extract(roster_json, '$.preferredProvider')
                  WHEN 'bookbeat' THEN 0 WHEN 'audible' THEN 1 WHEN 'storytel' THEN 2 ELSE 3 END, id`
    ).all());
  } catch (error) {
    if (/no such table: catalogue_series_rosters/i.test(error.message)) return new Map();
    throw error;
  }
  const rosters = rows.map(row => ({ ...row, roster: reconcileRoster(JSON.parse(row.roster_json)) }));
  const memberships = new Map();
  for (const book of books) {
    const keys = memberKeys(book);
    for (const row of rosters) {
      if (row.lang !== book.lang.toLowerCase()) continue;
      const member = matchMember(row.roster.parts, keys);
      if (!member) continue;
      memberships.set(book.id, { id: row.id, sequence: member.sequence });
      break;
    }
  }
  return memberships;
}
