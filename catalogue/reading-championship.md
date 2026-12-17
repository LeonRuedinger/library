# Buch des Jahres

## Phase 1 — Google Books coverage

New ISBN scans use Google Books mainCategory and categories from exact ISBN-13 matches. The preliminary German genre list lives in static/js/google-genres.mjs. Only one clear result populates the editable genre field. Broad, conflicting or missing evidence leaves it blank. A romance and fantasy label on separate records alone cannot establish Romantasy. The app saves the chosen genre only. Existing books remain untouched.

From the repository root, run the read-only sample with Node 22+ and Python 3.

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
