import assert from "node:assert/strict";
import { test } from "node:test";
import { optimizeSubscriptions } from "../../static/js/catalogue-optimizer.mjs";

const settings = {
  start: "2027-01", hoursPerWeek: 5, overrides: {},
  plans: { audible: { price: 12 }, bookbeat: { price: 10, hourLimit: 8 }, storytel: { price: 17 } },
};
function book(id, provider, status = "included", durationMinutes = 300, series) {
  return { id, title: id, series, availability: [{ provider, status, durationMinutes, url: "https://example.test/" + id }] };
}

test("uses both monthly Audible credits on ranked volumes and keeps Plus eligible", () => {
  const picks = [
    ...[1, 2, 3].map(sequence => book(`volume-${sequence}`, "audible", "credit", 300, { id: "series", sequence })),
    book("plus", "audible"), book("storytel pick", "storytel"),
  ];
  const plan = optimizeSubscriptions(picks, { ...settings, partnerPicks: 2, partnerPlus: 0, startingCredits: 99 });
  assert.deepEqual(plan.months.map(month => [month.provider, month.books.map(book => book.id)]), [
    ["audible", ["volume-1", "volume-2", "plus"]], ["audible", ["volume-3"]], ["storytel", ["storytel pick"]],
  ]);
  assert.deepEqual(plan.months.map(month => month.creditsUsed), [2, 1, 0]);
});

test("chooses a mix by ranking, month capacity, and prepaid plans while keeping series order", () => {
  const picks = [
    book("volume-two", "storytel", "included", 300, { id: "series", sequence: 2 }),
    book("volume-one", "bookbeat", "included", 300, { id: "series", sequence: 1 }),
    book("another-volume", "bookbeat", "included", 300),
    book("purchase", "storytel", "purchase"),
  ];
  const plan = optimizeSubscriptions(picks, {
    ...settings, prepaidProvider: "bookbeat", prepaidThrough: "2027-01",
  });
  assert.deepEqual(plan.months.map(month => [month.provider, month.books.map(book => book.id)]), [
    ["bookbeat", ["volume-one"]], ["storytel", ["volume-two"]], ["bookbeat", ["another-volume"]],
  ]);
  assert.equal(plan.cost, 27);
  assert.deepEqual(plan.remaining.map(book => book.id), ["purchase"]);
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
  assert.deepEqual(plan.months.map(month => month.provider), ["storytel", null, null]);
  assert.equal(plan.months[0].books.length, 3);
});
