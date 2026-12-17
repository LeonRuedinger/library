# Buch des Jahres

## Phase 1 — Google Books coverage

New ISBN scans use Google Books mainCategory and categories from exact ISBN-13 matches. The preliminary German genre list lives in static/js/google-genres.mjs. Only one clear result populates the editable genre field. Broad, conflicting or missing evidence leaves it blank. A romance and fantasy label on separate records alone cannot establish Romantasy. The app saves the chosen genre only. Existing books remain untouched.

From the repository root, run the read-only sample with Node 22+ alone.

```sh
node catalogue/maintenance/genre-audit.mjs > genre-sample.jsonl
```

By default the audit sends 20 evenly spaced title, author and language queries from the 144-row advent-books-2026.csv snapshot to Google Books. Supply a CSV path and sample size as arguments to change the selection. GOOGLE_BOOKS_API_KEY is optional. The audit prints one JSON record per completed query and a summary on stderr. A network or quota error stops the run with a nonzero exit code. Exclude unfinished runs from coverage estimates.

Review mapped titles for accuracy and inspect ambiguous and unmapped labels before finalizing genre choices. Missing means Google returned matching metadata without category labels. No exact match means the audit could not verify the title, credited author and language. This measures title-based lookup for existing books, not ISBN scan coverage or the live database.

## Agreed next phases

- Finalize a controlled genre list, offer manual corrections, and backfill without overwriting user choices.
- Default to one overall competition. Offer independent opt-in genre competitions. Books without a genre remain eligible overall.
- Use the completion month. At month end choose a favorite, advance a sole book automatically and skip empty months. Allow catch-up and undo.
- The first monthly pick becomes champion. Each subsequent pick faces the reigning champion. Track defenses and a timeline of results. Award an annual trophy and keep past champions in a Hall of Fame.
- Show both book covers with arms and boxing gloves. The selected book lands the knockout punch. The other tumbles to the canvas and remains down with comic stars circling overhead. The turtle mascot races in as referee and raises the winning book’s arm. Mirror the choreography for either winner and provide a reduced-motion result.

## BookBeat Edge audit against remote D1

Run `node catalogue/maintenance/bookbeat-audit.mjs` from the repository root with Node 22+ and a signed-in Wrangler session. The script runs one SELECT on library-catalogue-dev using catalogue/wrangler.jsonc. It includes all three shelves and excludes hidden series suggestions. Only numeric BookBeat IDs are sent to the German Edge endpoint. No database changes are made.

The UTF-8 file bookbeat-genres.json includes book titles, authors, shelves, existing genres and candidate category fields. Review it before sharing. The suggested genres use the preliminary Google mapping for comparison only. Missing recognized fields do not prove that the API lacks genres. Check responseKeys and fields for unfamiliar names and numeric IDs. A non-null stopped reason means the report is partial.

## Combined provider audit

Run `node catalogue/maintenance/provider-genres.mjs` from the repository root. It reads remote D1, reuses bookbeat-genres.json by provider ID, and checks all linked Audible and Storytel editions. Audible uses category ladders. Storytel uses title search with an exact linked ID check and tries structured book metadata on the linked page when needed. Missing search fields alone do not establish that a provider lacks genres.

The UTF-8 provider-genres.json report includes shelf and title information. Re-running reuses positive results from that file. Pass --fresh to ignore that cache. The separate BookBeat report is still reused. Check stopped and the provider statuses before interpreting the totals. afterSavedAndBookbeat counts linked books still needing a suggestion. The remaining groups partition those books into single-provider suggestions, agreement, conflicts and gaps. The review list includes conflicts and gaps. All suggestions are provisional. No assignments are written to D1.
