export const PROVIDERS = ["audible", "bookbeat", "storytel"];
export const AUDIBLE_MONTHLY_CREDITS = 2;
export const SUBSCRIPTION_PRESETS = {
  audible: {
    standard: { name: "Standard", cents: 699, credits: 1 },
    premium: { name: "Premium Plus", cents: 995, credits: 1 },
    twoCredits: { name: "2-credit plan", cents: 1695, credits: 2 },
  },
  bookbeat: {
    basic: { name: "BookBeat Basic", cents: 999, hourLimit: 20 },
    standard: { name: "Standard", cents: 1499, hourLimit: 40 },
    premium: { name: "Premium", cents: 1999, hourLimit: 100 },
  },
  storytel: {
    basic: { name: "Basic", cents: 890, hourLimit: 20 },
    unlimited: { name: "Unlimited", cents: 1890 },
  },
};
const RUNTIME_ORDER = ["bookbeat", "audible", "storytel"];

export function resolveSubscriptionPlan(provider, { tier, student = false, custom }) {
  if (tier === "none") return { tier, student, custom };
  const choices = SUBSCRIPTION_PRESETS[provider];
  if (!Object.hasOwn(choices, tier)) {
    return { tier: "custom", student, custom, price: custom.price, hourLimit: custom.hourLimit, credits: custom.credits };
  }
  const { cents, hourLimit, credits } = choices[tier];
  return { tier, student, custom, price: Math.round(student && provider !== "audible" ? cents / 2 : cents) / 100,
    hourLimit: hourLimit ?? null, credits };
}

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

function planMonth(picks, plans, order, budget, alreadyPlanned, defer) {
  let remaining = budget.minutes;
  const allowance = plans.audible?.credits ?? AUDIBLE_MONTHLY_CREDITS;
  let credits = allowance;
  const usesCredit = edition => edition.credit || (edition.provider === "audible" && plans.audible?.tier === "standard");
  const limits = Object.fromEntries(order.map(provider => [provider,
    plans[provider].hourLimit == null ? Infinity : Math.floor(plans[provider].hourLimit * 60),
  ]));
  const scheduled = new Set(alreadyPlanned);
  const books = [];
  let score = 0;
  let coverageMinutes = 0;
  while (remaining > 0) {
    let next;
    for (const pick of picks) {
      if (pick.book.id === defer || scheduled.has(pick.book.id) || pick.previous.some(id => !scheduled.has(id))) continue;
      const provider = order.find(provider => {
        const edition = pick.editions[provider];
        return edition && (!usesCredit(edition) || credits > 0) &&
          edition.minutes <= remaining && edition.minutes <= limits[provider];
      });
      if (provider) {
        const edition = pick.editions[provider];
        next = { ...pick, ...edition, credit: usesCredit(edition) };
        break;
      }
    }
    if (!next) break;
    const { book, provider, credit, minutes, priority, referenceMinutes } = next;
    remaining -= minutes;
    limits[provider] -= minutes;
    if (credit) credits--;
    score += priority;
    coverageMinutes += referenceMinutes;
    scheduled.add(book.id);
    books.push({ id: book.id, title: book.title, provider, minutes, credit });
  }
  const subscriptions = [...new Set(books.map(book => book.provider))].map(provider => ({
    provider, prepaid: budget.prepaid.has(provider), price: plans[provider].price,
    tier: plans[provider].tier, credits: plans[provider].credits,
  }));
  return { month: budget.month, subscriptions, books, minutes: budget.minutes - remaining, coverageMinutes,
    budgetMinutes: budget.minutes, score, scheduled, creditsUsed: allowance - credits };
}

function priceDifference(candidate, best, includePrepaid) {
  let cents = 0;
  const unknown = new Map();
  for (const [plan, direction] of [[candidate, 1], [best, -1]]) {
    for (const { provider, tier, prepaid, price } of plan.subscriptions) {
      if (prepaid && !includePrepaid) continue;
      if (price != null) cents += direction * Math.round(price * 100);
      else {
        const key = `${provider}:${tier}`;
        unknown.set(key, (unknown.get(key) ?? 0) + direction);
      }
    }
  }
  return [...unknown.values()].some(Boolean) ? null : cents;
}

function listeningCoverage(months, runtime = "minutes") {
  let minutes = 0;
  let waiting = 0;
  let longestWait = 0;
  let uncovered = 0;
  for (const month of months) {
    const listened = month[runtime];
    if (listened > 0) {
      minutes += listened;
      waiting += uncovered;
      longestWait = Math.max(longestWait, uncovered);
      uncovered = 0;
    }
    uncovered += month.budgetMinutes - listened;
  }
  return { minutes, longestWait, waiting };
}

function priorityByMonth(candidate, best, ranked) {
  const monthOf = (plan, id) => {
    const index = plan.months.findIndex(month => month.books.some(book => book.id === id));
    return index < 0 ? plan.months.length : index;
  };
  for (const { book: { id } } of ranked) {
    const difference = monthOf(candidate, id) - monthOf(best, id);
    if (difference) return difference;
  }
  return 0;
}

function better(candidate, best, ranked, minutesPerDay) {
  if (!best) return true;
  if (candidate.coverage) {
    const coverage = candidate.coverage;
    const previous = best.coverage;
    if (coverage.minutes !== previous.minutes) return coverage.minutes > previous.minutes;
    // Estimated waits at the same whole-day precision are equivalent for choosing a plan.
    for (const detail of ["longestWait", "waiting"]) {
      const difference = Math.round(coverage[detail] / minutesPerDay) - Math.round(previous[detail] / minutesPerDay);
      if (difference) return difference < 0;
    }
  }
  if (candidate.score !== best.score) return candidate.score > best.score;
  const cost = priceDifference(candidate, best, false);
  if (cost) return cost < 0;
  if (candidate.coverage) {
    const priority = priorityByMonth(candidate, best, ranked);
    if (priority) return priority < 0;
  }
  const renewalRates = priceDifference(candidate, best, true);
  if (renewalRates) return renewalRates < 0;
  if (candidate.early !== best.early) return candidate.early > best.early;
  return candidate.subscriptions.length < best.subscriptions.length;
}

function listeningQueue(books, ranked) {
  const remaining = new Map(books.map(book => [book.id, book]));
  return books.map(() => {
    const { book: { id } } = ranked.find(pick => remaining.has(pick.book.id) &&
      pick.previous.every(id => !remaining.has(id)));
    const next = remaining.get(id);
    remaining.delete(id);
    return next;
  });
}

function providerOrders(remaining, order = []) {
  return [order, ...remaining.flatMap(provider =>
    providerOrders(remaining.filter(item => item !== provider), [...order, provider]))];
}

function listeningOrders(ranked, order, seamless) {
  if (!seamless || !order.length) return [ranked];
  // Try both ends of the runtime range as well as the user's order. Small books
  // can fill gaps that a higher-priority volume or a longer edition would leave.
  const runtimes = ranked.flatMap(pick => {
    const provider = order.find(provider => pick.editions[provider]);
    return provider ? [{ pick, minutes: pick.editions[provider].minutes }] : [];
  });
  const byLength = (a, b) => a.minutes - b.minutes;
  const shortestFirst = runtimes.sort(byLength).map(({ pick }) => pick);
  const longestFirst = runtimes.sort((a, b) => byLength(b, a)).map(({ pick }) => pick);
  return [ranked, shortestFirst, longestFirst];
}

function monthlyPlans(order, budget, { plans, automaticTiers }) {
  if (!automaticTiers) return [plans];
  return order.reduce((combinations, provider) => {
    const current = plans[provider];
    const tiers = budget.prepaid.has(provider) ? [current] : [
      ...Object.keys(SUBSCRIPTION_PRESETS[provider]).map(tier =>
        resolveSubscriptionPlan(provider, { tier, student: current.student, custom: current.custom })),
      ...(current.tier === "custom" ? [current] : []),
    ];
    const distinct = new Map();
    for (const tier of tiers) {
      const limit = Math.min(budget.minutes, tier.hourLimit == null ? Infinity : tier.hourLimit * 60);
      const key = JSON.stringify([limit, tier.credits, provider === "audible" && tier.tier === "standard"]);
      if (!distinct.has(key) || (tier.price != null && tier.price < (distinct.get(key).price ?? Infinity))) distinct.set(key, tier);
    }
    return combinations.flatMap(combination => [...distinct.values()].map(tier => ({ ...combination, [provider]: tier })));
  }, [{}]);
}

function buildPlan(picks, options, seamless) {
  const ranked = picks.map((book, index) => ({
    book, priority: picks.length - index, editions: eligibleEditions(book, options.overrides),
    previous: book.series?.sequence == null ? [] : picks.filter(other =>
      other.series?.id === book.series.id && other.series.sequence != null && other.series.sequence < book.series.sequence)
      .map(other => other.id),
  }));
  // Every edition of a title contributes the same coverage, while its actual runtime still has to fit.
  for (const pick of ranked) pick.referenceMinutes = Math.min(...Object.values(pick.editions).map(edition => edition.minutes));
  const orders = providerOrders(PROVIDERS.filter(provider => ranked.some(pick => pick.editions[provider])))
    .map(order => ({ order, rankings: listeningOrders(ranked, order, seamless) }));
  const budgets = [0, 1, 2].map(offset => monthBudget(options, offset));
  const configurations = budgets.map(budget => orders.flatMap(({ order, rankings }) => {
    if (!seamless && order.filter(provider => !budget.prepaid.has(provider)).length > 1) return [];
    return monthlyPlans(order, budget, options).map(plans => ({ order, rankings, plans }));
  }));
  const cachedChoices = budgets.map(() => new Map());
  const minutesPerDay = Math.max(1, options.hoursPerWeek * 60 / 7);
  let best;
  function compare(months, scheduled, minutes) {
    if (seamless && best) {
      const availableMinutes = budgets.slice(months.length).reduce((sum, budget) => sum + budget.minutes, minutes);
      if (availableMinutes < best.coverage.minutes) return;
    }
    if (months.length === budgets.length) {
      const candidate = {
        months, subscriptions: months.flatMap(month => month.subscriptions),
        score: months.reduce((total, month) => total + month.score, 0),
        early: months.reduce((total, month, index) => total + (budgets.length - index) * month.score, 0),
        scheduled, coverage: seamless ? listeningCoverage(months, "coverageMinutes") : null,
      };
      if (better(candidate, best, ranked, minutesPerDay)) best = candidate;
      return;
    }
    const budget = budgets[months.length];
    const cache = cachedChoices[months.length];
    const scheduledKey = JSON.stringify([...scheduled].sort());
    let choices = cache.get(scheduledKey);
    if (!choices) {
      const unique = new Map();
      for (const { order, rankings, plans } of configurations[months.length]) {
        for (const ranking of rankings) {
          const result = planMonth(ranking, plans, order, budget, scheduled);
          const alternatives = [result];
          if (seamless && months.length < budgets.length - 1) {
            // Deferring an early choice can make room for a different combination of whole books.
            for (const { id } of result.books.slice(0, 2)) {
              alternatives.push(planMonth(ranking, plans, order, budget, scheduled, id));
            }
          }
          for (const alternative of alternatives) {
            // Future months depend on which books are finished. For interchangeable monthly
            // assignments, keep the cheapest one unless its price cannot be compared.
            const assignments = options.automaticTiers
              ? [alternative.books.map(book => book.id).sort(), alternative.subscriptions
                .filter(subscription => !subscription.prepaid && subscription.price == null)
                .map(subscription => subscription.provider).sort()]
              : alternative.books.map(book => [book.id, book.provider]);
            const key = JSON.stringify(seamless && !options.automaticTiers ? assignments.sort() : assignments);
            const previous = unique.get(key);
            const cost = previous && priceDifference(alternative, previous, false);
            if (!previous || cost < 0 || (cost === 0 && priceDifference(alternative, previous, true) < 0)) {
              unique.set(key, alternative);
            }
          }
        }
      }
      choices = [...unique.values()];
      if (seamless) choices.sort((a, b) => b.coverageMinutes - a.coverageMinutes);
      if (cache.size < 256) cache.set(scheduledKey, choices);
    }
    for (const result of choices) compare([...months, result], result.scheduled, minutes + result.coverageMinutes);
  }
  compare([], new Set(), 0);
  const renewals = PROVIDERS.filter(provider => options.paidThrough?.[provider] ||
    (options.automaticTiers && options.plans[provider].tier !== "none")).map(provider => {
    const months = best.months.filter(month => month.subscriptions.some(subscription => subscription.provider === provider));
    const nextPaid = months.find(month => month.month > (options.paidThrough?.[provider] ?? ""));
    return { provider, lastUsed: months.at(-1)?.month, renewIn: nextPaid?.month };
  });
  return {
    months: seamless ? best.months.map(month => ({ ...month, books: listeningQueue(month.books, ranked) })) : best.months,
    renewals,
    cost: sumPrices(best.subscriptions.map(subscription => subscription.prepaid ? 0 : subscription.price)),
    ...(options.automaticTiers ? { baselineCost: sumPrices(budgets.flatMap(budget => PROVIDERS
      .filter(provider => options.plans[provider].tier !== "none" && !budget.prepaid.has(provider))
      .map(provider => options.plans[provider].price))) } : {}),
    waitingMinutes: listeningCoverage(best.months).waiting,
    remaining: picks.filter(book => !best.scheduled.has(book.id)),
  };
}

export function optimizeSubscriptions(picks, options) {
  const seamless = buildPlan(picks, options, true);
  if (options.strategy === "seamless" || seamless.cost === 0) return seamless;

  const economical = buildPlan(picks, options, false);
  return seamless.cost != null && economical.cost != null && seamless.cost <= economical.cost
    ? seamless : economical;
}
