# Microsoft 365 Audit Analysis

A technician uploads one or more Microsoft Purview audit CSV exports for
one investigation, the system deterministically parses and analyses the
activity, and the technician reviews/edits two separate outputs: a
strictly factual Client Activity Report and an Internal Technical
Assessment (never auto-included in the client export). Built from a
client-supplied specification -- see this package's own `routes/*.js`
comments for where a real sample export disagreed with that
specification's own field names.

Scope changes from the written spec, confirmed by Amber in conversation:
**no PDF export anywhere** (both reports will be on-screen with a
richly-formatted Copy action instead, Phase C); the page is **open to
all authenticated staff** (no `restrictedTo`); original uploaded files
are **archived to SharePoint** at `Client Docs/Client Job Files/
_{letter bucket}/{Client Name}/Purview Exports/{filename}`, never
duplicated as a local database BLOB.

## Status: Phase A built (upload, parse, persist, Analysis tab)

Not yet built: `analysis/*` pattern detectors (Phase B -- findings/
finding_events exist in the schema but nothing populates them yet),
`narrative/*` AI report generation and the Client Report/Internal
Assessment tabs (Phase C, currently "Coming soon" placeholders),
`activity_log`-of-everything and a final security/isolation pass (Phase
D). See the plan this was built from for the full build order.

## Real Purview CSV schema, confirmed live against two real sample exports

The spec's own field list doesn't match the real export exactly --
reconciled against two real files (one `FileDownloaded`-heavy bulk-ZIP
case, 1,225 rows; one mixed-activity case, 318 rows) before writing
`ingest/field-extractor.js`, not guessed from the spec text alone:

- Top-level CSV columns are only `RecordId, CreationDate, RecordType,
  Operation, UserId, AuditData, AssociatedAdminUnits,
  AssociatedAdminUnitsNames` -- almost everything else (ClientIP,
  ObjectId, Workload, SourceFileName, ...) lives inside the `AuditData`
  JSON cell, not as its own CSV column.
- `CreationDate` carries a **trailing space** and a 7-digit sub-second
  fraction (e.g. `"2026-12-03T20:02:40.0000000Z "`) -- confirmed live
  that the untrimmed value throws `RangeError: Invalid time value` from
  `new Date()`, which would have silently failed every single event's
  own timestamp. Always trimmed before parsing (`field-extractor.js`'s
  own `parseCreationDateUtc()`).
- `RecordType` is a **numeric code** (e.g. `14`), never the human name --
  confirmed against the official Microsoft `AuditLogRecordType` enum
  (`ingest/record-type-labels.js`, read verbatim off Microsoft's own
  docs, not guessed) and cross-checked against both real files' own
  `Operation` values (e.g. code `15` = `AzureActiveDirectoryStsLogon`,
  and every one of that code's real rows was `UserLoggedIn`). A code not
  in that table shows as the raw number, never an invented label.
- The spec's "DeviceName" is the real field `DeviceDisplayName`;
  "DeviceId" lives **nested** at `AuditData.AppAccessContext.DeviceId`
  (an empty string, not absent, when not established -- treated as
  missing); "SharingType"/"TargetUserOrGroupName" map to the real fields
  `SharingLinkScope`/(not present in either real sample, but still
  checked for).
- Confirmed live: `RecordId` (top-level) always equals `AuditData.Id`,
  and top-level `CreationDate` always equals `AuditData.CreationTime` +
  `"Z"` -- `field-extractor.js` reads the simpler top-level columns for
  both rather than requiring `AuditData` to have parsed successfully
  just to get a timestamp or an id.

## Cross-file dedupe

`ingest/normalize.js` dedupes by Purview's own `RecordId` only, within
one investigation, never a looser match -- two overlapping exports for
the same investigation can genuinely contain the identical real event
twice. Verified live: re-uploading the same file into an investigation
that already has it skips every event as a duplicate, inserts nothing
new.

## SharePoint archive, not a local BLOB

By request ("no need for the Blob... can't a file just be analysed when
loaded on request?") -- the original CSV is parsed once from the
in-memory multer buffer, uploaded to SharePoint, and only the resulting
`sharepoint_web_url` is kept in `source_files` (`routes/upload.js`).
`client-folder-bucket.js`'s `resolveClientFolderPath()` is genuinely new
code -- confirmed live (full repo + git-history search) that no
client-name-to-folder resolver existed anywhere in this codebase before
it. Reuses the same `AZURE_INVOICE_INTAKE_SP_*` credentials/site
`@dashboard/invoice-intake` and `@dashboard/supplier-reconcile` already
use (confirmed supplier-reconcile already points at this exact site for
its own "Supplier Docs" folder) -- "Client Docs" is just another
top-level folder there, not a separate Entra app registration.

The database (`db.js`) still holds everything else that genuinely can't
be "just re-read the file": parsed events (so multiple files merge once,
not on every page view), findings and their evidence links (stable over
time, so a later code change never silently reshapes a past
investigation's findings), the two report drafts and technician notes
(edited content that has to persist between visits), and the AI-call/
activity audit logs (inherently historical records).

## Timezone conversion

`ingest/timezone.js` is a general IANA-timezone converter
(`Intl.DateTimeFormat`), deliberately NOT this dashboard's existing
`aestToUtcIso()`/`todayAestKey()` helpers (`@dashboard/autotask-client`)
-- those are hardcoded to this dashboard's own fixed +10h AEST
convention and never DST-aware; this feature needs the technician's own
selectable reporting timezone (spec section 2, default
`Australia/Brisbane`). No new dependency -- confirmed no
`luxon`/`dayjs`/`date-fns`/`moment` exists anywhere in this repo.

## Analysis tab

Summary cards and a filterable event table, computed in JS over the
full in-memory event list for one investigation (hundreds to low
thousands of rows per investigation, confirmed against both real
samples) rather than a dynamic SQL WHERE clause -- revisit only if a
genuinely large investigation shows this doesn't hold. "View Evidence"
is a shared modal (same `.history-modal-overlay` convention
`@dashboard/contract-checks` already uses) showing the raw CSV row and
raw `AuditData` JSON verbatim, always via `escapeHtml()`, never
`innerHTML` from event content (spec section 12's untrusted-content
handling).
