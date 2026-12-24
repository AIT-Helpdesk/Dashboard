// Supplier Reconciliation's own "is this file mine, and what period does
// it cover" test, duplicated here (not imported -- see sharepoint-
// client.js's own comment on why these two packages don't reach into each
// other's code) so invoice-intake/ingest.js's own copyReconcileAttachments()
// can route a freshly-arrived attachment straight to
// Supplier Docs/Reconcile/Loaded/<Supplier>/<Year> instead of staging it in
// Reconcile/Incoming, for any supplier this already covers (by request,
// Dec 2026 -- "have the Invoices-In handling put them in the right spot
// instead of... Incoming. Unidentified things can still be put in
// Incoming."). Keep this file's own supplier set/parsers in sync with
// supplier-reconcile/server.js's own FOXIT_SUPPLIER_NAME/
// AUSSIE_BROADBAND_SUPPLIER_NAME/EASYDMARC_SUPPLIER_NAME/
// SUPPLIER_FOLDER_NAME_OVERRIDES and its parse-foxit.js/
// parse-aussie-broadband.js/parse-easydmarc.js by hand if either ever
// changes -- there is no shared module backing both.
const XLSX = require('xlsx');
const { sanitisePart } = require('./filename.js');

const FOXIT_SUPPLIER_NAME = 'Foxit (from Pax8)';
const AUSSIE_BROADBAND_SUPPLIER_NAME = 'Aussie Broadband';
const EASYDMARC_SUPPLIER_NAME = 'EasyDMARC';
// Netsip and Manage Protect have NO parser at all (by request, Dec 2026:
// "can you put the Netsip files in their folders even though we haven't
// written a process for them yet" / "put the Manage Protect files into
// their folder too... Folder is Manage Protect") -- so unlike the three
// above, these are matched on the AI-EXTRACTED supplier text (extract.js's
// own "supplier" field, read from the document's own letterhead/branding)
// rather than a content parser. See matchSupplierByText() below.
const NETSIP_SUPPLIER_NAME = 'Netsip (Over the Wire)';
const MANAGE_PROTECT_SUPPLIER_NAME = 'Manage Protect';

// Mirrors supplier-reconcile/server.js's own SUPPLIER_FOLDER_NAME_OVERRIDES
// -- Netsip is the one supplier whose real SharePoint folder name differs
// from its display name ("list this as Netsip (Over the Wire)... set the
// folder just as Netsip", by request, Nov 2026). Getting this wrong would
// create a SECOND, wrong Netsip folder alongside the real one instead of
// filing into it. Manage Protect needs no override -- its display name
// and real folder name are the same (confirmed by request, Dec 2026).
const SUPPLIER_FOLDER_NAME_OVERRIDES = {
  [NETSIP_SUPPLIER_NAME]: 'Netsip',
};
function folderNameForSupplier(supplierName) {
  return SUPPLIER_FOLDER_NAME_OVERRIDES[supplierName] || sanitisePart(supplierName);
}

const DESTINATION_ROOT = 'Supplier Docs/Reconcile/Loaded';
function supplierFolderPath(supplierName, year) {
  return `${DESTINATION_ROOT}/${folderNameForSupplier(supplierName)}/${year}`;
}

// Same idempotent "YYYY-MM " filename prefix as supplier-reconcile/
// server.js's own monthPrefixedFilename() -- kept identical so a file
// landing here reads exactly the same way a file sortIncomingFiles()
// moved there by hand would.
function monthPrefixedFilename(year, month, originalName) {
  const prefix = `${year}-${String(month).padStart(2, '0')}`;
  if (new RegExp(`^${prefix}\\b`).test(originalName)) return originalName;
  return `${prefix} ${originalName}`;
}

// Defensive only -- a fresh email attachment is not expected to already
// carry either prefix, unlike a file that's already been through an
// Incoming stop (which IS where supplier-reconcile/server.js's own
// identical stripLeadingDatePrefix() needs this). Kept for parity/safety
// at negligible cost.
function stripLeadingDatePrefix(name) {
  return name.replace(/^\d{4}-\d{2}-\d{2},\s*/, '').replace(/^\d{4}-\d{2}\s+/, '');
}

// ---- Content-based recognition (Foxit/Aussie Broadband/EasyDMARC) -------
// Exact copies of supplier-reconcile/parse-foxit.js, parse-aussie-
// broadband.js, and parse-easydmarc.js's own parse functions -- see this
// file's header comment on why duplicated rather than shared. Only the
// pieces this file actually needs are copied (Foxit's derivePeriodFromRows
// too, since it's the only one of the three with a content-based period).

function parseFoxitFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw
    .filter((r) => r.company_id && r.type)
    .map((r) => ({
      type: (r.type || '').trim().toLowerCase(),
      endPeriod: r.end_period || null,
    }));

  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real Pax8 Foxit export (expects columns like company_id, type, quantity, start_period, end_period)?');
  }
  return rows;
}

function dmyToMonthKey(dmy) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(dmy || '');
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}`;
}

function derivePeriodFromRows(rows) {
  const counts = new Map();
  for (const r of rows) {
    if (r.type !== 'subscription') continue;
    const key = dmyToMonthKey(r.endPeriod);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (counts.size === 0) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

function parseAussieBroadbandFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw.filter((r) => r.ItemDescription || r['AVC/OVC']);
  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real Aussie Broadband/Carbon export (expects columns like "AVC/OVC", ItemDescription, ItemAmount)?');
  }
  return rows;
}

function parseEasyDmarcFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw
    .map((r) => r.Domain || r.domain_name || r.domain || null)
    .filter(Boolean);
  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real EasyDMARC domain export (expects a Domain/domain_name column)?');
  }
  return rows;
}

// Tries each known parser-backed supplier in turn -- a parse SUCCESS is
// the signal (same "parse success = this is mine" test supplier-
// reconcile/server.js's own recognizeIncomingFile() already trusts), a
// parse FAILURE (thrown error) just means "not this supplier", never a
// hard error here. Foxit's own export carries its real period directly
// (derivePeriodFromRows, from end_period); Aussie Broadband and EasyDMARC
// do NOT (no EasyDMARC date field at all; Aussie Broadband's own from/to
// is a billing CYCLE, not a calendar month) -- callers must supply a
// period for those two from elsewhere (ingest.js uses the SAME AI-
// extracted document date it already computes for the Incoming-fallback
// filename). Returns `{ supplierName, monthKey }` (monthKey null for
// Aussie Broadband/EasyDMARC, pending the caller's own period) or null if
// nothing recognised it at all.
function recognizeByContent(buffer) {
  try {
    const rows = parseFoxitFile(buffer);
    return { supplierName: FOXIT_SUPPLIER_NAME, monthKey: derivePeriodFromRows(rows) || null };
  } catch {}
  try {
    parseAussieBroadbandFile(buffer);
    return { supplierName: AUSSIE_BROADBAND_SUPPLIER_NAME, monthKey: null };
  } catch {}
  try {
    parseEasyDmarcFile(buffer);
    return { supplierName: EASYDMARC_SUPPLIER_NAME, monthKey: null };
  } catch {}
  return null;
}

// Netsip and Manage Protect have no parser (see their own constants'
// comment above), so these match on the AI-extracted "supplier" text
// instead -- Netsip trades under its parent "Over the Wire" too (this
// package's own extract.js already reads trading names off a document's
// letterhead, see sharedExtractionRules()'s own comment on that), so
// either word matches. Deliberately narrow (specific, already-confirmed
// real names) rather than any broader fuzzy-matching heuristic.
const TEXT_MATCHED_SUPPLIERS = [
  { supplierName: NETSIP_SUPPLIER_NAME, aliases: ['netsip', 'over the wire'] },
  { supplierName: MANAGE_PROTECT_SUPPLIER_NAME, aliases: ['manage protect'] },
];
function matchSupplierByText(extractedSupplierText) {
  const text = (extractedSupplierText || '').toLowerCase();
  for (const { supplierName, aliases } of TEXT_MATCHED_SUPPLIERS) {
    if (aliases.some((a) => text.includes(a))) return supplierName;
  }
  return null;
}

module.exports = {
  FOXIT_SUPPLIER_NAME,
  AUSSIE_BROADBAND_SUPPLIER_NAME,
  EASYDMARC_SUPPLIER_NAME,
  NETSIP_SUPPLIER_NAME,
  MANAGE_PROTECT_SUPPLIER_NAME,
  supplierFolderPath,
  monthPrefixedFilename,
  stripLeadingDatePrefix,
  recognizeByContent,
  matchSupplierByText,
};
