import {
  audiobookMinutes, AUDIBLE_MONTHLY_CREDITS, optimizeSubscriptions, PROVIDERS,
  resolveSubscriptionPlan, SUBSCRIPTION_PRESETS,
} from "./catalogue-optimizer.mjs";

const NAMES = { audible: "Audible", bookbeat: "BookBeat", storytel: "Storytel" };
const PREFERENCES_KEY = "library-subscription-planner";
const TIMELINE_STATES = {
  covered: "Paid and used",
  needed: "Subscription needed",
  unused: "Paid, unused",
  inactive: "Inactive",
};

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

function calendarMonth(from, offset) {
  return new Date(Date.UTC(from.getFullYear(), from.getMonth() + offset, 1)).toISOString().slice(0, 7);
}

function monthFormatter(lang) {
  const format = new Intl.DateTimeFormat(lang, { month: "long", year: "numeric", timeZone: "UTC" });
  return month => format.format(new Date(`${month}-01T00:00:00Z`));
}

function bookPicker(books, lang, t, cover, ranked, toggle) {
  const open = element("button", t("Choose books"), "optimizer-picker-open");
  open.type = "button";
  open.setAttribute("aria-haspopup", "dialog");
  open.disabled = !books.length;
  const dialog = element("dialog", "", "optimizer-picker-dialog");
  const heading = element("h2", t("Choose books from your TBR"));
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

function renderPlan(plan, { settings, lang, t, bookUrl, byId, cover }) {
  const monthLabel = monthFormatter(lang);
  const hours = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 });
  const duration = minutes => t("{hours} h", { hours: hours.format(minutes / 60) });
  const days = new Intl.NumberFormat(lang, { style: "unit", unit: "day", unitDisplay: "long", maximumFractionDigits: 1 });
  const listeningDays = minutes => days.format(minutes * 7 / (settings.hoursPerWeek * 60));
  const currency = new Intl.NumberFormat(lang, { style: "currency", currency: "EUR" });
  const result = document.createDocumentFragment();
  const header = element("div", "", "optimizer-plan-header");
  const heading = element("h2", t("Three-month plan"));
  heading.id = "optimizer-plan-heading";
  const metrics = element("div", "", "optimizer-plan-metrics");
  const lastListeningMonth = plan.months.filter(month => month.books.length).at(-1)?.month;
  const planMetrics = [
    ["Estimated additional cost", plan.cost == null ? t("Price not entered") : currency.format(plan.cost), "optimizer-plan-cost"],
  ];
  planMetrics.push(["Keeping current plans", plan.baselineCost == null ? t("Price not entered") : currency.format(plan.baselineCost), "optimizer-baseline-cost"]);
  if (plan.baselineCost != null && plan.cost != null) {
    const difference = Math.round((plan.baselineCost - plan.cost) * 100) / 100;
    const label = difference > 0 ? "Estimated savings" : difference < 0 ? "Extra vs. current plans" : "Cost difference";
    planMetrics.push([label, currency.format(Math.abs(difference)), "optimizer-cost-difference"]);
  }
  if (lastListeningMonth) {
    planMetrics.push(["Estimated wait for scheduled books", listeningDays(plan.waitingMinutes), "optimizer-plan-gap"]);
  }
  for (const [label, value, className] of planMetrics) {
    const metric = element("div", "", `optimizer-plan-metric ${className}`);
    metric.append(element("span", t(label)), element("strong", value));
    metrics.append(metric);
  }
  header.append(heading, metrics);
  result.append(header);

  const key = element("ul", "", "optimizer-plan-key");
  key.setAttribute("role", "list");
  key.setAttribute("aria-label", t("Subscription statuses"));
  for (const [state, label] of Object.entries(TIMELINE_STATES)) {
    const item = element("li", t(label), "optimizer-state");
    item.dataset.status = state;
    key.append(item);
  }
  result.append(key);

  const scroll = element("div", "", "optimizer-timeline-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-labelledby", heading.id);
  const timeline = element("table", "", "optimizer-timeline");
  const timeHeaders = timeline.createTHead().insertRow();
  const providerHeader = element("th", t("Provider"));
  providerHeader.scope = "col";
  timeHeaders.append(providerHeader);
  for (const month of plan.months) {
    const column = element("th");
    column.scope = "col";
    column.append(element("span", monthLabel(month.month)), element("span", t("{planned} of {budget} planned", {
      planned: duration(month.minutes), budget: duration(month.budgetMinutes),
    }), "optimizer-month-hours"));
    const unfilled = month.budgetMinutes - month.minutes;
    if (unfilled > 0) {
      const afterLastBook = lastListeningMonth && month.month >= lastListeningMonth;
      const label = afterLastBook ? "≈ {duration} free after the last book" : "≈ {duration} unfilled";
      const className = afterLastBook ? "optimizer-month-hours" : "optimizer-month-hours optimizer-month-gap";
      column.append(element("span", t(label, { duration: listeningDays(unfilled) }), className));
    }
    timeHeaders.append(column);
  }

  const lanes = timeline.createTBody();
  for (const provider of PROVIDERS) {
    const lane = lanes.insertRow();
    const title = element("th");
    title.scope = "row";
    const label = element("div", "", "optimizer-lane-label");
    const logo = element("img");
    logo.alt = "";
    logo.src = new URL(`../images/${provider}.svg`, import.meta.url).href;
    label.append(logo, NAMES[provider]);
    title.append(label);
    lane.append(title);
    for (const month of plan.months) {
      const { books, subscriptions, budgetMinutes } = month;
      const subscription = subscriptions.find(item => item.provider === provider);
      const paid = settings.paidThrough[provider] >= month.month;
      const state = subscription ? (subscription.prepaid ? "covered" : "needed") : (paid ? "unused" : "inactive");
      const slot = lane.insertCell();
      slot.dataset.status = state;
      const slotHeader = element("div", "", "optimizer-slot-header");
      slotHeader.append(element("strong", t(TIMELINE_STATES[state]), "optimizer-slot-status"));
      slot.append(slotHeader);
      if (!subscription) continue;
      const audibleStandard = provider === "audible" && subscription.tier === "standard";
      const tierName = SUBSCRIPTION_PRESETS[provider][subscription.tier]?.name ?? "Custom";
      slot.append(element("p", t(tierName), "optimizer-slot-credits"));

      if (!subscription.prepaid) {
        const price = subscription.price == null ? t("Price not entered") : currency.format(subscription.price);
        slotHeader.append(element("span", price, "optimizer-slot-price"));
      }
      const scheduled = element("ol", "", "optimizer-scheduled-books");
      scheduled.setAttribute("role", "list");
      let minutes = 0;
      books.forEach((book, index) => {
        if (book.provider !== provider) return;
        minutes += book.minutes;
        const item = element("li");
        const link = element("a", "", "optimizer-scheduled-book");
        link.href = bookUrl(book.id);
        const image = element("div", "", "optimizer-timeline-cover");
        image.append(cover(byId.get(book.id)));
        const text = element("span", "", "optimizer-scheduled-title");
        const details = [duration(book.minutes), book.credit ? t(audibleStandard ? "1 selection" : "1 credit") : ""].filter(Boolean);
        const meta = element("span", details.join(" · "), "optimizer-scheduled-meta");
        if (subscriptions.length > 1) {
          const order = element("span", String(index + 1), "optimizer-scheduled-order");
          order.setAttribute("aria-label", t("Listening order {number}", { number: index + 1 }));
          meta.prepend(order);
        }
        text.append(element("strong", book.title), meta);
        link.append(image, text);
        item.append(link);
        scheduled.append(item);
      });

      const bar = element("meter", "", "optimizer-listening-bar");
      bar.max = budgetMinutes;
      bar.value = minutes;
      bar.title = t("{planned} of {budget} planned", {
        planned: duration(minutes), budget: duration(budgetMinutes),
      });
      bar.setAttribute("aria-label", bar.title);
      slot.append(bar, scheduled);
      if (provider === "audible") {
        const label = audibleStandard ? "Audible selections used: {count} of {total}" : "Audible credits used: {count} of {total}";
        slot.append(element("p", t(label, {
          count: month.creditsUsed, total: subscription.credits ?? AUDIBLE_MONTHLY_CREDITS,
        }), "optimizer-slot-credits"));
      }
    }
  }
  scroll.append(timeline);
  const scrollHint = element("p", t("Scroll sideways to see every month."), "optimizer-timeline-hint");
  result.append(scrollHint, scroll);

  if (settings.ranked.length && plan.renewals.length) {
    result.append(element("h3", t("Subscription renewals")));
    const renewals = element("ul", "", "optimizer-renewals");
    renewals.setAttribute("role", "list");
    const finalMonth = plan.months.at(-1).month;
    for (const { provider, lastUsed, renewIn } of plan.renewals) {
      const item = element("li", "", "optimizer-renewal");
      let advice;
      if (renewIn) {
        item.dataset.status = "needed";
        advice = t("Renewal needed for {month}.", { month: monthLabel(renewIn) });
      } else if (!lastUsed || settings.paidThrough[provider] < finalMonth) {
        item.dataset.status = "unused";
        advice = lastUsed
          ? t("Last used in {month}. Consider canceling before it renews.", { month: monthLabel(lastUsed) })
          : t("Unused in this plan. Consider canceling before it renews.");
      } else {
        item.dataset.status = "covered";
        advice = t("Current payment covers every planned use.");
      }
      item.append(element("strong", NAMES[provider]), element("p", advice));
      renewals.append(item);
    }
    result.append(renewals);
  }
  if (plan.remaining.length) {
    result.append(element("h3", t("Unscheduled books")));
    const remaining = element("ul");
    for (const book of plan.remaining) {
      const reason = audiobookMinutes(book, null, settings.overrides[book.id])
        ? t("No suitable slot in this plan") : t("Runtime needed");
      remaining.append(element("li", book.title + " · " + reason));
    }
    result.append(remaining);
  }
  const note = settings.strategy === "seamless"
    ? "The plan schedules whole books. Seamless listening can add more than one paid subscription in a month."
    : "The plan schedules whole books.";
  result.append(element("p", t(note), "optimizer-plan-note"));
  return result;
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

  const optionalNumber = input => !input || input.value === "" ? null : Number(input.value);

  const today = new Date();
  const upcomingMonths = Array.from({ length: 13 }, (_, offset) => calendarMonth(today, offset));
  const monthLabel = monthFormatter(lang);

  function monthSelect(saved, defaultMonth = "") {
    const months = new Set(upcomingMonths);
    if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(saved)) months.add(saved);
    const select = element("select");
    if (!defaultMonth) select.add(new Option(t("Not prepaid"), ""));
    for (const month of [...months].sort()) select.add(new Option(monthLabel(month), month));
    select.value = months.has(saved) ? saved : defaultMonth;
    return select;
  }

  const schedule = element("section", "", "optimizer-panel");
  schedule.append(element("h2", t("Planning settings")));
  const start = monthSelect(preferences.start, upcomingMonths[1]);
  const basics = element("div", "", "optimizer-settings-grid");
  field(basics, t("First month"), start);
  const weekly = number(basics, t("Listening hours per week"), preferences.hoursPerWeek ?? 5, 168, 0.5);
  weekly.required = true;
  const strategy = element("select");
  strategy.add(new Option(t("Keep costs down"), "cost"));
  strategy.add(new Option(t("Seamless listening"), "seamless"));
  strategy.value = preferences.strategy === "seamless" ? "seamless" : "cost";
  field(basics, t("Planning priority"), strategy);
  const strategyHint = element("p", "", "optimizer-credit-note");
  strategyHint.id = "optimizer-strategy-hint";
  strategy.setAttribute("aria-describedby", strategyHint.id);
  function showStrategyHint() {
    strategyHint.textContent = t(strategy.value === "seamless"
      ? "Fill more of your listening time, even if it takes extra subscriptions."
      : "Use the smoother plan when it costs no more.");
  }
  strategy.addEventListener("change", showStrategyHint);
  showStrategyHint();
  basics.append(strategyHint);
  schedule.append(basics);

  const details = element("details", "", "optimizer-plans");
  details.append(element("summary", t("Current subscriptions")));
  details.append(element("p", t("Enter your current plans. The optimizer compares tiers after paid access ends. The cost comparison assumes you renew your current plans through the end of the schedule.")));
  const currency = new Intl.NumberFormat(lang, { style: "currency", currency: "EUR" });
  const planFields = {};
  const paidThroughFields = {};
  for (const provider of PROVIDERS) {
    const group = element("fieldset", "", "optimizer-settings-grid");
    group.dataset.provider = provider;
    group.append(element("legend", NAMES[provider]));
    const saved = preferences.plans?.[provider] ?? {};
    const customValues = saved.custom ?? saved;
    const tier = element("select");
    tier.add(new Option(t("No subscription"), "none"));
    for (const [id, preset] of Object.entries(SUBSCRIPTION_PRESETS[provider])) tier.add(new Option(t(preset.name), id));
    tier.add(new Option(t("Custom"), "custom"));
    const paidThrough = preferences.paidThrough?.[provider] ??
      (preferences.prepaidProvider === provider ? preferences.prepaidThrough : "");
    tier.value = Object.hasOwn(SUBSCRIPTION_PRESETS[provider], saved.tier) ? saved.tier
      : saved.tier === "none" ? "none"
      : (preferences.automaticTiers && saved.tier === "custom") || paidThrough ||
        customValues.price != null || customValues.hourLimit != null ? "custom" : "none";
    field(group, t("Current plan"), tier);
    paidThroughFields[provider] = field(group, t("Paid through"), monthSelect(paidThrough));
    const student = provider === "audible" ? null : element("input");
    if (student) {
      student.type = "checkbox";
      student.checked = Boolean(saved.student);
      field(group, t("Student discount (50%)"), student).parentElement.classList.add("optimizer-student-discount");
    }

    const custom = element("div", "", "optimizer-settings-grid optimizer-custom-plan");
    const price = number(custom, t("Monthly price (€)"), customValues.price, 999, 0.01);
    const limit = provider === "audible" ? null : number(custom, t("Monthly listening limit (hours)"), customValues.hourLimit, 744, 0.5);
    const credits = provider === "audible" ? number(custom, t("Monthly credits"), customValues.credits ?? AUDIBLE_MONTHLY_CREDITS, 99) : null;
    const summary = element("p", "", "optimizer-credit-note");
    const readPlan = () => resolveSubscriptionPlan(provider, { tier: tier.value, student: Boolean(student?.checked), custom: {
      price: optionalNumber(price), hourLimit: optionalNumber(limit), credits: optionalNumber(credits),
    } });
    function showPlan() {
      const plan = readPlan();
      const isCustom = plan.tier === "custom";
      const active = plan.tier !== "none";
      paidThroughFields[provider].disabled = !active;
      custom.hidden = !isCustom;
      for (const input of custom.querySelectorAll("input")) input.disabled = !isCustom;
      const lines = [];
      if (active && !isCustom) lines.push(t("{price} per month", { price: currency.format(plan.price) }));
      if (active && provider === "audible") {
        lines.push(plan.tier === "standard" ? t("1 title per month while subscribed. Unused selections expire.")
          : t("{count} credits per Audible month. Plus titles use no credits.", { count: plan.credits ?? AUDIBLE_MONTHLY_CREDITS }));
      } else if (active && !isCustom) {
        const period = provider === "storytel" ? "{hours} hours per 30 days" : "{hours} hours per month";
        lines.push(plan.hourLimit == null ? t("Unlimited listening") : t(period, { hours: plan.hourLimit }));
      }
      summary.textContent = lines.join(" · ");
      summary.hidden = !lines.length;
    }
    tier.addEventListener("change", showPlan);
    student?.addEventListener("change", showPlan);
    credits?.addEventListener("input", showPlan);
    group.append(custom, summary);
    showPlan();
    planFields[provider] = readPlan;
    details.append(group);
  }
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
  if (!books.length) selection.append(element("p", t("Your TBR is empty.")));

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

  form.onsubmit = event => {
    event.preventDefault();
    const settings = {
      start: start.value, hoursPerWeek: Number(weekly.value), strategy: strategy.value,
      paidThrough: Object.fromEntries(PROVIDERS.map(provider => [provider,
        paidThroughFields[provider].disabled ? "" : paidThroughFields[provider].value])),
      plans: Object.fromEntries(PROVIDERS.map(provider => [provider, planFields[provider]()])),
      ranked, overrides, automaticTiers: true,
    };
    savePreferences(settings);
    const plan = optimizeSubscriptions(ranked.map(id => byId.get(id)), settings);
    results.replaceChildren(renderPlan(plan, { settings, lang, t, bookUrl, byId, cover }));
  };
  if (preferences.start && form.checkValidity()) form.requestSubmit();
}
