import { audiobookMinutes, AUDIBLE_MONTHLY_CREDITS, optimizeSubscriptions, PROVIDERS } from "./catalogue-optimizer.mjs";

const NAMES = { audible: "Audible", bookbeat: "BookBeat", storytel: "Storytel" };
const PREFERENCES_KEY = "library-subscription-planner";

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function readPreferences() {
  try {
    return JSON.parse(localStorage.getItem(PREFERENCES_KEY)) ?? {};
  } catch {
    return {};
  }
}

function savePreferences(settings) {
  try {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(settings));
  } catch {
    // The planner works for this page when browser storage is disabled.
  }
}

function nextCalendarMonth() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth() + 1, 1)).toISOString().slice(0, 7);
}

function bookPicker(books, lang, t, cover, ranked, toggle) {
  const open = element("button", t("Choose books"), "optimizer-picker-open");
  open.type = "button";
  open.setAttribute("aria-haspopup", "dialog");
  open.disabled = !books.length;
  const dialog = element("dialog", "", "optimizer-picker-dialog");
  const heading = element("h2", t("Choose books from your SUB"));
  heading.id = "optimizer-picker-heading";
  heading.tabIndex = -1;
  heading.autofocus = true;
  dialog.setAttribute("aria-labelledby", heading.id);
  dialog.addEventListener("close", () => open.focus());
  const search = element("input");
  search.type = "search";
  search.placeholder = t("Search by title or author");
  search.setAttribute("aria-label", search.placeholder);
  search.addEventListener("keydown", event => {
    if (event.key === "Enter") event.preventDefault();
  });
  const header = element("div", "", "optimizer-picker-header");
  header.append(heading, search);
  const grid = element("div", "", "optimizer-picker-grid");
  const empty = element("p", t("No matching books."));
  const browse = element("div", "", "optimizer-picker-browse");
  browse.append(grid, empty);
  const footer = element("div", "", "optimizer-picker-footer");
  const count = element("span");
  count.setAttribute("aria-live", "polite");
  const done = element("button", t("Done"));
  done.type = "button";
  done.onclick = () => dialog.close();
  footer.append(count, done);
  dialog.append(header, browse, footer);

  const cards = new Map();
  const searchText = value => value.toLocaleLowerCase(lang).normalize("NFD").replace(/\p{M}/gu, "");
  search.addEventListener("input", () => {
    const query = searchText(search.value.trim());
    let matches = 0;
    for (const { button, text } of cards.values()) {
      button.hidden = !text.includes(query);
      if (!button.hidden) matches++;
    }
    empty.hidden = matches > 0;
    browse.scrollTop = 0;
  });

  function showSelection(id) {
    if (id) cards.get(id)?.button.setAttribute("aria-pressed", String(ranked.includes(id)));
    count.textContent = t("{count} selected", { count: ranked.length });
  }

  open.onclick = () => {
    if (!cards.size) {
      const collator = new Intl.Collator(lang, { numeric: true, sensitivity: "base" });
      const sorted = [...books].sort((a, b) => collator.compare(a.title, b.title));
      for (const book of sorted) {
        const card = element("button", "", "optimizer-picker-card");
        card.type = "button";
        const image = element("span", "", "optimizer-picker-cover");
        image.append(cover(book));
        const check = element("span", "✓", "optimizer-picker-check");
        check.setAttribute("aria-hidden", "true");
        image.append(check);
        card.append(image, element("span", book.title, "optimizer-picker-title"));
        if (book.author) card.setAttribute("aria-label", `${book.title} · ${book.author}`);
        card.onclick = () => toggle(book.id);
        grid.append(card);
        cards.set(book.id, { button: card, text: searchText(`${book.title} ${book.author ?? ""}`) });
        showSelection(book.id);
      }
    }
    search.value = "";
    search.dispatchEvent(new Event("input"));
    dialog.showModal();
  };
  return { open, dialog, showSelection };
}

function enablePriorityDrag(list, move) {
  let drag;
  let indicator;
  let frame;

  function updateTarget() {
    indicator?.classList.remove("drop-before", "drop-after");
    const others = [...list.children].filter(row => row !== drag.row);
    const next = others.findIndex(row => {
      const bounds = row.getBoundingClientRect();
      return drag.y < bounds.top + bounds.height / 2;
    });
    drag.target = next < 0 ? others.length : next;
    indicator = drag.target === drag.from ? null : others[drag.target] ?? others.at(-1);
    indicator?.classList.add(next < 0 ? "drop-after" : "drop-before");
  }

  function scrollAtEdge() {
    const height = document.documentElement.clientHeight;
    const edge = 56;
    const delta = drag.y < edge ? drag.y - edge : Math.max(0, drag.y - height + edge);
    if (delta) {
      window.scrollBy(0, Math.sign(delta) * Math.min(20, Math.ceil(Math.abs(delta) / 4)));
      updateTarget();
    }
    frame = requestAnimationFrame(scrollAtEdge);
  }

  list.addEventListener("pointerdown", event => {
    const handle = event.target.closest(".optimizer-drag-handle");
    if (!handle || !event.isPrimary || event.button !== 0 || drag || list.children.length < 2) return;
    const row = handle.closest("li");
    const from = [...list.children].indexOf(row);
    event.preventDefault();
    list.setPointerCapture(event.pointerId);
    drag = { row, from, y: event.clientY, target: from, pointer: event.pointerId };
    row.classList.add("is-dragging");
    frame = requestAnimationFrame(scrollAtEdge);
  });

  list.addEventListener("pointermove", event => {
    if (event.pointerId !== drag?.pointer) return;
    drag.y = event.clientY;
    updateTarget();
  });

  function finish(event) {
    if (event.pointerId !== drag?.pointer) return;
    const { row, from, target } = drag;
    drag = null;
    cancelAnimationFrame(frame);
    indicator?.classList.remove("drop-before", "drop-after");
    indicator = null;
    row.classList.remove("is-dragging");
    if (event.type === "pointerup" && from !== target) move(from, target);
  }

  list.addEventListener("pointerup", finish);
  list.addEventListener("pointercancel", finish);
  list.addEventListener("lostpointercapture", finish);
}

export function renderOptimizer(container, books, lang, t, bookUrl, cover) {
  const preferences = readPreferences();
  const byId = new Map(books.map(book => [book.id, book]));
  const savedPicks = Array.isArray(preferences.ranked) ? preferences.ranked : [];
  const ranked = [...new Set(savedPicks.filter(id => byId.has(id)))];
  const overrides = Object.fromEntries(books.filter(book => preferences.overrides?.[book.id] != null)
    .map(book => [book.id, preferences.overrides[book.id]]));
  const form = element("form", "", "optimizer-form");
  const results = element("div", "", "optimizer-results");
  results.setAttribute("aria-live", "polite");

  function field(parent, caption, input) {
    const label = element("label", caption);
    label.append(input);
    parent.append(label);
    return input;
  }

  function number(parent, caption, value, max, step = 1) {
    const input = element("input");
    input.type = "number";
    Object.assign(input, { min: "0", max: String(max), step: String(step), value: value ?? "" });
    return field(parent, caption, input);
  }

  function monthInput(value) {
    const input = element("input");
    input.type = "month";
    Object.assign(input, { min: "2000-01", max: "2099-12", pattern: "20[0-9]{2}-(0[1-9]|1[0-2])", value });
    return input;
  }

  const schedule = element("section", "", "optimizer-panel");
  schedule.append(element("h2", t("Planning settings")));
  const start = monthInput(preferences.start ?? nextCalendarMonth());
  start.required = true;
  const basics = element("div", "", "optimizer-settings-grid");
  field(basics, t("First month"), start);
  const weekly = number(basics, t("Listening hours per week"), preferences.hoursPerWeek ?? 5, 168, 0.5);
  weekly.required = true;
  schedule.append(basics);

  const details = element("details", "", "optimizer-plans");
  details.append(element("summary", t("Subscription settings")));
  details.append(element("p", t("A blank plan limit uses your personal listening budget. Unknown prices are left out of cost comparisons.")));
  const planFields = {};
  for (const provider of PROVIDERS) {
    const group = element("fieldset", "", "optimizer-settings-grid");
    group.append(element("legend", NAMES[provider]));
    if (provider === "audible") {
      group.append(element("p", t("{count} credits per Audible month. Plus titles use no credits.", {
        count: AUDIBLE_MONTHLY_CREDITS,
      }), "optimizer-credit-note"));
    }
    const price = number(group, t("Monthly price (€)"), preferences.plans?.[provider]?.price, 999, 0.01);
    const hourLimit = provider === "audible" ? null
      : number(group, t("Monthly listening limit (hours)"), preferences.plans?.[provider]?.hourLimit, 744, 0.5);
    planFields[provider] = { price, hourLimit };
    details.append(group);
  }

  const existing = element("fieldset", "", "optimizer-settings-grid optimizer-prepaid");
  existing.append(element("legend", t("Already paid subscriptions")));
  existing.append(element("p", t("Enter the last paid month for each active subscription. Leave the other providers blank."), "optimizer-credit-note"));
  const paidThroughFields = {};
  for (const provider of PROVIDERS) {
    const saved = preferences.paidThrough?.[provider] ??
      (preferences.prepaidProvider === provider ? preferences.prepaidThrough : "");
    paidThroughFields[provider] = field(existing, NAMES[provider], monthInput(saved ?? ""));
  }
  details.append(existing);
  schedule.append(details);

  const selection = element("section", "", "optimizer-panel");
  selection.append(element("h2", t("Reading priorities")));
  const intro = element("p", t("Drag the handles to set your priorities. Your first choice goes at the top."), "optimizer-priority-hint");
  intro.id = "optimizer-priority-hint";
  const list = element("ol", "", "optimizer-priorities");
  list.setAttribute("role", "list");
  list.setAttribute("aria-describedby", intro.id);
  const picker = bookPicker(books, lang, t, cover, ranked, togglePick);
  selection.append(picker.open, intro, list, picker.dialog);
  if (!books.length) selection.append(element("p", t("Your unread shelf is empty.")));

  function savePicks() {
    savePreferences({ ...readPreferences(), ranked, overrides });
  }

  function updatePositions() {
    intro.hidden = ranked.length < 2;
    [...list.children].forEach((row, index) => {
      row.querySelector(".optimizer-priority-rank").textContent = index + 1;
      row.querySelector('[data-move="-1"]').disabled = index === 0;
      row.querySelector('[data-move="1"]').disabled = index === ranked.length - 1;
    });
  }

  function movePick(from, to) {
    const row = list.children[from];
    list.insertBefore(row, list.children[to + Number(from < to)] ?? null);
    const [id] = ranked.splice(from, 1);
    ranked.splice(to, 0, id);
    updatePositions();
    savePicks();
  }

  function togglePick(id) {
    const index = ranked.indexOf(id);
    if (index < 0) {
      ranked.push(id);
      list.append(priorityRow(byId.get(id)));
    } else {
      ranked.splice(index, 1);
      list.children[index].remove();
    }
    picker.showSelection(id);
    updatePositions();
    savePicks();
  }

  function priorityRow(book) {
    const { id } = book;
    const item = element("li", "", "optimizer-priority");
    const grip = element("span", "", "optimizer-drag-handle");
    const rank = element("span", "", "optimizer-priority-rank");
    grip.setAttribute("aria-hidden", "true");
    grip.append(rank);
    const image = element("div", "", "optimizer-priority-cover");
    image.append(cover(book));
    const body = element("div", "", "optimizer-priority-body");
    const info = element("div", "", "optimizer-priority-info");
    const link = element("a", book.title);
    link.href = bookUrl(id);
    const playTime = element("span", "", "optimizer-play-time");
    const editor = element("details", "", "optimizer-runtime");
    editor.append(element("summary", t("Edit runtime")));
    const known = audiobookMinutes(book);
    const runtime = number(editor, t("Runtime override (hours)"), overrides[id], 1000, "any");
    runtime.placeholder = known ? String(Number((known / 60).toFixed(2))) : t("Unknown");
    function showRuntime() {
      const minutes = audiobookMinutes(book, null, overrides[id]);
      const hours = Math.floor(minutes / 60);
      playTime.textContent = minutes ? [hours ? `${hours} h` : "",
        minutes % 60 ? `${minutes % 60} min` : ""].filter(Boolean).join(" ") : t("Runtime needed");
    }
    runtime.oninput = () => {
      if (!runtime.validity.valid) return;
      overrides[id] = runtime.value;
      showRuntime();
      savePicks();
    };
    showRuntime();
    info.append(link, playTime, editor);

    const actions = element("div", "", "optimizer-priority-actions");
    for (const [label, symbol, offset] of [["Move up", "↑", -1], ["Move down", "↓", 1], ["Remove", "×", 0]]) {
      const button = element("button", symbol);
      button.type = "button";
      button.setAttribute("aria-label", `${t(label)} · ${book.title}`);
      button.title = t(label);
      if (offset) button.dataset.move = offset;
      button.onclick = () => {
        const index = ranked.indexOf(id);
        if (offset) {
          movePick(index, index + offset);
          const next = button.disabled ? actions.querySelector("button:not(:disabled)") : button;
          next?.focus();
        } else {
          togglePick(id);
          const next = list.children[index] ?? list.lastElementChild;
          (next?.querySelector("button:not(:disabled)") ?? picker.open).focus();
        }
      };
      actions.append(button);
    }
    body.append(info, actions);
    item.append(grip, image, body);
    return item;
  }

  list.append(...ranked.map(id => priorityRow(byId.get(id))));
  updatePositions();
  enablePriorityDrag(list, movePick);
  const calculate = element("button", t("Calculate plan"), "optimizer-calculate");
  calculate.type = "submit";
  form.append(schedule, selection, calculate);
  container.replaceChildren(form, results);

  const optionalNumber = input => !input || input.value === "" ? null : Number(input.value);
  const duration = minutes => t("About {hours} h", { hours: new Intl.NumberFormat(lang, {
    maximumFractionDigits: 1,
  }).format(minutes / 60) });
  const price = amount => new Intl.NumberFormat(lang, { style: "currency", currency: "EUR" }).format(amount);

  form.onsubmit = event => {
    event.preventDefault();
    const settings = {
      start: start.value, hoursPerWeek: Number(weekly.value),
      paidThrough: Object.fromEntries(PROVIDERS.map(provider => [provider, paidThroughFields[provider].value])),
      plans: Object.fromEntries(Object.entries(planFields).map(([provider, fields]) => [
        provider, { price: optionalNumber(fields.price), hourLimit: optionalNumber(fields.hourLimit) },
      ])),
      ranked, overrides,
    };
    savePreferences(settings);
    const plan = optimizeSubscriptions(ranked.map(id => byId.get(id)), settings);
    const months = element("div", "", "optimizer-months");
    const monthFormat = new Intl.DateTimeFormat(lang, { month: "long", year: "numeric", timeZone: "UTC" });
    const monthLabel = month => monthFormat.format(new Date(`${month}-01T00:00:00Z`));
    for (const month of plan.months) {
      const node = element("section", "", "optimizer-panel");
      node.append(element("h3", monthLabel(month.month)));
      if (!month.subscriptions.length) node.append(element("strong", t("No subscription")));
      for (const subscription of month.subscriptions) {
        const row = element("p", "", "optimizer-month-provider");
        const status = subscription.prepaid ? t("Already paid")
          : subscription.price == null ? t("Price not entered") : price(subscription.price);
        row.append(element("strong", NAMES[subscription.provider]), ` · ${status}`);
        node.append(row);
        if (subscription.provider === "audible") {
          node.append(element("p", t("Audible credits used: {count} of {total}", {
            count: month.creditsUsed, total: AUDIBLE_MONTHLY_CREDITS,
          })));
        }
      }
      if (month.books.length) {
        node.append(element("p", duration(month.minutes)));
        const queue = element("ol");
        for (const book of month.books) {
          const item = element("li");
          const link = element("a", book.title);
          link.href = bookUrl(book.id);
          const provider = month.subscriptions.length > 1 ? ` · ${NAMES[book.provider]}` : "";
          item.append(link, provider + " · " + duration(book.minutes) + (book.credit ? " · " + t("1 credit") : ""));
          queue.append(item);
        }
        node.append(queue);
      } else {
        node.append(element("p", t("No books from your list scheduled.")));
      }
      months.append(node);
    }

    results.replaceChildren(element("h2", t("Three-month plan")));
    if (plan.cost != null) {
      results.append(element("p", t("Estimated additional cost: {cost}", { cost: price(plan.cost) })));
    }
    results.append(months);
    if (ranked.length && plan.renewals.length) {
      results.append(element("h3", t("Subscription renewals")));
      const renewals = element("ul", "", "optimizer-renewals");
      const finalMonth = plan.months.at(-1).month;
      for (const { provider, lastUsed, renewIn } of plan.renewals) {
        const item = element("li");
        let advice;
        if (renewIn) {
          advice = t("Renewal needed for {month}.", { month: monthLabel(renewIn) });
        } else if (!lastUsed) {
          advice = t("Unused in this plan. Consider canceling before it renews.");
        } else if (settings.paidThrough[provider] < finalMonth) {
          advice = t("Last used in {month}. Consider canceling before it renews.", { month: monthLabel(lastUsed) });
        } else {
          advice = t("Current payment covers every planned use.");
        }
        item.append(element("strong", NAMES[provider]), ` · ${advice}`);
        renewals.append(item);
      }
      results.append(renewals);
    }
    if (plan.remaining.length) {
      results.append(element("h3", t("Unscheduled books")));
      const remaining = element("ul");
      for (const book of plan.remaining) {
        const reason = audiobookMinutes(book, null, settings.overrides[book.id])
          ? t("No suitable slot in this plan") : t("Runtime needed");
        remaining.append(element("li", book.title + " · " + reason));
      }
      results.append(remaining);
    }
    results.append(element("p", t("The plan uses whole books and allows one paid subscription per month in addition to those already paid.")));
  };
  if (preferences.start && form.checkValidity()) form.requestSubmit();
}
