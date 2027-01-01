# @dashboard/supplier-reconcile

A longer-term process (by request, Nov 2026): reconciling supplier billing
data (spreadsheets/PDFs -- statements, usage reports, etc.) against the
matching Autotask contract, one supplier at a time. **Foxit (from Pax8)**,
**Aussie Broadband**, **EasyDMARC**, **Exclaimer** and **Huntress** are the
suppliers with real reconciliation logic so far; every other starter
supplier still only uploads/files, same as the very first version of this
page did.

Suppliers named in the original brief, plus Access4 (added later, Nov 2026):
Access4, Aussie Broadband, Foxit (from Pax8), Netsip (Over the Wire),
EasyDMARC, Exclaimer, Huntress, Keeper Security, SLIDE, TPG, TelcoInABox --
see `server.js`'s own `STARTER_SUPPLIERS`. Typing any other supplier name is
always allowed too; once used, it's suggested again automatically (`db.js`'s
`listKnownSuppliers()`), so the list grows on its own without a code change.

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
- `parse-huntress.js` / `reconcile-huntress.js` -- Huntress, see below.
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

## Sorting Incoming into Loaded, when a supplier button is pressed

By request ("When a Supplier button is pressed, check the Incoming folder
and move new files for this supplier to their right place in
Loaded/{Supplier}... Fix filenames and dates as required by each supplier
reconciliation"). Picking a supplier (`selectSupplier()` in `client.js`,
the button row above the Files browser) calls `GET /files`, which now first
runs `sortIncomingFiles()` over the shared `Reconcile/Incoming` landing zone
(the same flat folder `invoice-intake/ingest.js`'s own
`copyReconcileAttachments()` drops a copy of any Excel/CSV email attachment
into) before listing what's in `Loaded`.

`recognizeIncomingFile()` is the "is this my file" test -- it reuses the
EXACT SAME parser that supplier's own `/…-reconcile` route already trusts
(`parseFoxitFile`/`parseAussieBroadbandFile`/`parseEasyDmarcFile`/
`parseHuntressFile`), rather than a separate filename-sniffing heuristic. A
parse failure just means "not this supplier's file" -- left alone for
another supplier's own button press, or a human, since Incoming is shared
by every supplier's own attachments at once. Only Foxit, Aussie Broadband,
EasyDMARC, and Huntress have this wired in (the four with a real parser at
all); every other supplier (Access4, Netsip, a custom-typed name, ...) is a
silent no-op here.

**Fixing the filename and date** means determining the right `Loaded/
<supplier>/<year>` folder and the right `"YYYY-MM "` filename prefix, same
convention every other file in `Loaded` already follows:

- **Foxit** -- content is authoritative, same self-heal
  `/foxit-reconcile` already applies to an UPLOADED file: `derivePeriodFromRows()`
  reads the real `end_period` off the parsed rows themselves.
- **Aussie Broadband / EasyDMARC / Huntress** -- none of these export
  FORMATS carry a usable period in their own content
  (`parse-aussie-broadband.js`'s own `from_date`/`to_date` is a wholesale
  billing CYCLE, not aligned to a calendar month; `parse-easydmarc.js` and
  `parse-huntress.js` have no date field at all), so these fall back to the
  Incoming file's own leading `"YYYY-MM-DD"` date --
  `invoice-intake/filename.js`'s own `buildFilename()` convention means
  every file it drops into Incoming already starts with a real date
  (`periodFromFilenamePrefix()`, the same leading-date regex
  `addFileToPeriods()` already uses for a Loaded file's own name). A file
  recognised as belonging to one of these suppliers but with NO such date
  prefix at all (e.g. a human dropped it into Incoming directly, bypassing
  Invoice Intake's own naming) is left in Incoming rather than guessed at
  -- there's nothing safe to derive a period from.

Confirmed live against the real Incoming folder (22 real files, none
belonging to any of the three suppliers) -- every one was correctly left
alone, no false positives.

The response's own `movedFromIncoming` array (`{ name, finalName, monthKey
}[]`) surfaces what moved on the page itself (a status line above the Files
browser), so a newly-sorted file doesn't just silently appear in the list
below with no explanation of where it came from.

## A file that fails to parse during reconciliation

By request ("A file that is not recognised when reconciling... should be
removed and dumped in the Supplier Docs/Reconcile/File Not Recognised
folder"; corrected from an initially-wrong "Supplier Docs/File Not
Recognised" location). Each of Foxit's, Aussie Broadband's, EasyDMARC's,
and Huntress's own `/…-reconcile` routes now wraps each file's PARSE call
(not its download) in its own try/catch -- a file that fails to parse (wrong format,
corrupt, a genuinely different supplier's export dropped in the wrong
folder, ...) is moved via `moveUnrecognisedFile()` to a flat `Supplier
Docs/Reconcile/File Not Recognised` (a sibling of `Reconcile/Loaded`/
`Reconcile/Incoming`, no per-supplier/year structure of its own), prefixed
with the supplier's own
name for traceability once it's out of its original folder (e.g. "Aussie
Broadband - some-bad-file.csv"). The rest of that period's files are still
reconciled normally -- one bad file no longer fails the whole request. The
response's own `notRecognised` array (`{ name, reason }[]`) surfaces this on
the page itself (a red note next to the supplier's own summary line), rather
than the file just silently vanishing from the period with no explanation.
Naturally idempotent -- once moved, a file is gone from `Loaded`, so it's
never encountered (or re-moved) again on a later reconcile.

A download failure (network, permissions, a transient SharePoint error) is
deliberately a DIFFERENT kind of problem and stays outside this try/catch --
it still fails the whole request, same as before this existed. Exclaimer has
no equivalent: its own files are read-only from Invoice Intake's own already-
filed tree (see below), never uploaded, renamed, or moved by this page --
its own per-invoice parse failures were already surfaced as their own
failed row (see "Exclaimer reconciliation" below), unchanged.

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

## EasyDMARC reconciliation

A pure IT Glue coverage + cost-recognition check, not a Cost/Sell margin
comparison -- EasyDMARC doesn't invoice per-domain line items, and clients
aren't billed directly for it (bundled into their Tech Cover Elite MSA): it's
a flat `$10/billable-domain/month` cost. `parse-easydmarc.js` reads the real
`paid_domain_list.csv` export (`Group Name;Domain;Domain Type;Type Change;
Previous Type;Type Change Date;Status;Removed Date;Billable Domain`) -- only
`Billable Domain: yes` rows are costed; `Group Name` is EasyDMARC's own
service-tier label (e.g. "Tech Cover Elite"), never a client identifier.

Each domain is looked up against IT Glue's own account-wide domain list (one
bulk `@dashboard/itglue-client` call, `fetchAllDomainsGroupedByOrg()`) -- a
domain IT Glue has never heard of is reported `missing`, flagged red. A
match's IT Glue organisation name is resolved to a real Autotask Company by
an EXACT name match (`listAll()`, never `resolveSingleCompany()` -- see that
file's own comment on why the wildcard search is the wrong fit), and results
are grouped by Client with a summed Cost, by request ("Group these by client
with list of domains and COST as a Sum of all").

## Exclaimer reconciliation

Reads real PDF invoices straight from Invoice Intake's own already-filed
tree (`Supplier Docs/Invoices/FILED/Exclaimer/<Year>/<Month>/`) -- nothing is
ever uploaded, renamed or moved for this supplier; `listExclaimerFiledPeriods()`
in `server.js` is a separate code path from every other supplier's own
Loaded/Incoming-based `listSupplierFiles()`. One PDF per client per month.

`parse-exclaimer.js` (`pdf-parse`, confirmed live these are real
text-based PDFs, not scans) reads the client name off the invoice's own "End
User" line, never the filename -- several real older invoices have no client
name in the filename at all. Also reads the product edition (Pro/Standard/
Management Cloud -- each its own per-user rate), invoiced user count, and the
Months/Net Amount line. Some invoices are a 12-month lump sum rather than
monthly -- by request, divided down to a monthly-equivalent cost
(`netAmount / months`) so every client reconciles on the same basis.

`reconcile-exclaimer.js` matches the client name to an Autotask Company by an
EXACT name match (same reasoning as EasyDMARC's own), then looks up that
company's own `"Exclaimer"`-named contract service line
(`contractServices.buildReport(monthKey, 'Exclaimer', companyName, true)`) for
Contract Units and Sell -- confirmed live this is genuinely mixed on this
account: some clients are billed `$0` (bundled into Tech Cover Elite, same as
EasyDMARC), others have a real non-zero Sell price. Cost is always the
invoice's own (monthly-equivalent) Net Amount, never Autotask's own Cost
field, same "the cost... I'm interested in is the cost that the supplier is
actually charging us, the Autotask cost can be excluded in all cases" rule
Foxit and Aussie Broadband also follow. A PDF that fails to parse is reported
as its own failed row (with the parse error and a link to the file) rather
than aborting the whole period.

## Huntress reconciliation

Same "flat per-unit cost recognition, no margin comparison" shape as
EasyDMARC -- confirmed live (Dec 2026) there is no Huntress/EDR contract
service line in Autotask at all: "Managed AV" is bundled per-USER into Tech
Cover Elite/Essentials, not billed per-endpoint, so there's no contract
quantity to compare an invoiced endpoint count against. `parse-huntress.js`
reads the real `billing breakdown.csv` export (`Product,Organization Name,
Organization Key,Quantity`) -- every row seen live so far is `Product: EDR`
(endpoint count); any other product named in a future export is counted but
left uncosted rather than guessed at (`uncostedCount`/`uncostedProducts` on
the response), same discipline EasyDMARC's own `COST_PER_DOMAIN` follows.
`$15/endpoint/month` "for now" (by request, Dec 2026).

Matching is by company NAME, not a `Name:<System>` UDF (none exists for
Huntress yet) -- confirmed live against the real Dec 2026 sample (47 real
organizations): an exact normalized match (same `&`/and-normalize as
`packages/client-summary/huntress.js`'s own, already proven live there)
resolves 45 of them with zero ambiguity; the other 2 ("Lenard's Chicken -
All Sites", "Sleepy's Pty Ltd") are real organizations with no 1:1 Autotask
company at all, reported `unmatched` -- same "show as no match... I will
fix" policy Aussie Broadband/Foxit already follow. The one real wrinkle on
this account is its own franchise "(HO)" naming convention (e.g. Huntress'
"Sleepy's Alexandria" vs Autotask's "Sleepy's Alexandria (HO)") --
`reconcile-huntress.js`'s own `stripHoSuffix()` fallback step handles
exactly this, after the exact match fails. A full bulk company fetch (once
per reconcile call) feeds this, rather than a per-row Autotask `eq` query --
`eq` is exact-string and wouldn't survive the "(HO)" suffix or the real
case difference ("Ambient iT" vs Autotask's "Ambient IT") at all. Results
are grouped by Client with a summed endpoint count and Cost, same shape as
EasyDMARC's own.

## Not built yet (deliberately)

Reading/parsing EVERY OTHER supplier's own file format and reconciling it --
Foxit, Aussie Broadband, EasyDMARC, Exclaimer and Huntress are the only ones
with real logic so far. Each remaining supplier (Netsip, Keeper Security,
SLIDE, TPG, TelcoInABox) is expected to be tackled one at a time,
once there's a real sample file to design against -- same "confirm against
real data before building" approach every existing one followed, and the
rest of this dashboard follows generally. There's still no generic plugin
framework for "a supplier's parser/reconciler" -- the five real
implementations differ enough in shape (Foxit matches by a UDF-resolved
client and sums seat counts; Aussie Broadband matches by a circuit id
embedded in Autotask and never resolves a client up front; EasyDMARC/
Exclaimer/Huntress all do a company-name match, but EasyDMARC compares
domains against IT Glue, Exclaimer compares seats against a contract line,
and Huntress has no contract line to compare against at all) that a
generalisation would mostly be gluing together things that only
coincidentally look similar -- worth revisiting if a sixth supplier's logic
turns out to be another close match to one of these.
