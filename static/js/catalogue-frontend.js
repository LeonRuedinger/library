(() => {
  const { worker, tokenKey, strings, searchLinks, covers } = window.catalogueConfig;
  const root = new URL("../../", document.currentScript.src);
  const coverIds = new Set(covers);
  const providers = { audible: "Audible", storytel: "Storytel", bookbeat: "BookBeat" };
  const idPattern = /^[a-z0-9][a-z0-9-]{2,23}$/;
  const status = document.getElementById("catalogue-status");
  const marker = document.getElementById("catalogue-book");
  const archive = Boolean(document.getElementById("library-link"));
  const lang = document.documentElement.lang;
  const messages = lang === "de"
    ? { error: "Der Katalog konnte nicht geladen werden.", retry: "Erneut versuchen",
        pending: "Hörbuchsuche läuft…", incomplete: "Hörbuchsuche unvollständig.", empty: "Keine Bücher gefunden." }
    : { error: "Could not load the catalogue.", retry: "Retry",
        pending: "Audiobook lookup is pending.", incomplete: "Some providers could not be checked.", empty: "No books found." };

  let loadVersion = 0;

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

  async function request(path, token, method = "GET", body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) headers["Content-Type"] = "application/json";
    const result = await fetch(worker + path, {
      method, cache: "no-store", headers, body: body && JSON.stringify(body),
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
      throw new Error(error.error || messages.error);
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
    if (!uploaded && (!coverIds.has(book.id) || !book.cover_ref)) return tile();
    const box = element("div", "cover");
    const image = element("img");
    image.alt = "";
    image.loading = "lazy";
    image.width = 112;
    image.height = 168;
    image.addEventListener("error", () => box.replaceWith(tile()), { once: true });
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
        .catch(() => box.replaceWith(tile()));
    } else {
      image.src = new URL(`${book.id}/cover.jpg`, root);
    }
    return box;
  }

  function providerIcons(availability) {
    const icons = element("div", "provider-icons");
    for (const [key, name] of Object.entries(providers)) {
      const entry = availability.find(item => item.provider === key);
      const href = httpsLink(entry?.url);
      let state = "unknown";
      if (!href && ["none", "unavailable"].includes(entry?.status)) state = "unavailable";
      if (href && ["included", "credit"].includes(entry.status)) state = "included";
      if (href && ["purchase", "buy"].includes(entry.status)) state = "purchase";
      const icon = element("span", `provider-icon provider-${key} ${state}`);
      icon.title = `${name}: ${state}`;
      icon.setAttribute("aria-label", icon.title);
      const image = element("img");
      image.src = new URL(`static/images/${key}.svg`, root);
      image.alt = "";
      image.loading = "lazy";
      icon.append(image);
      if (state === "purchase" || state === "unknown") {
        const badge = element("span", `provider-${state}-marker`, state === "purchase" ? "€" : "?");
        badge.setAttribute("aria-hidden", "true");
        icon.append(badge);
      }
      if (href) {
        const link = element("a", "provider-link");
        link.href = href;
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

  function archiveButton(book) {
    const archived = Boolean(book.archived);
    const button = element("button", archived ? "manage-restore" : "manage-archive",
      archived ? "Restore" : "Archive");
    button.type = "button";
    button.addEventListener("click", async () => {
      if (!confirm(`${button.textContent} “${book.title}”?`)) return;
      button.disabled = true;
      try {
        const token = sessionStorage.getItem(tokenKey);
        const updated = await request(`/catalogue/${book.id}`, token, "PATCH", { archived: !archived });
        if (!updated) return;
        if (marker) {
          location.replace(new URL(archived ? "./" : "archived.html", root));
        } else {
          await load();
        }
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function showShelf(books) {
    const grid = document.querySelector(".grid");
    const search = document.getElementById("q");
    const counter = document.getElementById("n");
    const cards = books.map(book => {
      const wrapper = element("div", "book-card-wrapper");
      wrapper.dataset.s = `${book.title} ${book.author}`.toLowerCase();
      const link = element("a", "cardlink");
      const target = new URL("book.html", root);
      target.searchParams.set("id", book.id);
      link.href = target;
      link.append(cover(book), element("div", "t", book.title), element("div", "a", book.author));
      if (book.lookup_state === "pending") {
        link.append(lookupBadge(book));
      }
      const actions = element("div", "admin-book-actions");
      actions.append(archiveButton(book));
      const stack = element("div", "catalogue-card");
      const overlay = element("div", "cover-provider-overlay");
      overlay.append(providerIcons(book.availability));
      stack.append(link, overlay);
      wrapper.append(stack, actions);
      return wrapper;
    });
    grid.querySelectorAll(".book-card-wrapper").forEach(card => card.remove());
    grid.append(...cards);
    function filter() {
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      for (const card of cards) {
        card.hidden = !card.dataset.s.includes(query);
        if (!card.hidden) visible++;
      }
      counter.textContent = counter.dataset.t.replace("{n}", visible);
      status.textContent = visible ? "" : messages.empty;
    }
    search.oninput = filter;
    filter();
  }

  function listening(availability, title) {
    const section = element("div");
    const buttons = element("div", "btns");
    let linked = false;
    section.append(element("h2", "", strings.listen));
    for (const [key, name] of Object.entries(providers)) {
      const entry = availability.find(item => item.provider === key);
      const href = httpsLink(entry?.url);
      const missing = ["none", "unavailable"].includes(entry?.status);
      if (!href && missing) {
        buttons.append(element("div", "btn off", strings.none_on.replace("{s}", name)));
        continue;
      }
      const fallback = searchLinks[key]?.replace("{q}", encodeURIComponent(title));
      if (!href && !fallback) continue;
      linked ||= Boolean(href);
      const link = element("a", href ? "btn" : "btn ghost");
      link.href = href || fallback;
      const label = element("span", "lbl");
      label.append(element("span", "", strings[href ? "listen_on" : "search_on"].replace("{s}", name)));
      const plan = entry?.status === "purchase" ? "buy" : entry?.status;
      const note = href ? [strings[`st_${plan}`], entry.note].filter(Boolean).join(" · ") : strings.st_unchecked;
      if (note) label.append(element("small", "", note));
      const arrow = element("span", "arr", "→");
      arrow.setAttribute("aria-hidden", "true");
      link.append(label, arrow);
      buttons.append(link);
    }
    if (!linked) section.append(element("div", "empty", strings.none));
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

  function audiobookMetadata(availability) {
    const metadata = element("div", "book-audiobook-metadata barcode-book-extra-details");
    const number = new Intl.NumberFormat(lang, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
    const ratings = availability.map(entry => entry.rating).filter(Number.isFinite);
    if (ratings.length) {
      const average = ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length;
      const rating = element("span", "barcode-book-rating", `★ ${number.format(average)}`);
      rating.title = lang === "de" ? "Durchschnittliche Hörbuchbewertung" : "Average audiobook rating";
      metadata.append(rating);
    }

    const durations = availability.map(entry => entry.durationMinutes).filter(Number.isFinite).map(Math.round);
    if (durations.length) {
      const format = minutes => [Math.floor(minutes / 60) && `${Math.floor(minutes / 60)} h`,
        (minutes % 60 || minutes < 60) && `${minutes % 60} min`].filter(Boolean).join(" ");
      const min = Math.min(...durations);
      const max = Math.max(...durations);
      metadata.append(element("span", "book-audiobook-pill",
        min === max ? `◴ ${format(min)}` : `◴ ${format(min)} – ${format(max)}`));
    }

    const series = new Set(availability.filter(entry => entry.series).map(({ series }) =>
      series.sequence != null && String(series.sequence).trim()
        ? `${series.title} · ${lang === "de" ? "Teil" : "Part"} ${series.sequence}`
        : series.title));
    for (const label of series) {
      metadata.append(element("span", "book-audiobook-pill", label));
    }
    return metadata;
  }

  function showBook({ book, availability }) {
    const hero = document.querySelector(".hero");
    const heading = hero.querySelector("h1");
    hero.querySelector(".cover")?.remove();
    heading.parentElement.querySelectorAll(".author, .pub, .book-audiobook-metadata").forEach(node => node.remove());
    marker.replaceChildren();
    heading.textContent = book.title;
    document.title = `${book.title} · ${strings.mini}`;
    hero.prepend(cover(book));
    if (book.author) heading.parentElement.append(element("p", "author", book.author));
    if (book.publisher) heading.parentElement.append(element("p", "pub", book.publisher));
    const metadata = audiobookMetadata(availability);
    if (metadata.childElementCount) heading.parentElement.append(metadata);
    if (book.finished) marker.append(element("span", "chip", strings.finished.replace("{d}", formatDate(book.finished))));
    for (const paragraph of (book.description || "").split(/\r?\n+/)) {
      if (paragraph.trim()) marker.append(element("p", "desc", paragraph.trim()));
    }
    if (book.lookup_state === "pending") marker.append(lookupBadge(book));
    const actions = element("div", "admin-book-actions book-manage-row");
    const remove = element("button", "manage-delete", "Delete");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!confirm(`Permanently delete “${book.title}”?`)) return;
      remove.disabled = true;
      try {
        const token = sessionStorage.getItem(tokenKey);
        if (await request(`/catalogue/${book.id}`, token, "DELETE")) {
          location.replace(new URL(book.archived ? "archived.html" : "./", root));
        }
      } catch (error) {
        status.textContent = error.message;
        remove.disabled = false;
      }
    });
    actions.append(archiveButton(book), remove);
    marker.append(actions, listening(availability, book.title));
    if (book.checked_at) marker.append(element("p", "foot", strings.checked.replace("{d}", formatDate(book.checked_at))));
    status.textContent = "";
  }

  async function load() {
    const version = ++loadVersion;
    const token = sessionStorage.getItem(tokenKey);
    if (!token) return;
    const id = marker && (marker.dataset.bookId || new URL(location.href).searchParams.get("id") || "");
    if (marker && !idPattern.test(id)) {
      status.textContent = strings.nf_p;
      return;
    }
    const path = marker ? `/catalogue/${id}` : archive ? "/catalogue?archived=1" : "/catalogue";
    try {
      const render = data => marker ? showBook(data) : showShelf(data.books);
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
  addForm?.addEventListener("submit", async event => {
    event.preventDefault();
    const token = sessionStorage.getItem(tokenKey);
    const submit = document.getElementById("submit-book");
    const feedback = document.getElementById("submission-status");
    const books = collectBooks();
    const inputs = [...addForm.querySelectorAll('input[name="cover"]')];
    if (inputs.some((input, index) => input.files.length && !books[index].cover)) {
      feedback.textContent = "Please wait for the cover preview before submitting.";
      return;
    }
    submit.disabled = true;
    addButton.disabled = true;
    feedback.textContent = "Adding books…";
    const results = [];
    let added = false;
    try {
      for (const book of books) {
        const result = await request("/catalogue", token, "POST", book);
        if (result === null) return;
        added ||= Boolean(result);
        results.push(`${result ? "Added" : "Already exists"} · ${book.title}`);
      }
      addForm.reset();
      resetBookEntries();
      bookDialog.close();
      const notice = element("div", "operation-notification", results.join("\n"));
      document.getElementById("operation-notifications").replaceChildren(notice);
      setTimeout(() => notice.remove(), 5000);
    } catch (error) {
      results.push(error.message);
    } finally {
      feedback.textContent = results.join("\n");
      submit.disabled = false;
      addButton.disabled = false;
      if (added) load();
    }
  });

  const availabilityDialog = document.getElementById("availability-dialog");
  document.getElementById("open-audiobook-check")?.addEventListener("click", () => {
    availabilityDialog.showModal();
  });
  document.getElementById("availability-form")?.addEventListener("submit", async event => {
    event.preventDefault();
    const button = event.submitter;
    const fields = new FormData(event.currentTarget);
    const results = document.getElementById("availability-result");
    const details = document.getElementById("availability-details");
    details.replaceChildren();
    button.disabled = true;
    try {
      await checkAudiobookAvailability({
        title: fields.get("title").trim(),
        author: fields.get("author").trim(),
        language: fields.get("lang"),
      }, results, details);
    } finally {
      button.disabled = false;
    }
  });

  load();
})();
