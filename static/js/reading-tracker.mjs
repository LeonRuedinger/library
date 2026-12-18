import { genreField, genres } from "./genres.mjs";
// Use the same calendar as the Worker, including when a device is travelling.
export function calendarDay(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(now);
}

export function runtime(book) {
  if (book.minutes != null) return book.minutes;
  for (const provider of ["bookbeat", "audible", "storytel"]) {
    const value = book.availability?.find(item => item.provider === provider)?.durationMinutes;
    if (value > 0) return Math.round(value);
  }
  return 0;
}

export function period(books, year, goal, today = calendarDay()) {
  const current = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const dated = books.filter(b => /^\d{4}-\d{2}/.test(b.finished));
  const selected = year ? dated.filter(b => +b.finished.slice(0, 4) === year) : books;
  const years = [...new Set(dated.map(b => +b.finished.slice(0, 4)))].sort();
  const buckets = year ? Array.from({length: 12}, (_, i) => i + 1) : years;
  let total = 0;
  const points = buckets.map(n => {
    const count = dated.filter(b => year ? +b.finished.slice(0, 4) === year && +b.finished.slice(5, 7) === n
      : +b.finished.slice(0, 4) === n).length;
    total += count;
    const future = year > current || (year === current && n > month);
    // Distribute fractional monthly shares without carrying actual reading surplus forward.
    const pace = year && goal ? Math.ceil(goal * n / 12) : null;
    const target = pace === null ? null : Math.max(1, pace - Math.ceil(goal * (n - 1) / 12));
    return { n, count, total, future, target, pace,
      won: target !== null && !future && count >= target };
  });
  const previous = dated.filter(b => +b.finished.slice(0, 4) === year - 1 &&
    (year !== current || b.finished.slice(5) <= today.slice(5)));
  return { selected, points, missing: books.length - dated.length,
    delta: years.includes(year - 1) ? selected.length - previous.length : null,
    needed: goal && year === current ? points[month-1].pace - points[month-1].total : null };
}

export function trophyCabinet(books, goals, today = calendarDay()) {
  const seasons = [...goals].filter(([year,goal]) => year <= Number(today.slice(0,4)) && goal > 0)
    .sort(([a],[b]) => b - a).map(([season,goal]) => {
      const {selected,points} = period(books,season,goal,today);
      const months = points.filter(p => p.won).map(p => ({
        n:p.n, count:p.count, target:p.target
      }));
      return {season,goal,count:selected.length,won:selected.length >= goal,months};
    });
  return {seasons,cups:seasons.filter(s => s.won).length,
    trophies:seasons.reduce((total,s) => total + s.months.length,0)};
}

function top(books, key) {
  const counts = new Map();
  for (const b of books) if (b[key]) counts.set(b[key], (counts.get(b[key]) || 0) + 1);
  return [...counts].sort((a,b) => b[1] - a[1])[0]?.[0];
}

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function button(label, click, cls = "rt-link") {
  const el = node("button", cls, label);
  el.type = "button";
  el.onclick = click;
  return el;
}

// Draw each half from the centre out, with paired leaves following the stem.
function laurel() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 300 160");
  svg.setAttribute("aria-hidden","true");
  for (const flip of ["","translate(300 0) scale(-1 1)"]) {
    const branch = document.createElementNS(svg.namespaceURI,"g");
    branch.setAttribute("transform",flip);
    const stem = document.createElementNS(svg.namespaceURI,"path");
    stem.setAttribute("d","M155 156 C115 130 14 148 16 32");
    stem.setAttribute("pathLength","1");
    branch.append(stem);
    for (let i=0;i<9;i++) {
      const length = stem.getTotalLength() * (.13 + i*.107);
      const p = stem.getPointAtLength(length), q = stem.getPointAtLength(length+1);
      const angle = Math.atan2(q.y-p.y,q.x-p.x)*180/Math.PI;
      for (const offset of [-32,32]) {
        const leaf = document.createElementNS(svg.namespaceURI,"path");
        leaf.setAttribute("d","M0 0 Q10 -6 22 0 Q10 6 0 0Z");
        leaf.setAttribute("transform",`translate(${p.x} ${p.y}) rotate(${angle+offset})`);
        leaf.style.animationDelay = (230+i*70)+"ms";
        branch.append(leaf);
      }
    }
    svg.append(branch);
  }
  return svg;
}

function race(count, goal, from = 0) {
  const track = node("div", "rt-track");
  track.style.setProperty("--turns", (Math.min(count,goal) - Math.min(from,goal)) / goal * 6 + "turn");
  const progress = node("div", "rt-progress");
  const racer = node("span", "rt-racer");
  racer.innerHTML = '<i></i><i></i>';
  progress.append(racer);
  track.append(progress, node("span", "rt-flag", "🏁"));
  track.style.setProperty("--start", Math.min(1, from / goal) * 100 + "%");
  progress.style.width = Math.min(1, count / goal) * 100 + "%";
  track.classList.toggle("won", count >= goal);
  if (count > from) track.classList.add("running");
  return track;
}

function person(who) {
  const icon = node("span", "rt-person");
  icon.innerHTML = `<svg viewBox="0 0 24 32" width="19" height="24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="4" r="3.5"/><path d="${who === "him"
      ? "M7 9h10q3 0 3 4v8h-3v-9h-1v19h-3.5V21h-1v10H8V12H7v9H4v-8q0-4 3-4"
      : "M9 9h6q2 0 3 3l4 9h-3l-4-9 4 12h-3v7h-3.5v-7h-1v7H8v-7H5l4-12-4 9H2l4-9q1-3 3-3"}"/></svg>`;
  return icon;
}

export function createTracker({ lang, cover, bookUrl, api, reload }) {
  const t = (de, en) => lang === "de" ? de : en;
  const num = n => n.toLocaleString(lang);
  const title = t("Leseziel", "Reading goal");
  const save = t("Speichern", "Save");
  const edit = t("Lesedaten prüfen", "Review reading data");
  const bought = t("Gekauft von", "Bought by");
  const buyerLabel = who => who === "him" ? t("Er", "Him") : t("Sie", "Her");
  const current = () => +calendarDay().slice(0,4);
  const card = node("section", "rt");
  card.setAttribute("aria-label", title);
  const chip = node("div", "rt-filter");
  const grid = document.querySelector(".catalogue-shelf .grid");
  grid?.before(card, chip);
  let year = current(), expanded = false, filter, data, refresh;
  let years, goals;
  function setFilter(label, matches) {
    filter = matches;
    chip.replaceChildren();
    if (label) chip.append(button(label + "  ×", () => setFilter(), "rt-pill"));
    refresh?.();
  }
  function changeYear(value) {
    year = value;
    setFilter();
    draw();
  }
  function show(payload, onFilter) {
    // Provider lookups can finish while the reader is viewing the chart.
    const existingRace = data && card.querySelector(".rt-track");
    data = payload;
    refresh = onFilter;
    goals = new Map((data.goals ?? []).map(g => [g.year, g.goal]));
    years = [...new Set([current(), ...goals.keys(), ...data.books.map(b => +b.finished?.slice(0,4))
      .filter(y => y >= 1000 && y <= current())])].sort();
    years.push(null);
    if (!years.includes(year)) year = current();
    draw();
    const nextRace = card.querySelector(".rt-track");
    if (existingRace && nextRace && existingRace.firstChild.style.width === nextRace.firstChild.style.width) {
      nextRace.classList.remove("running");
    }
  }
  function hide() {
    card.replaceChildren();
    chip.replaceChildren();
    filter = refresh = data = null;
    year = current();
  }
  function matches(book) {
    return !data || ((!year || book.finished?.startsWith(year + "-")) && (!filter || filter(book)));
  }

  function modal(label) {
    const dialog = node("dialog", "rt-modal");
    dialog.setAttribute("aria-label", label);
    const close = button("×", () => dialog.close(), "rt-close");
    close.setAttribute("aria-label", t("Schließen", "Close"));
    dialog.append(close);
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), {once:true});
    return dialog;
  }

  function submitForm(dialog, form, action) {
    const error = node("p", "rt-error");
    error.role = "alert";
    const submit = node("button", "rt-primary", save);
    submit.type = "submit";
    form.append(error, submit);
    form.onsubmit = async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await action(new FormData(form));
        dialog.close();
      } catch (e) {
        error.textContent = e.message;
        submit.disabled = false;
      }
    };
  }
  function editGoal() {
    const selectedYear = year;
    const dialog = modal(title);
    const form = node("form");
    const label = node("label", "", title + " " + year);
    const input = node("input");
    Object.assign(input, {type:"number", required:true, min:1, max:9999, value:goals.get(year) ?? ""});
    label.append(input);
    form.append(label);
    submitForm(dialog, form, async () => {
      const result = await api("/reading-goals", "POST", { year: selectedYear, goal: Number(input.value) });
      if (result && data) {
        goals.set(selectedYear, result.goal);
        draw();
      }
    });
    dialog.append(form);
    dialog.showModal();
    input.focus();
  }

  const favoriteTitle = t("Buch des Monats", "Book of the month");
  const monthName = key => new Date(key + "-01T12:00:00Z").toLocaleString(lang,{month:"long",timeZone:"UTC"});
  function competition(books) {
    const scope = node("select");
    scope.setAttribute("aria-label", t("Wertung","Competition"));
    scope.add(new Option(t("Gesamtwertung","Overall"), ""));
    const categories = node("optgroup");
    categories.label = t("Nach Genre","By genre");
    const cutoff = calendarDay().slice(0,7);
    const dated = books.filter(b => b.finished?.slice(0,7) < cutoff);
    for (const genre of [...new Set(dated.map(b => b.genre).filter(Boolean))].sort()) {
      const label = lang === "en" && Object.hasOwn(genres,genre) ? genres[genre] : genre;
      categories.append(new Option(label,genre));
    }
    if (categories.childElementCount) scope.append(categories);
    return scope;
  }

  const hubTitle = "Schatzis Hall of Fame";
  function collectionDialog(label) {
    const dialog = modal(label);
    dialog.append(button("‹ " + hubTitle, () => {
      dialog.close();
      openHub();
    },"collection-back"));
    return dialog;
  }

  function openHub() {
    const dialog = modal(hubTitle);
    const menu = node("div","collection-menu");
    function destination(label,description,action) {
      const item = button("",() => {
        dialog.close();
        action();
      },"collection-item");
      const text = node("span");
      text.append(node("strong","",label),node("small","",description));
      const arrow = node("span","","›");
      arrow.setAttribute("aria-hidden","true");
      item.append(text,arrow);
      menu.append(item);
    }
    const season = year ?? current();
    destination(favoriteTitle + " & " + t("Buchduell","Book duel"),
      t(`Wähle deine Favoriten für ${season}.`,`Choose your favorites for ${season}.`), () => openFavorites());
    destination(overviewTitle,t("Monatsfavoriten, Duelle und Titelverteidigungen","Monthly picks, duels and title defenses"),
      () => openHistory());
    destination(hallTitle,t("Deine Bücher des Jahres","Your books of the year"),() => openHistory(true));
    destination(cabinetTitle,t("Monatspokale und Piston Cups","Monthly trophies and Piston Cups"),openCabinet);
    dialog.append(node("h2","",hubTitle),menu);
    dialog.showModal();
  }

  const cabinetTitle = t("Trophäenschrank","Trophy cabinet");
  function openCabinet() {
    const dialog = collectionDialog(cabinetTitle);
    dialog.classList.add("rt-cabinet");
    dialog.append(node("h2","",cabinetTitle));
    const {seasons,cups,trophies} = trophyCabinet(data.books,goals);
    if (!seasons.length) {
      dialog.append(node("p","",t("Lege ein Jahresziel fest, um deine ersten Pokale zu sammeln.",
        "Set a yearly reading goal to start collecting trophies.")));
      if (year) dialog.append(button(t("Leseziel festlegen","Set reading goal"), () => {
        dialog.close();
        editGoal();
      },"rt-primary"));
    } else {
      const totals = node("div","cabinet-totals");
      totals.append(node("strong","",num(cups) + (cups === 1 ? " Piston Cup" : " Piston Cups")),
        node("strong","",num(trophies) + " " + (trophies === 1 ? t("Monatspokal","monthly trophy") :
          t("Monatspokale","monthly trophies"))));
      dialog.append(totals,node("p","cabinet-note",t(
        "Für den Monatspokal zählen nur die Bücher dieses Monats. Für den Piston Cup zählt das ganze Jahr.",
        "Only books finished that month count toward its trophy. The Piston Cup counts the whole year.")));
    }
    for (const {season,goal,count,won,months} of seasons) {
      const shelf = node("section","cabinet-shelf");
      const header = node("div","cabinet-year");
      const info = node("div");
      info.append(node("h3","",season),node("span","",t(
        `${num(count)} von ${num(goal)} Büchern`,`${num(count)} of ${num(goal)} books`)));
      header.append(info);
      if (won) header.append(node("strong","cabinet-cup","Piston Cup"));
      shelf.append(header);
      const list = node("ul","cabinet-months");
      for (const month of months) {
        const award = node("li");
        const icon = node("span","", "🏆");
        icon.setAttribute("aria-hidden","true");
        const name = monthName(season + "-" + String(month.n).padStart(2,"0"));
        award.append(icon,node("strong","",name));
        const score = node("small","",num(month.count) + " / " + num(month.target));
        score.title = t("Diesen Monat gelesen / Monatsziel","Read this month / monthly target");
        award.append(score);
        list.append(award);
      }
      shelf.append(months.length ? list : node("p","cabinet-note",t(
        "In diesem Jahr hast du noch keinen Monatspokal gesammelt.","No monthly trophies earned this year yet.")));
      dialog.append(shelf);
    }
    dialog.showModal();
  }

  const overviewTitle = t("Jahresübersicht","Year in review");
  const hallTitle = t("Ruhmeshalle","Hall of Fame");
  function openHistory(hall = false, initialYear = year ?? current(), initialScope = "") {
    const library = new Map(data.books.map(b => [b.id,b]));
    const dialog = collectionDialog(overviewTitle + " · " + hallTitle);
    dialog.classList.add("rt-favorites","rt-history");
    const heading = node("h2");
    heading.tabIndex = -1;
    const filters = node("div","fav-filters");
    const season = node("select");
    season.setAttribute("aria-label",t("Jahr","Year"));
    for (const y of years.filter(Boolean).reverse()) season.add(new Option(String(y),String(y)));
    season.value = String(initialYear);
    const scope = competition([...library.values()]);
    scope.value = initialScope;
    const toggle = button("",() => {
      hall = !hall;
      show();
    },"rt-link");
    const content = node("div");
    content.setAttribute("aria-live","polite");
    filters.append(season,scope);
    dialog.append(heading,filters,toggle,content);
    let seasons = [];
    function prize(result) {
      const book = library.get(result.favorite);
      const item = node("section","history-prize");
      const art = node("div","duel-prize");
      art.append(cover(book));
      if (result.awarded) art.append(laurel(),node("strong","history-year",result.year));
      const info = node("div");
      const label = result.awarded ? t("Buch des Jahres","Book of the year") :
        t("Bisheriger Favorit","Leading favorite");
      const n = result.defenses;
      info.append(node("span","duel-date",label),node("h3","",book.title),node("span","",book.author),
        node("p","",t("Favorit seit ","Favorite since ") + monthName(result.since)),
        node("strong","fav-saved", n === 1 ? t("1 Titelverteidigung","1 title defense") :
          t(n+" Titelverteidigungen",n+" title defenses")));
      if (hall) info.append(button(overviewTitle + " →",() => {
        season.value = String(result.year);
        hall = false;
        show();
      }));
      item.append(art,info);
      return item;
    }
    function show() {
      dialog.scrollTop = 0;
      heading.textContent = hall ? hallTitle : overviewTitle + " · " + season.value;
      heading.focus();
      toggle.textContent = hall ? overviewTitle : hallTitle;
      season.hidden = hall;
      content.replaceChildren();
      if (hall) {
        const awards = seasons.filter(s => s.awarded);
        if (!awards.length) content.append(node("p","",t(
          "Hier erscheinen deine Bücher des Jahres, sobald das Jahr vorbei ist und alle Duelle entschieden sind.",
          "Books of the year appear here once the year ends and all decisions are complete.")));
        for (const result of awards) content.append(prize(result));
        return;
      }
      const result = seasons.find(s => s.year === Number(season.value));
      if (!result) {
        content.append(node("p","",t("Noch keine Bücher aus abgeschlossenen Monaten.","No books from completed months yet.")));
        return;
      }
      if (result.favorite) content.append(prize(result));
      const resume = button(result.complete ? t("Auswahl ansehen","Review choices") :
        t("Auswahl fortsetzen","Continue choosing"), () => {
        dialog.close();
        openFavorites(result.year,scope.value);
      },result.complete ? "rt-link" : "rt-primary");
      content.append(resume,node("h3","",t("Monatsfavoriten & Duelle","Monthly favorites & duels")));
      const labels = node("div","history-columns");
      const leadLabel = t("Jahresfavorit","Yearly favorite");
      labels.append(node("span","",t("Monatsfavorit","Monthly favorite")),node("span","",leadLabel));
      content.append(labels);
      const list = node("ol","history-rounds");
      for (const {period,pick,opponent,champion} of result.rounds) {
        const row = node("li");
        const info = node("div","history-info");
        info.append(node("span","duel-date",monthName(period)));
        if (pick) {
          const book = library.get(pick);
          row.append(cover(book));
          info.append(node("strong","",book.title));
        }
        let note = t("Monatswahl offen","Monthly pick pending");
        if (champion && !opponent) note = t("Erster Favorit","First favorite");
        else if (champion === opponent && champion) note = t(
          "Titel verteidigt · ","Title defended · ") + library.get(champion).title;
        else if (champion) note = t("Löst „","Replaces “") + library.get(opponent).title + t("“ ab","”");
        else if (pick) note = t("Duell offen","Duel pending");
        info.append(node("span","",note));
        row.append(info);
        if (champion) {
          const leader = library.get(champion);
          const slot = node("div","history-leader");
          slot.title = leadLabel + " · " + leader.title;
          slot.setAttribute("role","img");
          slot.setAttribute("aria-label",slot.title);
          slot.append(cover(leader));
          row.append(slot);
        }
        list.append(row);
      }
      content.append(list);
    }
    async function loadHistory() {
      heading.textContent = hall ? hallTitle : overviewTitle;
      content.textContent = t("Lädt …","Loading …");
      season.disabled = scope.disabled = toggle.disabled = true;
      try {
        const result = await api("/reading-favorites","POST",{history:true,year:initialYear,scope:scope.value});
        seasons = result.seasons;
        show();
        season.disabled = toggle.disabled = false;
      } catch {
        content.textContent = t("Übersicht konnte nicht geladen werden. Bitte lade die Seite neu.",
          "Could not load history. Please reload.");
      } finally {
        scope.disabled = false;
      }
    }
    season.onchange = show;
    scope.onchange = loadHistory;
    dialog.showModal();
    loadHistory();
  }

  function openFavorites(season = year ?? current(), initialScope = "") {
    const library = new Map(data.books.map(b => [b.id,b]));
    const dialog = collectionDialog(favoriteTitle);
    dialog.classList.add("rt-favorites");
    const filters = node("div","fav-filters");
    const scope = competition([...library.values()].filter(b => b.finished?.startsWith(season + "-")));
    scope.value = initialScope;
    const month = node("select");
    month.setAttribute("aria-label", t("Monat","Month"));
    filters.append(scope,month);
    const content = node("div");
    const status = node("p","fav-status");
    status.role = "status";
    dialog.append(node("h2","",favoriteTitle + " · " + season),filters,content,status);
    let groups, last, pending;
    const heading = dialog.querySelector("h2");
    heading.tabIndex = -1;
    const monthlyTitle = heading.textContent;
    const duelTitle = t("Buchduell","Book duel");

    function summary(id,label,detail) {
      const book = library.get(id);
      const box = node("div","rt-summary");
      const info = node("div");
      info.append(node("strong","",label),node("div","",book.title + " · " + detail));
      box.append(cover(book),info);
      return box;
    }

    function undoButton() {
      return button(t("Rückgängig","Undo"), () => sync({duel:{...last,undo:true}}));
    }

    function showResult() {
      const {winner,incumbent,challenger,period} = last;
      const retained = winner === incumbent;
      const book = library.get(winner);
      const since = monthName(groups.get(period)[0].since);
      heading.textContent = retained ? t("Dein Favorit bleibt!","Still your favorite!") :
        t("Dein neuer Favorit","Your new favorite");
      filters.hidden = true;
      const layout = node("div","fav-layout duel-result");
      const prize = node("div","duel-prize");
      prize.append(cover(book),laurel());
      const side = node("div","fav-side");
      side.append(node("strong","duel-book",book.title),node("span","",book.author),
        node("span","",t("Dein Favorit seit ","Your favorite since ") + since),
        retained ? summary(challenger,favoriteTitle,monthName(period)) :
          summary(incumbent,t("Bisheriger Favorit","Previous favorite"),monthName(groups.get(period)[0].previousSince)));
      const next = pending || [...groups.values()].find(rows => !rows[0].winner)?.[0];
      if (next) side.append(button(t("Weiter zu ","Continue to ") + monthName(next.period), () => {
        month.value = next.period;
        if (pending) introduceDuel();
        else render();
      },"rt-primary"));
      side.append(button(t("Fertig","Done"), () => dialog.close(),next ? "rt-link" : "rt-primary"),undoButton());
      if (!next) side.append(button(season < current() ? t("Zum Buch des Jahres","View book of the year") : overviewTitle, () => {
        dialog.close();
        openHistory(false,season,scope.value);
      }));
      layout.append(prize,side);
      content.replaceChildren(node("p","duel-date",monthName(period) + " " + season),layout);
      status.textContent = "";
      dialog.scrollTop = 0;
      heading.focus();
    }

    function introduceDuel(savedMonth) {
      month.value = pending.period;
      filters.hidden = true;
      status.textContent = "";
      const name = monthName(pending.period);
      const chosen = library.get(pending.winner);
      const opponent = library.get(pending.favorite);
      heading.textContent = t("Dein Buch im " + name, "Your book for " + name);
      const intro = node("div","duel-intro");
      const automatic = groups.get(pending.period).length === 1;
      const note = automatic ? t("Einziges Buch · automatisch gewählt","Only book · selected automatically")
        : t("Monatsfavorit","Monthly favorite");
      intro.append(node("span","duel-date", [scope.value,season].filter(Boolean).join(" · ")),
        cover(chosen), node("strong","duel-book",chosen.title), node("span","",chosen.author),
        node("span","fav-note",note), node("h3","",t("Jetzt geht’s um deinen Jahresfavoriten","Now choose your favorite of the year")),
        node("p","",t(`Im Buchduell vergleichst du „${chosen.title}“ mit deinem bisherigen Favoriten „${opponent.title}“.`,
          `In the book duel, compare “${chosen.title}” with your current favorite, “${opponent.title}”.`)),
        button(t("Zum Buchduell →","Start book duel →"), () => render(true),"rt-primary"),
        button(t("Zur Monatsauswahl","Monthly choices"), () => render()));
      if (savedMonth) intro.prepend(node("span","fav-saved",
        t("✓ Monatsfavorit gespeichert · ","✓ Monthly favorite saved · ") + monthName(savedMonth)));
      content.replaceChildren(intro);
      dialog.scrollTop = 0;
      heading.focus();
    }

    function render(dueling = false) {
      heading.textContent = dueling ? duelTitle : monthlyTitle;
      filters.hidden = dueling;
      dialog.scrollTop = 0;
      if (dueling) heading.focus();
      content.replaceChildren();
      status.textContent = "";
      const entries = groups.get(month.value);
      if (!entries) {
        status.textContent = t("Noch keine Bücher aus abgeschlossenen Monaten.", "No books from completed months yet.");
        return;
      }
      const {winner, favorite, since} = entries[0];
      const initial = dueling ? null : winner;
      let selected = initial;
      const choices = dueling ? [{id:favorite},{id:winner}] : entries;
      const single = choices.length === 1;
      const grid = node("div","fav-grid");
      const action = dueling ? t("Jahresfavoriten bestätigen","Confirm yearly favorite")
        : t("Monatsfavoriten speichern","Save monthly favorite");
      const savePick = button(action, () => {
        if (dueling) return sync({duel:{period:month.value,incumbent:favorite,challenger:winner,winner:selected}});
        if (winner && last && month.value <= last.period && !window.confirm(t(
          "Damit werden die Duelle ab diesem Monat neu geöffnet. Fortfahren?",
          "This reopens duels from this month onward. Continue?"))) return;
        sync({month:month.value,bookId:selected});
      }, "rt-primary");
      savePick.disabled = true;
      function choose(id) {
        selected = id;
        savePick.disabled = selected === initial;
        for (const item of grid.children) item.setAttribute("aria-pressed", String(item.dataset.id === id));
      }
      for (const {id} of choices) {
        const book = library.get(id);
        const card = button("", () => choose(id), "fav-card");
        card.dataset.id = id;
        card.disabled = single;
        if (dueling) card.append(node("span","duel-role",id === favorite
          ? t("Bisheriger Jahresfavorit","Current yearly favorite")
          : t("Monatsfavorit · ","Monthly favorite · ") + monthName(month.value)));
        card.append(cover(book),node("strong","",book.title),node("span","",book.author));
        grid.append(card);
      }
      choose(initial);
      const side = node("div","fav-side");
      if (favorite) side.append(summary(favorite,t("Aktueller Favorit","Current favorite"),
        t("seit ","since ") + monthName(since)));
      if (dueling) {
        side.append(savePick,button(t("Zur Monatsauswahl","Monthly choices"), () => render()));
        if (last) side.append(button(t("Letztes Duell rückgängig machen","Undo last duel"),() => sync({duel:{...last,undo:true}})));
        const layout = node("div","fav-layout");
        layout.append(grid,side);
        content.append(node("p","duel-date",[scope.value,monthName(month.value),season].filter(Boolean).join(" ")),
          node("p","",t("Welches Buch ist dein bisheriger Favorit des Jahres?","Which book is your favorite of the year so far?")),layout);
        return;
      }
      if (pending) side.append(button(duelTitle + " · " + monthName(pending.period), () => {
        month.value = pending.period;
        render(true);
      },"rt-primary"));
      if (last && month.value === last.period) side.append(button(t("Ergebnis anzeigen","View result"),showResult));
      side.append(single ? node("p","",t("Automatisch gewählt · einziges Buch im Monat",
        "Selected automatically · only book this month")) : savePick);
      const next = [...groups].find(([key,rows]) => key !== month.value && !rows[0].winner);
      if (winner && next) side.append(button(t("Nächster offener Monat","Next open month"), () => {
        month.value = next[0];
        render();
        month.focus();
      }));
      if (winner && !next) side.append(button(t("Fertig","Done"), () => dialog.close()));
      const layout = node("div","fav-layout");
      layout.append(grid,side);
      content.append(node("p","",single ? monthName(month.value) :
        t("Welches Buch war dein Favorit?","Which book was your favorite?")),layout);
    }

    async function sync(pick) {
      scope.disabled = month.disabled = content.inert = true;
      status.textContent = pick ? t("Speichert …","Saving …") : t("Lädt …","Loading …");
      if (!pick) content.replaceChildren();
      try {
        const result = await api("/reading-favorites","POST",{year:season,scope:scope.value,...pick});
        if (!result || result.entries.some(row => !library.has(row.id))) throw new Error();
        groups = new Map();
        for (const row of result.entries) {
          if (!groups.has(row.period)) groups.set(row.period,[]);
          groups.get(row.period).push(row);
        }
        last = result.last;
        pending = result.entries.find(row => row.pending);
        month.replaceChildren();
        for (const [key,rows] of groups) {
          month.add(new Option(monthName(key) + (rows[0].winner ? " ✓" : ""),key));
        }
        month.hidden = !groups.size;
        month.value = pending?.period ?? pick?.duel?.period ?? pick?.month ?? [...groups].find(([,rows]) => !rows[0].winner)?.[0] ?? [...groups.keys()].at(-1);
        if (pick?.duel && !pick.duel.undo) return showResult();
        if (pending && !pick?.duel?.undo) return introduceDuel(pick?.month);
        render(Boolean(pending));
        if (pick?.month && !pending) status.textContent = t("Monatsfavorit gespeichert.","Monthly favorite saved.");
      } catch {
        content.replaceChildren();
        month.hidden = true;
        status.textContent = t("Favoriten konnten nicht geladen oder gespeichert werden. Bitte lade die Seite neu.",
          "Could not load or save favorites. Please reload the page.");
      } finally {
        scope.disabled = month.disabled = content.inert = false;
      }
    }
    scope.onchange = () => sync();
    month.onchange = () => render();
    dialog.showModal();
    sync();
  }

  function draw() {
    const goal = goals.get(year);
    const stats = period(data.books, year, goal);
    const count = stats.selected.length;
    const index = years.indexOf(year);
    const head = node("div", "rt-head");
    const nav = node("div", "rt-nav");
    for (const direction of [-1,1]) {
      const arrow = button(direction < 0 ? "‹" : "›", () => changeYear(years[index + direction]));
      arrow.disabled = years[index + direction] === undefined;
      arrow.setAttribute("aria-label", direction < 0 ? t("Zurück","Previous") : t("Weiter","Next"));
      nav.append(arrow);
      if (direction < 0) nav.append(node("strong", "", year ?? t("Alle Jahre","All years")));
    }
    const label = year && goal ? t(`${count} von ${goal} Büchern`, `${count} of ${goal} books`)
      : year ? t(`${count} Bücher`, `${count} books`) : t(`${count} Bücher insgesamt`, `${count} books in total`);
    const center = node("div", "rt-center");
    center.append(node("strong", "", label));
    if (year) {
      const pencil = button(goal ? "✎" : title + " +", editGoal);
      pencil.setAttribute("aria-label", title);
      center.append(pencil);
    }
    const body = node("div", "rt-body");
    const toggle = button("", () => {
      expanded = !expanded;
      update();
    }, "rt-toggle");
    function update() {
      toggle.textContent = expanded ? "⌃" : "⌄";
      toggle.setAttribute("aria-expanded", expanded);
      body.hidden = !expanded;
      if (expanded && !body.childElementCount) {
        body.append(open);
        details(body, stats, goal);
      }
    }
    toggle.setAttribute("aria-label", t("Statistik","Statistics"));
    head.append(nav, center, toggle);
    head.onclick = e => { if (!e.target.closest("button,.rt-nav")) toggle.click(); };
    card.replaceChildren(head);
    if (goal) {
      const track = race(count, goal);
      track.onclick = () => toggle.click();
      card.append(track);
    }
    const open = button(hubTitle, openHub, "rt-pill fav-open");
    const wreath = laurel();
    wreath.setAttribute("viewBox","0 0 300 180");
    open.prepend(wreath);
    card.append(body);
    update();
  }

  function details(body, stats, goal) {
    const { selected, points, delta, missing } = stats;
    if (delta !== null) {
      const comparison = year === current() ? t("zum Vorjahreszeitpunkt","vs this time last year")
        : t("zum Vorjahr","vs last year");
      body.append(node("small", "rt-comparison", (delta > 0 ? "+" : "") + delta + t(" Bücher "," books ") + comparison));
    }
    if (points.length) body.append(chart(points,goal));
    if (goal && selected.length >= goal) body.append(node("p", "rt-cup", "Piston Cup · " + year));
    if (!year && missing) {
      body.append(button(t(`Ohne Datum: ${missing}`, `Undated: ${missing}`),
        () => setFilter(t("Ohne Datum","Undated"), b => !/^\d{4}-\d{2}/.test(b.finished))));
    }
    const table = node("div", "rt-table");
    const pages = selected.reduce((n,b) => n + (b.pages || 0), 0);
    const minutes = selected.reduce((n,b) => n + runtime(b), 0);
    function favorite(key, label) {
      const best = top(selected, key);
      const cell = node("div", "", label + " · ");
      const display = key === "genre" && lang !== "de" && Object.hasOwn(genres,best) ? genres[best] : best;
      cell.append(best ? button(display, () => setFilter(display, b => b[key] === best)) : "—");
      return cell;
    }
    table.append(node("div", "", num(pages) + t(" Seiten"," pages")), favorite("author", t("Top-Autorin","Top author")),
      node("div", "", num(Math.floor(minutes/60)) + " h " + minutes%60 + t(" min Hörzeit"," min listening")),
      favorite("genre", t("Top-Genre","Top genre")));
    body.append(table);
    const ranked = selected.filter(b => b.pages).sort((a,b) => b.pages-a.pages);
    if (ranked.length) {
      const highlights = node("div", "rt-highlights");
      for (const [book, label] of [[ranked[0],t("Dickstes Buch","Longest book")],[ranked.at(-1),t("Dünnstes Buch","Shortest book")]]) {
        const link = node("a","rt-book");
        link.href = bookUrl(book.id);
        const info = node("div");
        info.append(node("small","",label),node("strong","",book.title), num(book.pages) + t(" Seiten"," pages"));
        link.append(cover(book), info, "›");
        highlights.append(link);
      }
      body.append(highlights);
    }
    const buyers = node("div","rt-buyers",bought);
    for (const who of ["him","her"]) {
      const count = selected.filter(b => b.buyer === who).length;
      const item = button("", () => setFilter(bought + " · " + buyerLabel(who), b => b.buyer === who), "rt-pill");
      item.append(person(who), String(count));
      item.setAttribute("aria-label", buyerLabel(who) + " " + count);
      buyers.append(item);
    }
    body.append(buyers);
  }

  function monthProgress(point, goal) {
    const {n,count,target,total,pace,won} = point;
    const name = monthName(year + "-" + String(n).padStart(2,"0"));
    const remaining = amount => amount === 1 ? t("Noch ein Buch","One more book") :
      t(`Noch ${num(amount)} Bücher`,`${num(amount)} more books`);
    const section = node("div","rt-month-progress");
    function metric(label,value,detail) {
      const cell = node("div");
      cell.append(node("span","",label),node("strong","",value),node("small","",detail));
      section.append(cell);
    }
    const ratio = (value,limit) => num(value) + " / " + num(limit);
    metric(name + t(" · Monatspokal"," · Monthly trophy"),ratio(count,target),
      won ? t("🏆 Monatsziel erreicht!","🏆 Monthly goal reached!") : remaining(target-count));
    const gap = pace-total;
    const status = total >= goal ? t("Piston Cup gewonnen!","Piston Cup won!") :
      gap > 0 ? remaining(gap) + t(" bis zum Soll"," to stay on track") :
      gap === 0 ? t("Genau im Plan, Bebi!","Right on track, Bebi!") :
      t(`${num(-gap)} ${gap === -1 ? "Buch" : "Bücher"} voraus`,`${num(-gap)} book${gap === -1 ? "" : "s"} ahead`);
    metric(t("Jahresplan bis Ende ","Yearly pace through ") + name,ratio(total,pace),status);
    return section;
  }

  function chart(points,goal) {
    const box = node("div","rt-chart");
    const report = node("div");
    report.setAttribute("aria-live","polite");
    if (year && goal) {
      const latest = points.findLast(p=>!p.future);
      if (latest) report.append(monthProgress(latest,goal));
      box.append(report);
    }
    const legend = node("small","rt-legend",year ? t("Bücher pro Monat","Books per month") : t("Bücher pro Jahr","Books per year"));
    legend.append(node("span","",t("Gesamt","Total")));
    const scroll = node("div","rt-scroll");
    const plot = node("div","rt-plot");
    plot.style.minWidth = points.length * (year ? 24 : 48) + "px";
    const maximum = Math.max(1,...points.map(p => p.count));
    const total = points.at(-1).total || 1;
    const line = [];
    for (const {n, count, total:sum, future, won} of points) {
      const label = year ? new Date(2024,n-1,1).toLocaleString(lang,{month:"short"}).replace(".","").slice(0,3) : String(n);
      const column = button("", () => {
        if (!year) return changeYear(n);
        if (goal) report.replaceChildren(monthProgress(points[n-1],goal));
        setFilter(label, b => +b.finished?.slice(5,7) === n);
      }, "rt-col");
      column.disabled = future;
      column.setAttribute("aria-label", label + (future ? "" : " · " + count + " · " + legend.lastChild.textContent + " " + sum));
      const bar = node("span","rt-bar",count || "");
      bar.style.height = 65 * count / maximum + "%";
      column.append(bar, node("span","rt-month",label));
      if (!future) {
        const y = 80 - sum / total * 65;
        line.push((plot.childElementCount + .5) * 100 / points.length + "," + y);
        const dot = node("span","rt-dot",sum);
        dot.style.top = y + "%";
        column.append(dot);
      }
      if (won) {
        const trophy = node("span","rt-trophy","🏆");
        trophy.title = t("Monatsziel erreicht","Monthly goal reached");
        column.append(trophy);
      }
      plot.append(column);
    }
    const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("viewBox","0 0 100 100");
    svg.setAttribute("preserveAspectRatio","none");
    svg.innerHTML = `<polyline points="${line.join(" ")}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
    plot.append(svg);
    scroll.append(plot);
    box.append(legend,scroll);
    return box;
  }

  async function review(book, celebrate = false, batchSize = 1) {
    const archive = celebrate ? await api("/catalogue?archived=1") : null;
    if (archive) book = archive.books.find(b => b.id === book.id) ?? book;
    const heading = celebrate ? "You are cookin' Bebi!" : edit;
    const dialog = modal(heading);
    dialog.append(node("h2","",heading));
    const summary = node("div","rt-summary");
    const info = node("div");
    info.append(node("strong","",book.title),book.author);
    summary.append(cover(book),info);
    dialog.append(summary);
    if (archive) {
      const y = current();
      const goal = archive.goals?.find(g => g.year === y)?.goal;
      const stats = period(archive.books,y,goal);
      const n = Math.max(1, stats.selected.length - batchSize + 1);
      const before = n - 1;
      if (goal) {
        dialog.append(race(n,goal,before),node("strong","",t(`${n} von ${goal} Büchern`,`${n} of ${goal} books`)));
        const month = +calendarDay().slice(5,7);
        const point = stats.points[month-1];
        const monthlyCount = point.count - batchSize + 1;
        if (n === goal) dialog.append(node("p","rt-cup","Piston Cup · " + y));
        if (book.finished?.startsWith(calendarDay().slice(0,7)) && monthlyCount === point.target) {
          dialog.append(node("p","rt-pace",t("🏆 Monatsziel erreicht!","🏆 Monthly goal reached!")));
        }
      } else {
        dialog.append(node("strong","",t(`${n} Bücher in ${y}`,`${n} books in ${y}`)));
      }
      const confetti = node("div","rt-confetti");
      for (let i=0;i<42;i++) {
        const bit = node("i");
        bit.style.left = Math.random()*100 + "%";
        bit.style.animationDelay = Math.random()*.6 + "s";
        confetti.append(bit);
      }
      dialog.append(confetti);
      setTimeout(() => confetti.remove(),2600);
    }
    const panel = node("details");
    const form = node("form");
    const fields = node("div","rt-fields");
    function field(name,label,value,type="text",max) {
      const row = node("label","",label);
      const input = node("input");
      Object.assign(input,{type,name,value:value ?? ""});
      if (type === "number") input.min = name === "pages" ? 1 : 0;
      if (max) input.max = max;
      row.append(input);
      fields.append(row);
      return input;
    }
    const date = field("finished", t("Gelesen am","Finished"),book.finished?.length === 7 ? "" : book.finished || calendarDay(),"date",calendarDay());
    if (book.finished?.length === 7) date.parentElement.firstChild.appendData(" (" + book.finished + ")");
    else date.required = true;
    field("pages",t("Seiten","Pages"),book.pages,"number",100000);
    const minutes = runtime(book);
    const hours = field("hours",t("Hörbuchlänge","Runtime"),minutes ? Math.floor(minutes/60) : "","number",9999);
    const mins = field("mins","",minutes ? minutes%60 : "","number",59);
    mins.parentElement.remove();
    const length = node("span","rt-duration");
    hours.parentElement.append(length);
    hours.setAttribute("aria-label",t("Stunden","Hours"));
    mins.setAttribute("aria-label",t("Minuten","Minutes"));
    length.append(hours,"h",mins,"min");
    fields.append(genreField(book,lang));
    const buyer = node("div","rt-buyers",bought);
    const toggle = node("div","rt-switch");
    for (const who of ["him","her"]) {
      const label = node("label");
      const radio = node("input");
      Object.assign(radio,{type:"radio",name:"buyer",value:who,checked:(book.buyer ?? "him") === who});
      radio.setAttribute("aria-label",buyerLabel(who));
      label.append(radio,person(who));
      toggle.append(label);
    }
    buyer.append(toggle);
    fields.append(buyer);
    form.append(fields);
    submitForm(dialog,form,async values => {
      const minutes = +values.get("hours") * 60 + +values.get("mins");
      const readingStats = {finished:values.get("finished") || book.finished, pages:+values.get("pages") || null,
        genre:values.get("genre"), genreChanged:values.get("genre") !== (book.genre || ""), minutes:minutes || null, buyer:values.get("buyer")};
      await api("/catalogue/" + book.id, "PATCH", {readingStats});
      await reload();
    });
    if (celebrate) {
      const currentGenre = lang !== "de" && Object.hasOwn(genres,book.genre) ? genres[book.genre] : book.genre;
      panel.append(node("summary","",edit + " · " + (currentGenre || t("Genre auswählen","Choose a genre"))),form);
      const done = button(t("Fertig","Done"),() => dialog.close());
      panel.ontoggle = () => {
        if (panel.open) dialog.querySelector(".rt-confetti")?.remove();
        done.textContent = panel.open ? t("Später","Later") : t("Fertig","Done");
      };
      dialog.append(panel,done);
    } else dialog.append(form);
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once:true}));
    dialog.showModal();
    return closed;
  }
  return {show,hide,matches,review};
}
