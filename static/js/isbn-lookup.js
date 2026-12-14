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

  const book = data.items.find(item =>
    item.volumeInfo?.industryIdentifiers?.some(id =>
      id.type === "ISBN_13" && id.identifier === isbn
    )
  ) || data.items[0];

  const info = book.volumeInfo || {};

  const metadata = {
    isbn,
    title: info.title || "",
    author: info.authors?.join(", ") || "",
    publisher: info.publisher || "",
    description: info.description || "",
    language: info.language || "",
    cover: info.imageLinks?.thumbnail || ""
  };

  if (!metadata.title || !metadata.author) {
    return { ...metadata, incomplete: true };
  }

  return metadata;
}

async function lookupISBN() {
  const isbn = normalizeISBN(isbnInput.value);

  barcodePreview.hidden = true;
  barcodePreview.innerHTML = "";
  currentBookMetadata = null;

  if (!isValidISBN13(isbn)) {
    barcodeMessage.textContent = catalogueText("Please enter a valid ISBN-13.");
    return;
  }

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

    if (info.incomplete) {
      renderManualBookLookup(
        info.isbn,
        info.language,
        info.cover
      );
      barcodeMessage.textContent =
        catalogueText("ISBN found, but metadata is incomplete. Enter the title and author.");
    } else {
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

function createElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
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
  if (!book.cover && window.catalogueConfig) {
    book.coverLookup = book.availabilityCheck.then(async data => {
      if (currentBookMetadata !== book) return null;
      const cover = ["bookbeat", "audible", "storytel"].map(provider => data?.[provider])
        .find(result => result?.status === "found" && result.cover)?.cover;
      return cover ? { cover } : searchOnlineCover(book);
    }).catch(() => null);
    book.coverLookup.then(result => {
      if (!result?.cover || currentBookMetadata !== book || !card.isConnected) return;
      const image = createElement("img", "barcode-book-cover");
      image.src = result.cover.replace(/^http:\/\//i, "https://");
      image.alt = "Cover of " + book.title;
      card.prepend(image);
    });
  }
  card.appendChild(details);
  barcodePreview.appendChild(card);
  barcodePreview.hidden = false;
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
      if (catalogue && data.receipt) book.availabilityReceipt = data.receipt;
    }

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

    renderAudiobookMetadata(extraDetails, services.map(({ key }) => ({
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

function renderManualBookLookup(isbn, language, cover) {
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
      title,
      author,
      publisher: "",
      language: language === "de" ? "de" : "en",
      cover
    };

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
  const query = new URLSearchParams({ title, author, lang: language });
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
async function attachCover(book, coverInput, signal, canAttach = () => true) {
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
  if (!currentBookMetadata) return;
  event.currentTarget.disabled = true;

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

  const book = currentBookMetadata;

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
    setEntryCollapsed(target, true);
    applyEntryLookup(target, book);
    book.availabilityCheck?.then(data => {
      if (data && availabilityPreviews.get(target) === book) {
        applyEntryLookup(target, book, data);
      }
    });
  } else {
    setEntryCollapsed(target, false);
  }

  const coverInput = target.querySelector('input[name="cover"]');
  let coverAdded = false;

  if ((book.cover || book.coverLookup) && coverInput) {
    try {
      barcodeMessage.textContent = catalogueText("Adding book and downloading cover...");
      const result = book.cover ? book : await book.coverLookup;
      if (result?.cover) {
        coverAdded = await attachCover({ ...result, isbn: book.isbn }, coverInput, undefined, () =>
          currentBookMetadata === book && target.isConnected && !coverInput.files.length &&
          target.querySelector('[name="title"]').value === book.title &&
          target.querySelector('[name="author"]').value === book.author);
      }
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
