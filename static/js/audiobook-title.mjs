// Alternate German titles used for Tolkien's novel across print and audio editions.
export function audiobookTitle(title, author, language) {
  if (language !== "de" || !/\btolkien\b/iu.test(author)) return title;
  const normalized = title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return /^(?:der (?:kleine )?)?hobbit oder hin und zurück$|^der kleine hobbit$/u.test(normalized)
    ? "Der Hobbit" : title;
}
