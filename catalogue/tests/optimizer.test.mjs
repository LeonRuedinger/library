import assert from "node:assert/strict";
import { test } from "node:test";
import { optimizeSubscriptions } from "../../static/js/catalogue-optimizer.mjs";

const settings = {
  start: "2027-01", hoursPerWeek: 5, monthlyCredits: 2, startingCredits: 0,
  partnerPicks: 2, partnerPlus: 0, keepAudible: false, overrides: {},
  plans: { audible: { price: 12 }, bookbeat: { price: 10, hourLimit: 8 }, storytel: { price: 17 } },
};
function book(id, provider, status = "included", durationMinutes = 300, series) {
  return { id, title: id, series, availability: [{ provider, status, durationMinutes, url: "https://example.test/" + id }] };
}

test("reserves shared Audible picks before spending credits on the SUB", () => {
  const picks = [book("priority", "audible", "credit"), book("plus", "audible")];
  const reserved = optimizeSubscriptions(picks, { ...settings, keepAudible: true });
  assert.deepEqual(reserved.months[0].books.map(book => book.id), ["plus"]);
  assert.equal(reserved.months[0].partnerCredits, 2);
  assert.equal(reserved.months[0].credits, 0);
  assert.deepEqual(reserved.remaining.map(book => book.id), ["priority"]);

  const withPlus = optimizeSubscriptions(picks, { ...settings, keepAudible: true, partnerPlus: 1 });
  assert.deepEqual(withPlus.months[0].books.map(book => book.id), ["priority", "plus"]);
  assert.equal(withPlus.months[0].partnerPlus, 1);
  assert.equal(withPlus.months[0].partnerCredits, 1);
  assert.equal(withPlus.months[0].credits, 0);
});

test("chooses a mix by ranking, month capacity, and prepaid plans while keeping series order", () => {
  const picks = [
    book("volume-two", "storytel", "included", 300, { id: "series", sequence: 2 }),
    book("volume-one", "bookbeat", "included", 300, { id: "series", sequence: 1 }),
    book("another-volume", "bookbeat", "included", 300),
    book("purchase", "storytel", "purchase"),
  ];
  const plan = optimizeSubscriptions(picks, {
    ...settings, partnerPicks: 0, prepaidProvider: "bookbeat", prepaidThrough: "2027-01",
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
    ...settings, start: "2027-02", hoursPerWeek: 2, partnerPicks: 0, overrides: { unknown: 8 },
  });
  assert.equal(plan.months[0].minutes, 480);
  assert.equal(plan.months[0].books[0].id, "unknown");
  assert.deepEqual(plan.remaining.map(book => book.id), ["too long"]);
});

test("compares the value of household Audible use with a month on another service", () => {
  const picks = [
    book("storytel priority", "storytel"), book("storytel second", "storytel"),
    book("storytel third", "storytel"),
  ];
  const plan = optimizeSubscriptions(picks, settings);
  assert.deepEqual(plan.months.map(month => month.provider), ["storytel", "audible", "audible"]);
  assert.equal(plan.months[2].partnerCredits, 2);
  assert.equal(plan.months[0].books.length, 3);

  const withOnlyOneCredit = optimizeSubscriptions([], { ...settings, monthlyCredits: 1 });
  assert.equal(withOnlyOneCredit.months[0].partnerCredits, 1);
});
