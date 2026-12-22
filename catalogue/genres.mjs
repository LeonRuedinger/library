export { classify, chooseGenre } from "../static/js/genre-rules.mjs";
export function genreData(entries) {
  const rows = Array.isArray(entries) ? entries : [];
  return {
    genreIds:[...new Set(rows.map(g => Number(g?.genreid)).filter(id => Number.isSafeInteger(id) && id > 0))],
    genreLabels:[...new Set(rows.map(g => typeof g === "string" ? g : g?.name)
      .filter(s => typeof s === "string" && s.length <= 140).map(s => s.trim()).filter(Boolean))]
  };
}

export async function storytelGenres(link,signal) {
  const url = new URL(link);
  const id = url.pathname.match(/\/books?\/(?:[^/]+-)?(\d+)\/?$/)?.[1];
  if (!id || !/(^|\.)storytel\.com$/i.test(url.hostname)) return [];
  const page = await fetch("https://www.storytel.com"+url.pathname,
    {redirect:"manual",signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
  if (!page.ok) return [];
  const html = await page.text();
  for (const [,body] of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let json;
    try { json = JSON.parse(body); } catch { continue; }
    for (const item of [json?.["@graph"] ?? json].flat()) {
      if (!["Book","Audiobook","AudioBook"].includes(item?.["@type"])) continue;
      if (item.url && new URL(item.url,url).pathname.replace(/\/$/,"").match(/(?:-|\/)(\d+)$/)?.[1] !== id) continue;
      const labels = genreData([item.genre].flat()).genreLabels;
      if (labels.length) return labels;
    }
  }
  return [];
}
