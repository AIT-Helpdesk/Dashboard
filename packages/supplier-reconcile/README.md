# @dashboard/supplier-reconcile

A longer-term process (by request, Nov 2026): reconciling supplier billing
data (spreadsheets/PDFs -- statements, usage reports, etc.) against the
matching Autotask contract, one supplier at a time. **Foxit (from Pax8)** and
**Aussie Broadband** are the two suppliers with real reconciliation logic so
far; every other starter supplier still only uploads/files, same as the very
first version of this page did.

Suppliers named in the original brief: Aussie Broadband, Foxit (from Pax8),
Netsip (Over the Wire), EasyDMARC, Exclaimer, Huntress, Keeper Security,
SLIDE, TPG, TelcoInABox -- see `server.js`'s own `STARTER_SUPPLIERS`. Typing
any other supplier name is always allowed too; once used, it's suggested
again automatically (`db.js`'s `listKnownSuppliers()`), so the list grows on
its own without a code change.

## Files

- `server.js` -- Express router: `GET /suppliers` (starter list + anything
  typed before), `GET /files?supplier=` (every real file SharePoint has for a
  supplier, grouped into periods -- see "Files browser" below), `GET /uploads`
  (the Dashboard's own upload log), `POST /upload` (multer memory storage,
  one file + `supplier` + `year` + `month`), `GET /foxit-reconcile` and
  `GET /aussie-broadband-reconcile` (each supplier's own comparison -- see
  below), both taking an optional `?year=&month=`.
- `sharepoint-client.js` -- app-only Microsoft Graph access to the
  destination SharePoint library. Deliberately reuses
  `packages/invoice-intake`'s own Entra app credentials (`AZURE_INVOICE_INTAKE_SP_*`)
  rather than a new app registration -- see this file's own comment for why
  that's safe (same site, Sites.Selected is a site-level grant). Also has
  `downloadFile()` (re-read a file's own current content for reconciliation)
  and `renameFile()` (the self-correcting-filename mechanisms below both use
  this).
- `db.js` -- `node:sqlite` upload log (`data.db`, gitignored) -- one row per
  Dashboard-driven upload: supplier, year, month, filename, the file's
  SharePoint `webUrl`, who uploaded it, when. Never stores anything PARSED
  out of a file -- the file in SharePoint stays the one source of truth, and
  the Files browser (below) reads real SharePoint content directly rather
  than relying on this log, which only knows about uploads made through this
  page.
- `parse-foxit.js` / `reconcile-foxit.js` -- Foxit (from Pax8), see below.
- `parse-aussie-broadband.js` / `reconcile-aussie-broadband.js` -- Aussie
  Broadband, see below.
- `client.js` -- the page itself: an upload form (Supplier free text +
  autocomplete, Year, Month, a file picker, Upload), each supplier's own
  reconciliation table, the Files browser, and the Upload Log.

## Where a file lands, and the "YYYY-MM" filename convention

`Shared Documents/Supplier Docs/Reconcile/Loaded/<Supplier>/<Year>` on the
`https://ambientitptyltd.sharepoint.com/sites/General` site -- a sibling of
`Reconcile/Incoming` (a flat landing zone Invoice Intake's own `ingest.js`
drops a copy of any Excel/CSV email attachment into, named the same way a PDF
invoice is -- see that package's own README) and a different destination
entirely from `packages/invoice-intake`'s own `Supplier Docs/Invoices/...`
tree. The folder path is created on demand (`ensureFolderPath()`) if it
doesn't already exist. A same-named file already there is never silently
overwritten -- the upload is renamed " (2)", " (3)", etc. (`dedupeFilename()`,
same convention `invoice-intake/filename.js` uses).

No separate per-month SharePoint folder for most suppliers, by request ("I
don't want separate folders per month though") -- every upload's filename
instead gets a `"YYYY-MM "` prefix (`monthPrefixedFilename()`/
`stripMonthPrefix()`), numeric, idempotent (never double-prefixes an
already-correctly-named file). This is what the Files browser and every
supplier's own reconciliation group periods by -- never the file's own
SharePoint upload/creation date, which would say nothing true about which
period a backloaded older file actually covers.

Netsip is the one exception: it gets far more files per month than any other
supplier, so its own files sit under a further Client subfolder --
`Loaded/Netsip/<Year>/<Client>/` -- by request (Nov 2026). `listSupplierFiles()`
doesn't special-case this: it recurses into however many real folder levels
a supplier's own files actually sit under (`collectFilesRecursively()`, using
Graph's own `folder` facet to tell a subfolder from a file), so a file's
period still comes only from its own `YYYY-MM` filename prefix, never from
which folder it happens to sit in. Netsip's own display name
("Netsip (Over the Wire)") also differs from its SharePoint folder name
("Netsip") -- `SUPPLIER_FOLDER_NAME_OVERRIDES` in `server.js` is the one
place that mapping lives.

## Files browser

`GET /files?supplier=` (and `client.js`'s own "Files" section) is the
authoritative "what files exist for this supplier" view -- every real file
under `Loaded/<supplier>/*/`, grouped into periods by each filename's own
`YYYY-MM` prefix (a file with no recognisable prefix lands in its own
`monthKey: null` "Unknown period" group instead of being dropped). A period
with real reconciliation logic behind it (Foxit, Aussie Broadband) gets a
"Reconcile this period" button, which re-runs that supplier's own
`/…-reconcile` route for that exact year+month instead of only ever the most
recent one -- this is also how you reconcile a BACKLOADED historical file,
not just the latest.

## Foxit (from Pax8) reconciliation

Matches each client via the `Name:PAX8` Companies UDF (by request, Nov
2026) -- holds Pax8's own numeric `company_id` (not a name, for the same
"can't drift or be misspelled" reason `Name:TPP` holds TPP's own account
code rather than a name) -- resolved the same
`getCompanyUdfValueToNameMap()` way every other `Name:<System>` UDF on this
dashboard already is (see `@dashboard/shell/udf-system-matches-db.js` for
the full documented list, `Name:PAX8` included).

For each client: sum of that client's `subscription`-type row quantities in
the file (Pax8's current total) vs. the current total units on their own
"Foxit PDF Editor+" contract line(s) in Autotask (`contractServices.buildReport()`,
scoped per-client with `exactClient` true -- an unscoped call fetches every
contract system-wide for the month, confirmed live far too slow). `prorate`
rows are shown as context (they often carry the real Autotask ticket number
that caused a quantity change) but never summed into the total -- they're a
delta, not a snapshot. Cost/Sell/Diff/% columns compare Autotask's own
contract cost vs. sell, flagged red/green against a markup target
(`MIN_MARKUP_PERCENT` in `reconcile-foxit.js`).

**Content is authoritative over the filename.** The file's own true period is
derived from the `end_period` column (the most common month across every
`subscription` row, never `prorate` rows, which are often a partial PRIOR
month's tail-end and would skew it) -- by request, "use the column end_period
as the Year & Month... and rename the file accordingly". This self-heals
EVERY time `/foxit-reconcile` runs, not just once: a filename that disagrees
with its own content gets renamed on the spot, and the rest of that same
request uses the corrected month, never the stale one. Same content-derived
naming also applies at upload time, overriding whatever Year/Month was typed
in for a Foxit file specifically (every other supplier has no parser yet, so
the typed Year/Month is still all there is to go on for them).

Four outcomes per client: `match`, `mismatch` (quantities disagree),
`no_contract_line` (matched to a real Autotask Company, but no Foxit
contract line exists for them), `unmatched` (no `Name:PAX8` match at all for
that `company_id` yet).

## Aussie Broadband reconciliation

Matches entirely by the circuit ID (**AVC/OVC**) embedded in an Autotask
contract service's own name -- by request (Nov 2026): "If we match by AVC
and OVC on the service items within active contracts we will not need to
match by client name and multiples will be handled automatically" (one real
Autotask Client can have several circuits -- confirmed live, Glass Outlet
alone has 9 real NBN lines across different sites -- each one just resolves
independently, no separate per-client matching step at all).

`parse-aussie-broadband.js` reads the real Carbon/Aussie Broadband export
(CSV): every row sits under one `AVC/OVC` circuit, but only an "anchor" row's
own `ItemDescription` carries the client's name (e.g. "NBN Fibre 500Mbps/200Mbps
with Unlimited Data - Amoor Property Group") -- sibling rows (add-ons,
support packages, wholesale rate adjustments) don't, so that name is carried
forward to every row sharing the same circuit. A blank `ItemAmount` (every
"Wholesale Rate Adjustment" row) is not a bug -- the real figure always sits
on the very next row instead, and summing every row's own amount per circuit
(blank treated as 0) gets the right total with no special pairing logic
needed. Rows with NO `AVC/OVC` at all (e.g. the rare mobile broadband line)
aren't reconciled -- by request, "if AVC is blank we will need another plan"
-- just counted (`noCircuitCount`) so nothing silently vanishes from view.

`reconcile-aussie-broadband.js` then matches each circuit's own id against
ONE account-wide `contractServices.buildReport()` call -- scoped to active
contracts whose own name starts with `"Internet"` (`{ namePrefix: 'Internet',
activeOnly: true }`, a new scoping mode added to `@dashboard/contract-services`'s
shared `buildReport()` for this -- see that package's own comment on
`resolveContracts()`). Confirmed live this scoped query is fast (a couple of
seconds for the contract list itself); the full report with every
company/service resolved takes close to a minute against the real ~100
active ones, survivable for an on-demand "Reconcile" click but NOT something
to fire automatically on every page visit (`client.js` deliberately never
auto-loads this one on mount, unlike Foxit).

The canonical, preferred contract service name has the circuit id FIRST
("`AVC000244219903: Business Internet NBN 100/40 Bronze SLA`"). A real
contract line with the id found elsewhere in the name (e.g. at the end, "
`Internet - NBN 50/20 Unlimited Standard\nAVC000234693754`" -- confirmed
live, a genuinely common existing pattern) still counts as a match, but is
flagged orange ("needs an update") rather than shown clean -- by request,
"the AVC is sometimes on the end so add this check but highlight Orange to
indicate needs an update". No match at all is shown as-is, in red -- by
request, "Show as no match where AVC is not found and I will fix the
contracts" -- never guessed at or auto-created.

## Not built yet (deliberately)

Reading/parsing EVERY OTHER supplier's own file format and reconciling it --
Foxit and Aussie Broadband are the only ones with real logic so far. Each
remaining supplier (Netsip, EasyDMARC, Exclaimer, Huntress, Keeper
Security, SLIDE, TPG, TelcoInABox) is expected to be tackled one at a time,
once there's a real sample file to design against -- same "confirm against
real data before building" approach both existing ones followed, and the
rest of this dashboard follows generally. There's deliberately no generic
plugin framework for "a supplier's parser/reconciler" yet either -- the two
real implementations so far are different enough in shape (Foxit matches by
a UDF-resolved client and sums seat counts; Aussie Broadband matches by a
circuit id embedded in Autotask and never resolves a client up front) that
there's nothing obviously shared to generalise into one yet; worth
revisiting once a third supplier's logic exists.
