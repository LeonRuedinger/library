# Catalogue discovery

Authenticated GET requests to `/search?q=Silver%20%26%20Poi` search Storytel
and check all local shelves. A valid ISBN-13 defaults to Google Books.
Use `providers=audible,bookbeat,google` to choose one or more sources.
A single request waits for the selected providers. For progressive results,
send separate requests and pass each response to the same session.

```js
import { createSearchSession } from "./discovery-results.mjs";

const accept = createSearchSession(query);
// Call for each successful response belonging to this input value.
const { library, discover } = accept(response);
```

Create a new session whenever the input changes. Ignore old requests and
render using each row's stable `key`. Within each section, exact displayed titles come first, then titles starting with
the query, then titles containing it, then metadata-only matches. An exact ISBN
takes priority. Later providers can promote a stronger title match.
Later stages enrich existing rows. Series results reorder by volume, with dramatized editions after standard editions. Separate recording segments retain their own links and ratings.
The Worker also returns the single-stage ranking in `response.results`.
The original provider groups and matched local rows are in `providers`
and `matches`. Only public upstream candidates are cached across requests.

- `library` entries have action `open`, a bookId and shelf (active, reading
  or archive). A hidden series member remains in `discover` with action
  `add` and its existing bookId for activation.
- `discover` includes the individual Google editions. Where editions have
  different ISBNs, select the edition before using its page count.
- Ratings represent one vote per reporting provider. Duration is a range
  in minutes. Treat search availability and genres as provisional.
  After the last stage, visible suggestions with incomplete availability use the detailed lookup, at most two background checks at a time. Selection reuses the result and receipt within that search. A missing provider or
  an upstream timeout does not establish that an audiobook is unavailable.
- The shelf check is read-only. It reads a projection of the books and
  saved series metadata on each request. If that read fails the endpoint
  returns 503 so the UI cannot mistake an outage for an empty library.

Run `node --test catalogue/tests/*.test.mjs` with Node 24 for local tests.
The fixture in `tests/fixtures/search.json` contains first results from the
four-provider audit and the corrected Audible run. No live database is needed.

The preview shows ten library matches and three external suggestions. Each
section expands independently. Short article-led phrases such as “Die D” must
occur in the displayed title. Typed German umlauts are significant, while
typing an unaccented vowel still matches its umlaut.

BookBeat requests exclude erotica. The Worker also filters provider flags,
categories, series and explicit German or English title terms before returning
suggestions. The shared matcher repeats this check for hidden series volumes.
Saved shelf entries remain searchable. This is a best-effort discovery filter,
not an age rating or a guarantee about the contents of a book.
