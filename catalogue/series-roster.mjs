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
  return { ...previous, parts: parts.sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1)) };
}

async function readRoster(db, lang, keys) {
  try {
    return await db.prepare(
      `SELECT id, roster_json, revision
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
       SELECT id, normalized_key, cover_ref FROM books
       WHERE normalized_key IN (SELECT substr(value, 7) FROM members WHERE value LIKE 'title:%')
          OR id IN (SELECT substr(value, 6) FROM members WHERE value LIKE 'book:%')`
    ).bind(JSON.stringify(keys)).all();
    for (const match of results) {
      local.set(`title:${match.normalized_key}`, match);
      local.set(`book:${match.id}`, match);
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
    }
    if (current) {
      part.title = book.title;
      part.author = book.author;
      part.current = true;
      const entries = new Map(part.availability.map(entry => [entry.provider, entry]));
      for (const entry of savedAvailability) {
        if (entry.url || entry.status === "unavailable" || !entries.has(entry.provider)) entries.set(entry.provider, entry);
      }
      part.availability = [...entries.values()];
    }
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

export async function loadSeriesRoster(db, book, availability, discover, { save, refresh }) {
  const lang = book.lang.toLowerCase();
  const keys = memberKeys({ ...book, availability });
  const existing = await readRoster(db, lang, keys);
  if (existing && !refresh) return hydrateRoster(db, existing, book, availability);

  const result = await discover(existing ? JSON.parse(existing.roster_json).parts : []);
  if (existing === undefined || !save || !result || result.parts.length < 2) {
    return existing ? hydrateRoster(db, existing, book, availability) : result;
  }

  const incoming = snapshot(result);
  const incomingKeys = [...new Set(incoming.parts.flatMap(part => part.keys))];
  const latest = await readRoster(db, lang, incomingKeys) ?? existing;
  if (latest) {
    const merged = mergeRoster(JSON.parse(latest.roster_json), incoming);
    const aliases = [...new Set(merged.parts.flatMap(part => part.keys))];
    await db.prepare(
      `UPDATE catalogue_series_rosters SET roster_json = ?, member_keys = ?, revision = revision + 1
       WHERE id = ? AND revision = ?`
    ).bind(JSON.stringify(merged), JSON.stringify(aliases), latest.id, latest.revision).run();
  } else {
    const providerIds = incomingKeys.filter(key => key.startsWith("provider:"));
    const identity = JSON.stringify([lang, (providerIds.length ? providerIds : incomingKeys).sort()]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
    const id = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
    const aliases = JSON.stringify(incomingKeys);
    await db.prepare(
      `INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json)
       SELECT ?, ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM catalogue_series_rosters r WHERE r.lang = ? AND EXISTS (
           SELECT 1 FROM json_each(r.member_keys) saved JOIN json_each(?) candidate
             ON saved.value = candidate.value
         )
       ) ON CONFLICT (id) DO NOTHING`
    ).bind(id, lang, aliases, JSON.stringify(incoming), lang, aliases).run();
  }
  const stored = await readRoster(db, lang, keys);
  return stored ? hydrateRoster(db, stored, book, availability) : result;
}
