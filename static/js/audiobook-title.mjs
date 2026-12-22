// Alternate German titles used for Tolkien's novel across print and audio editions.
export function audiobookTitle(title, author, language) {
  if (language !== "de" || !/\btolkien\b/iu.test(author)) return title;
  const normalized = title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return /^(?:der (?:kleine )?)?hobbit oder hin und zurück$|^der kleine hobbit$/u.test(normalized)
    ? "Der Hobbit" : title;
}

// A dramatization may be sold in separate recordings. Neither the format nor
// the segment number is interchangeable with the novel's series position.
export function recording(title) {
  const marker = /\s*[\[(]?\bdramati[sz]ed adaptation\b[\])]?\s*/iu;
  const dramatized = marker.test(title);
  const segment = title.match(/\(\s*(?:part\s+)?(\d+)\s+(?:of|von)\s+(\d+)\s*\)/iu);
  const suffix = dramatized && title.match(/[\])]\s*:\s*([^:]+?)\s+(\d+(?:\.\d+)?)$/u);
  const base = (suffix ? title.slice(0, suffix.index + 1) : title)
    .replace(marker, " ").replace(segment?.[0] || "", "").trim();
  return { dramatized, segment:segment ? Number(segment[1]) : 0,
    label:segment ? " (" + segment[1] + " of " + segment[2] + ")" : "",
    base, series:suffix?.[1], volume:suffix?.[2] };
}
