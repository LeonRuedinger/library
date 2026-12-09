export const PROVIDERS = ["audible", "bookbeat", "storytel"];
export const AUDIBLE_MONTHLY_CREDITS = 2;
const RUNTIME_ORDER = ["bookbeat", "audible", "storytel"];

export function audiobookMinutes(book, provider, override) {
  const sources = [...new Set([provider, ...RUNTIME_ORDER])];
  const known = sources.map(source => book.availability.find(entry =>
    entry.provider === source && entry.url)?.durationMinutes)
    .find(minutes => Number.isFinite(minutes) && minutes > 0);
  return override > 0 ? Math.ceil(override * 60) : known ? Math.ceil(known) : null;
}

function monthAt(start, offset) {
  const [year, month] = start.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, 1));
}

function monthBudget(options, offset) {
  const date = monthAt(options.start, offset);
  const month = date.toISOString().slice(0, 7);
  const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  return {
    month,
    minutes: Math.floor(days * options.hoursPerWeek * 60 / 7),
    prepaid: new Set(PROVIDERS.filter(provider => options.paidThrough?.[provider] >= month)),
  };
}

function eligibleEditions(book, overrides) {
  return Object.fromEntries(PROVIDERS.flatMap(provider => {
    const edition = book.availability.find(entry => entry.provider === provider && entry.url);
    const credit = provider === "audible" && edition?.status === "credit";
    if (edition?.status !== "included" && !credit) return [];
    const minutes = audiobookMinutes(book, provider, overrides[book.id]);
    return minutes ? [[provider, { provider, credit, minutes }]] : [];
  }));
}

function sumPrices(prices) {
  return prices.every(price => price != null)
    ? prices.reduce((cents, price) => cents + Math.round(price * 100), 0) / 100 : null;
}

function planMonth(picks, plans, order, budget, alreadyPlanned) {
  let remaining = budget.minutes;
  let credits = AUDIBLE_MONTHLY_CREDITS;
  const limits = Object.fromEntries(order.map(provider => [provider,
    plans[provider].hourLimit == null ? Infinity : Math.floor(plans[provider].hourLimit * 60),
  ]));
  const scheduled = new Set(alreadyPlanned);
  const books = [];
  let score = 0;
  while (remaining > 0) {
    let next;
    for (const pick of picks) {
      if (scheduled.has(pick.book.id) || pick.previous.some(id => !scheduled.has(id))) continue;
      const provider = order.find(provider => {
        const edition = pick.editions[provider];
        return edition && (!edition.credit || credits > 0) &&
          edition.minutes <= remaining && edition.minutes <= limits[provider];
      });
      if (provider) {
        next = { ...pick, ...pick.editions[provider] };
        break;
      }
    }
    if (!next) break;
    const { book, provider, credit, minutes, priority } = next;
    remaining -= minutes;
    limits[provider] -= minutes;
    if (credit) credits--;
    score += priority;
    scheduled.add(book.id);
    books.push({ id: book.id, title: book.title, provider, minutes, credit });
  }
  const subscriptions = [...new Set(books.map(book => book.provider))].map(provider => ({
    provider, prepaid: budget.prepaid.has(provider), price: plans[provider].price,
  }));
  return { month: budget.month, subscriptions, books, minutes: budget.minutes - remaining,
    budgetMinutes: budget.minutes, score, scheduled, creditsUsed: AUDIBLE_MONTHLY_CREDITS - credits };
}

function priceDifference(candidate, best, plans, includePrepaid) {
  let cents = 0;
  for (const provider of PROVIDERS) {
    const count = subscriptions => subscriptions.filter(subscription =>
      subscription.provider === provider && (includePrepaid || !subscription.prepaid)).length;
    const difference = count(candidate.subscriptions) - count(best.subscriptions);
    if (!difference) continue;
    const price = plans[provider].price;
    if (price == null) return null;
    cents += difference * Math.round(price * 100);
  }
  return cents;
}

function better(candidate, best, plans) {
  if (!best) return true;
  if (candidate.score !== best.score) return candidate.score > best.score;
  const cost = priceDifference(candidate, best, plans, false);
  if (cost) return cost < 0;
  const renewalRates = priceDifference(candidate, best, plans, true);
  if (renewalRates) return renewalRates < 0;
  if (candidate.early !== best.early) return candidate.early > best.early;
  return candidate.subscriptions.length < best.subscriptions.length;
}

function providerOrders(remaining, order = []) {
  return [order, ...remaining.flatMap(provider =>
    providerOrders(remaining.filter(item => item !== provider), [...order, provider]))];
}

export function optimizeSubscriptions(picks, options) {
  const ranked = picks.map((book, index) => ({
    book, priority: picks.length - index, editions: eligibleEditions(book, options.overrides),
    previous: book.series?.sequence == null ? [] : picks.filter(other =>
      other.series?.id === book.series.id && other.series.sequence != null && other.series.sequence < book.series.sequence)
      .map(other => other.id),
  }));
  const orders = providerOrders(PROVIDERS.filter(provider => ranked.some(pick => pick.editions[provider])));
  const budgets = [0, 1, 2].map(offset => monthBudget(options, offset));
  let best;
  function compare(months, scheduled) {
    if (months.length === budgets.length) {
      const candidate = {
        months, subscriptions: months.flatMap(month => month.subscriptions),
        score: months.reduce((total, month) => total + month.score, 0),
        early: months.reduce((total, month, index) => total + (budgets.length - index) * month.score, 0),
        scheduled,
      };
      if (better(candidate, best, options.plans)) best = candidate;
      return;
    }
    const budget = budgets[months.length];
    const unique = new Set();
    for (const order of orders) {
      if (order.filter(provider => !budget.prepaid.has(provider)).length > 1) continue;
      const result = planMonth(ranked, options.plans, order, budget, scheduled);
      const assignment = JSON.stringify(result.books.map(book => [book.id, book.provider]));
      if (unique.has(assignment)) continue;
      unique.add(assignment);
      compare([...months, result], result.scheduled);
    }
  }
  compare([], new Set());
  const renewals = PROVIDERS.filter(provider => options.paidThrough?.[provider]).map(provider => {
    const months = best.months.filter(month => month.subscriptions.some(subscription => subscription.provider === provider));
    const nextPaid = months.find(month => month.month > options.paidThrough[provider]);
    return { provider, lastUsed: months.at(-1)?.month, renewIn: nextPaid?.month };
  });
  return {
    months: best.months, renewals,
    cost: sumPrices(best.subscriptions.map(subscription => subscription.prepaid ? 0 : subscription.price)),
    remaining: picks.filter(book => !best.scheduled.has(book.id)),
  };
}
