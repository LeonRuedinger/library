import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { bookKey } from "../book-key.mjs";
import worker from "../worker.mjs";

function localD1(sqlite) {
  function prepare(sql, args = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) }),
      run: async () => ({ meta: statement.run(...args) }),
    };
  }
  return {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function catalogueClient(sqlite) {
  const secret = "local-test-secret";
  const payload = Buffer.from(JSON.stringify({ purpose: "library-admin",
    exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
  const token = payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
  const env = { ADMIN_TOKEN_SECRET: secret, CATALOGUE_DB: localD1(sqlite) };
  async function request(path, method = "GET", body, authenticated = true) {
    const background = [];
    const response = await worker.fetch(new Request("https://worker.test" + path, { method,
      headers: authenticated ? { Authorization: "Bearer " + token } : {},
      body: body && JSON.stringify(body),
    }), env, { waitUntil: task => background.push(task) });
    await Promise.all(background);
    return response;
  }
  async function json(path, method, body) {
    const response = await request(path, method, body);
    assert.equal(response.status, path === "/catalogue" && method === "POST" ? 201 : 200);
    return response.json();
  }

  return { request, json };
}

test("shares a partial provider roster and persists recovered editions across volumes", async t => {
  const author = "J.R.R. Tolkien";
  const title = "Herr der Ringe";
  const subtitles = ["Die Gefährten", "Der Ring geht nach Süden", "Isengarts Verrat", "Der Ring geht nach Osten", "Der Ringkrieg"];
  const bookTitle = index => `${title}: ${subtitles[index]}`;
  const audibleSeries = { title: "Der Herr der Ringe – Hörbuchreihe", asin: "B000SERIES" };
  const audible = subtitles.map((subtitle, index) => ({
    title: index === 4 ? "Der Krieg um den Ring" : subtitle,
    asin: `B000PART0${index + 1}`,
    authors: [{ name: "J. R. R. Tolkien" }],
    language: "german",
    series: [{ ...audibleSeries, sequence: String(index + 1) }],
  }));
  const bookbeat = subtitles.slice(0, 4).map((_, index) => ({
    id: 100 + index,
    title: bookTitle(index),
    author,
    language: "de",
    audiobookisbn: String(index + 1),
    audiobooksinglesale: null,
    shareurl: `https://www.bookbeat.com/de/book/${100 + index}`,
    series: { name: title, id: 42, partnumber: index + 1 },
  }));
  const storytelEditions = [1, 2].map(index => ({
    title: bookTitle(index), language: "de", authors: [{ name: "J. R. R. Tolkien" }],
    shareUrl: `https://www.storytel.com/de/books/volume-${200 + index}`,
    formats: [{ type: "abook", availabilityInfo: [{ type: "purchase" }, { type: "subscription" }] }],
  }));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "edge.bookbeat.com") return Response.json({});
    if (url.hostname === "search-api.bookbeat.com") {
      return Response.json({ _embedded: { books: bookbeat } });
    }
    if (url.hostname === "api.storytel.net") {
      const match = storytelEditions.find(edition =>
        edition.title.toLowerCase().replace(":", "") === url.searchParams.get("query")?.toLowerCase());
      if (!match) return Response.json({ items: [] });
      return Response.json({ items: [
        { ...match, shareUrl: "https://www.storytel.com/de/books/wrong-edition-900", language: "en" },
        match,
      ] });
    }
    assert.equal(url.hostname, "api.audible.de");
    if (url.pathname.endsWith("/sims")) return Response.json({ similar_products: [audible[1]] });
    if (url.searchParams.has("asins")) return Response.json({ products: [audible[1]] });
    const query = url.searchParams.get("title");
    if (query === audibleSeries.title) {
      const wrongSeries = { ...audible[4], asin: "B000WRONG5",
        series: [{ ...audibleSeries, asin: "B000WRONGS", sequence: "5" }] };
      return Response.json({ products: [wrongSeries, audible[4]] });
    }
    return Response.json({ products: audible.filter(edition => edition.title.toLowerCase() === query?.toLowerCase()) });
  });

  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sqlite.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, sort_order, lookup_state)
    VALUES ('volume-one', ?, ?, ?, '', 'de', 1, 'checked')`).run(bookKey(bookTitle(0), author), bookTitle(0), author);
  sqlite.prepare(`INSERT INTO book_availability (book_id, provider, url, status, lookup_state_json)
    VALUES ('volume-one', 'bookbeat', ?, 'included', ?)`).run(bookbeat[0].shareurl, JSON.stringify({
      status: "found", url: bookbeat[0].shareurl, title: bookTitle(0),
      series: { title, sequence: 1, id: "42" },
    }));

  const { request, json } = catalogueClient(sqlite);

  const scanned = await json("/availability", "POST", { title: bookTitle(1), author, language: "de" });
  const missingVolumePath = "/availability/missing-volume";
  const scan = { receipt: scanned.receipt };
  assert.equal((await request(missingVolumePath, "POST", scan, false)).status, 401);
  assert.equal((await request(missingVolumePath, "POST", { receipt: "invalid" })).status, 400);

  for (const [archived, reading] of [[0, 0], [1, 0], [0, 1]]) {
    sqlite.prepare("UPDATE books SET archived = ?, reading = ? WHERE id = 'volume-one'").run(archived, reading);
    assert.deepEqual(await json(missingVolumePath, "POST", scan), { missing: null });
  }
  sqlite.prepare("UPDATE books SET archived = 0, reading = 0, series_only = 1 WHERE id = 'volume-one'").run();
  const { missing } = await json(missingVolumePath, "POST", scan);
  assert.equal(missing.title, bookTitle(0));
  assert.equal(missing.availability.bookbeat.status, "found");
  assert.ok(missing.availability.receipt);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM books").get().count, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM catalogue_series_rosters").get().count, 0);
  const beginning = await json("/availability", "POST", { title: bookTitle(0), author, language: "de" });
  assert.deepEqual(await json(missingVolumePath, "POST", { receipt: beginning.receipt }), { missing: null });
  sqlite.prepare("UPDATE books SET series_only = 0 WHERE id = 'volume-one'").run();

  const thirdVolume = await json("/availability", "POST", { title: bookTitle(2), author, language: "de" });
  const thirdPreview = await json(missingVolumePath, "POST", { receipt: thirdVolume.receipt });
  assert.equal(thirdPreview.missing.sequence, 2);
  assert.equal(thirdPreview.missing.title, bookTitle(1));

  assert.equal((await request("/catalogue/volume-one/series", "GET", undefined, false)).status, 401);
  const { series } = await json("/catalogue/volume-one/series?refresh=1", "POST");
  assert.equal(series.title, title);
  assert.deepEqual(series.parts.map(part => part.sequence), [1, 2, 3, 4, 5]);
  assert.deepEqual(series.parts.map(part => part.availability.find(entry => entry.provider === "audible")?.url),
    audible.map(edition => `https://www.audible.de/pd/${edition.asin}`));

  assert.deepEqual(series.parts.filter(part => part.availability.some(entry => entry.provider === "storytel"))
    .map(part => part.availability.find(entry => entry.provider === "storytel").url),
  storytelEditions.map(edition => edition.shareUrl));

  for (const part of series.parts) {
    const { book, availability } = await json(`/catalogue/${part.id}`);
    assert.deepEqual(book.series, { id: series.id, title, sequence: part.sequence });
    assert.equal(Boolean(book.series_only), part.sequence !== 1);
    assert.equal(availability.find(entry => entry.provider === "audible").series.title, audibleSeries.title);
    if ([2, 3].includes(part.sequence)) {
      const storytel = availability.find(entry => entry.provider === "storytel");
      assert.equal(storytel.url, storytelEditions[part.sequence - 2].shareUrl);
      assert.equal(storytel.status, "included");
    }

    const other = (await json(`/catalogue/${part.id}/series`)).series;
    assert.equal(other.id, series.id);
    assert.deepEqual(other.parts.map(member => member.id), series.parts.map(member => member.id));
    assert.deepEqual(other.parts.filter(member => member.current).map(member => member.id), [part.id]);
  }

  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), ["volume-one"]);
  assert.deepEqual((await json("/catalogue?archived=1")).books, []);
  const fifth = series.parts.at(-1);
  const refreshed = (await json(`/catalogue/${fifth.id}/series?refresh=1`, "POST")).series;
  assert.equal(refreshed.id, series.id);
  assert.equal(refreshed.title, title);
  assert.deepEqual(refreshed.parts.map(part => part.id), series.parts.map(part => part.id));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM catalogue_series_rosters").get().count, 1);
  const manual = (title, author = "J.R.R. Tolkien") => ({ title, author, publisher: "", lang: "de" });
  const second = series.parts[1];
  assert.equal((await json("/catalogue", "POST", { ...manual(subtitles[1], "J. R. R. Tolkien"), archived: true })).book.id, second.id);
  assert.equal((await request("/catalogue", "POST", manual(bookTitle(1)))).status, 409);
  assert.equal((await json("/catalogue", "POST", manual(fifth.title))).book.id, fifth.id);
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), [fifth.id, "volume-one"]);
  assert.deepEqual((await json("/catalogue?archived=1")).books.map(book => book.id), [second.id]);

  const shared = series.parts[2];
  sqlite.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, sort_order, lookup_state)
    VALUES ('other-anchor', 'other|author', 'Other', 'Author', '', 'de', 0, 'checked')`).run();
  sqlite.prepare(`INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json)
    VALUES ('other-roster', 'de', ?, '{"parts":[]}')`).run(JSON.stringify([
    "book:other-anchor", `book:${shared.id}`,
  ]));

  const originalCover = [255, 216, 255, 224, 255, 217];
  sqlite.prepare("UPDATE books SET cover_ref = 'd1:jpeg' WHERE id = 'volume-one'").run();
  sqlite.prepare("INSERT INTO book_covers (book_id, jpeg) VALUES ('volume-one', ?)").run(
    Buffer.from(originalCover).toString("base64"),
  );

  assert.equal((await json("/catalogue/volume-one", "PATCH", { reading: true })).book.reading, 1);
  const readingPart = (await json(`/catalogue/${fifth.id}/series`)).series.parts[0];
  assert.equal(readingPart.reading, 1);
  assert.equal((await request("/catalogue/volume-one", "DELETE")).status, 204);
  const removed = (await json(`/catalogue/${fifth.id}/series`)).series.parts[0];
  assert.equal(removed.id, "volume-one");
  assert.equal(removed.series_only, true);
  assert.equal(removed.reading, 0);
  assert.equal(removed.cover_ref, "d1:jpeg");
  assert.equal((await json("/catalogue/volume-one")).book.series_only, 1);
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), [fifth.id, "other-anchor"]);
  assert.deepEqual([...new Uint8Array(await (await request("/catalogue/volume-one/cover")).arrayBuffer())], originalCover);

  // Simulate a book page already lost under the old delete workflow.
  sqlite.prepare("DELETE FROM books WHERE id = 'volume-one'").run();
  assert.equal((await request("/catalogue/volume-one")).status, 404);
  const repairedPart = (await json(`/catalogue/${fifth.id}/series`)).series.parts[0];
  assert.equal(repairedPart.id, "volume-one");
  assert.equal((await json("/catalogue/volume-one")).book.series_only, 1);

  assert.equal((await request(`/catalogue/${fifth.id}`, "DELETE")).status, 204);
  assert.equal((await request(`/catalogue/${series.parts[3].id}`)).status, 200);
  assert.equal((await request(`/catalogue/${second.id}`, "DELETE")).status, 204);
  assert.equal((await request("/catalogue/volume-one")).status, 404);
  assert.equal((await request(`/catalogue/${series.parts[3].id}`)).status, 404);
  assert.equal((await request(`/catalogue/${shared.id}`)).status, 200);
  assert.deepEqual(sqlite.prepare("SELECT id FROM catalogue_series_rosters").all().map(row => row.id), ["other-roster"]);
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), ["other-anchor"]);

});

test("suggests volume seven when scanning volume nine with six volumes on the shelves", async t => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const author = "Test Author";
  const parts = Array.from({ length: 9 }, (_, i) => {
    const sequence = i + 1;
    const title = `Test Book ${sequence}`;
    const availability = ["bookbeat", "audible", "storytel"].map(provider => ({
      provider, url: `https://www.${provider}.${provider === "audible" ? "de" : "com"}/volume-${sequence}`,
      status: "included",
    }));
    return { title, author, lang: "en", sequence, availability, cover_urls: [], editions: {},
      keys: [`title:${bookKey(title, author)}`] };
  });
  const insert = sqlite.prepare(`INSERT INTO books
    (id, normalized_key, title, author, publisher, lang, archived, reading, series_only, sort_order, lookup_state)
    VALUES (?, ?, ?, ?, '', 'en', ?, ?, ?, 1, 'checked')`);
  for (const part of parts.slice(0, 7)) {
    const n = part.sequence;
    insert.run(`volume-${n}`, bookKey(part.title, author), part.title, author, n < 7 && n % 3 === 1 ? 1 : 0,
      n % 3 === 2 ? 1 : 0, n === 7 ? 1 : 0);
  }
  sqlite.prepare(`INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json)
    VALUES ('test-series', 'en', ?, ?)`).run(JSON.stringify(parts.flatMap(part => part.keys)),
    JSON.stringify({ title: "Test Series", preferredProvider: "bookbeat", parts }));

  const { json } = catalogueClient(sqlite);
  const payload = Buffer.from(JSON.stringify({
    purpose: "availability-preview", exp: Math.floor(Date.now() / 1000) + 60,
    metadata: { title: parts[8].title, author, lang: "en" }, results: {},
  })).toString("base64url");
  const receipt = payload + "." + createHmac("sha256", "local-test-secret").update(payload).digest("base64url");
  const { missing } = await json("/availability/missing-volume", "POST", { receipt });
  assert.equal(missing.sequence, 7);
  assert.equal(missing.id, "volume-7");

  sqlite.prepare("UPDATE books SET series_only = 0 WHERE id = 'volume-7'").run();
  const next = await json("/availability/missing-volume", "POST", { receipt });
  assert.equal(next.missing.sequence, 8);
  insert.run("volume-8", bookKey(parts[7].title, author), parts[7].title, author, 0, 0, 0);
  assert.deepEqual(await json("/availability/missing-volume", "POST", { receipt }), { missing: null });
});

test("finds Kate Linville volume two from the shelved first volume when the scan has no series metadata", async t => {
  const author = "Charlotte Link";
  const books = ["Die Betrogene", "Die Suche", "Ohne Schuld"].map((title, i) => ({
    id: 700 + i, title, author, language: "de", audiobookisbn: String(i + 1),
    audiobooksinglesale: null, shareurl: `https://www.bookbeat.com/de/book/${700 + i}`,
    series: { name: "Kate Linville", id: 73, partnumber: i + 1 },
  }));
  const printTitle = "Ohne Schuld: Kriminalroman";
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    switch (url.hostname) {
      case "search-api.bookbeat.com": {
        const query = url.searchParams.get("query") ?? "";
        const results = [...url.searchParams.values()].includes("Kate Linville") ? books
          : query.toLowerCase().includes("ohne schuld") ? [{ ...books[2], series: undefined }] : [];
        return Response.json({ _embedded: { books: results } });
      }
      case "edge.bookbeat.com": return Response.json({});
      case "api.storytel.net": return Response.json({ items: [] });
      case "api.audible.de": return Response.json({ products: [] });
      default: throw new Error(`Unexpected request to ${url.hostname}`);
    }
  });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sqlite.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, sort_order, lookup_state)
    VALUES ('die-betrogene', ?, ?, ?, '', 'de', 1, 'checked')`).run(bookKey(books[0].title, author), books[0].title, author);
  sqlite.prepare(`INSERT INTO book_availability (book_id, provider, url, status, lookup_state_json)
    VALUES ('die-betrogene', 'bookbeat', ?, 'included', ?)`).run(books[0].shareurl, JSON.stringify({
      status: "found", url: books[0].shareurl, title: books[0].title,
      series: { title: "Kate Linville", id: "73", sequence: 1 },
    }));

  const { json } = catalogueClient(sqlite);
  const scanned = await json("/availability", "POST", { title: printTitle, author, language: "de" });
  assert.equal(scanned.bookbeat.series ?? null, null);
  const response = await json("/availability/missing-volume", "POST", { receipt: scanned.receipt });
  assert.equal(response.missing?.sequence, 2);
  assert.equal(response.missing.title, "Die Suche");
  assert.equal(response.missing.availability.bookbeat.url, books[1].shareurl);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM books").get().count, 1);
});

test("repairs saved overlapping rosters and resolves the Hobbit to its shelved ID and cover", async t => {
  const author = "J.R.R. Tolkien";
  const shelfAuthor = "J. R. R. Tolkien";
  const titles = ["Der Hobbit", "Die Gefährten", "Die zwei Türme", "Die Wiederkehr des Königs"];
  const longTitles = [titles[0], ...["Erster", "Zweiter", "Dritter"].map((number, i) =>
    `Der Herr der Ringe. ${number} Teil: ${titles[i + 1]}`)];
  const seriesTitle = "Geschichten aus Mittelerde: Lesungen";
  const seriesName = "Der Herr der Ringe";
  const audibleSeriesId = "B000SERIES";
  const ids = ["hobbit-copy", "fellowship", "two-towers", "return-king"];
  const audible = titles.map((title, index) => ({
    title, asin: `B000PART0${index + 1}`, authors: [{ name: author }], language: "german",
    series: [{ title: seriesName, asin: audibleSeriesId, sequence: String(index + 0.5) }],
  }));
  const bookbeat = longTitles.map((title, index) => ({
    id: 100 + index, title, author, language: "de", audiobookisbn: String(index + 1),
    audiobooksinglesale: null, shareurl: `https://www.bookbeat.com/de/book/${100 + index}`,
    series: { name: seriesTitle, id: 42, partnumber: index + 1 },
  }));
  const wrongSeries = { ...audible[1], asin: "B000WRONG1", title: "Ein anderes Mittelerde-Buch",
    series: [{ title: seriesName, asin: "B000WRONGS", sequence: "1.5" }] };

  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "search-api.bookbeat.com") return Response.json({ _embedded: { books: bookbeat } });
    if (url.hostname === "api.storytel.net") return Response.json({ items: [] });
    assert.equal(url.hostname, "api.audible.de");
    if (url.pathname.endsWith("/sims")) return Response.json({ similar_products: [...audible, wrongSeries] });
    return Response.json({ products: [...audible, wrongSeries] });
  });

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const insertBook = db.prepare(`INSERT INTO books
    (id, normalized_key, title, author, publisher, lang, cover_ref, series_only, sort_order, lookup_state)
    VALUES (?, ?, ?, ?, '', 'de', ?, ?, 1, 'checked')`);
  const insertAvailability = db.prepare(`INSERT INTO book_availability (book_id, provider, url, status, lookup_state_json)
    VALUES (?, ?, ?, 'included', ?)`);
  const longIds = ["hobbit-shelf", "fellowship-bookbeat", "towers-bookbeat", "king-bookbeat"];
  const parts = [];
  function addVolume(id, title, writer, sequence, provider, url, series, cover, seriesOnly) {
    insertBook.run(id, bookKey(title, writer), title, writer, cover, seriesOnly);
    const edition = { status: "found", title, url, series, availability: "included" };
    insertAvailability.run(id, provider, url, JSON.stringify(edition));
    parts.push({ id, title, author: writer, lang: "de", sequence, cover_urls: [],
      availability: [{ provider, url, status: "included" }], editions: { [provider]: edition },
      keys: [`book:${id}`, `title:${bookKey(title, writer)}`],
    });
  }

  for (const [index, product] of audible.entries()) {
    addVolume(ids[index], product.title, author, index + 0.5, "audible",
      `https://www.audible.de/pd/${product.asin}`, product.series[0],
      index === 0 ? "https://m.media-amazon.com/images/old-hobbit.jpg" : null, 1);
  }
  for (const [index, product] of bookbeat.entries()) {
    addVolume(longIds[index], product.title, index === 0 ? shelfAuthor : author, index + 1,
      "bookbeat", product.shareurl, { title: seriesTitle, id: "42", sequence: index + 1 },
      index === 0 ? "d1:jpeg" : null, Number(index > 0));
  }
  // The old roster pointed to the hidden Hobbit even though the shelf held a separate row.
  const saved = parts.filter(part => part.id !== "hobbit-shelf");
  saved[0].sequence = 1;
  saved[0].availability.push(parts[4].availability[0]);
  saved[0].editions.bookbeat = parts[4].editions.bookbeat;
  db.prepare(`INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json, materialized_revision)
    VALUES ('middle-earth', 'de', ?, ?, 1)`).run(
    JSON.stringify(saved.flatMap(part => part.keys)),
    JSON.stringify({ title: seriesTitle, preferredProvider: "bookbeat", parts: saved }),
  );

  const { json } = catalogueClient(db);
  for (const id of ["hobbit-shelf", "fellowship", "fellowship-bookbeat", "hobbit-copy"]) {
    const { series } = await json(`/catalogue/${id}/series`);
    assert.equal(series.id, "middle-earth");
    assert.equal(series.title, seriesTitle);
    assert.deepEqual(series.parts.map(part => part.sequence), [1, 2, 3, 4]);
    assert.deepEqual(series.parts.map(part => part.id), longIds);
    assert.equal(series.parts[0].cover_ref, "d1:jpeg");
    assert.equal(series.parts[0].series_only, false);
    assert.deepEqual(series.parts.map(part => part.availability.map(entry => entry.provider).sort()),
      Array.from({ length: 4 }, () => ["audible", "bookbeat"]));
  }

  const repaired = db.prepare("SELECT roster_json, revision, materialized_revision FROM catalogue_series_rosters WHERE id = 'middle-earth'").get();
  assert.equal(JSON.parse(repaired.roster_json).parts.length, 4);
  assert.equal(repaired.materialized_revision, repaired.revision);
  assert.equal(repaired.revision, 2);

  const refreshed = (await json("/catalogue/fellowship-bookbeat/series?refresh=1", "POST")).series;
  assert.deepEqual(refreshed.parts.map(part => part.id), longIds);
  assert.deepEqual(refreshed.parts.map(part => part.sequence), [1, 2, 3, 4]);
  assert.deepEqual(refreshed.parts.map(part => part.availability.find(entry => entry.provider === "audible")?.url),
    audible.map(edition => `https://www.audible.de/pd/${edition.asin}`));
  const stored = JSON.parse(db.prepare("SELECT roster_json FROM catalogue_series_rosters WHERE id = 'middle-earth'").get().roster_json);
  assert.equal(stored.parts.length, 4);
  const { book, availability } = await json("/catalogue/hobbit-shelf");
  assert.equal(book.cover_ref, "d1:jpeg");
  assert.equal(book.series.sequence, 1);
  assert.ok(availability.some(edition => edition.provider === "audible"));
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), ["hobbit-shelf"]);
  assert.ok(db.prepare("SELECT id FROM books WHERE id = 'hobbit-copy'").get());
});

test("opening a newly added series continues pending checks without a manual refresh", async t => {
  const author = "J.R.R. Tolkien";
  const title = "Geschichten aus Mittelerde";
  const titles = ["Der Hobbit", "Die Gefährten", "Die zwei Türme", "Die Wiederkehr des Königs",
    "Die Abenteuer des Tom Bombadil", "Das Silmarillion", "Nachrichten aus Mittelerde", "Die Kinder Húrins"];
  const audibleUrls = ["https://www.audible.de/pd/B000PART06", "https://www.audible.de/pd/B000PART07",
    "https://www.audible.de/pd/B000PART08"];
  const storytelUrls = ["https://www.storytel.com/de/books/silmarillion-206",
    "https://www.storytel.com/de/books/nachrichten-207", "https://www.storytel.com/de/books/kinder-hurins-208"];
  const bookbeat = titles.map((name, index) => ({
    id: 100 + index, title: name, author, language: "de", audiobookisbn: String(index + 1),
    audiobooksinglesale: null, shareurl: `https://www.bookbeat.com/de/book/${100 + index}`,
    series: { name: title, id: 42, partnumber: index + 1 },
  }));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const searches = new Map([["api.audible.de", []], ["api.storytel.net", []]]);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "search-api.bookbeat.com") return Response.json({ _embedded: { books: bookbeat } });
    if (url.hostname === "edge.bookbeat.com") return Response.json({});
    const query = url.searchParams.get("title") ?? url.searchParams.get("query");
    if (titles.includes(query)) searches.get(url.hostname).push(query);
    const index = titles.indexOf(query) - 5;
    const authors = [{ name: "J. R. R. Tolkien" }];
    if (url.hostname === "api.audible.de") {
      const products = index < 0 ? [] : [
        { title: query, asin: "B000WRONG1", language: "english", authors },
        { title: query, asin: audibleUrls[index].split("/").at(-1), language: "german", authors },
      ];
      return Response.json({ products });
    }
    if (url.hostname !== "api.storytel.net") return new Response(null, { status: 404 });
    return Response.json({ items: index < 0 ? [] : [{
      title: query, shareUrl: storytelUrls[index], language: "de", authors,
      formats: [{ type: "abook", availabilityInfo: [{ type: "subscription" }] }],
    }] });
  });

  const { json, request } = catalogueClient(db);
  const titleFields = { title: titles[0], author, lang: "de" };
  const lookup = await json("/availability", "POST", { ...titleFields, language: "de" });
  const add = (archived = false) => json("/catalogue", "POST", { ...titleFields, receipt: lookup.receipt, archived });
  const { book: original } = await add(true);
  assert.equal(original.archived, 1);
  assert.deepEqual((await json("/catalogue")).books, []);
  assert.deepEqual((await json("/catalogue?archived=1")).books.map(book => book.id), [original.id]);
  assert.equal((await request(`/catalogue/${original.id}`, "DELETE")).status, 204);
  const { book } = await add();
  const path = `/catalogue/${book.id}/series`;
  const { series: initial } = await json(path);
  assert.equal(initial.parts.length, 8);
  assert.equal(initial.pending, true);
  for (const checked of searches.values()) assert.ok(!checked.includes(titles[7]));
  const { series: updated } = await json(path + "?continue=1", "POST");
  assert.equal(updated.pending, false);
  assert.deepEqual(updated.parts.map(part => part.id), initial.parts.map(part => part.id));
  for (const [index, part] of updated.parts.slice(5).entries()) {
    const { availability } = await json(`/catalogue/${part.id}`);
    assert.equal(availability.find(entry => entry.provider === "audible")?.url, audibleUrls[index]);
    assert.equal(availability.find(entry => entry.provider === "storytel")?.url, storytelUrls[index]);
  }
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), [book.id]);
});

test("editing a book replaces its cover atomically with the metadata", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const insert = db.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, cover_ref, sort_order, lookup_state)
    VALUES (?, ?, ?, 'Author', '', 'de', ?, 1, 'checked')`);
  insert.run("book-one", "first|author", "First", "covers/first.jpg");
  insert.run("book-two", "second|author", "Second", null);
  const { json, request } = catalogueClient(db);
  const path = "/catalogue/book-one";
  const metadata = { title: "First", author: "Author", lang: "de", publisher: "", description: "" };
  const upload = bytes => "data:image/jpeg;base64," + Buffer.from(bytes).toString("base64");
  const firstCover = [255, 216, 255, 224, 255, 217];
  const secondCover = [255, 216, 255, 225, 255, 217];
  assert.equal((await json(path, "PATCH", { metadata })).book.cover_ref, "covers/first.jpg");
  const result = await json(path, "PATCH", { metadata, cover: upload(firstCover) });
  assert.equal(result.book.id, "book-one");
  assert.equal(result.book.cover_ref, "d1:jpeg");
  await json(path, "PATCH", { metadata, cover: upload(secondCover) });
  assert.equal((await request(path, "PATCH", { metadata, cover: "invalid" })).status, 400);
  assert.equal((await request(path, "PATCH", {
    metadata: { ...metadata, title: "Second" }, cover: upload(firstCover),
  })).status, 409);
  await json(path, "PATCH", { metadata: { ...metadata, publisher: "New publisher" } });
  const image = await request(path + "/cover");
  assert.equal(image.headers.get("Content-Type"), "image/jpeg");
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], secondCover);
  const { books } = await json("/catalogue");
  assert.equal(books.find(book => book.id === "book-one").cover_ref, "d1:jpeg");
});

test("Storytel verifies the credited author for Graveyard Shift and clears a confirmed wrong link", async t => {
  const title = "Graveyard Shift";
  const author = "M. L. Rio";
  const wrongUrl = "https://www.storytel.com/de/books/graveyard-shift-111";
  const rightUrl = "https://www.storytel.com/de/books/graveyard-shift-222";
  const wrong = { title, language: "en", shareUrl: wrongUrl, authors: [{ name: "Unrelated Author" }],
    narrators: [{ name: "Narrator Di Rio" }],
    formats: [{ type: "abook", availabilityInfo: [{ type: "subscription" }] }] };
  let editions = [wrong];
  t.mock.method(globalThis, "fetch", async input => {
    const { hostname } = new URL(input);
    if (hostname === "api.storytel.net") return Response.json({ items: editions });
    if (hostname === "api.audible.de") return Response.json({ products: [] });
    if (hostname === "search-api.bookbeat.com") return Response.json({ _embedded: { books: [] } });
    return new Response(null, { status: 404 });
  });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, sort_order, lookup_state)
    VALUES ('graveyard-shift', ?, ?, ?, '', 'en', 1, 'checked')`).run(bookKey(title, author), title, author);
  db.prepare(`INSERT INTO book_availability (book_id, provider, url, status)
    VALUES ('graveyard-shift', 'storytel', ?, 'included')`).run(wrongUrl + "?utm_source=test");

  const { json, request } = catalogueClient(db);
  const lookup = () => json("/availability", "POST", { title, author, language: "en" });
  assert.equal((await lookup()).storytel.status, "not_found");
  assert.equal((await request("/catalogue/graveyard-shift/availability", "POST")).status, 202);
  const { availability } = await json("/catalogue/graveyard-shift");
  assert.equal(availability.find(entry => entry.provider === "storytel").url, null);

  for (const name of ["M.L. Rio", "ML Rio", "M L Río", "Maria Louise Rio"]) {
    editions = [wrong, { ...wrong, shareUrl: rightUrl, authors: [{ name }] }];
    assert.equal((await lookup()).storytel.url, rightUrl);
  }
  editions = [{ ...wrong, authors: [{ name: "A. B. Rio" }] }];
  assert.equal((await lookup()).storytel.status, "not_found");
});

test("the book editor can clear, add and replace provider links without losing a newer replacement", async t => {
  const title = "Graveyard Shift";
  const author = "M. L. Rio";
  const path = "/catalogue/graveyard-shift";
  const wrongUrl = "https://www.storytel.com/de/books/graveyard-shift-111";
  const correctUrl = "https://www.storytel.com/de/books/graveyard-shift-222";
  const audibleUrl = "https://www.audible.de/pd/B0CZBGQ448";
  const metadata = { title, author, publisher: "", lang: "en", description: "" };
  const providerLinks = [{ provider: "storytel", previousUrl: wrongUrl, url: null }];
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, sort_order, lookup_state)
    VALUES ('graveyard-shift', ?, ?, ?, '', 'en', 1, 'checked')`).run(bookKey(title, author), title, author);
  const addLink = db.prepare(`INSERT INTO book_availability (book_id, provider, url, status)
    VALUES ('graveyard-shift', ?, ?, 'included')`);
  addLink.run("storytel", wrongUrl);
  addLink.run("audible", audibleUrl);
  const { json, request } = catalogueClient(db);

  assert.equal((await request(path, "PATCH", { metadata, providerLinks }, false)).status, 401);
  assert.equal((await request(path, "PATCH", {
    metadata, providerLinks: [{ provider: "storytel", previousUrl: wrongUrl, url: audibleUrl }],
  })).status, 400);
  const saved = await json(path, "PATCH", { metadata, providerLinks });
  assert.equal(saved.book.id, "graveyard-shift");
  const read = async provider => (await json(path)).availability.find(entry => entry.provider === provider);
  assert.equal((await read("audible")).url, audibleUrl);
  assert.deepEqual(await read("storytel"), {
    provider: "storytel", url: null, status: "unavailable", note: null,
  });

  let offer = wrongUrl + "?source=search";
  t.mock.method(globalThis, "fetch", async input => {
    const { hostname } = new URL(input);
    if (hostname === "api.storytel.net") return Response.json({ items: [{
      title, language: "en", shareUrl: offer, authors: [{ name: author }],
      formats: [{ type: "abook", availabilityInfo: [{ type: "subscription" }] }],
    }] });
    if (hostname === "api.audible.de") return Response.json({ products: [] });
    if (hostname === "search-api.bookbeat.com") return Response.json({ _embedded: { books: [] } });
    return new Response(null, { status: 404 });
  });
  assert.equal((await request(path + "/availability", "POST")).status, 202);
  assert.equal((await read("storytel")).url, null);
  offer = correctUrl;
  assert.equal((await request(path + "/availability", "POST")).status, 202);
  assert.equal((await read("storytel")).url, correctUrl);
  await json(path, "PATCH", { metadata, providerLinks });
  assert.equal((await read("storytel")).url, correctUrl);
  const bookbeatUrl = "https://www.bookbeat.com/de/book/graveyard-shift-123456";
  await json(path, "PATCH", { metadata, providerLinks: [
    { provider: "bookbeat", previousUrl: null, url: bookbeatUrl },
    { provider: "storytel", previousUrl: correctUrl, url: correctUrl + "-alternate" },
  ] });
  assert.equal((await read("bookbeat")).url, bookbeatUrl);
  assert.equal((await read("storytel")).url, correctUrl + "-alternate");
  assert.equal((await read("storytel")).status, null);
  assert.equal((await read("audible")).url, audibleUrl);
});

test("the optimizer receives covers, verified runtimes and series order for unread shelf books", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const insert = db.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, archived, series_only, sort_order, lookup_state)
    VALUES (?, ?, ?, 'Author', '', 'de', ?, ?, 1, 'checked')`);
  insert.run("optimizer-book", "test|author", "Test", 0, 0);
  insert.run("optimizer-archived", "archive|author", "Archive", 1, 0);
  insert.run("optimizer-hidden", "hidden|author", "Hidden", 0, 1);
  db.prepare("UPDATE books SET cover_ref = 'd1:jpeg' WHERE id = 'optimizer-book'").run();
  const audibleUrl = "https://www.audible.de/pd/B0TEST0001";
  const cover = "https://m.media-amazon.com/images/I/123456789.jpg";
  const bookbeatUrl = "https://www.bookbeat.com/de/book/test-123";
  const availability = db.prepare(`INSERT INTO book_availability (book_id, provider, url, status, lookup_state_json)
    VALUES ('optimizer-book', ?, ?, ?, ?)`);
  availability.run("audible", audibleUrl, "credit", JSON.stringify({
    status: "found", url: audibleUrl, durationMinutes: 375, cover,
  }));
  availability.run("bookbeat", bookbeatUrl, "included", JSON.stringify({
    status: "found", url: bookbeatUrl + "4", durationMinutes: 600,
  }));
  const keys = ["book:optimizer-book"];
  db.prepare("INSERT INTO catalogue_series_rosters (id, lang, member_keys, roster_json) VALUES ('optimizer-series', 'de', ?, ?)").run(
    JSON.stringify(keys), JSON.stringify({
      title: "Test series", preferredProvider: "audible", parts: [{
        id: "optimizer-book", title: "Test", author: "Author", lang: "de", sequence: 2,
        availability: [], cover_urls: [], editions: {}, keys,
      }],
    }),
  );
  const { json, request } = catalogueClient(db);
  assert.equal((await request("/catalogue?optimizer=1", "GET", undefined, false)).status, 401);
  const { books } = await json("/catalogue?optimizer=1");
  assert.deepEqual(books.map(book => book.id), ["optimizer-book"]);
  assert.deepEqual(books[0].series, { id: "optimizer-series", sequence: 2 });
  assert.equal(books[0].cover_ref, "d1:jpeg");
  assert.deepEqual(books[0].cover_urls, [cover]);
  assert.equal(books[0].availability.find(entry => entry.provider === "audible").durationMinutes, 375);
  assert.equal(books[0].availability.find(entry => entry.provider === "bookbeat").durationMinutes, undefined);
});

test("moves books between three shelves while retaining IDs and provider links", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const insert = db.prepare(`INSERT INTO books (id, normalized_key, title, author, publisher, lang, archived, series_only, sort_order, lookup_state)
    VALUES (?, ?, ?, 'Author', '', 'de', ?, ?, 1, 'checked')`);
  insert.run("moving-book", "travel|author", "Travel", 1, 0);
  insert.run("series-only", "hidden|author", "Hidden", 0, 1);
  insert.run("next-volume", "next|author", "Next", 0, 1);
  const url = "https://www.storytel.com/de/books/example-100";
  db.prepare("INSERT INTO book_availability (book_id, provider, url, status) VALUES ('moving-book', 'storytel', ?, 'included')").run(url);
  const { json, request } = catalogueClient(db);
  const path = "/catalogue/moving-book";
  const readingPath = "/catalogue?reading=1";
  assert.equal((await request(readingPath, "GET", undefined, false)).status, 401);
  assert.equal((await request(path, "PATCH", { archived: true, reading: true })).status, 400);
  assert.equal((await request("/catalogue?archived=1&reading=1")).status, 400);
  assert.equal((await request("/catalogue/series-only", "PATCH", { reading: true })).status, 404);
  assert.deepEqual((await json(readingPath)).books, []);

  const moved = (await json(path, "PATCH", { reading: true })).book;
  assert.deepEqual([moved.id, moved.archived, moved.reading], ["moving-book", 0, 1]);
  const reading = await json(readingPath);
  assert.equal(reading.readingShelf, true);
  assert.deepEqual(reading.books.map(book => book.id), ["moving-book"]);
  assert.equal(reading.books[0].availability[0].url, url);
  assert.deepEqual((await json("/catalogue")).books, []);
  assert.deepEqual((await json("/catalogue?optimizer=1")).books, []);
  assert.deepEqual((await json("/catalogue?archived=1")).books, []);

  assert.equal((await json(path, "PATCH", { archived: false })).book.reading, 0);
  assert.deepEqual((await json("/catalogue")).books.map(book => book.id), ["moving-book"]);
  await json(path, "PATCH", { reading: true });
  assert.equal((await json(path, "PATCH", { archived: true })).book.reading, 0);
  assert.deepEqual((await json("/catalogue?archived=1")).books.map(book => book.id), ["moving-book"]);

  const activated = (await json("/catalogue/series-only", "PATCH", { activateSeries: true, reading: true })).book;
  assert.deepEqual([activated.id, activated.series_only, activated.reading], ["series-only", 0, 1]);
  const added = (await json("/catalogue", "POST", { title: "Next", author: "Author", lang: "de", reading: true })).book;
  assert.deepEqual([added.id, added.series_only, added.reading], ["next-volume", 0, 1]);
  assert.deepEqual((await json(readingPath)).books.map(book => book.id), ["next-volume", "series-only"]);
});
