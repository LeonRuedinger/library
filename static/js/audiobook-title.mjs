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

// Audible puts the series in either field. Strip a numbered label only
// when it agrees with the structured series, never an arbitrary subtitle.
export function audibleVolume(title, subtitle, series) {
  const clean = value => String(value || "").normalize("NFKC").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const name = clean(series?.title);
  const primary = String(title || "").trim();
  const secondary = String(subtitle || "").trim();
  if (!name) return primary;
  function isLabel(value) {
    const label = clean(value);
    if (label === name) return true;
    if (!label.startsWith(name + " ")) return false;
    const number = label.slice(name.length + 1).match(/^(?:(?:book|band|teil|folge|volume|vol) )?(\d+)$/u);
    return !!number && (!series.sequence || Number(series.sequence) === Number(number[1]));
  }
  // Volume one can be named after the series. Audible also uses subtitles
  // for edition labels, which are not the title of a different volume.
  if (clean(primary) === name && Number(series.sequence) === 1 &&
      /^(?:(?:book|band|teil|volume|vol) (?:1|one|eins)|(?:[0-9]+(?:st|nd|rd|th) )?anniversary (?:edition|recording)|unabridged|ungekürzt)$/u.test(clean(secondary))) {
    return primary;
  }
  if (secondary && isLabel(primary) && !isLabel(secondary) &&
      !/^(?:unabridged|ungekürzt|a novel|roman)$/iu.test(secondary)) return secondary;
  const pieces = primary.split(/\s+[–—-]\s+|:\s+/u);
  if (pieces.length === 2) {
    if (isLabel(pieces[1])) return pieces[0];
    if (isLabel(pieces[0])) return pieces[1];
  }
  return primary;
}
