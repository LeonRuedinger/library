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

  summary.textContent = (title || author)
    ? [title, author].filter(Boolean).join(" — ")
    : catalogueText("New book");
  summary.textContent += ` · ${lang === "de" ? "DE" : "EN"}`;
}

function setEntryCollapsed(entry, collapsed) {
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

    if (!file.type.startsWith("image/")) {
      (window.catalogueNotice ?? window.alert)(catalogueText("Please select an image file."));
      coverInput.value = "";
      return;
    }

    const image = new Image();
    const objectUrl = URL.createObjectURL(file);
    image.src = objectUrl;

    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
      });

      const maxSize = window.catalogueConfig ? 600 : 1200;
      const scale = Math.min(1, maxSize / Math.max(image.width, image.height));

      const canvas = document.createElement("canvas");
      canvas.width = Math.round(image.width * scale);
      canvas.height = Math.round(image.height * scale);
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);

      const compressedCover = canvas.toDataURL("image/jpeg", 0.82);
      entry.dataset.compressedCover = compressedCover;

      const preview = document.createElement("img");
      preview.src = compressedCover;
      coverPreview.appendChild(preview);
      coverPreview.style.display = "block";

      // thumbnail on the collapsed card
      const thumbnail = entry.querySelector(".entry-cover");
      thumbnail.src = compressedCover;
    } catch (error) {
      (window.catalogueNotice ?? window.alert)(catalogueText("Could not load this image."));
      coverInput.value = "";
    } finally {
      URL.revokeObjectURL(objectUrl);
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

function entryProviderIcons(data) {
  return ["audible", "storytel", "bookbeat"].map(provider => {
    const result = data?.[provider];
    const available = result?.status === "found";
    const missing = ["not_found", "review"].includes(result?.status);
    const purchased = available && ["purchase", "buy"].includes(result.availability);
    const icon = document.createElement("span");
    icon.className = "entry-provider-icon";
    const status = available ? (purchased ? "Purchase" : "Available")
      : missing ? "Unavailable" : "Unconfirmed";
    const label = { audible: "Audible", storytel: "Storytel", bookbeat: "BookBeat" }[provider];
    icon.title = data ? `${label}: ${status}` : label;
    icon.setAttribute("aria-label", icon.title);
    icon.setAttribute("role", "img");
    const image = document.createElement("img");
    image.src = `static/images/${provider}.svg`;
    image.alt = "";
    icon.append(image);
    if (data) {
      const marker = document.createElement("span");
      marker.className = available && !purchased ? "entry-provider-check" : "";
      marker.textContent = available ? (purchased ? "€" : "✓") : missing ? "–" : "?";
      marker.setAttribute("aria-hidden", "true");
      icon.append(marker);
    }
    return icon;
  });
}

function resetEntryLookup(entry) {
  const panel = entry.querySelector(".entry-lookup");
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
}

function applyEntryLookup(entry, book, data) {
  availabilityPreviews.set(entry, book);
  if (!data) return;
  const summary = entry.querySelector(".entry-provider-summary");
  summary.replaceChildren(...entryProviderIcons(data));
  summary.hidden = false;
  entry.querySelector(".entry-run-lookup").hidden = true;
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
    const data = await checkAudiobookAvailability(book);
    if (!entry.isConnected || availabilityPreviews.get(entry) !== book) return;
    button.disabled = false;
    if (data) {
      applyEntryLookup(entry, book, data);
    } else {
      feedback.textContent = catalogueText("Availability could not be checked. Try again.");
    }
  });
}

function resetOnlineCoverSearch(entry) {
  const button = entry.querySelector(".entry-cover-search");
  if (!button) return;
  coverSearches.get(entry)?.abort();
  coverSearches.delete(entry);
  button.disabled = !entryLookupMetadata(entry).title;
  entry.querySelector(".entry-cover-status").textContent = "";
}

function setupOnlineCoverSearch(entry) {
  const button = entry.querySelector(".entry-cover-search");
  if (!button) return;
  const feedback = entry.querySelector(".entry-cover-status");
  const coverInput = entry.querySelector('[name="cover"]');
  resetOnlineCoverSearch(entry);
  entry.querySelectorAll('[name="title"], [name="author"]').forEach(input => {
    input.addEventListener("input", () => resetOnlineCoverSearch(entry));
  });
  coverInput.addEventListener("change", event => {
    if (event.isTrusted) resetOnlineCoverSearch(entry);
  });
  button.addEventListener("click", async () => {
    const { title, author, language } = entryLookupMetadata(entry);
    const { worker, tokenKey } = window.catalogueConfig;
    const controller = new AbortController();
    const { signal } = controller;
    coverSearches.set(entry, controller);
    button.disabled = true;
    feedback.textContent = catalogueText("Searching for a cover…");
    try {
      const query = new URLSearchParams({ title, author, lang: language });
      const headers = { Authorization: `Bearer ${sessionStorage.getItem(tokenKey)}` };
      const response = await fetch(`${worker}/cover-search?${query}`, { headers, signal });
      if (response.status === 401) return window.catalogueSessionExpired();
      const result = await response.json();
      if (!response.ok) throw new Error(catalogueText(result.error || "Cover search failed."));
      await attachCover(result, coverInput, signal);
      if (!signal.aborted) feedback.textContent = catalogueText("Cover found on {source}.", { source: result.source });
    } catch (error) {
      if (!signal.aborted) feedback.textContent = error.message;
    } finally {
      if (coverSearches.get(entry) === controller) {
        coverSearches.delete(entry);
        button.disabled = !entryLookupMetadata(entry).title;
      }
    }
  });
}

function setupEntry(entry) {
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
  entries.querySelectorAll(".book-entry:not(:first-child)")
    .forEach(entry => entry.remove());

  const first = entries.querySelector(".book-entry");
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
  clearCoverPreview(newEntry);
  newEntry.classList.remove("collapsed");

  entries.appendChild(newEntry);
  setupEntry(newEntry);
  updateBookNumbers();
});

setupEntry(entries.querySelector(".book-entry"));
