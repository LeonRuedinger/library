// Look up a book by ISBN-13 (Google Books via a worker) and copy it into the form.
const isbnInput = document.getElementById("barcode-isbn");
const isbnLookupButton = document.getElementById("lookup-isbn");
const barcodeMessage = document.getElementById("barcode-message");
const barcodePreview = document.getElementById("barcode-preview");

let currentBookMetadata = null;

function normalizeISBN(value) {
  return value.replace(/[\s-]/g, "");
}

function isValidISBN13(isbn) {
  if (!/^97[89]\d{10}$/.test(isbn)) return false;

  const sum = [...isbn].reduce(
    (total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3),
    0
  );
  return sum % 10 === 0;
}

async function fetchBookMetadataByISBN(isbn) {
  const response = await fetch(
    GOOGLE_BOOKS_URL + "?isbn=" + encodeURIComponent(isbn)
  );

  if (!response.ok) {
    const details = await response.text();
    throw new Error(
      `Google Books returned HTTP ${response.status}: ${details.slice(0, 300)}`
    );
  }

  const data = await response.json();

  if (!data.items || data.items.length === 0) {
    throw new Error(catalogueText("No book found for this ISBN."));
  }

  const {exactEdition, editionPages} = await import("./isbn-pages.mjs");
  const book = data.items.find(item => exactEdition(item.volumeInfo,isbn)) || data.items[0];

  const info = book.volumeInfo || {};

  const metadata = {
    isbn,
    pages: editionPages(data.items,isbn),
    title: info.title || "",
    author: info.authors?.join(", ") || "",
    publisher: info.publisher || "",
    year: info.publishedDate?.match?.(/^\d{4}/)?.[0],
    description: info.description || "",
    language: info.language || "",
    cover: info.imageLinks?.thumbnail || info.imageLinks?.smallThumbnail || "",
    covers: data.items.filter(item => exactEdition(item.volumeInfo, isbn))
      .map(({ volumeInfo }) => volumeInfo.imageLinks?.thumbnail || volumeInfo.imageLinks?.smallThumbnail)
      .filter(Boolean)
  };

  if (!metadata.title || !metadata.author) {
    return { ...metadata, incomplete: true };
  }

  return metadata;
}

async function lookupISBN() {
  if (isbnLookupButton.disabled) return;
  const isbn = normalizeISBN(isbnInput.value);

  barcodePreview.hidden = true;
  barcodePreview.innerHTML = "";
  currentBookMetadata = null;

  if (!isValidISBN13(isbn)) {
    barcodeMessage.textContent = catalogueText("Please enter a valid ISBN-13.");
    return;
  }

  if (window.catalogueConfig) stopBarcodeScan();
  isbnLookupButton.disabled = true;
  barcodeMessage.textContent = catalogueText("Looking up book...");

  try {
    const info = await fetchBookMetadataByISBN(isbn);

    const language = /^(?:de(?:[-_][a-z]+)?|deu|ger)$/i.test(info.language) ? "de" : "en";
    const { audiobookTitle } = window.catalogueConfig ? await import("./audiobook-title.mjs") : {};
    currentBookMetadata = {
      ...info,
      title: audiobookTitle ? audiobookTitle(info.title, info.author, language) : info.title,
      language
    };

    if (info.incomplete && window.catalogueConfig) {
      barcodeMessage.textContent = germanEntry ? "Angaben unvollständig. Bitte „Manuell“ wählen." : "Missing details. Choose Manual.";
      return;
    }
    if (info.incomplete) {
      renderManualBookLookup(
        info.isbn,
        info.language,
        info.cover,
        info.pages
      );
      barcodeMessage.textContent =
        catalogueText("ISBN found, but metadata is incomplete. Enter the title and author.");
    } else {
      if (window.catalogueConfig) return await scanIntoEntry(currentBookMetadata);
      renderBookPreview(currentBookMetadata);
      barcodeMessage.textContent =
        catalogueText("Book found. Check the details before adding it.");
    }
  } catch (error) {
    barcodeMessage.textContent = error.message;
  } finally {
    isbnLookupButton.disabled = false;
  }
}

function setupScanDialog() {
  const form = entries.closest("form");
  const actions = form.querySelector(".barcode-actions");
  const start = form.querySelector("#start-barcode-scan");
  const submit = form.querySelector("#submit-book");
  const de = germanEntry;
  start.dataset.original = start.textContent;
  document.getElementById("close-book-form").replaceChildren(scanIcon("x"));

  const isbn = createElement("button", "enter-code", de ? "ISBN eingeben" : "Enter ISBN");
  const manual = createElement("button", "enter-manual", de ? "Manuell" : "Manual");
  manual.prepend(scanIcon("plus"));
  if (de) manual.append(createElement("span", "manual-long", " hinzufügen"));
  isbn.type = manual.type = "button";
  isbn.onclick = () => {
    stopBarcodeScan();
    if (!form.classList.contains("has-selection") || form.classList.toggle("enter-isbn")) isbnInput.focus();
  };
  manual.onclick = () => {
    stopBarcodeScan();
    barcodeMessage.textContent = "";
    form.classList.remove("scan-complete");
    const incomplete = currentBookMetadata?.incomplete ? currentBookMetadata : null;
    if (entries.lastElementChild.querySelector('[name="title"]').value.trim()) addButton.click();
    const entry = entries.lastElementChild;
    updateScanToolbar(true);
    setEntryCollapsed(entry, false);
    if (incomplete) {
      setEntryEdition(entry, incomplete);
      for (const field of ["title", "author", "publisher", "lang"]) {
        const input = entry.querySelector('[name="' + field + '"]');
        input.value = field === "lang" ? incomplete.language : incomplete[field];
        input.dispatchEvent(new Event("input"));
      }
      if (incomplete.cover) startEntryCovers(entry, incomplete);
      currentBookMetadata = null;
      isbnInput.value = "";
    }
    entry.querySelector('[name="title"]').focus();
  };
  actions.append(isbn, manual);

  const head = createElement("div", "selection-head");
  const success = createElement("span", "scan-success", de ? "Scan übernommen" : "Scan added");
  success.prepend(scanIcon("tick"));
  head.append(createElement("span", "selection-count"), success);
  entries.before(head);
  const footer = createElement("div", "selection-footer");
  const picker = createElement("div", "stack-picker");
  const select = createElement("select");
  select.id = "destination-shelf";
  select.setAttribute("aria-label", de ? "Zielregal" : "Destination shelf");
  for (const [value, label] of Object.entries(window.catalogueConfig.shelves)) {
    select.add(new Option(label, value));
  }
  picker.append(scanIcon("book"), select, scanIcon("down"));
  submit.before(footer);
  footer.append(picker, submit);
  updateScanToolbar(false);
}

function updateScanToolbar(active) {
  const form = entries.closest("form");
  const start = form.querySelector("#start-barcode-scan");
  form.classList.toggle("has-selection", active);
  for (const input of entries.querySelectorAll("input[required]")) input.disabled = !active;
  form.classList.remove("enter-isbn");
  start.replaceChildren(scanIcon("scan"), active ? (germanEntry ? "Weiter scannen" : "Scan next") : start.dataset.original);
  if (!active) {
    barcodeMessage.textContent = "";
    currentBookMetadata = null;
    form.classList.remove("scan-complete");
    return;
  }
  const count = entries.children.length;
  const noun = germanEntry ? (count === 1 ? "Buch" : "Bücher") : (count === 1 ? "book" : "books");
  form.querySelector(".selection-count").textContent = (germanEntry ? "Auswahl" : "Selection") + " · " + count + " " + noun;
  form.querySelector("#submit-book").textContent = germanEntry
    ? (count === 1 ? "Buch hinzufügen" : count + " Bücher hinzufügen")
    : (count === 1 ? "Add book" : "Add " + count + " books");
}

if (window.catalogueConfig) setupScanDialog();

async function scanIntoEntry(book) {
  barcodePreview.hidden = true;
  isbnInput.value = "";
  book.availabilityCheck = checkAudiobookAvailability(book);
  await addBookToForm(book);
}

function renderBookPreview(book) {
  barcodePreview.innerHTML = "";

  const card = createElement("div", "barcode-book-card");

  if (book.cover) {
    const image = createElement("img", "barcode-book-cover");
    image.src = book.cover.replace("http://", "https://");
    image.alt = "Cover of " + book.title;
    card.appendChild(image);
  }

  const details = createElement("div", "barcode-book-details");
  details.appendChild(createElement("strong", "barcode-book-title", book.title));
  details.appendChild(createElement("p", "barcode-book-author", book.author));
  if (book.publisher) {
    details.appendChild(createElement("p", "barcode-book-publisher", book.publisher));
  }

  const extraDetails = createElement("div", "barcode-book-extra-details");
  details.appendChild(extraDetails);

  const availabilityContainer = createElement(
    "div",
    "audiobook-availability"
  );

  const availabilityResults = createElement("div");
  availabilityContainer.appendChild(availabilityResults);


  details.appendChild(availabilityContainer);

  const button = createElement("button", "barcode-book-add", catalogueText("Add to form"));
  button.type = "button";
  button.addEventListener("click", addBookMetadata);
  details.appendChild(button);

  book.availabilityCheck = checkAudiobookAvailability(book, availabilityResults, extraDetails);
  card.appendChild(details);
  barcodePreview.appendChild(card);
  barcodePreview.hidden = false;
}

function bookPreviewDescription(description, availability) {
  const text = description || ["bookbeat", "audible", "storytel"]
    .map(provider => availability?.[provider])
    .find(result => result?.status === "found" && result.description)?.description;
  return text?.trim() ? createElement("p", "isbn-preview-description", text.trim()) : null;
}

async function suggestMissingVolume(book, entry) {
  const { worker, tokenKey } = window.catalogueConfig;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  bookDialog.addEventListener("close", cancel, { once: true });
  const stillScanningBook = () => currentBookMetadata === book && bookDialog.open &&
    !controller.signal.aborted && entry.isConnected && availabilityPreviews.get(entry) === book;

  try {
    await book.availabilityCheck;
    if (!book.availabilityReceipt || !stillScanningBook()) return;
    const response = await fetch(worker + "/availability/missing-volume", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionStorage.getItem(tokenKey)}`,
      },
      body: JSON.stringify({ receipt: book.availabilityReceipt }),
      signal: controller.signal,
    });
    if (response.status === 401) window.catalogueSessionExpired();
    if (!response.ok || !stillScanningBook()) return;
    const { missing } = await response.json();
    if (missing && stillScanningBook()) {
      showMissingVolume(book, missing, entry.querySelector(".entry-toggle"));
      return true;
    }
  } catch (error) {
    if (!controller.signal.aborted) console.warn("Could not check for an earlier missing volume:", error);
  } finally {
    bookDialog.removeEventListener("close", cancel);
  }
}

function showMissingVolume(scannedBook, missing, addButton) {
  const dialog = createElement("dialog", "series-start-sheet");
  dialog.setAttribute("aria-labelledby", "series-start-title");
  dialog.setAttribute("aria-describedby", "series-start-description");
  const volume = new Intl.NumberFormat(document.documentElement.lang).format(missing.sequence);
  const heading = createElement("h2", "", catalogueText("Read volume {volume} first?", { volume }));
  heading.id = "series-start-title";
  const description = createElement("p", "", catalogueText("Volume {volume} of this series is missing from your library.", { volume }));
  description.id = "series-start-description";

  const book = {
    title: missing.title, author: missing.author, publisher: "", language: missing.lang,
    cover: /^https:\/\//i.test(missing.coverRef) ? missing.coverRef : missing.cover,
    cachedAvailability: missing.availability,
  };
  const card = createElement("div", "series-start-card");
  const cover = createElement("div", "series-start-cover", Array.from(book.title)[0] || "");
  cover.setAttribute("aria-hidden", "true");
  const showCover = src => {
    const image = createElement("img");
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = src;
    cover.append(image);
    return image;
  };
  if (book.cover) showCover(book.cover);
  if (window.catalogueConfig.covers.includes(missing.id)) showCover(`${missing.id}/cover.jpg`);
  if (missing.coverRef === "d1:jpeg" && missing.id) {
    const { worker, tokenKey } = window.catalogueConfig;
    fetch(`${worker}/catalogue/${encodeURIComponent(missing.id)}/cover`, {
      headers: { Authorization: `Bearer ${sessionStorage.getItem(tokenKey)}` },
    }).then(response => response.ok ? response.blob() : null).then(blob => {
      if (!blob || !dialog.open) return;
      const src = URL.createObjectURL(blob);
      const image = showCover(src);
      const release = () => URL.revokeObjectURL(src);
      image.addEventListener("load", release, { once: true });
      image.addEventListener("error", release, { once: true });
      dialog.addEventListener("close", release, { once: true });
    }).catch(() => {});
  }

  const info = createElement("div", "series-start-info");
  const results = createElement("div");
  info.append(createElement("span", "barcode-book-series", catalogueText("Volume {volume}", { volume })),
    createElement("strong", "isbn-preview-title", book.title), createElement("p", "", book.author));
  const synopsis = bookPreviewDescription(missing.description, book.cachedAvailability);
  if (synopsis) info.append(synopsis);
  info.append(results);
  book.availabilityCheck = checkAudiobookAvailability(book, results, null, book.cachedAvailability);
  card.append(cover, info);

  const actions = createElement("div", "series-start-actions");
  const useVolume = createElement("button", "series-start-add", document.documentElement.lang === "de" ? "Auch hinzufügen" : "Add as well");
  const keep = createElement("button", "", catalogueText("Continue with scanned book"));
  useVolume.type = keep.type = "button";
  keep.autofocus = true;
  useVolume.addEventListener("click", () => {
    if (currentBookMetadata !== scannedBook || useVolume.disabled) return;
    useVolume.disabled = true;
    dialog.close();
    currentBookMetadata = book;
    addBookToForm(book);
  });
  keep.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (currentBookMetadata === scannedBook && addButton.isConnected) addButton.focus();
  }, { once: true });
  actions.append(useVolume, keep);
  dialog.append(heading, description, card, actions);
  // Keep the scanner as the underlying modal while the choice is open.
  bookDialog.append(dialog);
  dialog.showModal();
}

const AUDIOBOOK_SEARCH_URLS = {
  audible: "https://www.audible.de/search?keywords={q}",
  storytel: "https://www.storytel.com/de/search/all?query={q}&formats=abook",
  bookbeat: "https://www.bookbeat.com/de/search?query={q}"
};

async function checkAudiobookAvailability(book, resultsContainer, extraDetails, cached) {
  resultsContainer?.replaceChildren();
  if (!cached) {
    resultsContainer?.append(createElement("p", "audiobook-loading", catalogueText("Checking audiobook availability…")));
  }

  const services = [
    { key: "audible", name: "Audible", logo: "images/audible.svg" },
    { key: "storytel", name: "Storytel", logo: "images/storytel.svg" },
    { key: "bookbeat", name: "BookBeat", logo: "images/bookbeat.svg" }
  ];

  try {
    let data = cached;
    if (!data) {
      const catalogue = window.catalogueConfig;
      const headers = { "Content-Type": "application/json" };
      if (catalogue) headers.Authorization = `Bearer ${sessionStorage.getItem(catalogue.tokenKey)}`;
      const response = await fetch((catalogue?.worker ?? SUBMISSIONS_URL) + "/availability", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: book.title,
          author: book.author,
          language: book.language
        })
      });

      data = await response.json();

      if (response.status === 401 && catalogue) window.catalogueSessionExpired();
      if (!response.ok) {
        throw new Error(catalogueText(data.error || "Availability check failed."));
      }
    }

    if (window.catalogueConfig && data.receipt) book.availabilityReceipt = data.receipt;
    if (!resultsContainer) return data;
    const table = createElement("div", "audiobook-results");

    for (const service of services) {
      const result = data[service.key] || { status: "unknown" };
      const row = createElement("div", "audiobook-result");

      const name = createElement("span", "audiobook-service");
      const logo = createElement("img");
      logo.src = "static/" + service.logo;
      logo.alt = service.name;
      name.appendChild(logo);

      let href;
      if (result.status === "found" && typeof result.url === "string") {
        try {
          const url = new URL(result.url);
          if (url.protocol === "https:" && !url.username && !url.password) href = url.href;
        } catch {
          // An invalid provider URL leaves the result without a direct link.
        }
      }
      const status = createElement(href ? "a" : "span", "audiobook-status");
      if (href) {
        status.href = href;
        status.target = "_blank";
        status.rel = "noopener noreferrer";
        status.setAttribute("aria-label", catalogueText("Open audiobook on {provider}", { provider: service.name }));
      }

      if (
        result.status === "found" &&
        (
          result.availability === "included" ||
          (service.key === "audible" && result.availability === "credit")
        )
      ) {
        status.textContent = "✓";
        status.classList.add("included");
        status.title = catalogueText("Included");
      } else if (
        result.status === "found" &&
        result.availability === "purchase"
      ) {
        const cart = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "svg"
        );

        cart.setAttribute("viewBox", "0 0 24 24");
        cart.setAttribute("fill", "none");
        cart.setAttribute("stroke", "currentColor");
        cart.setAttribute("stroke-width", "2");
        cart.setAttribute("stroke-linecap", "round");
        cart.setAttribute("stroke-linejoin", "round");

        const path = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "path"
        );
        path.setAttribute("d", "M2 3h2l2.4 12.2a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L22 7H5");

        const wheels = ["10", "19"].map(x => {
          const circle = document.createElementNS(
            "http://www.w3.org/2000/svg",
            "circle"
          );
          circle.setAttribute("cx", x);
          circle.setAttribute("cy", "21");
          circle.setAttribute("r", "1");
          return circle;
        });

        cart.append(path, ...wheels);
        status.appendChild(cart);
        status.classList.add("cart");
        status.title = catalogueText("Purchase required");
      } else if (href) {
        status.textContent = "?";
        status.title = catalogueText("Audiobook found. Plan availability unknown.");
      } else {
        const template = AUDIOBOOK_SEARCH_URLS[service.key];

        const missing = ["not_found", "review"].includes(result.status);
        const query = encodeURIComponent(missing ? book.title : [book.title, book.author].filter(Boolean).join(" "));
        const searchLink = createElement("a", "manual-search", missing ? "–" : "?");
        searchLink.href = template.replace("{q}", query);
        searchLink.target = "_blank";
        searchLink.rel = "noopener noreferrer";
        searchLink.title = missing
          ? catalogueText("Not available on {provider}. Search manually.", { provider: service.name })
          : catalogueText("Search manually on {provider}", { provider: service.name });
        searchLink.setAttribute("aria-label", searchLink.title);

        status.appendChild(searchLink);
      }

      row.append(name, status);
      table.appendChild(row);
    }

    resultsContainer.innerHTML = "";
    resultsContainer.appendChild(table);

    if (extraDetails) renderAudiobookMetadata(extraDetails, services.map(({ key }) => ({
      ...data[key],
      provider: key,
      durationMinutes: data[key]?.status === "found" ? data[key].durationMinutes : null,
    })));

    return data;
  } catch (error) {
    console.error("Audiobook availability check failed:", error);

    if (!resultsContainer) return;
    resultsContainer.innerHTML = "";

    const message = createElement(
      "p",
      "audiobook-loading",
      catalogueText("Availability could not be checked.")
    );
    resultsContainer.appendChild(message);
  }
}

function renderManualBookLookup(isbn, language, cover, pages) {
  barcodePreview.innerHTML = "";

  const card = createElement("div", "barcode-book-card");
  const details = createElement("div", "barcode-book-details");

  details.appendChild(
    createElement("strong", "barcode-book-title", catalogueText("Complete book details"))
  );

  details.appendChild(
    createElement(
      "p",
      "barcode-book-author",
      catalogueText("Google Books found this ISBN, but the metadata is incomplete. Please enter the missing details.")
    )
  );

  const titleLabel = createElement("label", "", catalogueText("Title *"));
  const titleInput = createElement("input", "manual-book-title");
  titleInput.type = "text";
  titleInput.required = true;
  titleInput.maxLength = 250;
  titleInput.placeholder = catalogueText("Book title");

  const authorLabel = createElement("label", "", catalogueText("Author *"));
  const authorInput = createElement("input", "manual-book-author");
  authorInput.type = "text";
  authorInput.required = true;
  authorInput.maxLength = 200;
  authorInput.placeholder = catalogueText("Author");

  const button = createElement(
    "button",
    "barcode-book-add",
    catalogueText("Continue")
  );
  button.type = "button";

  button.addEventListener("click", () => {
    const title = titleInput.value.trim();
    const author = authorInput.value.trim();

    if (!title || !author) {
      barcodeMessage.textContent = catalogueText("Please enter both title and author.");
      return;
    }

    currentBookMetadata = {
      isbn,
      pages,
      title,
      author,
      publisher: "",
      language: language === "de" ? "de" : "en",
      cover
    };

    if (window.catalogueConfig) return scanIntoEntry(currentBookMetadata);
    renderBookPreview(currentBookMetadata);

    barcodeMessage.textContent =
      catalogueText("Book details ready. Check the metadata and audiobook availability.");
  });

  details.append(
    titleLabel,
    titleInput,
    authorLabel,
    authorInput,
    button
  );

  card.appendChild(details);
  barcodePreview.appendChild(card);
  barcodePreview.hidden = false;
}

async function searchOnlineCover({ title, author, language }, signal) {
  const { worker, tokenKey } = window.catalogueConfig;
  const query = new URLSearchParams({ title, author, lang: language, providers: "skip" });
  const headers = { Authorization: `Bearer ${sessionStorage.getItem(tokenKey)}` };
  const response = await fetch(`${worker}/cover-search?${query}`, { headers, signal });
  if (response.status === 401) {
    window.catalogueSessionExpired();
    return null;
  }
  const result = await response.json();
  if (!response.ok) throw new Error(catalogueText(result.error || "Cover search failed."));
  return result;
}

// Downloads the cover through the proxy and puts it into the entry's file input.
async function fetchCoverBlob(book, signal) {
  const catalogue = window.catalogueConfig;
  const proxy = catalogue ? catalogue.worker + "/cover" : COVER_PROXY_URL;
  const coverUrl = proxy + "?url=" + encodeURIComponent(book.cover.replace(/^http:\/\//i, "https://"));
  const headers = catalogue ? { Authorization: `Bearer ${sessionStorage.getItem(catalogue.tokenKey)}` } : {};
  const response = await fetch(coverUrl, { headers, signal });
  if (response.status === 401 && catalogue) window.catalogueSessionExpired();
  if (!response.ok) throw new Error(catalogueText("Cover download failed."));

  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) {
    throw new Error(catalogueText("Downloaded file is not an image."));
  }

  return blob;
}

async function attachCover(book, coverInput, signal, canAttach = () => true) {
  const blob = await fetchCoverBlob(book, signal);
  const extension = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif"
  }[blob.type] || "jpg";

  signal?.throwIfAborted();
  if (!canAttach()) return false;
  const file = new File([blob], `cover-${book.isbn || "online"}.${extension}`, { type: blob.type });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  coverInput.files = transfer.files;
  coverInput.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

async function addBookMetadata(event) {
  const book = currentBookMetadata;
  const button = event.currentTarget;
  if (!book) return;
  button.disabled = true;
  await addBookToForm(book);
}

async function addBookToForm(book) {
  const lastEntry = () => [...entries.querySelectorAll(".book-entry")].pop();
  let target = lastEntry();

  // Reuse the last entry if it is still empty, otherwise add a new one.
  const hasContent = [...target.querySelectorAll(
    'input[name="title"], input[name="author"]'
  )].some(input => input.value.trim());

  if (hasContent) {
    addButton.click();
    target = lastEntry();
  }

  target.querySelector('[name="title"]').value = book.title;
  target.querySelector('[name="author"]').value = book.author;
  target.querySelector('[name="publisher"]').value = book.publisher;
  target.querySelector('[name="lang"]').value = book.language;

  target.querySelectorAll(
    '[name="title"], [name="author"], [name="publisher"], [name="lang"]'
  ).forEach(input => {
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  if (window.catalogueConfig) {
    setEntryEdition(target, book);
    applyEntryLookup(target, book);
    setEntryCollapsed(target, true);
    if (book.isbn) suggestMissingVolume(book, target);
    startEntryCovers(target, book);
    barcodeMessage.textContent = "";
    entries.closest("form").classList.add("scan-complete");
    book.availabilityCheck.then(data => {
      if (target.isConnected && availabilityPreviews.get(target) === book) {
        book.lookupFailed = !data;
        applyEntryLookup(target, book, data || {});
      }
    });
    return;
  } else {
    setEntryCollapsed(target, false);
  }

  const coverInput = target.querySelector('input[name="cover"]');
  let coverAdded = false;

  if (book.cover && coverInput) {
    try {
      barcodeMessage.textContent = catalogueText("Adding book and downloading cover...");
      coverAdded = await attachCover(book, coverInput, undefined, () =>
        currentBookMetadata === book && target.isConnected && !coverInput.files.length &&
        target.querySelector('[name="title"]').value === book.title &&
        target.querySelector('[name="author"]').value === book.author);
    } catch (error) {
      console.warn("Could not automatically download book cover:", error);
    }
  }

  if (currentBookMetadata !== book) return;
  barcodeMessage.textContent = coverAdded
    ? catalogueText("Book and cover added to the form. You can edit the details.")
    : coverInput ? catalogueText("Book added to the form. Please upload the cover manually if needed.")
      : catalogueText("Book added to the form. You can edit the details.");

  barcodePreview.hidden = true;
  isbnInput.value = "";
  currentBookMetadata = null;
}

isbnLookupButton.addEventListener("click", lookupISBN);

isbnInput.addEventListener("keydown", event => {
  if (event.key === "Enter") {
    event.preventDefault();
    lookupISBN();
  }
});
