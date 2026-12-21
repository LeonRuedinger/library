// Canonical values stay the same when the interface language changes.
export const genres = {
  Fantasy:"Fantasy", Romantasy:"Romantasy", Romance:"Romance", RomCom:"RomCom",
  Thriller:"Thriller", Krimi:"Crime", Horror:"Horror", "Science-Fiction":"Science fiction",
  "Historische Romane":"Historical fiction", Gegenwartsliteratur:"Contemporary fiction",
  Klassiker:"Classics", Drama:"Drama", Lyrik:"Poetry", Kurzgeschichten:"Short stories",
  Biografie:"Biography", Sachbuch:"Nonfiction", "True Crime":"True crime", Sonstiges:"Other"
};

export function genreField(book, lang) {
  const de = lang === "de";
  const label = document.createElement("label");
  label.className = "genre-field";
  label.append("Genre");
  const select = document.createElement("select");
  select.name = "genre";
  select.add(new Option(de ? "Genre auswählen" : "Choose a genre", ""));
  for (const [value,en] of Object.entries(genres)) select.add(new Option(de ? value : en, value));
  if (book.genre && !Object.hasOwn(genres,book.genre)) select.add(new Option(book.genre, book.genre));
  select.value = book.genre || "";
  const hint = document.createElement("small");
  const source = {bookbeat:"BookBeat",audible:"Audible",storytel:"Storytel"}[book.genre_source];
  function update() {
    hint.textContent = !select.value && book.genre_source === "review"
      ? (de ? "Bitte prüfen · keine eindeutige Zuordnung" : "Review needed · no clear match")
      : !select.value ? (de ? "Optional · Gesamtwertung bleibt möglich" : "Optional · eligible for overall voting")
      : source && select.value === book.genre ? (de ? "Automatisch erkannt über " : "Suggested by ") + source
      : (de ? "Manuell ausgewählt" : "Selected manually");
  }
  select.onchange = update;
  update();
  label.append(select,hint);
  return label;
}
