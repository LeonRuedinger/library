// Edition metadata belongs to the scan, independently of audiobook searches.
const scannedEditions = new WeakMap();
function setEntryEdition(entry, book) {
  scannedEditions.delete(entry);
  entry.querySelector(".scanned-edition")?.remove();
  if (!book?.isbn) return;
  const {isbn, pages} = book;
  scannedEditions.set(entry,{isbn,...(pages && {pages})});
  const label = document.createElement("div");
  label.className = "scanned-edition";
  const de = document.documentElement.lang === "de";
  label.textContent = "ISBN " + isbn + (pages ? " · " + pages + (de ? " Seiten" : " pages") : "");
  const clear = document.createElement("button");
  clear.type = "button";
  clear.textContent = de ? "ISBN entfernen" : "Remove ISBN";
  clear.onclick = () => setEntryEdition(entry,null);
  label.append(clear);
  entry.querySelector(".book-entry-fields").prepend(label);
}

const availabilityPreviews = new WeakMap();
const coverSearches = new WeakMap();

// The list of book entries inside the form (add, collapse, summaries, covers).
const entries = document.getElementById("book-entries");
const addButton = document.getElementById("add-book");

function updateBookNumbers() {
  entries.querySelectorAll(".book-entry").forEach((entry, index) => {
    entry.querySelector(".entry-number").textContent = catalogueText("Book {n}", { n: index + 1 });
    updateEntrySummary(entry);
  });
}

function updateEntrySummary(entry) {
  const title = entry.querySelector('[name="title"]').value.trim();
  const author = entry.querySelector('[name="author"]').value.trim();
  const lang = entry.querySelector('[name="lang"]').value;
  const summary = entry.querySelector(".entry-summary");

  if (entry.classList.contains("review")) {
    const matches = availabilityPreviews.get(entry)?.matches || [];
    const sequence = window.preferredAudiobookSeries(matches)?.sequence;
    const ratings = matches.map(item => Number(item.rating)).filter(n => n > 0 && Number.isFinite(n));
    const tags = createElement("span", "entry-tags");
    if (sequence != null) tags.append(createElement("span", "", (germanEntry ? "Teil " : "Part ") + sequence));
    if (ratings.length) {
      const average = ratings.reduce((a,b) => a+b, 0) / ratings.length;
      const rating = createElement("span", "entry-rating", average.toLocaleString(document.documentElement.lang, {minimumFractionDigits:1, maximumFractionDigits:1}));
      rating.prepend(createElement("b", "", "★"));
      tags.append(rating);
    }
    const bio = createElement("span", "entry-bio");
    bio.append(createElement("strong", "", title), createElement("span", "", author));
    summary.replaceChildren(bio, tags);
    return;
  }
  summary.textContent = (title || author)
    ? [title, author].filter(Boolean).join(" — ")
    : catalogueText("New book");
  summary.textContent += ` · ${lang === "de" ? "DE" : "EN"}`;
}

function setEntryCollapsed(entry, collapsed) {
  if (collapsed) entry.classList.remove("editing");
  if (entry.classList.contains("review")) showEntryDetails(entry);
  entry.classList.toggle("collapsed", collapsed);
  entry.querySelector(".entry-toggle")
    .setAttribute("aria-expanded", String(!collapsed));
}

function clearCoverPreview(entry) {
  const preview = entry.querySelector(".cover-preview");
  if (preview) {
    preview.innerHTML = "";
    preview.style.display = "none";
  }
  entry.dataset.compressedCover = "";

  const thumbnail = entry.querySelector(".entry-cover");
  if (thumbnail) {
    thumbnail.removeAttribute("src");
    thumbnail.style.display = "none";
  }
}

// Shrinks the chosen image and keeps it as a JPEG data URL.
function setupCoverInput(entry) {
  const coverInput = entry.querySelector('input[name="cover"]');
  if (!coverInput) return;
  const coverPreview = entry.querySelector(".cover-preview");

  coverInput.addEventListener("change", async () => {
    coverPreview.innerHTML = "";
    coverPreview.style.display = "none";
    entry.dataset.compressedCover = "";

    const file = coverInput.files[0];
    if (!file) return;

    try {
      const compressedCover = await compressBookCover(file);
      if (coverInput.files[0] !== file) return;
      entry.dataset.compressedCover = compressedCover;

      const preview = document.createElement("img");
      preview.src = compressedCover;
      coverPreview.appendChild(preview);
      coverPreview.style.display = "block";

      // thumbnail on the collapsed card
      const thumbnail = entry.querySelector(".entry-cover");
      thumbnail.src = compressedCover;
    } catch (error) {
      if (coverInput.files[0] !== file) return;
      (window.catalogueNotice ?? window.alert)(error.message);
      coverInput.value = "";
    }
  });
}

function entryLookupMetadata(entry) {
  return {
    title: entry.querySelector('[name="title"]').value.trim(),
    author: entry.querySelector('[name="author"]').value.trim(),
    language: entry.querySelector('[name="lang"]').value,
  };
}

function scanIcon(key) {
  const paths = {
    x:'M6 6l12 12M18 6L6 18',
    down:'M5 9l7 7 7-7',
    edit:'M15 5l4 4M4 20l5-1L21 7l-4-4L5 15z',
    scan:'M3 8V4h5m8 0h5v4m0 8v4h-5m-8 0H3v-4M7 8v8m3-8v8m4-8v8m3-8v8',
    tick:'M4 12l5 5L20 6',
    plus:'M4 12h16M12 4v16',
    book:'M3 5q5-2 9 1 4-3 9-1v14q-4-2-9 1-4-3-9-1zM12 6v14',
  };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("scan-icon");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[key]);
  svg.append(path);
  return svg;
}

const germanEntry = document.documentElement.lang === "de";
function showEntryDetails(entry) {
  const panel = entry.querySelector(".entry-details");
  if (!panel) return;
  const book = availabilityPreviews.get(entry);
  const edition = scannedEditions.get(entry);
  const meta = entryLookupMetadata(entry);
  const series = window.preferredAudiobookSeries(book?.matches || []);
  const publisher = entry.querySelector('[name="publisher"]').value;
  const minutes = (book?.matches || []).map(match => Number(match.durationMinutes)).filter(n => n > 0 && Number.isFinite(n));
  const duration = value => {
    const hours = Math.floor(value / 60);
    return (hours ? hours + (germanEntry ? " Std. " : " h ") : "") + value % 60 + (germanEntry ? " Min." : " min");
  };
  const min = Math.min(...minutes), max = Math.max(...minutes);
  const runtime = !minutes.length ? null : max - min > 10
    ? duration(min) + " – " + duration(max) : duration(Math.round((min + max) / 2));
  const info = createElement("div", "entry-info");
  for (const [label, value] of [
    [germanEntry ? "Reihe" : "Series", series?.title],
    [germanEntry ? "Hörbuchdauer" : "Runtime", runtime],
    [germanEntry ? "Umfang" : "Length", edition?.pages && edition.pages + (germanEntry ? " Seiten" : " pages")],
    [germanEntry ? "Sprache" : "Language", meta.language === "de" ? "Deutsch" : "English"],

  ]) {
    if (!value) continue;
    const field = createElement("div");
    field.append(createElement("small", "", label), createElement("strong", "", String(value)));
    info.append(field);
  }
  const actions = createElement("div", "entry-detail-actions");
  actions.append(createElement("small", "entry-publisher", [publisher, book?.year].filter(Boolean).join(" · ")));
  if (book?.matches) actions.append(window.entryProviderIcons(book.matches));
  const edit = createElement("button", "entry-edit", germanEntry ? "Bearbeiten" : "Edit");
  edit.prepend(scanIcon("edit"));
  edit.type = "button";
  edit.onclick = () => {
    entry.classList.add("editing");
    entry.querySelector('[name="title"]').focus();
    showCoverChoices(entry);
  };
  actions.append(edit);
  panel.replaceChildren(info);
  if (book?.lookupFailed) panel.append(catalogueText("Availability could not be checked. Try again."));
  else if (book && !book.matches) panel.append(catalogueText("Checking audiobook availability…"));
  panel.append(actions);
}

function setupEntryDetails(entry) {
  if (!window.catalogueConfig) return;
  entry.classList.remove("review", "editing");
  entry.querySelector(".entry-chevron").replaceChildren(scanIcon("down"));
  entry.querySelector(".entry-details")?.remove();
  entry.querySelector(".entry-done")?.remove();
  const fields = entry.querySelector(".book-entry-fields");
  fields.before(createElement("div", "entry-details entry-lookup"));
  const done = createElement("button", "entry-action entry-done", germanEntry ? "Fertig" : "Done");
  done.type = "button";
  done.onclick = () => {
    if (![...fields.querySelectorAll("input")].every(input => input.reportValidity())) return;
    entry.classList.remove("editing");
    showEntryDetails(entry);
    entry.querySelector(".entry-toggle").focus();
  };
  fields.append(done);
}

function resetEntryLookup(entry) {
  const panel = entry.querySelector(".book-entry-fields .entry-lookup");
  if (!panel) return;
  availabilityPreviews.delete(entry);
  const button = entry.querySelector(".entry-run-lookup");
  button.hidden = false;
  button.disabled = !entryLookupMetadata(entry).title;
  panel.querySelector(".entry-lookup-results").replaceChildren();
  panel.querySelector(".entry-lookup-details").replaceChildren();
  const summary = entry.querySelector(".entry-provider-summary");
  summary.replaceChildren();
  summary.hidden = true;
  updateEntrySummary(entry);
}

function applyEntryLookup(entry, book, data) {
  availabilityPreviews.set(entry, book);
  entry.classList.add("review");
  updateScanToolbar(true);
  updateEntrySummary(entry);
  if (!data) return;
  book.results = data;
  book.matches = ["audible", "storytel", "bookbeat"].map(provider => {
    const result = data[provider];
    if (result?.status === "found") return { ...result, provider, status: result.availability };
    return { provider, status: ["not_found", "review"].includes(result?.status) ? "none" : "unknown" };
  });
  updateEntrySummary(entry);
  showEntryDetails(entry);
  const summary = entry.querySelector(".entry-provider-summary");
  summary.replaceChildren(...window.entryProviderIcons(book.matches).children);
  summary.hidden = false;
  entry.querySelector(".entry-run-lookup").hidden = !book.lookupFailed;
  entry.querySelector(".entry-run-lookup").disabled = false;
  checkAudiobookAvailability(book, entry.querySelector(".entry-lookup-results"),
    entry.querySelector(".entry-lookup-details"), data);
}

function setupEntryLookup(entry) {
  const button = entry.querySelector(".entry-run-lookup");
  if (!button) return;
  resetEntryLookup(entry);
  const inputs = entry.querySelectorAll('[name="title"], [name="author"], [name="lang"]');
  for (const input of inputs) {
    input.addEventListener("input", () => {
      if (availabilityPreviews.has(entry)) resetEntryLookup(entry);
      button.disabled = !entryLookupMetadata(entry).title;
    });
  }
  button.addEventListener("click", async () => {
    for (const input of inputs) {
      if (!input.reportValidity()) return;
    }
    const book = entryLookupMetadata(entry);
    availabilityPreviews.set(entry, book);
    button.disabled = true;
    const feedback = entry.querySelector(".entry-lookup-results");
    feedback.textContent = catalogueText("Checking audiobook availability…");
    book.availabilityCheck = checkAudiobookAvailability(book);
    const data = await book.availabilityCheck;
    if (!entry.isConnected || availabilityPreviews.get(entry) !== book) return;
    button.disabled = false;
    if (data) {
      if (!coverSearches.has(entry) && !entry.querySelector('[name="cover"]').files.length) startEntryCovers(entry, book);
      applyEntryLookup(entry, book, data);
      setEntryCollapsed(entry, true);
    } else {
      feedback.textContent = catalogueText("Availability could not be checked. Try again.");
    }
  });
}

function resetOnlineCoverSearch(entry) {
  coverSearches.get(entry)?.controller.abort();
  coverSearches.delete(entry);
  entry.querySelector(".entry-cover-options")?.remove();
  const status = entry.querySelector(".entry-cover-status");
  if (status) status.textContent = "";
}

function showCoverChoices(entry) {
  const state = coverSearches.get(entry);
  if (!state || (entry.classList.contains("review") && !entry.classList.contains("editing"))) return;
  for (const [cover, source] of state.options) {
    if (state.rendered.has(cover)) continue;
    state.rendered.add(cover);
    const button = createElement("button", "entry-choice");
    button.type = "button";
    button.title = source;
    button.dataset.url = cover;
    button.setAttribute("aria-label", source + " " + state.rendered.size);
    button.setAttribute("aria-pressed", String(state.selected === cover));
    button.onclick = () => trackCover(entry, state.choose(cover));
    state.list.append(button);
    fetchCoverBlob({ cover }, state.controller.signal).then(blob => {
      if (!button.isConnected) return;
      const image = createElement("img");
      image.alt = "";
      image.onload = image.onerror = () => URL.revokeObjectURL(image.src);
      image.src = URL.createObjectURL(blob);
      button.append(image);
    }).catch(() => button.remove());
  }
}

function trackCover(entry, task) {
  const state = coverSearches.get(entry);
  state.pending = task;
  task.catch(error => {
    if (!state.controller.signal.aborted) entry.querySelector(".entry-cover-status").textContent = error.message;
  }).finally(() => {
    if (state.pending === task) state.pending = null;
  });
}

function startEntryCovers(entry, book) {
  trackCover(entry, loadEntryCovers(entry, book));
}

async function loadEntryCovers(entry, book) {
  resetOnlineCoverSearch(entry);
  const input = entry.querySelector('[name="cover"]');
  const feedback = entry.querySelector(".entry-cover-status");
  const list = createElement("div", "entry-cover-options");
  feedback.after(list);
  const controller = new AbortController();
  const { signal } = controller;
  const options = new Map();
  const state = { controller, options, list, rendered: new Set(), choose };
  coverSearches.set(entry, state);
  const add = (url, source) => {
    if (!url || signal.aborted) return;
    const cover = url.replace(/^http:\/\//i, "https://");
    if (!options.has(cover)) options.set(cover, source);
    return cover;
  };
  const initial = add(book.cover, "ISBN");
  for (const url of book.covers || []) add(url, "ISBN");
  async function choose(cover, automatic = false) {
    if (automatic && (input.files.length || state.manual)) return;
    if (!automatic) state.manual = true;
    const attempt = state.attempt = {};
    const valid = () => entry.isConnected && state.attempt === attempt && !signal.aborted;
    feedback.textContent = catalogueText("Searching for a cover…");
    try {
      if (!await attachCover({ cover, isbn: book.isbn }, input, signal, valid)) return;
      state.selected = cover;
      [...list.children].forEach(button => button.setAttribute("aria-pressed", String(button.dataset.url === cover)));
      feedback.textContent = "";
      return true;
    } catch (error) {
      if (valid()) feedback.textContent = error.message;
    }
  }
  const providers = Promise.resolve(book.availabilityCheck).then(data => {
    for (const key of ["bookbeat", "audible", "storytel"]) {
      if (data?.[key]?.status === "found") add(data[key].cover, key);
    }
    if (!signal.aborted) showCoverChoices(entry);
  });
  if (initial && await choose(initial, true)) return;
  if (signal.aborted || state.manual) return;
  feedback.textContent = catalogueText("Searching for a cover…");
  try {
    const result = await searchOnlineCover(book, signal);
    for (const item of result?.covers || (result ? [result] : [])) add(item.cover, item.source);
  } catch (error) {
    if (!signal.aborted && !state.manual) feedback.textContent = error.message;
  }
  if (signal.aborted) return;
  showCoverChoices(entry);
  const tried = new Set([initial]);
  async function tryAvailableCovers() {
    for (const cover of options.keys()) {
      if (state.manual || signal.aborted || input.files.length) return true;
      if (tried.has(cover)) continue;
      tried.add(cover);
      if (await choose(cover, true)) return true;
    }
  }
  if (await tryAvailableCovers()) return;
  await providers;
  if (await tryAvailableCovers()) return;
  if (!signal.aborted && !state.manual) feedback.textContent = catalogueText("No cover found for this title.");
}

function setupOnlineCoverSearch(entry) {
  if (!window.catalogueConfig) return;
  resetOnlineCoverSearch(entry);
  const input = entry.querySelector('[name="cover"]');
  input.addEventListener("change", event => {
    const state = coverSearches.get(entry);
    if (!state || !event.isTrusted) return;
    state.manual = true;
    state.attempt = null;
    state.pending = null;
    state.selected = null;
    for (const button of state.list.children) button.setAttribute("aria-pressed", "false");
    entry.querySelector(".entry-cover-status").textContent = "";
  });
  for (const field of entry.querySelectorAll('[name="title"], [name="author"], [name="lang"]')) {
    field.addEventListener("input", () => resetOnlineCoverSearch(entry));
    field.addEventListener("change", event => {
      const book = entryLookupMetadata(entry);
      if (event.isTrusted && book.title && book.author && !input.files.length) startEntryCovers(entry, book);
    });
  }
}

function setupEntry(entry) {
  setupEntryDetails(entry);
  entry.addEventListener("invalid", () => {
    if (entry.classList.contains("review")) entry.classList.add("editing");
    setEntryCollapsed(entry, false);
  }, true);
  entry.querySelector(".entry-toggle").addEventListener("click", () => {
    setEntryCollapsed(entry, !entry.classList.contains("collapsed"));
  });

  entry.querySelectorAll("input:not([type='file']), select").forEach(input => {
    input.addEventListener("input", () => updateEntrySummary(entry));
    input.addEventListener("change", () => updateEntrySummary(entry));
  });

  setupCoverInput(entry);
  setupEntryLookup(entry);
  setupOnlineCoverSearch(entry);
  updateEntrySummary(entry);
}

// Back to a single empty entry (after a successful submission).
function resetBookEntries() {
  entries.querySelectorAll(".book-entry:not(:first-child)").forEach(entry => {
    resetOnlineCoverSearch(entry);
    entry.remove();
  });
  if (window.catalogueConfig) updateScanToolbar(false);

  const first = entries.querySelector(".book-entry");
  setEntryEdition(first,null);
  first.classList.remove("review", "editing");
  resetEntryLookup(first);
  resetOnlineCoverSearch(first);
  clearCoverPreview(first);
  setEntryCollapsed(first, false);
  updateBookNumbers();
}

function collectBooks() {
  return [...entries.querySelectorAll(".book-entry")].map(entry => {
    const preview = availabilityPreviews.get(entry);
    const receipt = preview?.availabilityReceipt;
    return {
      title: entry.querySelector('[name="title"]').value.trim(),
      author: entry.querySelector('[name="author"]').value.trim(),
      publisher: entry.querySelector('[name="publisher"]').value.trim(),
      lang: entry.querySelector('[name="lang"]').value,
      cover: entry.dataset.compressedCover || null,
      ...scannedEditions.get(entry),
      ...(receipt && { receipt }),
      ...(preview?.description && { description: preview.description }),
    };
  });
}

addButton.addEventListener("click", () => {
  const allEntries = entries.querySelectorAll(".book-entry");
  const newEntry = allEntries[0].cloneNode(true);

  allEntries.forEach(entry => setEntryCollapsed(entry, true));

  newEntry.querySelectorAll("input").forEach(input => { input.value = ""; });
  newEntry.querySelector("select").value = "de";
  setEntryEdition(newEntry,null);
  clearCoverPreview(newEntry);
  newEntry.classList.remove("collapsed");

  entries.appendChild(newEntry);
  setupEntry(newEntry);
  updateBookNumbers();
  if (entries.querySelector(".review")) updateScanToolbar(true);
});

setupEntry(entries.querySelector(".book-entry"));
