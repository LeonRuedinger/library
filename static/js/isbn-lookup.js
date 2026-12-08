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
    throw new Error(uiText("No book found for this ISBN."));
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
    barcodeMessage.textContent = uiText("Please enter a valid ISBN-13.");
    return;
  }

  isbnLookupButton.disabled = true;
  barcodeMessage.textContent = uiText("Looking up book...");

  try {
    const info = await fetchBookMetadataByISBN(isbn);

    currentBookMetadata = {
      ...info,
      language: info.language === "de" ? "de" : "en"
    };

    if (info.incomplete) {
      renderManualBookLookup(
        info.isbn,
        info.language,
        info.cover
      );
      barcodeMessage.textContent =
        uiText("ISBN found, but metadata is incomplete. Enter the title and author.");
    } else {
      renderBookPreview(currentBookMetadata);
      barcodeMessage.textContent =
        uiText("Book found. Check the details before adding it.");
    }
  } catch (error) {
    barcodeMessage.textContent = uiError(error, "Availability could not be checked.");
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
    image.alt = uiText("Cover of ") + book.title;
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

  const button = createElement("button", "barcode-book-add", uiText("Add to form"));
  button.type = "button";
  button.addEventListener("click", addBookMetadata);
  details.appendChild(button);

  checkAudiobookAvailability(book, availabilityResults, extraDetails);
  card.appendChild(details);
  barcodePreview.appendChild(card);
  barcodePreview.hidden = false;
}

const AUDIOBOOK_SEARCH_URLS = {
  audible: "https://www.audible.de/search?keywords={q}",
  storytel: "https://www.storytel.com/de/search/all?query={q}&formats=abook",
  bookbeat: "https://www.bookbeat.com/de/search?query={q}"
};

async function checkAudiobookAvailability(book, resultsContainer, extraDetails) {
  resultsContainer.innerHTML = "";
  resultsContainer.appendChild(
    createElement("p", "audiobook-loading", uiText("Checking audiobook availability…"))
  );

  const services = [
    { key: "audible", name: "Audible", logo: "images/audible.svg" },
    { key: "storytel", name: "Storytel", logo: "images/storytel.svg" },
    { key: "bookbeat", name: "BookBeat", logo: "images/bookbeat.svg" }
  ];

  try {
    console.log("Availability request:", {
      title: book.title,
      author: book.author,
      language: book.language
    });
    const response = await fetch(SUBMISSIONS_URL + "/availability", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        title: book.title,
        author: book.author,
        language: book.language
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || uiText("Availability check failed."));
    }

    const ratings = services
      .map(service => Number(data[service.key]?.rating))
      .filter(rating => Number.isFinite(rating) && rating > 0);

    const averageRating = ratings.length
      ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length
      : null;

    const seriesEntries = services
      .map(service => {
        const series = data[service.key]?.series;

        if (!series?.title) return null;

        return {
          key: service.key,
          name: service.name,
          title: series.title,
          sequence: series.sequence
        };
      })
      .filter(Boolean);

    const groupedSeries = [];

    seriesEntries.forEach(entry => {
      const existing = groupedSeries.find(group =>
        group.title === entry.title &&
        String(group.sequence ?? "") === String(entry.sequence ?? "")
      );

      if (existing) {
        existing.providers.push(entry.name);
      } else {
        groupedSeries.push({
          title: entry.title,
          sequence: entry.sequence,
          providers: [entry.name]
        });
      }
    });

    const durations = services
      .map(service => ({
        key: service.key,
        name: service.name,
        status: data[service.key]?.status,
        minutes: Number(data[service.key]?.durationMinutes)
      }))
      .filter(item =>
        item.status === "found" &&
        Number.isFinite(item.minutes) &&
        item.minutes > 0
      );

    const durationValues = durations.map(item => item.minutes);
    const minDuration = durationValues.length ? Math.min(...durationValues) : null;
    const maxDuration = durationValues.length ? Math.max(...durationValues) : null;

    const formatDuration = minutes => {
      const rounded = Math.round(minutes);
      const hours = Math.floor(rounded / 60);
      const remainingMinutes = rounded % 60;

      if (hours && remainingMinutes) return `${hours} h ${remainingMinutes} min`;
      if (hours) return `${hours} h`;
      return `${remainingMinutes} min`;
    };

    const durationLabel = minDuration === null
      ? null
      : maxDuration - minDuration > 10
        ? `${formatDuration(minDuration)} – ${formatDuration(maxDuration)}`
        : `~${formatDuration((minDuration + maxDuration) / 2)}`;

    const query = encodeURIComponent(book.title + " " + book.author);
    const table = createElement("div", "audiobook-results");

    for (const service of services) {
      const result = data[service.key] || { status: "unknown" };
      const row = createElement("div", "audiobook-result");

      const name = createElement("span", "audiobook-service");
      const logo = createElement("img");
      logo.src = logo.src = "static/" + service.logo;
      logo.alt = service.name;
      name.appendChild(logo);

      const status = createElement("span", "audiobook-status");

      if (
        result.status === "found" &&
        (
          result.availability === "included" ||
          (service.key === "audible" && result.availability === "credit")
        )
      ) {
        status.textContent = "✓";
        status.classList.add("included");
        status.title = uiText("Included");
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
        status.title = uiText("Purchase required");
      } else {
        const template = AUDIOBOOK_SEARCH_URLS[service.key];

        const searchLink = createElement("a", "manual-search", "?");
        searchLink.href = template.replace("{q}", query);
        searchLink.target = "_blank";
        searchLink.rel = "noopener noreferrer";
        searchLink.title = uiText("Search manually on ") + service.name;
        searchLink.setAttribute(
          "aria-label",
          uiText("Search manually on ") + service.name
        );

        status.appendChild(searchLink);
      }

      row.append(name, status);
      table.appendChild(row);
    }

    resultsContainer.innerHTML = "";
    resultsContainer.appendChild(table);

    if (averageRating !== null) {
      const rating = createElement(
        "span",
        "barcode-book-rating",
        `★ ${averageRating.toFixed(1)}`
      );

      rating.title = uiText("Average rating across {count} audiobook services", { count: ratings.length });
      extraDetails.appendChild(rating);
    }

    if (groupedSeries.length) {
      const primarySeries = groupedSeries[0];

      const seriesLabel = primarySeries.sequence != null
        ? uiText("Part {number}", { number: primarySeries.sequence })
        : uiText("Series");

      const seriesButton = createElement(
        "button",
        "barcode-book-series",
        seriesLabel
      );

      seriesButton.type = "button";
      seriesButton.setAttribute("aria-label", uiText("Audiobook series information"));

      seriesButton.addEventListener("click", () => {
        const existing = extraDetails.querySelector(".barcode-series-popover");

        if (existing) {
          existing.remove();
          return;
        }

        const popover = createElement("div", "barcode-series-popover");
        popover.setAttribute("role", "tooltip");
        popover.setAttribute("aria-live", "polite");

        groupedSeries.forEach(group => {
          const sequence = group.sequence != null
            ? `${group.sequence} · `
            : "";

          popover.appendChild(
            createElement(
              "div",
              "",
              `${group.providers.join(", ")}: ${sequence}${group.title}`
            )
          );
        });

        seriesWrapper.appendChild(popover);
      });

      seriesButton.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          extraDetails.querySelector(".barcode-series-popover")?.remove();
          seriesButton.focus();
        }
      });

      if (!document._barcodeSeriesClickHandler) {
        document._barcodeSeriesClickHandler = event => {
          document.querySelectorAll(".barcode-series-popover").forEach(popover => {
            const button = popover.parentElement.querySelector(".barcode-book-series");

            if (!button?.contains(event.target) && !popover.contains(event.target)) {
              popover.remove();
            }
          });
        };

        document.addEventListener("click", document._barcodeSeriesClickHandler);
      }

      const seriesWrapper = createElement("div", "barcode-duration-wrapper");
      seriesWrapper.appendChild(seriesButton);
      extraDetails.appendChild(seriesWrapper);
    }

    if (durationLabel !== null) {
      const duration = createElement(
        "button",
        "barcode-book-duration",
        `◴ ${durationLabel}`
      );

      duration.type = "button";
      duration.setAttribute("aria-label", uiText("Audiobook duration: {duration}", { duration: durationLabel }));

      duration.title = durations
        .map(item => `${item.name}: ${formatDuration(item.minutes)}`)
        .join("\n");

      duration.addEventListener("click", () => {
        const existing = extraDetails.querySelector(".barcode-duration-popover");

        if (existing) {
          existing.remove();
          return;
        }

        const popover = createElement("div", "barcode-duration-popover");
        popover.setAttribute("role", "tooltip");
        popover.setAttribute("aria-live", "polite");

        durations.forEach(item => {
          popover.appendChild(
            createElement(
              "div",
              "",
              `${item.name}: ${formatDuration(item.minutes)}`
            )
          );
        });

        durationWrapper.appendChild(popover);
      });

      if (!document._barcodeDurationClickHandler) {
        document._barcodeDurationClickHandler = event => {
          document.querySelectorAll(".barcode-duration-popover").forEach(popover => {
            const button = popover.parentElement.querySelector(".barcode-book-duration");

            if (!button?.contains(event.target) && !popover.contains(event.target)) {
              popover.remove();
            }
          });
        };

        document.addEventListener("click", document._barcodeDurationClickHandler);
      }

      duration.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          extraDetails.querySelector(".barcode-duration-popover")?.remove();
          duration.focus();
        }
      });

      const durationWrapper = createElement("div", "barcode-duration-wrapper");
      durationWrapper.appendChild(duration);
      extraDetails.appendChild(durationWrapper);
    }

  } catch (error) {
    console.error("Audiobook availability check failed:", error);

    resultsContainer.innerHTML = "";

    const message = createElement(
      "p",
      "audiobook-loading",
      uiText("Availability could not be checked.")
    );
    resultsContainer.appendChild(message);
  }
}

function renderManualBookLookup(isbn, language, cover) {
  barcodePreview.innerHTML = "";

  const card = createElement("div", "barcode-book-card");
  const details = createElement("div", "barcode-book-details");

  details.appendChild(
    createElement("strong", "barcode-book-title", uiText("Complete book details"))
  );

  details.appendChild(
    createElement(
      "p",
      "barcode-book-author",
      uiText("Google Books found this ISBN, but the metadata is incomplete. Please enter the missing details.")
    )
  );

  const titleLabel = createElement("label", "", uiText("Title *"));
  const titleInput = createElement("input", "manual-book-title");
  titleInput.type = "text";
  titleInput.required = true;
  titleInput.maxLength = 250;
  titleInput.placeholder = uiText("Book title");

  const authorLabel = createElement("label", "", uiText("Author *"));
  const authorInput = createElement("input", "manual-book-author");
  authorInput.type = "text";
  authorInput.required = true;
  authorInput.maxLength = 200;
  authorInput.placeholder = uiText("Author");

  const button = createElement(
    "button",
    "barcode-book-add",
    uiText("Continue")
  );
  button.type = "button";

  button.addEventListener("click", () => {
    const title = titleInput.value.trim();
    const author = authorInput.value.trim();

    if (!title || !author) {
      barcodeMessage.textContent = uiText("Please enter both title and author.");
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
      uiText("Book details ready. Check the metadata and audiobook availability.");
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

// Downloads the cover through the proxy and puts it into the entry's file input.
async function attachCover(book, coverInput) {
  const coverUrl =
    COVER_PROXY_URL + "?url=" +
    encodeURIComponent(book.cover.replace(/^http:\/\//i, "https://"));

  const response = await fetch(coverUrl);
  if (!response.ok) throw new Error(uiText("Cover download failed."));

  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) {
    throw new Error(uiText("Downloaded file is not an image."));
  }

  const extension = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif"
  }[blob.type] || "jpg";

  const file = new File([blob], `cover-${book.isbn}.${extension}`, { type: blob.type });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  coverInput.files = transfer.files;
  coverInput.dispatchEvent(new Event("change", { bubbles: true }));
}

async function addBookMetadata() {
  if (!currentBookMetadata) return;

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

  setEntryCollapsed(target, false);

  const coverInput = target.querySelector('input[name="cover"]');
  let coverAdded = false;

  if (book.cover && coverInput) {
    try {
      barcodeMessage.textContent = uiText("Adding book and downloading cover...");
      await attachCover(book, coverInput);
      coverAdded = true;
    } catch (error) {
      console.warn("Could not automatically download book cover:", error);
    }
  }

  barcodeMessage.textContent = coverAdded
    ? uiText("Book and cover added to the form. You can edit the details.")
    : uiText("Book added to the form. Please upload the cover manually if needed.");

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
