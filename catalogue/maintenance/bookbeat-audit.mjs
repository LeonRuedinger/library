// Run from any directory with Node 22+ and a logged-in Wrangler session.
import { execSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { googleGenre } from "../../static/js/google-genres.mjs";

export const sql = `SELECT b.title, b.author, b.lang, b.genre,
  CASE WHEN b.archived = 1 THEN 'read' WHEN b.reading = 1 THEN 'reading' ELSE 'unread' END AS shelf,
  a.url FROM books b LEFT JOIN book_availability a
  ON a.book_id = b.id AND a.provider = 'bookbeat'
  WHERE b.series_only = 0 ORDER BY b.id`.replace(/\s+/g, " ");

export const allLinksSql = `SELECT b.id, b.title, b.author, b.lang, b.genre,
  CASE WHEN b.archived = 1 THEN 'read' WHEN b.reading = 1 THEN 'reading' ELSE 'unread' END AS shelf,
  MAX(CASE WHEN a.provider='bookbeat' THEN a.url END) AS bookbeat,
  MAX(CASE WHEN a.provider='audible' THEN a.url END) AS audible,
  MAX(CASE WHEN a.provider='storytel' THEN a.url END) AS storytel
  FROM books b LEFT JOIN book_availability a ON b.id=a.book_id
  WHERE b.series_only=0 GROUP BY b.id ORDER BY b.id`.replace(/\s+/g," ");

export function readD1(allLinks = false) {
  // All command arguments are fixed. No user or database values enter the shell.
  const output = execSync(`npx --yes wrangler@4 d1 execute library-catalogue-dev --remote --json --command "${allLinks ? allLinksSql : sql}"`,
    { cwd: fileURLToPath(new URL("../", import.meta.url)),
      timeout: 60000, stdio: ["ignore","pipe","inherit"], encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const [query] = JSON.parse(output.trim());
  if (!query?.success || !Array.isArray(query.results)) throw Error("Unexpected Wrangler D1 response");
  return query.results;
}

export function bookbeatId(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !/(^|\.)bookbeat\.com$/i.test(url.hostname)) return null;
    return url.pathname.match(/\/book\/(?:[^/]+-)?(\d+)\/?$/i)?.[1] ?? null;
  } catch { return null; }
}

export function inspectBook(data, id) {
  const book = data?.book ?? data;
  if (!book || typeof book !== "object" || Array.isArray(book)) return {status:"unexpected_response"};
  if (book.id != null && String(book.id) !== id) return {status:"id_mismatch"};
  const labels = new Set(), fields = {};
  function visit(value, path, inside = false) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, path + "[]", inside);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        const next = path ? path + "." + key : key;
        if (/genre|categor|subject|thema|bisac/i.test(key)) {
          fields[next] = JSON.stringify(item).slice(0, 1200);
          visit(item, next, true);
        } else if (inside && /^(name|title|label|displayname|value|text|children|items)$/i.test(key)) {
          visit(item, next, true);
        } else if (!inside && /^(book|_embedded|metadata|data)$/i.test(key)) visit(item, next);
      }
    } else if (inside && typeof value === "string" && /\p{L}/u.test(value) &&
               value.length <= 120 && !value.includes("://")) labels.add(value.trim());
  }
  visit(data, "");
  const result = googleGenre({ categories:[...labels] });
  return { ...result, status: labels.size ? result.status : Object.keys(fields).length ? "fields_without_labels" : "no_known_field",
    providerTitle:book.title, fields, keys:Object.keys(book) };
}

export async function edge(id) {
  const response = await fetch("https://edge.bookbeat.com/api/books/49/" + id, {
    headers: { "User-Agent":"library-audiobook-lookup/1.0", Accept:"application/json" },
    redirect:"error", signal:AbortSignal.timeout(12000)
  });
  if (!response.ok) return { status:"http_" + response.status };
  return inspectBook(await response.json(), id);
}

export async function audit(rows, lookup = edge, pause = delay, save) {
  const ids = [...new Set(rows.map(row => bookbeatId(row.url)).filter(Boolean))];
  const results = new Map();
  let stopped = null;
  if (save && ids.length) save(reportFor(rows, ids, results, "in_progress"));
  for (const id of ids) {
    if (results.size) await pause(500);
    try {
      const result = await lookup(id);
      results.set(id, result);
      if (/^http_(401|403|429|5\d\d)$/.test(result.status)) stopped = result.status;
    } catch (error) {
      stopped = error.cause?.code || error.name;
      results.set(id, {status:"request_failed"});
    }
    if (save && !stopped && results.size < ids.length) save(reportFor(rows, ids, results, "in_progress"));
    if (stopped) break;
  }
  const report = reportFor(rows, ids, results, stopped);
  save?.(report);
  return report;
}

function reportFor(rows, ids, results, stopped) {
  const counts = {}, languages = Object.create(null), labels = Object.create(null), keys = new Set();
  const books = rows.map(({url,...book}) => {
    const id = bookbeatId(url);
    const result = results.get(id) ?? {status:id ? "not_checked" : url ? "unrecognized_url" : "no_link"};
    const {keys: names = [], genre: suggestedGenre, ...details} = result;
    for (const key of names) keys.add(key);
    for (const label of result.labels ?? []) labels[label] = (labels[label] ?? 0) + 1;
    const group = languages[book.lang] ??= {};
    for (const obj of [counts, group]) obj[result.status] = (obj[result.status] ?? 0) + 1;
    return {...book, id, ...details, suggestedGenre};
  });
  return {summary:{total:books.length, linked:books.filter(b => b.id).length,
    distinctIds:ids.length, attempted:results.size, stopped, counts, languages,
    withLabels:books.filter(b => b.labels?.length).length, multipleLabels:books.filter(b => b.labels?.length > 1).length},
    labels, responseKeys:[...keys].sort(), books};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = resolve("bookbeat-genres.json");
  console.error("Starting Wrangler and reading remote D1 (60 second timeout)…");
  let rows;
  try {
    rows = readD1();
  } catch (error) {
    console.error("D1 read failed:", error.code ?? error.message.split("\n")[0]);
    console.error("Run npx wrangler@4 whoami and, if signed out, npx wrangler@4 login. Then retry.");
    process.exit(1);
  }
  console.error(`Read ${rows.length} books. Saving progress to ${output}`);
  const report = await audit(rows, edge, delay, snapshot => {
    const temp = output + ".tmp";
    writeFileSync(temp, JSON.stringify(snapshot, null, 2), "utf8");
    renameSync(temp, output);
    console.error(`BookBeat ${snapshot.summary.attempted}/${snapshot.summary.distinctIds} saved`);
  });
  console.log(report.summary, output);
  if (report.summary.stopped) process.exitCode = 1;
}
