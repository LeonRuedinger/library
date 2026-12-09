import { audiobookMinutes, optimizeSubscriptions, PROVIDERS } from "./catalogue-optimizer.mjs";

const NAMES = { audible: "Audible", bookbeat: "BookBeat", storytel: "Storytel" };

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function readPreferences() {
  try {
    return JSON.parse(localStorage.getItem("library-subscription-planner")) ?? {};
  } catch {
    return {};
  }
}

function nextCalendarMonth() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth() + 1, 1)).toISOString().slice(0, 7);
}

export function renderOptimizer(container, books, lang, t, bookUrl) {
  const preferences = readPreferences();
  const byId = new Map(books.map(book => [book.id, book]));
  const savedPicks = Array.isArray(preferences.ranked) ? preferences.ranked : [];
  const ranked = [...new Set(savedPicks.filter(id => byId.has(id)))];
  const overrides = Object.fromEntries(ranked.map(id => [id, preferences.overrides?.[id] ?? ""]));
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
  details.append(element("summary", t("Plans and shared Audible")));
  details.append(element("p", t("A blank plan limit uses your personal listening budget. Unknown prices are left out of cost comparisons. Edit the Audible credit amounts to match your account.")));
  const planFields = {};
  for (const provider of PROVIDERS) {
    const group = element("fieldset", "", "optimizer-settings-grid");
    group.append(element("legend", NAMES[provider]));
    const price = number(group, t("Monthly price (€)"), preferences.plans?.[provider]?.price, 999, 0.01);
    const hourLimit = provider === "audible" ? null
      : number(group, t("Monthly listening limit (hours)"), preferences.plans?.[provider]?.hourLimit, 744, 0.5);
    planFields[provider] = { price, hourLimit };
    details.append(group);
  }

  const shared = element("fieldset", "", "optimizer-settings-grid");
  shared.append(element("legend", t("Shared Audible allowance")));
  const credits = number(shared, t("New credits per month"), preferences.monthlyCredits ?? 2, 99);
  const starting = number(shared, t("Credits already available"), preferences.startingCredits ?? 0, 99);
  const partner = number(shared, t("Her picks per Audible month"), preferences.partnerPicks ?? 2, 99);
  const plus = number(shared, t("Her picks from Audible Plus"), preferences.partnerPlus ?? 0, 99);
  const keep = element("input");
  keep.type = "checkbox";
  keep.checked = Boolean(preferences.keepAudible);
  field(shared, t("Keep Audible every month"), keep).parentElement.classList.add("optimizer-shared");
  details.append(shared);

  const existing = element("fieldset", "", "optimizer-settings-grid");
  existing.append(element("legend", t("Already paid subscription")));
  const prepaid = element("select");
  for (const provider of ["", ...PROVIDERS]) {
    const option = element("option", NAMES[provider] ?? t("None"));
    option.value = provider;
    prepaid.append(option);
  }
  prepaid.value = preferences.prepaidProvider ?? "";
  field(existing, t("Provider"), prepaid);
  const through = monthInput(preferences.prepaidThrough ?? "");
  through.required = Boolean(prepaid.value);
  prepaid.onchange = () => { through.required = Boolean(prepaid.value); };
  field(existing, t("Paid through month"), through);
  details.append(existing);
  schedule.append(details);

  const selection = element("section", "", "optimizer-panel");
  selection.append(element("h2", t("Reading priorities")));
  const controls = element("div", "", "optimizer-picker");
  const chooser = element("select");
  chooser.setAttribute("aria-label", t("Choose a book from the SUB"));
  const add = element("button", t("Add to plan"));
  add.type = "button";
  controls.append(chooser, add);
  const list = element("ol", "", "optimizer-priorities");
  selection.append(controls, list);
  function showPicks() {
    const empty = element("option", t("Choose a book from the SUB"));
    empty.value = "";
    chooser.replaceChildren(empty);
    const candidates = books.filter(book => !ranked.includes(book.id));
    const compareTitle = new Intl.Collator(lang, { numeric: true, sensitivity: "base" });
    for (const book of candidates.sort((a, b) => compareTitle.compare(a.title, b.title))) {
      const option = element("option", [book.title, book.author].filter(Boolean).join(" · "));
      option.value = book.id;
      chooser.append(option);
    }
    chooser.disabled = !candidates.length;
    add.disabled = true;
    list.replaceChildren();
    for (const [index, id] of ranked.entries()) {
      const book = byId.get(id);
      const item = element("li");
      const heading = element("div", "", "optimizer-priority-heading");
      const link = element("a", book.title);
      link.href = bookUrl(id);
      heading.append(link);
      const actions = element("div", "", "optimizer-priority-actions");
      for (const [label, symbol, offset] of [["Move up", "↑", -1], ["Move down", "↓", 1], ["Remove", "×", 0]]) {
        const button = element("button", symbol);
        button.type = "button";
        button.setAttribute("aria-label", t(label) + " · " + book.title);
        button.disabled = offset !== 0 && (index + offset < 0 || index + offset >= ranked.length);
        button.onclick = () => {
          ranked.splice(index, 1);
          if (offset) ranked.splice(index + offset, 0, id);
          showPicks();
          const focusRow = list.children[Math.min(index + offset, list.children.length - 1)];
          (focusRow?.querySelector("button:not(:disabled)") ?? chooser).focus();
        };
        actions.append(button);
      }
      heading.append(actions);
      item.append(heading);
      const known = audiobookMinutes(book);
      const runtime = number(item, t("Runtime override (hours)"), overrides[id], 1000, "any");
      runtime.placeholder = known ? String(Number((known / 60).toFixed(2))) : t("Unknown");
      runtime.oninput = () => { overrides[id] = runtime.value; };
      list.append(item);
    }
  }

  chooser.onchange = () => { add.disabled = !chooser.value; };
  add.onclick = () => {
    if (!chooser.value) return;
    ranked.push(chooser.value);
    showPicks();
    chooser.focus();
  };
  showPicks();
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
      start: start.value, hoursPerWeek: Number(weekly.value), partnerPicks: Number(partner.value),
      partnerPlus: Number(plus.value), monthlyCredits: Number(credits.value), startingCredits: Number(starting.value),
      keepAudible: keep.checked, prepaidProvider: prepaid.value, prepaidThrough: through.value,
      plans: Object.fromEntries(Object.entries(planFields).map(([provider, fields]) => [
        provider, { price: optionalNumber(fields.price), hourLimit: optionalNumber(fields.hourLimit) },
      ])),
      ranked, overrides,
    };
    try {
      localStorage.setItem("library-subscription-planner", JSON.stringify(settings));
    } catch {
      // The planner works for this page when browser storage is disabled.
    }
    const plan = optimizeSubscriptions(ranked.map(id => byId.get(id)), settings);
    const months = element("div", "", "optimizer-months");
    const monthFormat = new Intl.DateTimeFormat(lang, { month: "long", year: "numeric", timeZone: "UTC" });
    for (const month of plan.months) {
      const node = element("section", "", "optimizer-panel");
      const date = new Date(month.month + "-01T00:00:00Z");
      node.append(element("h3", monthFormat.format(date)));
      node.append(element("strong", NAMES[month.provider] ?? t("No subscription")));
      if (month.provider) node.append(element("p", month.prepaid ? t("Already paid")
        : month.cost == null ? t("Price not entered") : price(month.cost)));
      if (settings.partnerPicks > 0) {
        node.append(element("p", t("Her Audible picks covered: {count} of {total}", {
          count: month.partnerPlus + month.partnerCredits, total: settings.partnerPicks,
        })));
      }
      if (month.provider === "audible") {
        node.append(element("p", t("{reserved} credits reserved for her · {remaining} credits left after this month", {
          reserved: month.partnerCredits, remaining: month.credits,
        })));
      }
      if (month.books.length) {
        node.append(element("p", duration(month.minutes)));
        const queue = element("ol");
        for (const book of month.books) {
          const item = element("li");
          const link = element("a", book.title);
          link.href = bookUrl(book.id);
          item.append(link, " · " + duration(book.minutes) + (book.credit ? " · " + t("1 credit") : ""));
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
    results.append(element("p", t("The plan uses whole books and one provider per calendar month. Audible credits carry forward only across consecutive Audible months.")));
  };
  if (preferences.start && form.checkValidity()) form.requestSubmit();
}
