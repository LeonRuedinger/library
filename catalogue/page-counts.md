# Page counts

Run from the repository root in PowerShell with Node 22+ and Wrangler signed in. No catalogue export is needed.

## Check the live library

```powershell
git pull
node catalogue/maintenance/page-audit.mjs --coverage
```

This reads the D1 schema and visible books, including all three shelves. It works before migration. No Google calls are made in coverage mode.

## Upgrade existing installations once

```powershell
npx wrangler@4 d1 execute library-catalogue-dev --config catalogue/wrangler.jsonc --remote --file catalogue/migrations/0008_isbn.sql
npx wrangler@4 deploy --config catalogue/wrangler.jsonc
```

Publish the frontend from feature/dynamic-book-catalogue after deploying the Worker. Databases initialized with the updated schema already have the ISBN column. When editing a scanned entry into a different edition, use ISBN entfernen to unlink its ISBN and pages.

## Review and backfill

Set GOOGLE_BOOKS_API_KEY in the current environment for Google Books quota. The CLI sends ISBN or title and author for missing books to Google Books and probes the ISBN lookup Worker with one public sample. A missing count on that sample alone cannot prove the proxy is stripping the field.

```powershell
node catalogue/maintenance/page-audit.mjs --lookup
Start-Process .\page-review.html
```

The report page-review.json is updated after each lookup. The standalone page-review.html is generated when the run finishes or a lookup stops it. Check the printed summary for a stopped run before continuing. Rerunning replaces the reports. Both files are local and contain library data.

An exact ISBN with one valid page count is preselected. For legacy books, check the publisher, date and edition. The bulk button selects matching titles, authors and languages where all returned valid counts agree. This does not guarantee the same edition. Conflicting results require selecting a count individually. Leave uncertain matches skipped. No inferred ISBN is saved.

Choose SQL herunterladen and save the download as page-backfill.sql in the repository root. Inspect the file before applying. Updates require unchanged book metadata, matching ISBN state, a visible shelf and a still-empty count.

```powershell
npx wrangler@4 d1 execute library-catalogue-dev --config catalogue/wrangler.jsonc --remote --file .\page-backfill.sql
node catalogue/maintenance/page-audit.mjs --coverage
```

## Compare DNB and Open Library

Run from the repository root in the same folder as your optional Google page-review.json.

```powershell
node catalogue/maintenance/edition-audit.mjs
```

This reads all visible D1 shelves and sends ISBN or title and author queries to DNB and Open Library. It makes no Google requests and writes no SQL. The local edition-audit.json contains private book data. Share just the printed summary. Run the same command again after interruption to reuse completed lookups for unchanged books. Move the file aside to start fresh.

The all and missing sections describe the entire library and books without a saved count. Each provider percentage uses its checked books as denominator. Missing Google rows and failed requests are untested. The overlap groups show which sources returned usable candidates. additionalToGoogle counts books with a saved Google miss that gained a candidate. highConfidence counts exact ISBN matches or agreement on ISBN and count between sources after both new providers completed, excluding conflicts. These are estimates for review, not automatic changes.

DNB checks up to 30 MARC records. Open Library searches up to five works and checks up to four edition records per title. Work-level median counts are excluded. Explicit digital/audio formats are filtered, but missing format metadata and publisher variations still need review.
