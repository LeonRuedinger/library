import assert from "node:assert/strict";
import { test } from "node:test";
import { optimizeSubscriptions, resolveSubscriptionPlan } from "../../static/js/catalogue-optimizer.mjs";

const settings = {
  start: "2027-01", hoursPerWeek: 5, overrides: {},
  plans: { audible: { price: 12 }, bookbeat: { price: 10, hourLimit: 8 }, storytel: { price: 17 } },
};
function book(id, provider, status = "included", durationMinutes = 300, series) {
  return { id, title: id, series, availability: [{ provider, status, durationMinutes, url: "https://example.test/" + id }] };
}

const titlesByMonth = plan => plan.months.map(month => month.books.map(book => book.id));
const providersByMonth = plan => plan.months.map(month => month.subscriptions.map(subscription => subscription.provider));

const currentPlans = (selections = {}) => Object.fromEntries(Object.keys(settings.plans).map(provider => [provider,
  resolveSubscriptionPlan(provider, { tier: "none", custom: {}, ...selections[provider] }),
]));

test("automatically chooses a tier with enough listening hours and compares against renewals", () => {
  const picks = [book("one", "bookbeat", "included", 700), book("two", "bookbeat", "included", 620)];
  const plan = optimizeSubscriptions(picks, {
    ...settings, hoursPerWeek: 7, automaticTiers: true,
    plans: currentPlans({ bookbeat: { tier: "premium" } }),
  });
  assert.equal(plan.months[0].subscriptions[0].tier, "standard");
  assert.equal(plan.cost, 14.99);
  assert.equal(plan.baselineCost, 59.97);
  assert.deepEqual(titlesByMonth(plan), [["one", "two"], [], []]);
});

test("retains the prepaid tier and recommends a cheaper student tier after expiry", () => {
  const picks = [book("one", "storytel", "included", 1250), book("two", "storytel", "included", 1000)];
  const plan = optimizeSubscriptions(picks, {
    ...settings, automaticTiers: true, plans: currentPlans({ storytel: { tier: "unlimited", student: true } }),
    paidThrough: { storytel: "2027-01" },
  });
  assert.deepEqual(plan.months.map(month => month.subscriptions.map(({ tier }) => tier)), [["unlimited"], ["basic"], []]);
  assert.equal(plan.cost, 4.45);
  assert.equal(plan.baselineCost, 18.90);
});

test("compares a new Audible plan against zero cost when there is no current subscription", () => {
  const plan = optimizeSubscriptions([book("one", "audible", "credit")], {
    ...settings, automaticTiers: true, plans: currentPlans(),
  });
  assert.equal(plan.months[0].subscriptions[0].tier, "standard");
  assert.equal(plan.cost, 6.99);
  assert.equal(plan.baselineCost, 0);
});

test("plan presets use the supplied prices, limits, and student discounts", () => {
  const custom = { price: 4.99, hourLimit: 37, credits: 3 };
  const resolve = (provider, tier, student = true) => resolveSubscriptionPlan(provider, { tier, student, custom });
  for (const [provider, tier, price, discounted, hours] of [
    ["storytel", "basic", 8.90, 4.45, 20], ["storytel", "unlimited", 18.90, 9.45, null],
    ["bookbeat", "basic", 9.99, 5, 20], ["bookbeat", "standard", 14.99, 7.50, 40], ["bookbeat", "premium", 19.99, 10, 100],
  ]) {
    assert.equal(resolve(provider, tier, false).price, price);
    const plan = resolve(provider, tier);
    assert.deepEqual([plan.price, plan.hourLimit], [discounted, hours]);
  }
  assert.equal(resolve("audible", "standard").price, 6.99);
  assert.equal(resolve("audible", "premium").price, 9.95);
  assert.equal(resolve("audible", "twoCredits").price, 16.95);
  assert.deepEqual(resolve("bookbeat", "custom"), { tier: "custom", student: true, custom, ...custom });
});

test("Audible Standard uses one selection for catalogue titles and Premium Plus includes Plus titles", () => {
  const picks = [book("credit-one", "audible", "credit"), book("plus", "audible"), book("credit-two", "audible", "credit")];
  const planFor = tier => optimizeSubscriptions(picks, { ...settings, plans: {
    ...settings.plans, audible: resolveSubscriptionPlan("audible", { tier, custom: {} }),
  } });
  const standard = planFor("standard");
  assert.deepEqual(titlesByMonth(standard), [["credit-one"], ["plus"], ["credit-two"]]);
  assert.deepEqual(standard.months.map(month => month.creditsUsed), [1, 1, 1]);
  const premium = planFor("premium");
  assert.deepEqual(titlesByMonth(premium), [["credit-one", "plus"], ["credit-two"], []]);
  const twoCredits = planFor("twoCredits");
  assert.deepEqual(titlesByMonth(twoCredits), [["credit-one", "plus", "credit-two"], [], []]);
  assert.equal(twoCredits.cost, 16.95);
});

test("limits the monthly scheduled hours to the selected BookBeat preset", () => {
  const picks = [book("first", "bookbeat", "included", 900), book("second", "bookbeat", "included", 600)];
  const planFor = tier => optimizeSubscriptions(picks, { ...settings, hoursPerWeek: 10, plans: {
    ...settings.plans, bookbeat: resolveSubscriptionPlan("bookbeat", { tier, custom: {} }),
  } });
  assert.deepEqual(titlesByMonth(planFor("basic")), [["first"], ["second"], []]);
  assert.deepEqual(titlesByMonth(planFor("standard")), [["first", "second"], [], []]);
});

test("uses both monthly Audible credits on ranked volumes and keeps Plus eligible", () => {
  const picks = [
    ...[1, 2, 3].map(sequence => book(`volume-${sequence}`, "audible", "credit", 300, { id: "series", sequence })),
    book("plus", "audible"), book("storytel pick", "storytel"),
  ];
  const plan = optimizeSubscriptions(picks, { ...settings, partnerPicks: 2, partnerPlus: 0, startingCredits: 99 });
  assert.deepEqual(providersByMonth(plan), [["audible", "storytel"], ["audible"], []]);
  assert.deepEqual(titlesByMonth(plan), [["volume-1", "volume-2", "plus", "storytel pick"], ["volume-3"], []]);
  assert.deepEqual(plan.months.map(month => month.creditsUsed), [2, 1, 0]);
  assert.equal(plan.cost, 41);
  assert.deepEqual(plan, optimizeSubscriptions(picks, { ...settings, strategy: "seamless" }));
});

test("chooses a mix by ranking, month capacity, and prepaid plans while keeping series order", () => {
  const picks = [
    book("volume-two", "storytel", "included", 300, { id: "series", sequence: 2 }),
    book("volume-one", "bookbeat", "included", 300, { id: "series", sequence: 1 }),
    book("another-volume", "bookbeat", "included", 300),
    book("purchase", "storytel", "purchase"),
  ];
  const plan = optimizeSubscriptions(picks, {
    ...settings, paidThrough: { bookbeat: "2027-01" },
  });
  assert.deepEqual(providersByMonth(plan), [["bookbeat", "storytel"], ["bookbeat"], []]);
  assert.deepEqual(titlesByMonth(plan), [["volume-one", "volume-two"], ["another-volume"], []]);
  assert.equal(plan.cost, 27);
  assert.deepEqual(plan.remaining.map(book => book.id), ["purchase"]);
  assert.deepEqual(plan.renewals, [{ provider: "bookbeat", lastUsed: "2027-02", renewIn: "2027-02" }]);
});

test("uses a runtime override when a linked edition has no runtime and respects calendar-month hours", () => {
  const picks = [book("unknown", "storytel", "included", null), book("too long", "storytel", "included", 600)];
  const plan = optimizeSubscriptions(picks, {
    ...settings, start: "2027-02", hoursPerWeek: 2, overrides: { unknown: 8 },
  });
  assert.equal(plan.months[0].minutes, 480);
  assert.equal(plan.months[0].books[0].id, "unknown");
  assert.deepEqual(plan.remaining.map(book => book.id), ["too long"]);
});

test("recommends no subscription for months without scheduled books or prepaid plans", () => {
  const picks = [
    book("storytel priority", "storytel"), book("storytel second", "storytel"),
    book("storytel third", "storytel"),
  ];
  const plan = optimizeSubscriptions(picks, { ...settings, keepAudible: true });
  assert.deepEqual(providersByMonth(plan), [["storytel"], [], []]);
  assert.equal(plan.months[0].books.length, 3);
});

test("uses overlapping prepaid providers for distinct books within the shared listening budget", () => {
  const first = book("first", "bookbeat", "included", 280);
  first.availability.push(...book("first", "storytel", "included", 280).availability);
  const picks = [first, book("second", "bookbeat", "included", 480), book("third", "storytel", "included", 720)];
  const plan = optimizeSubscriptions(picks, {
    ...settings, hoursPerWeek: 3, paidThrough: { bookbeat: "2027-01", storytel: "2027-02" },
  });
  assert.deepEqual(providersByMonth(plan).map(providers => providers.sort()), [["bookbeat", "storytel"], ["storytel"], []]);
  assert.deepEqual(titlesByMonth(plan), [["first", "second"], ["third"], []]);
  assert.equal(plan.cost, 0);
  assert.deepEqual(plan.renewals, [
    { provider: "bookbeat", lastUsed: "2027-01", renewIn: undefined },
    { provider: "storytel", lastUsed: "2027-02", renewIn: undefined },
  ]);
});

test("prefers the cheaper subscription for equivalent coverage and marks the expensive one unused", () => {
  const pick = book("overlap", "audible", "credit");
  pick.availability.push(...book("overlap", "bookbeat").availability);
  for (const through of ["2026-12", "2027-02"]) {
    const plan = optimizeSubscriptions([pick], {
      ...settings, paidThrough: { audible: through, bookbeat: through },
    });
    assert.deepEqual(providersByMonth(plan), [["bookbeat"], [], []]);
    assert.equal(plan.cost, through === "2026-12" ? 10 : 0);
    assert.deepEqual(plan.renewals, [
      { provider: "audible", lastUsed: undefined, renewIn: undefined },
      { provider: "bookbeat", lastUsed: "2027-01", renewIn: through === "2026-12" ? "2027-01" : undefined },
    ]);
  }
});

test("compares known alternatives when both plans use another provider with an unknown price", () => {
  const overlap = book("overlap", "bookbeat");
  overlap.availability.push(...book("overlap", "storytel").availability);
  const plan = optimizeSubscriptions([book("Audible exclusive", "audible", "credit"), overlap], {
    ...settings,
    plans: { ...settings.plans, audible: { price: null }, storytel: { price: 5 } },
    paidThrough: { audible: "2027-01", bookbeat: "2027-01", storytel: "2027-01" },
  });
  assert.deepEqual(providersByMonth(plan), [["audible", "storytel"], [], []]);
  assert.equal(plan.cost, 0);
});

test("can renew Storytel to shorten the waits between prepaid Audible months", () => {
  const picks = [760, 1246, 558, 1032, 1374, 1128].map((minutes, index) => {
    const pick = book(`volume-${index}`, "audible", "credit", minutes);
    if (index === 2 || index === 3) pick.availability.push(...book(pick.id, "storytel", "included", minutes).availability);
    return pick;
  });
  const options = { ...settings, hoursPerWeek: 10, paidThrough: { audible: "2027-03", storytel: "2027-01" } };
  const economical = optimizeSubscriptions(picks, options);
  assert.deepEqual(optimizeSubscriptions(picks, { ...options, strategy: "cost" }), economical);
  assert.deepEqual(providersByMonth(economical), [["audible"], ["audible"], ["audible"]]);
  assert.equal(economical.cost, 0);
  assert.equal(economical.waitingMinutes, 1461);

  const seamless = optimizeSubscriptions(picks, { ...options, strategy: "seamless" });
  assert.equal(seamless.cost, 17);
  assert.equal(seamless.waitingMinutes, 87);
  assert.ok(seamless.months[1].subscriptions.some(subscription => subscription.provider === "storytel" && !subscription.prepaid));
  assert.ok(seamless.months.every(month => month.creditsUsed <= 2 && month.minutes <= month.budgetMinutes));
  assert.deepEqual(seamless.remaining, []);

  const bothPrepaid = { ...options, paidThrough: { audible: "2027-03", storytel: "2027-03" } };
  const freeSeamless = optimizeSubscriptions(picks, { ...bothPrepaid, strategy: "seamless" });
  assert.equal(freeSeamless.cost, 0);
  assert.equal(freeSeamless.waitingMinutes, 87);
  assert.deepEqual(optimizeSubscriptions(picks, { ...bothPrepaid, strategy: "cost" }), freeSeamless);

  const unknownPrice = { ...options, plans: { ...settings.plans, storytel: { price: null } } };
  assert.equal(optimizeSubscriptions(picks, { ...unknownPrice, strategy: "seamless" }).cost, null);
  assert.equal(optimizeSubscriptions(picks, { ...unknownPrice, strategy: "cost" }).cost, 0);
});

test("seamless can combine new subscriptions without treating time after the last book as waiting", () => {
  const picks = [
    ...Array.from({ length: 4 }, (_, index) => book(`credit-${index}`, "audible", "credit", 400)),
    ...Array.from({ length: 2 }, (_, index) => book(`included-${index}`, "storytel", "included", 300)),
  ];
  const plan = optimizeSubscriptions(picks, { ...settings, strategy: "seamless" });
  assert.deepEqual(providersByMonth(plan), [["audible", "storytel"], ["audible", "storytel"], []]);
  assert.equal(plan.cost, 58);
  assert.equal(plan.waitingMinutes, 228);
  assert.deepEqual(plan.remaining, []);
});

test("seamless uses a prepaid edition when the paid edition only adds runtime", () => {
  const pick = book("same-title", "audible", "credit", 478);
  pick.availability.push(...book(pick.id, "bookbeat", "included", 480).availability);
  const plan = optimizeSubscriptions([pick], {
    ...settings, strategy: "seamless", paidThrough: { audible: "2027-01" },
  });
  assert.deepEqual(providersByMonth(plan), [["audible"], [], []]);
  assert.equal(plan.cost, 0);
  assert.equal(plan.months[0].minutes, 478);
});

test("seamless finds an earlier pack for the third pick without adding BookBeat", () => {
  const picks = [
    book("Die Betrogene", "audible", "credit", 1246),
    book("Butter", "storytel", "included", 1032),
    book("Der Regenzaubermarkt", "bookbeat", "included", 480),
    book("Elbschatten", "storytel", "included", 760),
    book("Peppermint", "storytel", "included", 660),
    book("Cinnamon", "storytel", "included", 558),
    book("Christmas", "storytel", "included", 486),
  ];
  picks[2].availability.push(...book(picks[2].id, "audible", "credit", 478).availability);
  const plan = optimizeSubscriptions(picks, {
    ...settings, start: "2026-12", hoursPerWeek: 10, strategy: "seamless",
    paidThrough: { audible: "2027-02", storytel: "2026-12" },
    plans: { audible: { price: 16.95, credits: 2 }, bookbeat: { price: 14.99, hourLimit: 40 }, storytel: { price: 18.90 } },
  });
  assert.equal(plan.cost, 18.90);
  assert.equal(plan.waitingMinutes, 93);
  assert.deepEqual(plan.months[1].books.slice(0, 2).map(({ id, provider }) => [id, provider]), [
    ["Butter", "storytel"], ["Der Regenzaubermarkt", "audible"],
  ]);
  assert.deepEqual(plan.months[2].books, []);
  assert.deepEqual(plan.remaining, []);
});

test("seamless keeps series order when trying different runtimes", () => {
  const picks = [
    book("second", "bookbeat", "included", 180, { id: "series", sequence: 2 }),
    book("first", "bookbeat", "included", 240, { id: "series", sequence: 1 }),
    book("shorter", "storytel", "included", 90),
  ];
  const plan = optimizeSubscriptions(picks, { ...settings, strategy: "seamless" });
  const queue = titlesByMonth(plan).flat();
  assert.ok(queue.indexOf("first") < queue.indexOf("second"));
  assert.equal(new Set(queue).size, picks.length);
  assert.equal(plan.waitingMinutes, 0);
});
