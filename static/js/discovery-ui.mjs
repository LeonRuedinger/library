import { createSearchSession } from "./discovery-results.mjs";
import { validISBN } from "./isbn-pages.mjs";

export function setupDiscovery({ lang, shelves, providers, element: el, cover, providerIcons,
  bookUrl, shelfUpdate, currentShelf, localBooks, api, saved }) {
  const t = (de, en) => lang === "de" ? de : en;
  const input = document.querySelector("#q");
  input.maxLength = 200;
  const main = input.closest("main");
  const heading = main.querySelector("h1");
  const area = el("section", "discovery");
  area.hidden = true;
  main.querySelector(".shelf-toolbar").after(area);
  const list = el("div", "panel");
  const message = el("p", "notice");
  message.role = "status";
  const exit = button("exit-search", t("Zur Bibliothek", "Back to library"), close);
  exit.prepend(scanIcon("back"));
  heading.after(exit);
  const clear = button("clear-search", "", close);
  clear.setAttribute("aria-label", t("Suche löschen", "Clear search"));
  clear.append(scanIcon("x"));
  input.after(clear);
  const grid = main.querySelector(".grid");
  const cooldown = new Map();
  let session, selected, saving = false;

  function button(cls, label, action) {
    const node = el("button", cls, label);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function close() {
    input.value = "";
    input.dispatchEvent(new Event("input"));
    input.focus();
  }

  function art(book) {
    const frame = el("div", "art");
    frame.append(cover({ ...book, id: book.bookId, cover_ref: book.coverRef,
      cover_url: book.cover, cover_urls: book.covers }));
    return frame;
  }

  function tags(book) {
    const group = el("div", "tags");
    if (book.sequence) group.append(el("span", "tag", t("Teil ", "Part ") + book.sequence));
    if (book.rating) {
      const rate = el("span", "rate", " " + book.rating.toFixed(1).replace(".", t(",", ".")));
      rate.prepend(el("b", "", "★"));
      group.append(rate);
    }
    return group;
  }

  function availability(book, data) {
    return Object.keys(providers).map(provider => {
      const item = data?.[provider];
      const direct = book.availability.find(entry => entry.provider === provider);
      if (item?.status === "found" && item.url) {
        const status = item.availability;
        if (["included","credit","purchase"].includes(status) || !direct?.url || direct.url !== item.url)
          return { ...item, provider, status };
      }
      if (direct?.url) return direct;
      return item?.status === "not_found" ? { provider, status:"none" } : { provider };
    });
  }

  const languageNames = new Intl.DisplayNames([lang], { type:"language" });
  function languageName(language) {
    if (!language) return t("Sprache unbekannt", "Language unknown");
    return /^[a-z]{2,3}$/.test(language) ? languageNames.of(language) : language;
  }

  function displayTitle(book) {
    return lang === "de" && book.dramatized
      ? book.title.replace(/[(](\d+) of (\d+)[)]/, "($1 von $2)") : book.title;
  }

  function metadata(book) {
    const audible = book.availability.find(entry => entry.provider === "audible");
    const audibleAsin = audible?.url?.match(/[/]pd[/]([A-Z0-9]{10})$/i)?.[1];
    return { title:book.title, author:book.author, language:book.language || lang, audibleAsin,
      series:book.series, sequence:book.sequence };
  }

  function unresolved(item) {
    return item.status !== "none" && (!item.url || !["included","purchase","credit"].includes(item.status));
  }

  // Share in-flight checks. Reopening an incomplete result retries missing
  // providers using the signed receipt, without starting a background loop.
  function check(book, retry = false) {
    const current = session;
    const body = metadata(book);
    const key = JSON.stringify(body);
    const previous = current.checked.get(key);
    if (retry && current.checked.has(key) && availability(book, previous).some(unresolved)) {
      current.checks.delete(key);
      current.checked.delete(key);
      if (previous?.receipt) body.retryReceipt = previous.receipt;
    }
    if (!current.checks.has(key)) {
      const promise = api("/availability", "POST", body, current.controller.signal).catch(() => previous ?? null);
      current.checks.set(key, promise);
      promise.then(data => {
        if (session !== current) return;
        current.checked.set(key, data);
        for (const node of list.querySelectorAll("button.row")) {
          if (node.dataset.key === book.key) node.querySelector(".ind")?.replaceWith(indicators(book));
        }
      });
    }
    return current.checks.get(key);
  }

  function searchIcons(book, services, data) {
    const icons = providerIcons(services, book.title, false, false);
    for (const item of services.filter(unresolved)) {
      const icon = icons.querySelector(".provider-" + item.provider);
      const pending = data === undefined && book.author;
      const reason = data?.[item.provider]?.reason;
      const label = pending ? t("Wird geprüft…", "Checking…")
        : item.url ? t("Abo-Status unbekannt", "Plan unknown")
        : reason === "timeout" ? t("Zeitüberschreitung", "Timed out")
        : reason === "HTTP 429" ? t("Anfragelimit erreicht", "Rate limited")
        : reason || t("Prüfung fehlgeschlagen", "Check failed");
      icon.dataset.label = label;
      icon.title = providers[item.provider] + " · " + label;
      icon.setAttribute("aria-label", icon.title);
      const marker = icon.querySelector(".provider-unknown-marker");
      if (marker && (pending || !item.url)) marker.textContent = pending ? "…" : "!";
    }
    return icons;
  }

  function indicators(book) {
    const data = session.checked.get(JSON.stringify(metadata(book)));
    const icons = searchIcons(book, availability(book, data), data);
    icons.classList.add("ind");
    return icons;
  }

  // Wait for the staged search to settle. Expanding a long list must not
  // launch every provider lookup at once or prefetch off-screen rows.
  function pump() {
    const current = session;
    if (!current || current.pending || selected || current.controller.signal.aborted) return;
    for (const node of current.visible) {
      if (current.running >= 2) break;
      const book = current.results.discover.find(item => item.key === node.dataset.key);
      if (!book?.author || current.checks.has(JSON.stringify(metadata(book)))) continue;
      if (!availability(book).some(unresolved)) continue;
      current.running++;
      check(book).finally(() => {
        current.running--;
        if (session === current) pump();
      });
    }
  }

  const observer = new IntersectionObserver(entries => {
    if (!session) return;
    for (const entry of entries) {
      if (entry.isIntersecting && list.contains(entry.target)) session.visible.add(entry.target);
      else session.visible.delete(entry.target);
    }
    pump();
  });

  function row(book) {
    const owned = book.action === "open";
    const node = owned ? el("a", "row") : button("row", "", () => select(book));
    if (owned) node.href = bookUrl(book.bookId);
    node.dataset.key = book.key;
    if (selected?.key === book.key) node.classList.add("selected");
    const bio = el("div", "bio");
    const part = (owned || selected) && book.sequence ? t(" · Teil ", " · Part ") + book.sequence : "";
    bio.append(el("h3", "", displayTitle(book)), el("p", "", (book.author || "") + part));
    bio.append(el("p", "search-series", [book.series, languageName(book.language)].filter(Boolean).join(" · ")));
    node.append(art(book), bio);
    if (!selected) {
      const info = el("div", "info");
      if (owned) {
        const badge = el("span", "owned", book.shelf === "archive" ? t("Gelesen", "Read") : shelves[book.shelf]);
        badge.prepend(scanIcon(book.shelf === "archive" ? "tick" : "book"));
        info.append(badge);
      } else {
        info.append(tags(book), indicators(book));
      }
      node.append(info);
    }
    const arrow = scanIcon(owned || selected ? "go" : "plus");
    if (!owned && !selected) arrow.classList.add("plus");
    node.append(arrow);
    return node;
  }

  function render() {
    const { library, discover } = session.results;
    const total = library.length + discover.length;
    const all = t("Alle " + total + " Treffer", "All " + total + " results");
    const focus = document.activeElement.dataset.key;
    const rows = [];
    function group(title, books, limit, expanded, label, expand) {
      if (!books.length) return;
      rows.push(el("div", "eyebrow", title + " · " + books.length));
      let firstHidden;
      for (const [index, book] of books.entries()) {
        if (expanded || index < limit || book.key === selected?.key) rows.push(row(book));
        else firstHidden ??= book;
      }
      if (!firstHidden) return;
      const more = button("foot", label, () => {
        expand();
        render();
        [...list.querySelectorAll(".row")].find(node => node.dataset.key === firstHidden.key)?.focus();
      });
      more.append(scanIcon("down"));
      rows.push(more);
    }
    group(t("In deiner Bibliothek", "In your library"), library, 10, session.showLibrary,
      t("Alle " + library.length + " Bibliothekstreffer anzeigen", "Show all " + library.length + " library results"),
      () => { session.showLibrary = true; });
    group(t("Weitere Bücher", "More books"), discover, 3, session.showDiscover,
      t("Alle " + discover.length + " weiteren Bücher anzeigen", "Show all " + discover.length + " other books"),
      () => { session.showDiscover = true; });
    message.textContent = session.pending ? (total ? "" : t("Suche läuft…", "Searching…"))
      : session.error || (session.failures.size
        ? t("Nicht erreichbar – ", "Unavailable – ") + [...session.failures].join(", ")
        : total ? "" : t("Keine Bücher gefunden.", "No books found."));
    if (!session.pending && (session.error || session.failures.size) && !discover.length) {
      rows.push(message, button("foot", t("Erneut versuchen", "Retry"), search));
      list.replaceChildren(...rows);
    } else {
      list.replaceChildren(...rows, message);
    }
    observer.disconnect();
    session.visible.clear();
    if (!session.pending && !selected) {
      for (const node of list.querySelectorAll("button.row")) observer.observe(node);
    }
    if (focus) rows.find(node => node.dataset.key === focus)?.focus({ preventScroll:true });
    if (selected) {
      selected.back.replaceChildren(scanIcon("back"), all);
      const match = discover.find(book => book.key === selected.key);
      if (match) selected.book = match;
      else {
        back();
        return;
      }
      if ((!saving || !selected.check) && JSON.stringify(selected.metadata) !== JSON.stringify(metadata(match))) {
        verifySelection(selected);
      }
      details(selected);
    }
  }

  function layout() {
    main.classList.toggle("discovering", !!session);
    main.classList.toggle("previewing", !!selected);
    grid.inert = !!session;
    area.hidden = !session;
    area.classList.toggle("split", !!selected);
    list.classList.toggle("drop", !selected);
    heading.textContent = selected ? t("Büchersuche", "Book search") : shelves[currentShelf()];
    area.replaceChildren(...(selected ? [list, selected.back, selected.card] : [list]));
    if (session) render();
  }

  function back() {
    const key = selected.key;
    selected = null;
    layout();
    const previous = [...list.querySelectorAll(".row")].find(node => node.dataset.key === key);
    (previous || input).focus();
  }

  function select(book) {
    const card = el("div", "panel focus");
    card.tabIndex = -1;
    const stack = el("select", "stack");
    stack.setAttribute("aria-label", t("Bücherregal", "Bookshelf"));
    for (const [value, name] of Object.entries(shelves)) stack.add(new Option(name, value));
    stack.value = currentShelf();
    const add = button("fill", t("Buch hinzufügen", "Add book"), () => save(view));
    add.prepend(scanIcon("plus"));
    const foot = el("div", "foot");
    const choice = el("label", "choice");
    choice.append(scanIcon("book"), stack);
    foot.append(choice, add);
    const content = el("div");
    const error = el("p", "notice");
    error.role = "alert";
    card.append(content, foot, error);
    const view = selected = { key:book.key, book, card, stack, add, content, error,
      back:button("onlymob back", "", back) };
    layout();
    card.focus({ preventScroll:true });
    if (card.getBoundingClientRect().top < 0) area.scrollIntoView();
  }

  // A later search stage may supply the volume number or the Audible ASIN.
  // Never apply an older response to the enriched selection.
  async function verifySelection(view) {
    view.metadata = metadata(view.book);
    view.data = undefined;
    const pending = view.check = check(view.book, true);
    const data = await pending;
    if (view !== selected || view.check !== pending) return;
    view.data = data;
    details(view);
  }

  function details(view) {
    const { book, data, content } = view;
    const top = el("div", "detailtop");
    const bio = el("div", "bio");
    if (book.series) bio.append(el("div", "sub", book.series));
    bio.append(el("h2", "", displayTitle(book)), el("p", "", book.author), tags(book));
    top.append(art(book), bio);
    const meta = el("div", "meta");
    function field(name, value) {
      const box = el("div", "", value || "—");
      box.prepend(el("small", "", name));
      meta.append(box);
    }
    const services = availability(book, data);
    const minutes = Math.round(services.find(item => item.durationMinutes)?.durationMinutes || book.durationMinutes?.min || 0);
    field(t("Sprache", "Language"), languageName(book.language));
    field(t("Umfang", "Length"), book.pages && book.pages + t(" Seiten", " pages"));
    field(t("Hörbuchdauer", "Duration"), minutes && Math.floor(minutes / 60) + t(" Std. ", " h ") + minutes % 60 + t(" Min.", " min"));
    content.replaceChildren(top, meta, el("h3", "", t("Hörbuch", "Audiobook")));
    const icons = searchIcons(book, services, data);
    for (const [key, name] of Object.entries(providers)) {
      const icon = icons.querySelector(".provider-" + key);
      const state = icon.classList;
      const label = state.contains("included") ? t("Im Abo enthalten", "Included")
        : state.contains("purchase") ? t("Kauf erforderlich", "Purchase required")
        : state.contains("unavailable") ? t("Nicht verfügbar", "Unavailable")
        : icon.dataset.label || t("Unbekannt", "Unknown");
      const service = el("div", "service");
      service.append(icon, name, el("span", "", label));
      content.append(service);
    }
    if (book.author && data !== undefined && services.some(unresolved)) {
      content.append(button("retry-availability", t("Erneut prüfen", "Retry check"), () => {
        if (saving || selected !== view) return;
        verifySelection(view);
        details(view);
      }));
    }
    view.add.disabled = saving || !book.author;
    if (!book.author) view.error.textContent = t("Autor fehlt. Bitte manuell hinzufügen.", "Missing author. Add manually.");
  }

  async function save(view) {
    if (saving || selected !== view) return;
    saving = true;
    view.add.disabled = view.stack.disabled = true;
    view.error.textContent = catalogueText("Adding books…");
    const destination = shelfUpdate(view.stack.value);
    const { book, metadata } = view;
    try {
      let result;
      if (book.bookId) {
        result = await api("/catalogue/" + book.bookId, "PATCH", { activateSeries:true, ...destination });
      } else {
        const image = book.cover && await fetchCoverBlob(book, AbortSignal.timeout(8000))
          .then(compressBookCover).catch(() => null);
        const preview = await view.check;
        result = await api("/catalogue", "POST", { ...destination, title:metadata.title,
          author:metadata.author, lang:metadata.language, cover:image, receipt:preview?.receipt,
          publisher:book.editions.find(item => item.isbn === book.isbn)?.publisher || "",
          description:book.description, isbn:book.isbn || undefined, pages:book.pages || undefined });
      }
      if (result === null) return;
      if (view === selected) close();
      await saved(result, book.title, destination);
    } catch (error) {
      if (view === selected) view.error.textContent = error.message;
      else window.catalogueNotice(error.message);
    } finally {
      saving = false;
      view.stack.disabled = false;
      if (selected) details(selected);
    }
  }

  function search() {
    observer.disconnect();
    session?.controller.abort();
    selected = session = null;
    const query = input.value.trim().replace(/\s+/gu, " ");
    if ((query.match(/[\p{L}\p{N}]/gu) || []).length < 3 || !sessionStorage.getItem(window.catalogueConfig.tokenKey)) {
      layout();
      return;
    }
    const sources = validISBN(query.replace(/[\s-]/g, "")) ? ["google"] : ["storytel","audible","bookbeat","google"];
    const accept = createSearchSession(query);
    // Search the loaded shelf immediately, even when the Worker is offline.
    // The full index from the Worker supersedes this snapshot on the first response.
    const snapshot = localBooks().map(book => ({
      ...book, series:book.series?.title, sequence:book.series?.sequence,
      archived:currentShelf() === "archive", reading:currentShelf() === "reading",
    }));
    const current = session = { controller:new AbortController(), pending:sources.length,
      showLibrary:false, showDiscover:false, visible:new Set(), checks:new Map(), checked:new Map(), running:0,
      failures:new Set(), results:createSearchSession(query)({ query, matches:snapshot }) };
    layout();
    sources.forEach((name, i) => {
      const timer = setTimeout(async () => {
        const label = providers[name] || "Google Books";
        try {
          if (cooldown.get(name) > Date.now()) {
            current.failures.add(label);
            return;
          }
          const stage = await api("/search?" + new URLSearchParams({ q:query, providers:name }),
            "GET", undefined, current.controller.signal);
          if (!stage || session !== current) return;
          const source = stage.providers[name];
          if (source.status !== "ok") current.failures.add(label);
          if (source.retryAfter) cooldown.set(name, Date.now() + source.retryAfter * 1000);
          current.results = accept(stage);
        } catch (error) {
          if (session !== current || current.controller.signal.aborted) return;
          if (error.status === 404) {
            current.error = t("Die Online-Suche fehlt im Worker (HTTP 404). Bitte den Worker aktualisieren.",
              "Online search is missing from the Worker (HTTP 404). Please update the Worker.");
            current.controller.abort();
            current.pending = 1;
          } else {
            const status = error.status ? " (HTTP " + error.status + ")" : "";
            current.error = t("Online-Suche fehlgeschlagen", "Online search failed") + status;
          }
        } finally {
          current.pending = Math.max(0, current.pending - 1);
          if (session === current) render();
        }
      }, 300 * (i + 1));
      current.controller.signal.addEventListener("abort", () => clearTimeout(timer));
    });
  }

  input.addEventListener("input", search);
  main.addEventListener("keydown", event => {
    if (!session) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (selected) back();
      else close();
    } else if (["ArrowDown", "ArrowUp"].includes(event.key) &&
        (event.target === input || event.target.matches(".row"))) {
      const options = [input, ...list.querySelectorAll(".row")];
      const next = options[options.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        event.preventDefault();
        next.focus();
      }
    }
  });
  return { close: () => { if (session) close(); }, get active() { return !!session; } };
}
