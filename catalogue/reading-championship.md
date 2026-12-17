# Buch des Jahres

## Phase 2 — Provider genres

Google Books still supplies ISBN metadata and page counts. Genre selection uses BookBeat Edge IDs, Audible category ladders and Storytel book metadata. A manual selection or clear survives subsequent checks. Genre is optional. Use Edit on any book or the reading data dialog on Gelesen. A review flag protects uncertain historical matches until edited.

Run from the repository root with a signed-in Wrangler session and the completed bookbeat-genres.json and provider-genres.json files. Generate the preview locally first.

```powershell
node catalogue/maintenance/backfill-genres.mjs
```

Check genre-review.json before applying. Run migration 0005 once on the existing D1 database before deploying the Worker. Fresh databases initialized from schema.sql already have these columns. The optional backfill only writes to matching titles, authors, languages and provider links and preserves existing genre selections. Deploy the frontend after the Worker.

```powershell
npx wrangler@4 d1 execute library-catalogue-dev --config catalogue/wrangler.jsonc --remote --file catalogue/migrations/0005_genre_sources.sql
npx wrangler@4 d1 execute library-catalogue-dev --config catalogue/wrangler.jsonc --remote --file genre-backfill.sql
npx wrangler@4 deploy --config catalogue/wrangler.jsonc
```

The generated files contain private library data and are ignored by Git. Check the applied counts with this D1 query.

```sql
SELECT genre_source, COUNT(*) FROM books WHERE series_only=0 GROUP BY genre_source;
```

## Agreed next phases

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
