(async () => {
  const { worker, tokenKey, strings, covers, coverAliases = {}, unifiedShelf, shelves } = window.catalogueConfig;
  // Dynamic imports do not inherit the release version from the entry script.
  const entry = new URL(document.currentScript.src);
  const root = new URL("../../", entry);
  const { bookKey } = await import("./book-key.mjs");
  const coverIds = new Set(covers);
  const providers = { audible: "Audible", storytel: "Storytel", bookbeat: "BookBeat" };
  const providerSearchTemplates = {
    audible: "https://www.audible.de/search?keywords={q}",
    storytel: "https://www.storytel.com/de/search/all?query={q}&formats=abook",
    bookbeat: "https://www.bookbeat.com/de/search?query={q}",
  };
  const idPattern = /^[a-z0-9][a-z0-9-]{2,23}$/;
  const status = document.getElementById("catalogue-status");
  const marker = document.getElementById("catalogue-book");
  const optimizer = document.getElementById("catalogue-optimizer");
  const shelfTabs = document.querySelectorAll("[data-shelf]");
  const randomBook = document.getElementById("random-book");
  const openAddBook = document.getElementById("open-book-form");
  let shelf = "active";
  const lang = document.documentElement.lang;
  const messages = lang === "de"
    ? { error: "Der Katalog konnte nicht geladen werden.", retry: "Erneut versuchen",
        pending: "Hörbuchsuche läuft…", incomplete: "Hörbuchsuche unvollständig.", empty: "Keine Bücher gefunden." }
    : { error: "Could not load the catalogue.", retry: "Retry",
        pending: "Audiobook lookup is pending.", incomplete: "Some providers could not be checked.", empty: "No books found." };

  const { genreField, genres } = await import("./genres.mjs");
  const { createTracker } = await import("./reading-tracker.mjs" + entry.search);
  const tracker = createTracker({ lang, cover, bookUrl, reload: load,
    api: (path, method, body) => request(path, sessionStorage.getItem(tokenKey), method, body) });
  let loadVersion = 0;
  const pendingShelfMoves = new Set();

  const shelfQueries = { active: "", reading: "?reading=1", archive: "?archived=1" };

  function shelfUrl(destination) {
    return new URL(destination === "archive" && !unifiedShelf ? "archived.html" : "./" + shelfQueries[destination], root);
  }

  function bookShelf(book) {
    return book.reading ? "reading" : book.archived ? "archive" : "active";
  }

  function shelfUpdate(destination) {
    return destination === "reading" ? { reading: true } : { archived: destination === "archive" };
  }

  let discovery;
  function selectShelf() {
    discovery?.close();
    const query = new URLSearchParams(location.search);
    shelf = query.get("archived") === "1" ? "archive" : query.get("reading") === "1" ? "reading" : "active";
    if (shelf !== "archive") tracker.hide();
    if (randomBook) randomBook.hidden = shelf !== "active";
    if (openAddBook) openAddBook.disabled = shelf === "reading";
    for (const tab of shelfTabs) {
      if (tab.dataset.shelf === shelf) {
        tab.setAttribute("aria-current", "page");
        document.querySelector(".catalogue-shelf h1").textContent = tab.textContent;
        document.title = `${tab.textContent} · ${strings.mini}`;
      } else {
        tab.removeAttribute("aria-current");
      }
    }
  }

  if (shelfTabs.length) {
    if (location.pathname.endsWith("/archived.html")) history.replaceState(null, "", shelfUrl("archive"));
    selectShelf();
    for (const tab of shelfTabs) {
      tab.addEventListener("click", event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const next = tab.dataset.shelf;
        if (next === shelf) return;
        history.pushState(null, "", shelfUrl(next));
        selectShelf();
        load();
      });
    }
    addEventListener("popstate", () => {
      selectShelf();
      load();
    });
  }

  function isLookingUp(book) {
    return book.lookup_state === "pending" && !book.checked_at;
  }

  function lookupBadge(book) {
    return element("span", isLookingUp(book) ? "badge processing-badge" : "badge",
      isLookingUp(book) ? messages.pending : messages.incomplete);
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function actionDialog(message, { action, destructive = false } = {}) {
    const dialog = element("dialog", "catalogue-action-dialog");
    const form = element("form");
    form.method = "dialog";
    const heading = element("h2", "", message);
    heading.id = "catalogue-action-heading";
    dialog.setAttribute("aria-labelledby", heading.id);
    const actions = element("div", "metadata-edit-actions");
    const dismiss = element("button", "", action ? catalogueText("Cancel") : "OK");
    dismiss.value = "cancel";
    dismiss.autofocus = true;
    actions.append(dismiss);
    form.append(heading);
    if (action) {
      const submit = element("button", destructive ? "dialog-delete" : "", action);
      submit.value = "confirm";
      actions.append(submit);
      if (destructive) form.append(element("p", "", catalogueText(
        "This removes the book from your shelf. It stays in the catalogue if you keep another book from the series. Otherwise, the book and unused series entries are permanently deleted."
      )));
    }
    form.append(actions);
    dialog.append(form);

    return new Promise(resolve => {
      dialog.addEventListener("close", () => {
        dialog.remove();
        resolve(dialog.returnValue === "confirm");
      }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  window.catalogueNotice = actionDialog;

  function notify(message) {
    const region = document.getElementById("operation-notifications");
    if (!region) return;
    const notice = element("div", "operation-notification", message);
    region.replaceChildren(notice);
    setTimeout(() => notice.remove(), 5000);
  }

  function httpsLink(value) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password) return url.href;
    } catch {
      return null;
    }
    return null;
  }

  function login() {
    sessionStorage.removeItem(tokenKey);
    const target = new URL("admin.html", root);
    target.searchParams.set("return", location.href);
    location.replace(target);
  }

  window.catalogueSessionExpired = login;

  async function request(path, token, method = "GET", body, signal) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) headers["Content-Type"] = "application/json";
    const result = await fetch(worker + path, {
      method, signal, cache: "no-store", headers, body: body && JSON.stringify(body),
    });
    if (result.status === 401) {
      login();
      return null;
    }
    if (method === "GET" && marker && result.status === 404) {
      status.textContent = strings.nf_p;
      return null;
    }
    if (result.status === 204) return true;
    if (method === "POST" && result.status === 409) return false;
    if (!result.ok) {
      const error = await result.json().catch(() => ({}));
      throw new Error(error.error ? catalogueText(error.error) : messages.error);
    }
    return result.json();
  }

  function cover(book) {
    const tile = () => {
      const box = element("div", "cover tile");
      box.setAttribute("aria-hidden", "true");
      box.style.setProperty("--h", "220");
      box.append(element("span", "", Array.from(book.title)[0]?.toUpperCase() || "?"));
      return box;
    };
    const uploaded = book.cover_ref === "d1:jpeg";
    const coverId = coverIds.has(book.id) ? book.id : coverAliases[bookKey(book.title, book.author)];
    const local = coverId && new URL(`${coverId}/cover.jpg`, root).href;
    const sources = [...new Set([httpsLink(book.cover_ref), local,
      ...[book.cover_url, ...(book.cover_urls ?? [])].map(httpsLink)].filter(Boolean))];
    if (!uploaded && !sources.length) return tile();
    const box = element("div", "cover");
    const image = element("img");
    image.alt = "";
    image.loading = "lazy";
    image.width = 112;
    image.height = 168;
    const tryNext = () => {
      const url = sources.shift();
      if (!url) {
        box.replaceWith(tile());
        return;
      }
      image.referrerPolicy = "no-referrer";
      image.src = url;
    };
    image.addEventListener("error", tryNext);
    box.append(image);
    if (uploaded) {
      const headers = { Authorization: `Bearer ${sessionStorage.getItem(tokenKey)}` };
      fetch(`${worker}/catalogue/${book.id}/cover`, { headers, cache: "no-store" })
        .then(response => {
          if (!response.ok) throw new Error("Cover unavailable");
          return response.blob();
        })
        .then(blob => {
          if (!image.isConnected) return;
          const source = URL.createObjectURL(blob);
          const release = () => URL.revokeObjectURL(source);
          image.addEventListener("load", release, { once: true });
          image.addEventListener("error", release, { once: true });
          image.loading = "eager";
          image.src = source;
        })
        .catch(tryNext);
    } else {
      tryNext();
    }
    return box;
  }

  function providerSearch(provider, title) {
    return providerSearchTemplates[provider].replace("{q}", encodeURIComponent(title));
  }

  const manualLinkText = lang === "de" ? "Link vom Nutzer manuell hinzugefügt" : "Link added manually by the user";

  function providerIcons(availability, title, searchUnconfirmed = false, interactive = true) {
    const icons = element("div", "provider-icons");
    for (const [key, name] of Object.entries(providers)) {
      const entry = availability.find(item => item.provider === key);
      const href = httpsLink(entry?.url);
      let state = "unknown";
      if (!href && ["none", "unavailable"].includes(entry?.status)) state = "unavailable";
      if (href && ["included", "credit"].includes(entry.status)) state = "included";
      if (href && ["purchase", "buy"].includes(entry.status)) state = "purchase";
      if (href && entry.manual) state = "manual";
      const icon = element("span", `provider-icon provider-${key} ${state}`);
      const statusText = state === "unavailable" ? strings.none_on.replace("{s}", name)
        : state === "manual" ? `${name}: ${manualLinkText}`
        : `${name}: ${state === "included" ? strings.st_included
          : state === "purchase" ? strings.st_buy : strings.st_plan_unknown}`;
      icon.title = statusText;
      icon.setAttribute("aria-label", icon.title);
      const image = element("img");
      image.src = new URL(`static/images/${key}.svg`, root);
      image.alt = "";
      image.loading = "lazy";
      icon.append(image);
      if (state === "manual") icon.append(listenPlan("manual"));
      if (state === "purchase" || state === "unknown") {
        const badge = element("span", `provider-${state}-marker`, state === "purchase" ? "€" : "?");
        badge.setAttribute("aria-hidden", "true");
        icon.append(badge);
      }
      const destination = href || ((state === "unavailable" || searchUnconfirmed) && providerSearch(key, title));
      if (interactive && destination) {
        const link = element("a", "provider-link");
        link.href = destination;
        link.setAttribute("aria-label", state === "manual" ? statusText : href ? strings.listen_on.replace("{s}", name)
          : [state === "unavailable" && strings.none_on.replace("{s}", name),
            strings.search_on.replace("{s}", name)].filter(Boolean).join(". "));
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.append(icon);
        icons.append(link);
      } else {
        icons.append(icon);
      }
    }
    return icons;
  }

  window.entryProviderIcons = availability => providerIcons(availability, "", false, false);

  function chooseShelf(book) {
    const current = book.series_only ? null : bookShelf(book);
    const dialog = element("dialog", "catalogue-action-dialog");
    const form = element("form");
    form.method = "dialog";
    const title = element("h2", "", catalogueText(current ? "Move “{title}”" : "Add “{title}” to a shelf", { title: book.title }));
    title.id = "catalogue-shelf-heading";
    dialog.setAttribute("aria-labelledby", title.id);
    form.append(title);
    if (current) form.append(element("p", "", catalogueText("Current shelf: {shelf}", { shelf: shelves[current] })));
    const choices = element("div", "catalogue-shelf-choices");
    const readingSupported = Object.hasOwn(book, "reading");
    for (const [destination, label] of Object.entries(shelves)) {
      if (destination === current) continue;
      const name = destination === "archive" ? catalogueText("Archive")
        : destination === "active" && current === "archive" ? catalogueText("Restore") : label;
      const button = element("button", "", name);
      button.value = destination;
      button.disabled = !readingSupported && (destination === "reading" || (!current && destination === "archive"));
      choices.append(button);
    }
    form.append(choices);
    if (!readingSupported) form.append(element("p", "", catalogueText("The currently reading shelf needs a catalogue update.")));
    const actions = element("div", "metadata-edit-actions");
    const cancel = element("button", "", catalogueText("Cancel"));
    cancel.value = "cancel";
    cancel.autofocus = true;
    actions.append(cancel);
    form.append(actions);
    dialog.append(form);

    return new Promise(resolve => {
      dialog.addEventListener("close", () => {
        dialog.remove();
        resolve(Object.hasOwn(shelves, dialog.returnValue) ? dialog.returnValue : null);
      }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  async function moveBook(book, destination, button) {
    if (pendingShelfMoves.has(book.id)) return;
    const buttons = button.closest(".catalogue-card")?.querySelectorAll(
      ":is(.cover-archive-button, .cover-shelf-button):enabled"
    ) ?? [button];
    pendingShelfMoves.add(book.id);
    for (const control of buttons) control.disabled = true;
    try {
      const payload = { ...shelfUpdate(destination), ...(book.series_only ? { activateSeries: true } : {}) };
      const updated = await request(`/catalogue/${book.id}`, sessionStorage.getItem(tokenKey), "PATCH", payload);
      if (!updated) return;
      await load();
      if (destination === "archive" && !book.archived && updated.book?.finished) {
        await tracker.review(updated.book, true);
        return;
      }
      notify(catalogueText("Moved “{title}” to {shelf}.", { title: book.title, shelf: shelves[destination] }));
    } catch (error) {
      status.textContent = error.message;
    } finally {
      pendingShelfMoves.delete(book.id);
      for (const control of buttons) control.disabled = false;
    }
  }

  function shelfButton(book) {
    const label = catalogueText(book.series_only ? "Add to shelf" : "Move book");
    const button = element("button", "manage-move", label);
    button.type = "button";
    button.setAttribute("aria-haspopup", "dialog");
    button.addEventListener("click", async () => {
      const destination = await chooseShelf(book);
      if (destination) await moveBook(book, destination, button);
    });
    return button;
  }

  function cardShelfAction(book, className, label, icon) {
    const button = element("button", className);
    button.type = "button";
    button.title = `${label} · ${book.title}`;
    button.setAttribute("aria-label", button.title);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", icon);
    svg.append(path);
    button.append(svg);
    return button;
  }

  function cardShelfButtons(book) {
    const restore = Boolean(book.archived);
    const label = catalogueText(restore ? "Restore" : "Archive");
    const archive = cardShelfAction(book, "cover-archive-button", label, restore
      ? "M3 4v16m18-16v16M3 12h18M3 20h18M6 6h3v6m2-7h3v7m2-5 2-1 2 6M6 15h4v5m3-6h4v6"
      : "M3 9h18v11H3zM3 9l3-5h12l3 5m-9-5v5m-3 5h6");
    if (restore) {
      archive.setAttribute("aria-haspopup", "dialog");
      archive.addEventListener("click", async () => {
        if (await actionDialog(catalogueText("Restore this book?"), { action: label })) {
          await moveBook(book, "active", archive);
        }
      });
    } else {
      archive.addEventListener("click", () => moveBook(book, "archive", archive));
    }
    if (book.reading) {
      const finishLabel = catalogueText("Mark as read");
      const finish = cardShelfAction(book, "cover-shelf-button", finishLabel,
        "M2 2h2v20H2z M4 3h18v13H4z M5 4h16v11H5z " +
        "M5 4h4v4H5z M13 4h4v4h-4z M9 8h4v3H9z M17 8h4v3h-4z M5 11h4v4H5z M13 11h4v4h-4z");
      finish.querySelector("path").setAttribute("fill-rule", "evenodd");
      finish.addEventListener("click", () => moveBook(book, "archive", finish));
      return [archive, finish];
    }
    const reading = cardShelfAction(book, "cover-shelf-button",
      catalogueText("Move to Currently reading"),
      "M8 5a1 1 0 0 0-1.5.87v12.26A1 1 0 0 0 8 19l10.5-6.13a1 1 0 0 0 0-1.74Z");
    reading.disabled = !Object.hasOwn(book, "reading");
    reading.addEventListener("click", () => moveBook(book, "reading", reading));
    return [archive, reading];
  }

  function bookUrl(id) {
    const target = new URL("book.html", root);
    target.searchParams.set("id", id);
    return target;
  }

  function bookCard(book, manage = false) {
    const wrapper = element("div", "book-card-wrapper");
    wrapper.dataset.s = `${book.title} ${book.author}`.toLowerCase();
    const href = book.id ? bookUrl(book.id) : book.availability.map(entry => httpsLink(entry.url)).find(Boolean);
    const link = element(href ? "a" : "div", "cardlink");
    if (href) link.href = href;
    if (book.current) {
      wrapper.classList.add("series-current");
      link.setAttribute("aria-current", "page");
    }
    const title = element("div", "t", book.title);
    title.title = book.title;
    const author = element("div", "a", book.author);
    author.title = book.author;
    link.append(cover(book), title, author);
    if (book.lookup_state === "pending") link.append(lookupBadge(book));
    const stack = element("div", "catalogue-card");
    const overlay = element("div", "cover-provider-overlay");
    overlay.append(providerIcons(book.availability, book.title, book.sequence != null));
    stack.append(link, overlay);
    if (manage) stack.append(...cardShelfButtons(book));
    if (book.sequence != null) {
      const badge = element("span", "series-part-number", String(book.sequence));
      badge.setAttribute("aria-label", catalogueText("Part {n}", { n: book.sequence }));
      if (book.id && !book.series_only) markSeriesBookAdded(badge, book.sequence);
      stack.append(badge);
    }
    wrapper.append(stack);
    return wrapper;
  }

  function markSeriesBookAdded(badge, sequence) {
    if (!badge) return;
    badge.classList.add("series-part-owned");
    badge.setAttribute("aria-label", catalogueText("Part {n} · In your catalogue", { n: sequence }));
    badge.title = "In your catalogue";
  }

  function seriesSection(book, series) {
    const section = element("section", "detail-series");
    section.id = "book-series";
    section.tabIndex = -1;
    const heading = element("h2", "", series.title);
    const header = element("div", "detail-series-header");
    const addSeries = element("button", "detail-about-lookup", catalogueText("Add series"));
    addSeries.type = "button";
    addSeries.hidden = true;
    const refreshSeries = element("button", "detail-about-lookup", catalogueText("Refresh series"));
    refreshSeries.type = "button";
    refreshSeries.hidden = true;
    const actions = element("div", "metadata-edit-actions");
    actions.append(refreshSeries, addSeries);
    header.append(heading, actions);
    const feedback = element("p", "", "");
    feedback.setAttribute("role", "status");
    const grid = element("div", "grid");
    const navigation = element("nav", "series-navigation");
    navigation.setAttribute("aria-label", lang === "de" ? "Reihennavigation" : "Series navigation");
    navigation.hidden = true;
    section.append(header, navigation, feedback, grid);
    const addButtons = new Map();
    let adding = false;

    async function addParts(parts, wholeSeries) {
      if (adding || !parts.length) return;
      adding = true;
      addSeries.disabled = true;
      refreshSeries.disabled = true;
      for (const button of addButtons.values()) button.disabled = true;
      try {
        let destination = "active";
        if (wholeSeries) {
          const message = catalogueText(parts.length === 1 ? "Add 1 book from “{title}”?" : "Add {count} books from “{title}”?",
            { count: parts.length, title: heading.textContent });
          if (!await actionDialog(message, { action: catalogueText("Add series") })) return;
        } else {
          destination = await chooseShelf(parts[0]);
          if (!destination) return;
        }

        let added = 0;
        let completedPart;
        let failed = 0;
        const token = sessionStorage.getItem(tokenKey);
        for (const part of parts) {
          feedback.textContent = catalogueText("Adding “{title}”…", { title: part.title });
          try {
            const result = await request(`/catalogue/${part.id}`, token, "PATCH", { activateSeries: true, ...shelfUpdate(destination) });
            if (result === null) return;
            const button = addButtons.get(part);
            const card = button.closest(".catalogue-card");
            markSeriesBookAdded(card.querySelector(".series-part-number"), part.sequence);
            card.append(...cardShelfButtons(result.book));
            button.remove();
            addButtons.delete(part);
            if (destination === "archive" && result.book.finished) completedPart = result.book;
            added++;
          } catch {
            failed++;
          }
        }
        feedback.textContent = [
          added ? catalogueText("{count} added", { count: added }) : "",
          failed ? catalogueText("{count} could not be added. Try again.", { count: failed }) : "",
        ].filter(Boolean).join(" · ");
        if (completedPart) {
          try {
            await tracker.review(completedPart, true);
          } catch (error) {
            feedback.textContent = error.message;
          }
        }
      } finally {
        adding = false;
        addSeries.disabled = false;
        refreshSeries.disabled = false;
        addSeries.hidden = !addButtons.size;
        for (const button of addButtons.values()) button.disabled = false;
      }
    }

    addSeries.addEventListener("click", () => addParts([...addButtons.keys()], true));

    async function loadSeries(refresh = false) {
      feedback.textContent = catalogueText("Looking up series books…");
      refreshSeries.disabled = true;
      addSeries.disabled = true;
      for (const button of addButtons.values()) button.disabled = true;
      try {
        const token = sessionStorage.getItem(tokenKey);
        const path = `/catalogue/${book.id}/series`;
        let result = await request(refresh ? path + "?refresh=1" : path, token, refresh ? "POST" : "GET");
        // A provider checks up to five volumes per request; the roster holds up to fifty.
        for (let batch = 0; batch < 10 && section.isConnected && result?.series?.pending; batch++) {
          const next = await request(path + "?continue=1", token, "POST").catch(() => null);
          if (!next?.series || next.series.id !== result.series.id) break;
          result = next;
        }
        if (!section.isConnected || !result) return;
        const related = result.series?.parts ?? [];
        if (result.series) heading.textContent = result.series.title;
        const currentIndex = related.findIndex(part => part.current);
        const current = related[currentIndex];
        navigation.replaceChildren();
        const previous = current && related[currentIndex - 1];
        if (previous?.id) {
          const target = new URL("book.html", root);
          target.searchParams.set("id", previous.id);
          const label = lang === "de" ? "Vorheriger Band" : "Previous volume";
          const link = element("a", "detail-about-lookup", label);
          link.href = target;
          link.setAttribute("aria-label", `${label}: ${previous.title}`);
          navigation.append(link);
        }
        navigation.hidden = !navigation.childElementCount;
        if (current?.availability.some(entry => entry.url)) {
          marker.querySelector(".detail-listening")?.replaceWith(listening(current.availability, book.title));
        }
        if (current?.cover_urls?.length) {
          document.querySelector(".hero .cover.tile")?.replaceWith(cover(current));
        }
        feedback.textContent = related.length > 1 ? "" : catalogueText("No saved series parts yet. Use Refresh series to look them up.");
        addButtons.clear();
        grid.replaceChildren();
        for (const part of related) {
          const card = bookCard(part, Boolean(part.id && !part.series_only && Object.hasOwn(part, "archived")));
          grid.append(card);
          if (part.series_only && !part.current) {
            const add = element("button", "cover-archive-button series-add-book", "+");
            add.type = "button";
            add.title = `Add ${part.title}`;
            add.setAttribute("aria-label", add.title);
            add.addEventListener("click", () => addParts([part], false));
            addButtons.set(part, add);
            card.querySelector(".catalogue-card").append(add);
          }
        }
        addSeries.hidden = !addButtons.size;
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        refreshSeries.hidden = false;
        refreshSeries.disabled = false;
        addSeries.disabled = false;
        for (const button of addButtons.values()) button.disabled = false;
      }
    }
    refreshSeries.addEventListener("click", () => loadSeries(true));

    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      loadSeries();
    }, { rootMargin: "120px" });
    observer.observe(section);
    return section;
  }

  function showShelf(books, payload) {
    const grid = document.querySelector(".grid");
    const search = document.getElementById("q");
    const counter = document.getElementById("n");
    const sort = document.getElementById("shelf-sort");
    const archive = shelf === "archive";
    const sortKey = archive ? "library-catalogue-archive-sort" : "library-catalogue-sort";
    const collator = new Intl.Collator(lang, { numeric: true, sensitivity: "base" });
    const cards = books.map(book => ({
      book,
      card: bookCard(book, true),
      hasAudio: book.availability.some(entry => httpsLink(entry.url)),
    }));
    if (randomBook) {
      const eligible = shelf !== "active" ? [] : cards.filter(({ hasAudio }) => hasAudio);
      randomBook.disabled = !eligible.length;
      randomBook.onclick = eligible.length ? () => {
        const { book } = eligible[Math.floor(Math.random() * eligible.length)];
        location.assign(bookUrl(book.id));
      } : null;
    }
    const byTitle = (a, b) => collator.compare(a.book.title, b.book.title);
    const orders = {
      title: byTitle,
      author: (a, b) => collator.compare(a.book.author, b.book.author) || byTitle(a, b),
      audio: (a, b) => Number(b.hasAudio) - Number(a.hasAudio) || byTitle(a, b),
    };
    if (archive) {
      // ISO dates and month-only entries sort chronologically, with undated books last.
      orders.recent = (a, b) => (b.book.finished || "").localeCompare(a.book.finished || "");
    }
    function reorder() {
      const mode = sort?.value;
      const ordered = Object.hasOwn(orders, mode) ? [...cards].sort(orders[mode]) : cards;
      grid.append(...ordered.map(entry => entry.card));
    }
    grid.querySelectorAll(".book-card-wrapper").forEach(card => card.remove());
    if (sort) {
      const recent = sort.querySelector('[value="recent"]');
      recent.dataset.addedLabel ??= recent.textContent;
      recent.textContent = archive ? catalogueText("Recently finished") : recent.dataset.addedLabel;
      sort.value = "recent";
      try {
        const saved = localStorage.getItem(sortKey);
        if (saved === "recent" || Object.hasOwn(orders, saved)) sort.value = saved;
      } catch {
        // Sorting is still available when storage is disabled.
      }
      sort.onchange = () => {
        reorder();
        try {
          localStorage.setItem(sortKey, sort.value);
        } catch {
          // The current selection still applies to this page.
        }
      };
    }
    reorder();
    function filter() {
      const query = discovery?.active ? "" : search.value.trim().toLowerCase();
      let visible = 0;
      for (const { card, book } of cards) {
        card.hidden = !card.dataset.s.includes(query) || !tracker.matches(book);
        if (!card.hidden) visible++;
      }
      counter.textContent = visible === 1 ? counter.dataset.one ?? counter.dataset.t.replace("{n}", visible)
        : counter.dataset.t.replace("{n}", visible);
      const searchCount = document.querySelector(".discovering h1 small");
      if (searchCount) searchCount.textContent = counter.textContent;
      status.textContent = visible ? "" : messages.empty;
    }
    if (shelf === "archive") tracker.show(payload,filter);
    search.oninput = filter;
    filter();
  }

  function listenPlan(state, plan) {
    const paths = {
      included: "M5.5 10l3 3 6-6",
      purchase: "M4 7h12l1 10H3L4 7zm3 1V5a3 3 0 0 1 6 0v3",
      unavailable: "M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 1 0 0-15zM5 15 15 5",
      unknown: "M7 7a3 3 0 1 1 4 2.8c-.6.4-1 .9-1 2.2m0 3h.01",
    };
    const indicator = element("span", `listen-plan ${state}`);
    if (plan) indicator.dataset.plan = plan;
    indicator.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("width", "15");
    svg.setAttribute("height", "15");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.55");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", paths[state === "manual" ? "included" : state]);
    svg.append(path);
    indicator.append(svg);
    return indicator;
  }

  function appendAudioRetry(section, book) {
    const key = `audio-retry:${book.id}`;
    const button = element("button", "detail-about-lookup", catalogueText("Search for audiobooks again"));
    button.type = "button";
    const feedback = element("div", "foot");
    feedback.setAttribute("role", "status");
    section.append(button, feedback);

    function cooldown() {
      const remaining = Number(sessionStorage.getItem(key)) - Date.now();
      button.disabled = remaining > 0;
      if (button.disabled) setTimeout(cooldown, remaining);
      else sessionStorage.removeItem(key);
    }
    cooldown();
    if (isLookingUp(book)) {
      button.disabled = true;
      setTimeout(cooldown, 34000);
    }

    button.addEventListener("click", async () => {
      button.disabled = true;
      feedback.textContent = messages.pending;
      const path = `/catalogue/${book.id}`;
      const token = sessionStorage.getItem(tokenKey);
      try {
        if (!await request(path + "/availability?force=1", token, "POST")) return;
        sessionStorage.setItem(key, String(Date.now() + 60000));
        // The Worker acknowledges the request before it saves provider results.
        for (let attempt = 0; attempt < 16; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          if (!section.isConnected) return;
          const update = await request(path, token);
          if (!update || !section.isConnected) return;
          if (!update.book.checked_at || update.book.checked_at === book.checked_at) continue;
          showBook(update);
          const note = marker.querySelector(".detail-listening [role=status]");
          if (note && !update.availability.some(item => httpsLink(item.url))) note.textContent = update.book.lookup_state === "pending"
            ? messages.incomplete : catalogueText("No audiobook links found.");
          return;
        }
        feedback.textContent = catalogueText("Search is taking longer than expected. Reload the page later.");
      } catch {
        feedback.textContent = catalogueText("Audiobook search failed. Please try again later.");
      } finally {
        if (section.isConnected) cooldown();
      }
    });
  }

  function listening(availability, title) {
    const section = element("div", "detail-listening");
    const buttons = element("div", "btns");
    section.append(element("h2", "", strings.listen));
    for (const [key, name] of Object.entries(providers)) {
      const entry = availability.find(item => item.provider === key);
      const href = httpsLink(entry?.url);
      const missing = !href && ["none", "unavailable"].includes(entry?.status);
      const row = element("a", "book-listen-link");
      row.href = href || providerSearch(key, title);
      if (missing) {
        row.classList.add("is-unavailable");
        row.target = "_blank";
        row.rel = "noopener noreferrer";
      }
      const icon = element("img", "book-listen-provider");
      icon.src = new URL(`static/images/${key}.svg`, root);
      icon.alt = "";
      const label = element("span", "lbl");
      const labelKey = missing ? "none_on" : href ? "listen_on" : "search_on";
      label.append(element("strong", "", strings[labelKey].replace("{s}", name)));

      const plan = entry?.status;
      const included = href && ["included", "credit"].includes(plan);
      const purchase = href && ["buy", "purchase"].includes(plan);
      const manual = href && entry.manual;
      const state = manual ? "manual" : included ? "included" : purchase ? "purchase" : missing ? "unavailable" : "unknown";
      const planText = manual ? manualLinkText : included ? (lang === "de" ? "Enthalten" : "Included")
        : purchase ? strings.st_buy : missing ? strings.search_on.replace("{s}", name)
        : href ? strings.st_plan_unknown
        : entry?.lookupFailed ? strings.st_check_failed : strings.st_unchecked;
      label.append(element("small", "", [planText, entry?.note].filter(Boolean).join(" · ")));
      row.append(icon, label, listenPlan(state, plan));
      const arrow = element("span", "listen-arrow", "→");
      arrow.setAttribute("aria-hidden", "true");
      row.append(arrow);
      buttons.append(row);
    }
    if (buttons.childElementCount) section.append(buttons);
    return section;
  }

  function formatDate(value) {
    const date = new Date(value.length === 7 ? `${value}-01` : value);
    if (Number.isNaN(date.getTime())) return value;
    const options = { month: "long", year: "numeric", timeZone: "UTC" };
    if (value.length !== 7) options.day = "numeric";
    return date.toLocaleDateString(lang, options);
  }

  function editMetadata(book, availability) {
    const dialog = element("dialog", "metadata-editor");
    const form = element("form");
    const heading = element("h2", "", catalogueText("Edit book metadata"));
    heading.id = "metadata-editor-heading";
    dialog.setAttribute("aria-labelledby", heading.id);
    const lookupStatus = element("p", "metadata-lookup-status", catalogueText("Checking title and author…"));
    lookupStatus.setAttribute("role", "status");
    form.append(heading, lookupStatus);
    const inputs = {};
    const fields = [
      ["title", catalogueText("Title"), 250, true],
      ["author", catalogueText("Author"), 200, true],
      ["publisher", catalogueText("Publisher"), 200, false],
      ["lang", catalogueText("Language code"), 20, true],
      ["description", catalogueText("Description"), 4000, false],
    ];
    for (const [name, caption, limit, required] of fields) {
      const label = element("label", "", caption);
      const input = element(name === "description" ? "textarea" : "input");
      input.name = name;
      input.value = book[name] ?? "";
      input.maxLength = limit;
      input.required = required;
      if (name === "description") input.rows = 5;
      inputs[name] = input;
      label.append(input);
      const group = element("div", "metadata-edit-field");
      group.append(label);
      form.append(group);
    }
    const coverLabel = element("label", "", catalogueText("Replace cover"));
    const coverInput = element("input");
    coverInput.type = "file";
    coverInput.accept = "image/*";
    const coverPreview = element("img", "metadata-cover-preview");
    coverPreview.alt = catalogueText("New cover preview");
    coverPreview.hidden = true;
    coverLabel.append(coverInput);
    form.append(coverLabel, coverPreview);
    form.append(genreField(book,lang));
    const linkFields = [];
    const savedLinks = element("fieldset", "metadata-provider-links");
    savedLinks.append(element("legend", "", catalogueText("Audiobook links")));
    for (const [provider, name] of Object.entries(providers)) {
      const entry = availability.find(item => item.provider === provider);
      const previousUrl = entry?.url ?? null;
      const label = element("label", "", name);
      const input = element("input");
      input.type = "url";
      input.dir = "ltr";
      input.maxLength = 4000;
      input.spellcheck = false;
      input.value = previousUrl ?? "";
      label.append(input);
      savedLinks.append(label);
      const removedUrl = httpsLink(entry?.removedUrl);
      if (!previousUrl && removedUrl) {
        const restore = element("button", "detail-about-lookup", lang === "de"
          ? "Entfernten Link einfügen" : "Insert removed link");
        restore.type = "button";
        restore.addEventListener("click", () => {
          if (!input.value) input.value = removedUrl;
          restore.disabled = true;
          input.focus();
          input.select();
        });
        input.addEventListener("input", () => { restore.disabled = Boolean(input.value); });
        savedLinks.append(restore);
      }
      linkFields.push({ input, provider, previousUrl });
    }
    form.append(savedLinks);
    let newCover;
    const feedback = element("p", "", "");
    feedback.setAttribute("role", "alert");
    const actions = element("div", "metadata-edit-actions");
    const cancel = element("button", "", catalogueText("Cancel"));
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const save = element("button", "", catalogueText("Save changes"));
    save.type = "submit";
    coverInput.addEventListener("change", async () => {
      const file = coverInput.files[0];
      newCover = undefined;
      coverPreview.hidden = true;
      coverPreview.removeAttribute("src");
      feedback.textContent = "";
      save.disabled = Boolean(file);
      if (!file) return;
      try {
        const compressed = await compressBookCover(file);
        if (coverInput.files[0] !== file) return;
        newCover = compressed;
        coverPreview.src = compressed;
        coverPreview.hidden = false;
      } catch (error) {
        if (coverInput.files[0] !== file) return;
        feedback.textContent = error.message;
      }
      save.disabled = false;
    });
    actions.append(cancel, save);
    form.append(feedback, actions);
    dialog.append(form);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();

    const path = `/catalogue/${book.id}`;
    const token = sessionStorage.getItem(tokenKey);
    request(path + "/canonical-title", token, "POST").then(result => {
      if (!dialog.open || !result) return;
      const changes = ["title", "author"]
        .filter(field => typeof result[field] === "string" && result[field] !== book[field]);
      lookupStatus.textContent = changes.length
        ? catalogueText("Suggestions from {source}", { source: result.source })
        : catalogueText("No title or author changes suggested.");
      for (const field of changes) {
        const use = element("button", "", catalogueText("Use suggested {field} — {value}", { field: inputs[field].parentElement.textContent, value: result[field] }));
        use.type = "button";
        use.addEventListener("click", () => {
          inputs[field].value = result[field];
          inputs[field].focus();
        });
        inputs[field].parentElement.after(use);
      }
    }).catch(() => {
      lookupStatus.textContent = catalogueText("Could not check for suggestions. You can still edit the details.");
    });

    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (save.disabled || (coverInput.files.length && !newCover)) return;
      const metadata = Object.fromEntries(new FormData(form));
      if (metadata.genre === (book.genre || "")) delete metadata.genre;
      const providerLinks = linkFields.map(({ input, provider, previousUrl }) =>
        ({ provider, previousUrl, url: input.value.trim() || null }))
        .filter(({ previousUrl, url }) => previousUrl !== url);
      save.disabled = true;
      cancel.disabled = true;
      coverInput.disabled = true;
      savedLinks.disabled = true;
      feedback.textContent = "";
      try {
        if (await request(path, token, "PATCH", { metadata, cover: newCover, providerLinks })) {
          dialog.close();
          await load();
        }
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        cancel.disabled = false;
        coverInput.disabled = false;
        savedLinks.disabled = false;
        save.disabled = false;
      }
    });
  }

  function showBook({ book, availability, lookupDetails }) {
    const hero = document.querySelector(".hero");
    const heading = hero.querySelector("h1");
    hero.querySelector(".cover")?.remove();
    hero.querySelector(".metadata-edit-button")?.remove();
    heading.parentElement.querySelectorAll(".author, .pub, .detail-publication, .book-audiobook-metadata").forEach(node => node.remove());
    marker.replaceChildren();
    heading.textContent = book.title;
    document.title = `${book.title} · ${strings.mini}`;
    hero.prepend(cover(book));
    const edit = element("button", "metadata-edit-button", catalogueText("Edit"));
    edit.type = "button";
    edit.addEventListener("click", () => editMetadata(book, availability));
    hero.append(edit);
    if (book.author) heading.parentElement.append(element("p", "author", book.author));
    if (book.publisher) heading.parentElement.append(element("p", "pub", book.publisher));
    const publication = [];
    if (/^[a-z]{2,3}$/i.test(book.lang)) {
      const language = new Intl.DisplayNames([lang], { type: "language", fallback: "none" }).of(book.lang.toLowerCase());
      if (language) publication.push(language);
    }
    if (book.first_published_year) {
      publication.push(lang === "de" ? `Erstveröffentlichung ${book.first_published_year}`
        : `First published ${book.first_published_year}`);
    }
    if (book.genre) publication.push(lang === "de" || !Object.hasOwn(genres,book.genre) ? book.genre : genres[book.genre]);
    else if (book.genre_source === "review") publication.push(lang === "de" ? "Genre prüfen" : "Review genre");
    if (publication.length) heading.parentElement.append(element("p", "detail-publication", publication.join(" · ")));
    const back = document.querySelector(".detail-back");
    if (back) back.href = shelfUrl(bookShelf(book));
    const metadata = element("div", "book-audiobook-metadata barcode-book-extra-details");
    const series = book.series ?? preferredAudiobookSeries(availability);
    const seriesView = series && seriesSection(book, series);
    renderAudiobookMetadata(metadata, availability, seriesView && (() => {
      seriesView.focus();
    }), book.series);
    if (metadata.childElementCount) heading.parentElement.append(metadata);
    if (book.finished) marker.append(element("span", "chip", strings.finished.replace("{d}", formatDate(book.finished))));
    const description = (book.description || "").split(/\r?\n+/).map(p => p.trim()).filter(Boolean);
    if (book.lookup_state === "pending") marker.append(lookupBadge(book));
    const actions = element("div", "admin-book-actions book-manage-row");
    const remove = element("button", "manage-delete", catalogueText("Delete"));
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!await actionDialog(catalogueText("Delete “{title}”?", { title: book.title }), { action: catalogueText("Delete"), destructive: true })) return;
      remove.disabled = true;
      try {
        const token = sessionStorage.getItem(tokenKey);
        if (await request(`/catalogue/${book.id}`, token, "DELETE")) {
          location.replace(shelfUrl(bookShelf(book)));
        }
      } catch (error) {
        status.textContent = error.message;
        remove.disabled = false;
      }
    });
    actions.append(shelfButton(book));
    if (book.archived && Object.hasOwn(book, "pages")) {
      const editReading = element("button","manage-move",lang === "de" ? "Lesedaten" : "Reading data");
      editReading.type = "button";
      editReading.onclick = () => tracker.review({ ...book, availability });
      actions.append(editReading);
    }
    if (!book.series_only) actions.append(remove);
    const shelfState = element("div", "detail-shelf-state");
    shelfState.append(element("span", "detail-shelf-label",
      book.series_only ? catalogueText("Series book") : shelves[bookShelf(book)]), actions);
    const audio = listening(availability, book.title);
    if (!availability.some(item => providers[item.provider] && httpsLink(item.url)) ||
        availability.some(item => item.manual || item.removedUrl)) {
      appendAudioRetry(audio, book);
      if (availability.some(item => item.manual || item.removedUrl)) {
        audio.append(element("p", "foot", lang === "de"
          ? "Die Suche ersetzt gespeicherte Links und kann entfernte Links wiederherstellen."
          : "Searching replaces saved links and can restore removed links."));
      }
      if (lookupDetails?.length) {
        const details = element("details", "foot");
        const report = element("pre", "", JSON.stringify(lookupDetails, null, 2));
        report.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;text-align:left";
        details.append(element("summary", "", lang === "de" ? "Suchdetails" : "Search details"), report);
        audio.append(details);
      }
    }
    marker.append(shelfState, audio);
    if (book.checked_at) marker.append(element("p", "foot", strings.checked.replace("{d}", formatDate(book.checked_at))));
    const about = element("section", "detail-description");
    about.append(element("h2", "", lang === "de" ? "Über das Buch" : "About the book"));
    if (description.length) {
      about.append(...description.map(text => element("p", "desc", text)));
    } else {
      const text = element("p", "desc", catalogueText("No description saved yet."));
      const lookup = element("button", "detail-about-lookup", catalogueText("Look up description"));
      lookup.type = "button";
      lookup.addEventListener("click", async () => {
        lookup.disabled = true;
        text.textContent = catalogueText("Looking up description…");
        try {
          const token = sessionStorage.getItem(tokenKey);
          const result = await request(`/catalogue/${book.id}/about`, token, "POST");
          if (result?.description) {
            text.remove();
            lookup.remove();
            about.append(...result.description.split(/\r?\n+/).map(value => element("p", "desc", value)));
            return;
          }
          text.textContent = catalogueText("No matching description found.");
        } catch (error) {
          text.textContent = error.message;
        } finally {
          lookup.disabled = false;
        }
      });
      about.append(text, lookup);
    }
    marker.append(about);
    if (seriesView) marker.append(seriesView);
    status.textContent = "";
  }

  async function load() {
    if (randomBook) randomBook.disabled = true;
    const version = ++loadVersion;
    const token = sessionStorage.getItem(tokenKey);
    if (!token) {
      login();
      return;
    }
    const id = marker && (marker.dataset.bookId || new URL(location.href).searchParams.get("id") || "");
    if (marker && !idPattern.test(id)) {
      status.textContent = strings.nf_p;
      return;
    }
    const path = marker ? `/catalogue/${id}` : "/catalogue" + shelfQueries[shelf];
    try {
      if (optimizer) {
        const data = await request("/catalogue?optimizer=1", token);
        if (!data || version !== loadVersion) return;
        let books = data.books;
        // Older optimizer responses omit cover fields. Read them from the shelf until the Worker is updated.
        if (books.some(book => !("cover_ref" in book))) {
          const shelf = await request("/catalogue", token).catch(() => null);
          const shelfBooks = new Map((shelf?.books ?? []).map(book => [book.id, book]));
          books = books.map(book => {
            const source = shelfBooks.get(book.id);
            return source ? { ...book, cover_ref: source.cover_ref, cover_urls: source.cover_urls } : book;
          });
        }
        const { renderOptimizer } = await import("./catalogue-planner.mjs");
        if (version !== loadVersion) return;
        renderOptimizer(optimizer, books, lang, catalogueText, bookUrl, cover);
        status.textContent = "";
        return;
      }
      const render = data => {
        if (marker) {
          showBook(data);
          return;
        }
        const unavailable = shelf === "reading" && !data.readingShelf;
        showShelf(unavailable ? [] : data.books, data);
        if (openAddBook) openAddBook.disabled = unavailable;
        if (unavailable) status.textContent = catalogueText("The currently reading shelf needs a catalogue update.");
      };
      const pending = data => (marker ? [data.book] : data.books).filter(isLookingUp);
      const data = await request(path, token);
      if (!data || version !== loadVersion) return;
      render(data);

      let waiting = pending(data);
      for (let attempt = 0; waiting.length && attempt < 16; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        if (version !== loadVersion) return;
        const update = await request(path, token).catch(() => undefined);
        if (update === undefined) continue;
        if (!update || version !== loadVersion) return;
        const remaining = pending(update);
        const remainingIds = new Set(remaining.map(book => book.id));
        if (waiting.some(book => !remainingIds.has(book.id))) render(update);
        waiting = remaining;
      }
    } catch {
      const retry = element("button", "", messages.retry);
      retry.type = "button";
      retry.addEventListener("click", () => {
        retry.disabled = true;
        load();
      }, { once: true });
      status.replaceChildren(messages.error + " ", retry);
    }
  }

  const addForm = document.getElementById("book-form");
  const destinationShelf = document.getElementById("destination-shelf");
  openAddBook?.addEventListener("click", () => {
    if (!addForm.classList.contains("has-selection")) destinationShelf.value = shelf;
  });
  addForm?.addEventListener("submit", async event => {
    event.preventDefault();
    if (!addForm.classList.contains("has-selection") || openAddBook.disabled) return;
    const token = sessionStorage.getItem(tokenKey);
    const submit = document.getElementById("submit-book");
    const feedback = document.getElementById("submission-status");
    const books = collectBooks();
    const destination = shelfUpdate(destinationShelf.value);
    const inputs = [...addForm.querySelectorAll('input[name="cover"]')];
    if (inputs.some((input, index) => coverSearches.get(input.closest(".book-entry"))?.pending ||
        (input.files.length && !books[index].cover))) {
      feedback.textContent = catalogueText("Please wait for the cover preview before submitting.");
      return;
    }
    submit.disabled = true;
    addButton.disabled = true;
    feedback.textContent = catalogueText("Adding books…");
    const results = [];
    let added = false;
    const completed = [];
    try {
      for (const book of books) {
        const result = await request("/catalogue", token, "POST", { ...book, ...destination });
        if (result === null) return;
        added ||= Boolean(result);
        if (destination.archived && result?.book?.finished) completed.push(result.book);
        results.push(`${result ? catalogueText("Added") : catalogueText("Already exists")} · ${book.title}`);
      }
      addForm.reset();
      resetBookEntries();
      bookDialog.close();
      notify(results.join("\n"));
    } catch (error) {
      results.push(error.message);
    } finally {
      feedback.textContent = results.join("\n");
      submit.disabled = false;
      addButton.disabled = false;
      if (added) await load();
      for (const [index, book] of completed.entries()) {
        try {
          await tracker.review(book, true, completed.length - index);
        } catch (error) {
          status.textContent = error.message;
        }
      }
    }
  });

  if (addForm) {
    const { setupDiscovery } = await import("./discovery-ui.mjs" + entry.search);
    discovery = setupDiscovery({
      lang, shelves, providers, element, cover, providerIcons, bookUrl, shelfUpdate,
      currentShelf: () => shelf,
      api: (path, method, body, signal) => request(path, sessionStorage.getItem(tokenKey), method, body, signal),
      async saved(result, title, destination) {
        notify(catalogueText(result ? "Added" : "Already exists") + " · " + title);
        await load();
        if (destination.archived && result?.book?.finished) await tracker.review(result.book, true);
      },
    });
  }
  load();
})();
