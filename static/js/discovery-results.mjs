// Pure functions shared by the Worker and progressive browser search.
import { validISBN } from "./isbn-pages.mjs";
import { audiobookTitle, recording } from "./audiobook-title.mjs";
import { chooseGenre } from "./genre-rules.mjs";

const priority = ["bookbeat", "storytel", "audible", "google"];
const languages = new Map(Object.entries({
  german:"de", deutsch:"de", ger:"de", deu:"de", english:"en", englisch:"en", eng:"en",
  french:"fr", italian:"it", spanish:"es", dutch:"nl",
}));

function fold(text = "") {
  return String(text ?? "").normalize("NFKD").toLowerCase().replace(/ß/g, "ss")
    .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Apply only to suggestions. Never hide a reader's existing shelf entries.
// Use explicit category/title signals, not romance, family roles or age ratings.
export function explicitSuggestion(book) {
  if (book.isErotic === true || book.erotic === true || book.isAdultContent === true) return true;
  const labels = [book.genreLabels, book.categories, book.genres, book.category, book.tags,
    book.category_ladders?.flatMap(group => group?.ladder ?? []), book.series].flat();
  const names = labels.map(label => typeof label === "string" ? label : label?.name ?? label?.title);
  const text = fold([book.title, book.subtitle, book.seriesInfo?.name,
    typeof book.series === "string" ? book.series : book.series?.name, ...names].join(" "));
  return /\b(?:erotik\w*|erotisch\w*|erotica?|porn(?:o\w*|ographic\w*)?|hardcore sex|bdsm|smut|sexgeschicht\w*|sexroman\w*|sex stories|dirty talk|horgasmus\w*)\b/u.test(text) ||
    /\b(?:(?:dauer|sau|sex|sperma|schwanz|not)geil(?:e|en|er|es|em)?|fick(?:en|t|te|st|geschicht\w*)|blowjobs?|milfs?|gangbangs?)\b/u.test(text);
}

function phrase(value) {
  return value.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function matchesTypedPhrase(row, typed) {
  // "Die D" must actually occur in the displayed title. A series label
  // like "Die Don't Love Me-Reihe" is too weak at this point in typing.
  const short = /^(?:die|der|das|ein|eine|the|a|an) \p{L}{1,2}$/u.test(typed);
  const accented = /[äöü]/u.test(typed);
  if (!short && !accented) return true;
  const fields = short ? [row.title] : [row.title, row.author, row.series];
  return fields.some(field => {
    const value = accented ? phrase(field || "") : fold(field);
    return short ? (" " + value).includes(" " + typed) : value.includes(typed);
  });
}

function seriesKey(name) {
  return fold(name).replace(/^the /, "").replace(/ (serie|series|reihe)$/, "");
}

function parse(item, provider, position) {
  const language = fold(item.language ?? item.lang).split(" ")[0];
  const lang = languages.get(language) || language;
  const author = (item.authors || item.author || "").split(/,\s*/)
    .filter(name => !/\s[—–-]\s*(translator|übersetzerin|übersetzer)$/iu.test(name)).join(", ");
  const original = audiobookTitle(item.title, author, lang);
  const omnibus = /\b(sammelband|sammelausgabe|gesamtausgabe|omnibus|box\s*set|anthologie|bundle|bände|volumes)\b|\d+\s*[-–]\s*\d+/iu.test(original);
  const edition = recording(original);
  let title = edition.base
    .replace(/\s*\(\d+(?:st|nd|rd|th) anniversary recording\)$/iu, "")
    .replace(/\s*\((?:spiegel[- ]bestseller|ungekürzt|unabridged)\)\s*$/iu, "")
    .replace(/\s*(?:[:|]|[–—])\s*(?:roman\b|dieser thriller\b|das meisterwerk\b|der neue bestseller\b).*$/iu, "").trim();
  let series = edition.series || item.series || "";
  // GraphicAudio's sequence counts individual recordings, not novels.
  let sequence = edition.dramatized ? edition.volume : item.sequence;
  // "Title (Series, 1)", "Title – Series, Book 1" and "Series, Band 1: Title".
  const suffix = title.match(/^(.+?)(?:\s*\(|\s+[–—-]\s+)([^()]+?)\s*,?\s+(?:(?:band|teil|book|folge|vol\.?)\s*)?(\d+(?:[.,]\d+)?)\)?$/iu);
  if (suffix && !omnibus) {
    title = suffix[1].trim();
    series ||= suffix[2].trim();
    sequence ??= suffix[3];
  }
  const prefix = title.match(/^(.+?)\s*,?\s+(?:(?:band|teil|book|folge|vol\.?)\s*)?(\d+(?:[.,]\d+)?)\s*[:–-]\s*(.+)$/iu);
  if (prefix && !omnibus) {
    series ||= prefix[1].trim();
    sequence ??= prefix[2];
    title = prefix[3].trim();
  }
  // Bare "Title – Series" also occurs in the library. Keep titles with
  // unrelated subtitles intact, and never turn a series name into a book title.
  if (series && !omnibus) {
    const pieces = title.split(/\s+[–—-]\s+|:\s+/u);
    if (pieces.length === 2) {
      if (seriesKey(pieces[0]) === seriesKey(series)) title = pieces[1];
      else if (seriesKey(pieces[1]) === seriesKey(series)) title = pieces[0];
    }
  }
  const number = String(sequence ?? "").replace(",", ".").trim();
  const part = /^\d+(\.\d+)?$/.test(number) ? String(Number(number)) : number;
  const key = fold(title);
  title += edition.label + (edition.dramatized ? " [Dramatized Adaptation]" : "");
  const seriesId = seriesKey(series);
  const full = fold(original);
  const isbn = validISBN(item.isbn) ? item.isbn : null;
  return { item, provider, position, author, by:fold(author), lang, title, key, full, series,
    seriesId, part, omnibus, isbn, edition };
}

// Accept a single insertion, deletion, substitution or adjacent transposition.
function near(a, b) {
  if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 1) return false;
  if (a.length > b.length) return near(b, a);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i+1] && a[i+1] === b[i] && a.slice(i+2) === b.slice(i+2));
}

function sameWork(a, b) {
  if (a.edition.dramatized !== b.edition.dramatized || a.edition.label !== b.edition.label) return false;
  if (a.lang && b.lang && a.lang !== b.lang) return false;
  if (a.omnibus !== b.omnibus || (a.part && b.part && a.part !== b.part)) return false;
  if (a.by && b.by && a.by !== b.by) return false;
  if (a.isbn && a.isbn === b.isbn) return true;
  if (!a.by || !b.by || !a.key || !b.key) return false;
  if (a.seriesId && b.seriesId && a.seriesId !== b.seriesId &&
      !(a.key === b.key && a.key.length >= 16 && (a.edition.dramatized || a.part && a.part === b.part))) return false;
  if (a.key === b.key) return true;
  if (!a.lang || !b.lang) return false;
  // An unnumbered library title may still include the series prefix.
  const comparable = (x, y) => y.series && x.key.startsWith(fold(y.series) + " ")
    ? x.key.slice(fold(y.series).length + 1) : x.key;
  const x = comparable(a, b), y = comparable(b, a);
  if (x === y) return true;
  if (x.match(/\d+/g)?.join() !== y.match(/\d+/g)?.join()) return false;
  return !a.omnibus && near(x, y);
}

// Provider strings can start with a series label. Rank the title readers see.
function titleRank(result, query, isbn) {
  if (isbn && result.isbn === isbn) return 4;
  const title = fold(result.title);
  if (!query) return 0;
  return title === query ? 3 : title.startsWith(query) ? 2 : title.includes(query) ? 1 : 0;
}

function relevance(b, q, isbn) {
  if (isbn && b.isbn === isbn) return 7;
  if (!q) return 0;
  if (b.key === q || b.full === q) return 6;
  if (b.seriesId === q) return 6;
  if (b.key.startsWith(q) || b.full.startsWith(q)) return 5;
  if (b.seriesId.startsWith(q)) return 5;
  if (b.seriesId.includes(q)) return 4;
  if (b.by.includes(q)) return 3;
  if (b.key.includes(q) || b.full.includes(q)) return 2;
  const tokens = q.split(" ");
  const withoutArticle = value => value.replace(/^(the|der|die|das) /, "");
  return near(withoutArticle(b.key), withoutArticle(q)) ||
    [b.key, b.by, b.seriesId].some(field => {
      const words = field.split(" ");
      return tokens.every(token => words.some(word => token.length === 1 ? word === token : word.startsWith(token)));
    }) ? 1 : 0;
}

function aggregate(group, q, isbn) {
  const local = group.find(b => b.provider === "library");
  const matches = group.filter(b => b !== local).sort((a,b) => priority.indexOf(a.provider) - priority.indexOf(b.provider));
  const sources = [...new Set(matches.map(b => b.provider))];
  const best = matches.reduce((a,b) => a.title.length <= b.title.length ? a : b, local || matches[0]);
  // Prefer independent agreement and title evidence over provider order.
  // Localized series labels may accompany a different-language recording.
  const labelled = [...matches, local].filter(b => b?.seriesId && b.lang === best.lang);
  const support = row => new Set(labelled.filter(b => b.seriesId === row.seriesId)
    .map(b => b.provider)).size;
  const overlap = row => row.seriesId.split(" ").filter(word => word.length > 2 &&
    best.key.split(" ").includes(word)).length;
  const series = labelled.sort((a,b) => support(b) - support(a) || overlap(b) - overlap(a))[0]
    || matches.find(b => b.series) || local;
  const editionRows = matches.filter(b => b.provider === "google");
  const editions = editionRows.map(b => b.item).filter((edition, index, list) =>
    !edition.isbn || list.findIndex(other => other.isbn === edition.isbn) === index);
  // Prefer a usable subscription link over a single-sale or incomplete duplicate.
  const quality = b => !b.item.url ? 0 : ({ included:4, credit:3, purchase:2 }[b.item.availability] || 1);
  const unique = sources.map(name => matches.filter(b => b.provider === name)
    .sort((a,b) => quality(b) - quality(a))[0]);
  const ratings = unique.map(b => b.item.rating).filter(n => n > 0 && n <= 5);
  const minutes = unique.map(b => b.item.durationMinutes).filter(n => n > 0);
  const availability = unique.filter(b => b.provider !== "google")
    .map(({provider, item}) => ({provider, status:item.availability || "unknown",
      url:item.url, rating:item.rating, durationMinutes:item.durationMinutes}));
  const shelf = !local || local.item.series_only ? null :
    local.item.reading ? "reading" : local.item.archived ? "archive" : "active";
  const genre = chooseGenre(Object.fromEntries(unique.map(b => [b.provider, {...b.item, status:"found"}])));
  const covers = [...new Set([...editionRows, ...matches].map(b => b.item.cover).filter(Boolean))];
  const identity = group.map(b => JSON.stringify([b.provider,b.item.id,b.lang,b.by,b.full,b.seriesId,b.part,b.isbn]));
  const score = Math.max(...group.map(b => relevance(b, q, isbn)));
  const part = matches.find(b => b.part)?.part || local?.part || null;
  const language = best.lang || group.find(b => b.lang)?.lang || null;
  const selected = editions.find(e => local?.isbn && e.isbn === local.isbn) ??
    editions.find(e => !local?.isbn && isbn && e.isbn === isbn) ??
    (!local?.isbn && editions.length === 1 ? editions[0] : null);
  const result = {
    key:identity[0], identities:identity, title:best.title, author:best.author || group.find(b => b.author)?.author,
    dramatized:best.edition.dramatized, segment:best.edition.segment,
    language, series:series?.series || null, sequence:part, providers:sources, availability,
    editions, isbn:local?.isbn || selected?.isbn || null, pages:local?.item.pages || selected?.pages || null,
    cover: selected?.cover || covers[0] || null, covers, coverRef:local?.item.cover_ref,
    genre:local?.item.genre || genre?.genre || null,
    description:matches.find(b => b.item.description)?.item.description,
    rating:ratings.length ? ratings.reduce((a,b) => a+b, 0) / ratings.length : null,
    durationMinutes:minutes.length ? { min:Math.min(...minutes), max:Math.max(...minutes) } : null,
    shelf, bookId:local?.item.id, action:shelf ? "open" : "add",
  };
  return { result, score, best, position:Math.min(...group.map(b => b.position)),
    series:series?.seriesId, part:part === null || !Number.isFinite(Number(part)) ? Infinity : Number(part) };
}

export function mergeSearch(query, providers, library = []) {
  const q = fold(query);
  const digits = query.replace(/[\s-]/g, "");
  const isbn = validISBN(digits) ? digits : null;
  const groups = [];
  const candidates = [];
  for (const name of priority) {
    for (const [i,item] of (providers[name]?.items || []).entries()) {
      if (!explicitSuggestion(item)) candidates.push(parse(item, name, i));
    }
  }
  // Establish numbered volumes first so provider order cannot decide ambiguous matches.
  candidates.sort((a,b) => Number(Boolean(b.lang)) - Number(Boolean(a.lang)) || Number(Boolean(b.part)) - Number(Boolean(a.part)));
  for (const row of candidates) {
    // Check every member so an underspecified record cannot bridge conflicting volumes.
    const fit = groups.filter(g => g.every(other => sameWork(row, other)));
    if (fit.length === 1) fit[0].push(row);
    else groups.push([row]);
  }
  const owned = [], discover = [];
  const local = library.map((b,i) => parse(b, "library", i));
  const attached = new Set();
  // Prefer a verified edition, then the active library over a series placeholder.
  // Never pick an arbitrary volume when an unnumbered record fits several.
  for (const book of local.sort((a,b) => Number(a.item.series_only) - Number(b.item.series_only))) {
    const fit = groups.filter(group => group.every(other => sameWork(book, other)));
    const exact = fit.filter(group => book.isbn && group.some(row => row.isbn === book.isbn));
    const selected = exact.length === 1 ? exact[0] : fit.length === 1 ? fit[0] : null;
    if (selected) {
      if (!selected.some(row => row.provider === "library")) selected.push(book);
      if (book.item.series_only || selected.includes(book)) attached.add(book);
    }
  }
  for (const book of local) {
    if (!attached.has(book) && relevance(book,q,isbn)) groups.push([book]);
  }
  const typed = phrase(query);
  const rows = groups.map(group => aggregate(group, q, isbn)).filter(({score, result}) =>
    score && matchesTypedPhrase(result, typed) && (result.shelf || !explicitSuggestion(result)));
  // Recover the volume for unnumbered editions only when the title has one
  // unambiguous series position. Never share links or ratings between formats.
  for (const row of rows) {
    if (row.result.sequence) continue;
    const volumes = new Set(rows.filter(other => other.result.sequence &&
      other.best.key === row.best.key && other.best.by && other.best.by === row.best.by &&
      other.result.language === row.result.language &&
      (!row.series || !other.series || row.series === other.series || row.result.dramatized))
      .map(other => other.result.sequence));
    if (volumes.size === 1) {
      row.result.sequence = [...volumes][0];
      row.part = Number(row.result.sequence);
    }
  }
  for (const row of rows) row.titleRank = titleRank(row.result, q, isbn);
  rows.sort((a,b) => b.titleRank - a.titleRank || Number(a.result.dramatized) - Number(b.result.dramatized) || b.score - a.score ||
    Number(b.result.language === "de") - Number(a.result.language === "de") ||
    a.part - b.part || a.result.segment - b.result.segment ||
    b.result.providers.length - a.result.providers.length || a.position - b.position);
  for (const row of rows) (row.result.shelf ? owned : discover).push(row.result);
  return { library:owned, discover };
}

// Keep stable identities across stages. Only re-rank when volume or format
// ordering matters, otherwise preserve click targets as results arrive.
export function createSearchSession(query) {
  query = query.trim().replace(/\s+/gu, " ");
  const q = fold(query);
  const digits = query.replace(/[\s-]/g, "");
  const isbn = validISBN(digits) ? digits : null;
  const providers = {};
  const library = new Map();
  let current = { library:[], discover:[] };
  return function accept(stage) {
    if (stage.query !== query) return current;
    Object.assign(providers, stage.providers);
    for (const book of stage.matches || []) library.set(book.id, book);
    const next = mergeSearch(query, providers, [...library.values()]);
    for (const section of ["library", "discover"]) {
      const remaining = new Set(next[section]);
      const kept = [];
      for (const old of current[section]) {
        const match = [...remaining].find(row => row.identities.some(id => old.identities.includes(id)));
        if (!match) continue;
        remaining.delete(match);
        kept.push({ ...match, key:old.key });
      }
      // Series searches need a final volume order even when adaptations arrive first.
      if (section === "discover" && next[section].some(row => row.dramatized || row.sequence)) {
        const keys = new Map(kept.map(row => [row.identities[0], row.key]));
        for (const row of next[section]) row.key = keys.get(row.identities[0]) ?? row.key;
      } else {
        // Preserve arrival order within each title tier, including on owned shelves.
        next[section] = kept.concat([...remaining]).sort((a,b) => titleRank(b,q,isbn) - titleRank(a,q,isbn));
      }
    }
    current = next;
    return current;
  };
}
