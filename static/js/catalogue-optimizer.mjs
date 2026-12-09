export const PROVIDERS = ["audible", "bookbeat", "storytel"];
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

function planMonth(picks, options, provider, offset, alreadyPlanned, audibleBalance, previousProvider) {
  const date = monthAt(options.start, offset);
  const month = date.toISOString().slice(0, 7);
  const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  const personalMinutes = Math.floor(days * options.hoursPerWeek * 60 / 7);
  const limit = options.plans[provider]?.hourLimit;
  let remaining = limit == null ? personalMinutes : Math.min(personalMinutes, Math.floor(limit * 60));

  const audible = provider === "audible";
  const starting = offset === 0 ? options.startingCredits : previousProvider === "audible" ? audibleBalance : 0;
  let credits = audible ? starting + options.monthlyCredits : 0;
  const plus = audible ? Math.min(options.partnerPlus, options.partnerPicks) : 0;
  const reserve = audible ? Math.min(credits, options.partnerPicks - plus) : 0;
  credits -= reserve;

  const scheduled = new Set(alreadyPlanned);
  const books = [];
  let score = (plus + reserve) * (picks.length + 1) / 2;
  const available = picks.flatMap((book, index) => {
    const edition = book.availability.find(entry => entry.provider === provider && entry.url);
    const credit = audible && edition?.status === "credit";
    if (edition?.status !== "included" && !credit) return [];
    const minutes = audiobookMinutes(book, provider, options.overrides[book.id]);
    return minutes ? [{ book, credit, minutes, priority: picks.length - index }] : [];
  });
  while (remaining > 0) {
    const next = available.find(({ book, credit, minutes }) =>
      !scheduled.has(book.id) && (!credit || credits > 0) && minutes <= remaining &&
      (!book.series || !picks.some(other =>
        other.series?.id === book.series.id && other.series.sequence != null && book.series.sequence != null &&
        other.series.sequence < book.series.sequence && !scheduled.has(other.id))));
    if (!next) break;
    const { book, credit, minutes, priority } = next;
    remaining -= minutes;
    if (credit) credits--;
    score += priority;
    scheduled.add(book.id);
    books.push({ id: book.id, title: book.title, minutes, credit });
  }
  const prepaid = provider === options.prepaidProvider && month <= options.prepaidThrough;
  return { month, provider, books, minutes: books.reduce((total, book) => total + book.minutes, 0),
    score, scheduled, partnerPlus: plus, partnerCredits: reserve, credits, prepaid,
    cost: prepaid || !provider ? 0 : options.plans[provider].price };
}

function better(candidate, best) {
  if (!best) return true;
  if (candidate.score !== best.score) return candidate.score > best.score;
  if (candidate.early !== best.early) return candidate.early > best.early;
  if (candidate.cost != null && best.cost != null && candidate.cost !== best.cost) return candidate.cost < best.cost;
  return candidate.paidMonths < best.paidMonths;
}

export function optimizeSubscriptions(picks, options) {
  let best;
  function compare(months, scheduled, balance, previousProvider) {
    if (months.length === 3) {
      const candidate = {
        months,
        score: months.reduce((total, month) => total + month.score, 0),
        early: months.reduce((total, month, index) => total + (3 - index) * month.score, 0),
        paidMonths: months.filter(month => month.provider && !month.prepaid).length,
        cost: months.every(month => month.cost != null) ? months.reduce((total, month) => total + month.cost, 0) : null,
        remaining: picks.filter(book => !scheduled.has(book.id)),
      };
      if (better(candidate, best)) best = candidate;
      return;
    }
    const month = monthAt(options.start, months.length).toISOString().slice(0, 7);
    const prepaid = options.prepaidProvider && month <= options.prepaidThrough;
    const choices = prepaid ? [options.prepaidProvider] : options.keepAudible ? ["audible"] : [null, ...PROVIDERS];
    for (const provider of choices) {
      const result = planMonth(picks, options, provider, months.length, scheduled, balance, previousProvider);
      compare([...months, result], result.scheduled, result.credits, provider);
    }
  }
  compare([], new Set(), 0, null);
  return best;
}
