import { SERIES_PROVIDER_ORDER } from "./availability.mjs";
import { bookKey } from "./book-key.mjs";

function providerKey(entry) {
  if (!entry.url || !entry.provider || !URL.canParse(entry.url)) return null;
  const url = new URL(entry.url);
  const path = url.pathname.replace(/\/$/, "");
  const id = entry.provider === "audible"
    ? path.match(/\/([a-z0-9]{10})$/i)?.[1].toUpperCase()
    : path.match(/[-/](\d+)$/)?.[1];
  return `provider:${entry.provider}:${id || url.hostname + path}`;
}

function memberKeys(part, editions = {}) {
  return [...new Set([
    part.id && `book:${part.id}`,
    ...[part.title, ...Object.values(editions).map(edition => edition.title)].filter(Boolean)
      .map(title => `title:${bookKey(title, part.author)}`),
    ...part.availability.map(providerKey),
  ].filter(Boolean))];
}

function snapshot(result) {
  return {
    title: result.title,
    preferredProvider: result.preferredProvider,
    parts: result.parts.map(part => {
      const editions = result.discoveries.get(part) ?? {};
      const { current, cover_ref, ...fields } = part;
      return { ...fields, editions, keys: memberKeys(part, editions) };
    }),
  };
}

function mergeRoster(previous, incoming) {
  const parts = [...previous.parts];
  for (const part of incoming.parts) {
    const index = parts.findIndex(old => old.keys.some(key => part.keys.includes(key)));
    if (index === -1) {
      if (!parts.some(old => old.sequence != null && old.sequence === part.sequence)) parts.push(part);
      continue;
    }
    const old = parts[index];
    const providers = new Map(old.availability.map(entry => [entry.provider, entry]));
    for (const entry of part.availability) {
      if (entry.url || !providers.has(entry.provider)) providers.set(entry.provider, entry);
    }
    parts[index] = {
      ...old,
      sequence: old.sequence ?? part.sequence,
      keys: [...new Set([...old.keys, ...part.keys])],
      cover_urls: [...new Set([...part.cover_urls, ...old.cover_urls])],
      availability: [...providers.values()],
      editions: { ...old.editions, ...part.editions },
    };
  }
  const previousRank = SERIES_PROVIDER_ORDER.indexOf(previous.preferredProvider);
  const incomingRank = SERIES_PROVIDER_ORDER.indexOf(incoming.preferredProvider);
  // Older rosters already use the preferred title available when they were saved.
  const preferIncoming = incomingRank >= 0 &&
    (previousRank >= 0 ? incomingRank < previousRank : incomingRank === 0);
  return { ...(preferIncoming ? incoming : previous),
    parts: parts.sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1)) };
}

async function readRoster(db, lang, keys) {
  try {
    return await db.prepare(
      `SELECT id, roster_json, revision, materialized_revision
       FROM catalogue_series_rosters r
       WHERE r.lang = ? AND EXISTS (
         SELECT 1 FROM json_each(r.member_keys) saved JOIN json_each(?) candidate
           ON saved.value = candidate.value
       )
       ORDER BY id LIMIT 1`
    ).bind(lang, JSON.stringify(keys)).first();
  } catch (error) {
    if (/no such table: catalogue_series_rosters/i.test(error.message)) return undefined;
    throw error;
  }
}

async function materializeRoster(db, row) {
  if (row.materialized_revision === row.revision) return;
  const roster = JSON.parse(row.roster_json);
  const records = roster.parts.map(part => ({
    key: bookKey(part.title, part.author),
    title: part.title,
    author: part.author,
    lang: part.lang,
    cover: part.cover_urls[0] ?? null,
    description: Object.values(part.editions).find(edition => edition.description)?.description ?? null,
    aliases: part.keys,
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
       SELECT lower(hex(randomblob(12))), part ->> '$.key', part ->> '$.title', part ->> '$.author',
              '', part ->> '$.lang', part ->> '$.description', part ->> '$.cover', 1, 0, ?, ?, 'checked'
       FROM parts
       WHERE EXISTS (SELECT 1 FROM catalogue_series_rosters WHERE id = ? AND revision = ?)
         AND NOT EXISTS (
           SELECT 1 FROM books b JOIN json_each(part -> '$.aliases') alias
           WHERE alias.value = 'book:' || b.id OR alias.value = 'title:' || b.normalized_key
         )
       ON CONFLICT (normalized_key) DO NOTHING`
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
         ORDER BY (match.normalized_key = part ->> '$.key') DESC, match.series_only, match.id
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
          OR EXISTS (SELECT 1 FROM books WHERE id = excluded.book_id AND series_only = 1))`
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

async function hydrateRoster(db, row, book, savedAvailability) {
  const roster = JSON.parse(row.roster_json);
  const activeKeys = memberKeys({ ...book, availability: savedAvailability });
  const keys = [...new Set(roster.parts.flatMap(part => part.keys))];
  const local = new Map();
  if (keys.length) {
    const { results } = await db.prepare(
      `WITH members AS (SELECT value FROM json_each(?))
       SELECT id, normalized_key, cover_ref, series_only FROM books
       WHERE normalized_key IN (SELECT substr(value, 7) FROM members WHERE value LIKE 'title:%')
          OR id IN (SELECT substr(value, 6) FROM members WHERE value LIKE 'book:%')`
    ).bind(JSON.stringify(keys)).all();
    for (const match of results) {
      local.set(`title:${match.normalized_key}`, match);
      local.set(`book:${match.id}`, match);
    }
  }
  const availableById = new Map();
  const ids = [...new Set([...local.values()].map(match => match.id))];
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
    const { editions, keys, id, ...part } = member;
    const current = member === currentMember;
    const match = current ? book : keys.map(key => local.get(key)).find(Boolean);
    if (match) {
      part.id = match.id;
      part.cover_ref = match.cover_ref;
      part.series_only = Boolean(match.series_only);
    }
    if (current) {
      part.title = book.title;
      part.author = book.author;
      part.current = true;
    }
    const entries = new Map(part.availability.map(entry => [entry.provider, entry]));
    const live = availableById.get(match?.id) ?? [];
    const detailed = current ? new Map(savedAvailability.map(entry => [entry.provider, entry])) : new Map();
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
  return { id: row.id, title: roster.title, parts, discoveries };
}

export async function seriesMembership(db, book, availability) {
  const keys = memberKeys({ ...book, availability });
  const row = await readRoster(db, book.lang.toLowerCase(), keys);
  if (!row) return null;
  const roster = JSON.parse(row.roster_json);
  const part = matchMember(roster.parts, keys);
  return part ? { id: row.id, title: roster.title, sequence: part.sequence } : null;
}

export async function loadSeriesRoster(db, book, availability, discover, { save, refresh, discoverMissing = true }) {
  const lang = book.lang.toLowerCase();
  const keys = memberKeys({ ...book, availability });
  const existing = await readRoster(db, lang, keys);
  if (existing && !refresh) {
    if (save) await materializeRoster(db, existing);
    return hydrateRoster(db, existing, book, availability);
  }
  if (!existing && !discoverMissing && !refresh) return null;

  const result = await discover(existing ? JSON.parse(existing.roster_json).parts : []);
  if (existing === undefined || !save || !result || !result.parts.length) {
    return existing ? hydrateRoster(db, existing, book, availability) : result;
  }

  const incoming = snapshot(result);
  const incomingKeys = [...new Set(incoming.parts.flatMap(part => part.keys))];
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = await readRoster(db, lang, incomingKeys);
    if (latest) {
      const merged = mergeRoster(JSON.parse(latest.roster_json), incoming);
      const aliases = [...new Set(merged.parts.flatMap(part => part.keys))];
      const update = await db.prepare(
        `UPDATE catalogue_series_rosters SET roster_json = ?, member_keys = ?, revision = revision + 1
         WHERE id = ? AND revision = ?`
      ).bind(JSON.stringify(merged), JSON.stringify(aliases), latest.id, latest.revision).run();
      if (update.meta.changes) break;
    } else {
      const providerIds = incomingKeys.filter(key => key.startsWith("provider:"));
      const identity = JSON.stringify([lang, (providerIds.length ? providerIds : incomingKeys).sort()]);
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
      const id = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
      const aliases = JSON.stringify(incomingKeys);
      const insert = await db.prepare(
        `INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json)
         SELECT ?, ?, ?, ? WHERE NOT EXISTS (
           SELECT 1 FROM catalogue_series_rosters r WHERE r.lang = ? AND EXISTS (
             SELECT 1 FROM json_each(r.member_keys) saved JOIN json_each(?) candidate
               ON saved.value = candidate.value
           )
         ) ON CONFLICT (id) DO NOTHING`
      ).bind(id, lang, aliases, JSON.stringify(incoming), lang, aliases).run();
      if (insert.meta.changes) break;
    }
  }
  const stored = await readRoster(db, lang, keys);
  if (stored && save) await materializeRoster(db, stored);
  return stored ? hydrateRoster(db, stored, book, availability) : result;
}
