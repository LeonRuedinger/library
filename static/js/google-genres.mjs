// Treat general shelving labels and age groups as insufficient evidence.
const rules = [
  ["Romantasy", /\b(romantasy|romantic fantasy|fantasy romance)\b/u],
  ["Fantasy", /\b(fantasy|fantastik|fantasyliteratur)\b/u],
  ["Romance", /\b(romance|romances|liebesroman[e]?|liebesgeschichten)\b/u],
  ["Thriller", /\b(thrillers?|psychothriller|suspense)\b/u],
  ["Krimi", /\b(krimis?|kriminalroman[e]?|mystery|detective|crime fiction)\b/u],
  ["Science-Fiction", /\b(science fiction|sci fi|dystopi(?:a|an|en?))\b/u],
  ["Horror", /\bhorror\b/u],
  ["Historische Romane", /\b(historical fiction|fiction historical|historische[rn]? romane?)\b/u],
  ["Biografie", /\b(biography|autobiography|memoirs?|(?:auto)?biogra[fp]h?ien?)\b/u],
  ["Sachbuch", /\b(non ?fiction|sachbuch)\b/u],
];

export function googleGenre(info = {}) {
  const labels = [...new Set([info.mainCategory, ...(Array.isArray(info.categories) ? info.categories : [])]
    .filter(value => typeof value === "string").map(value => value.trim()).filter(Boolean))];
  const genres = new Set();
  for (const label of labels) {
    const text = label.toLowerCase().replace(/[^\p{L}]+/gu, " ").trim();
    const matches = rules.filter(([, pattern]) => pattern.test(text)).map(([genre]) => genre);
    if (matches.includes("Romantasy") || (matches.includes("Fantasy") && matches.includes("Romance"))) {
      genres.add("Romantasy");
      continue;
    }
    for (const genre of matches) genres.add(genre);
  }
  if (genres.size > 1) genres.delete("Sachbuch");
  if (genres.has("Romantasy")) {
    genres.delete("Fantasy");
    genres.delete("Romance");
  }
  const genre = genres.size === 1 ? [...genres][0] : null;
  return { labels, genre, status: genre ? "mapped" : genres.size ? "ambiguous" : labels.length ? "unmapped" : "missing" };
}

// Do not borrow categories from another edition or from Google's first unrelated hit.
export function isbnGenre(items, isbn) {
  const editions = items.map(item => item?.volumeInfo).filter(info =>
    Array.isArray(info?.industryIdentifiers) && info.industryIdentifiers.some(id =>
      id?.type === "ISBN_13" && id.identifier === isbn));
  return googleGenre({ categories: editions.flatMap(info => googleGenre(info).labels) });
}
