// Supplier Reconciliation -- step one of a longer-term process ("for the
// moment, allow the upload of a file... let's slowly expand from there"):
// upload a supplier's spreadsheet/PDF (statement, usage report, etc.) and
// file it in SharePoint under Shared Documents/Supplier Docs/Reconcile/
// <Supplier>/<Year>, so it's somewhere a human (or a later automated
// step) can reconcile it against the matching Autotask contract. No
// parsing/reconciliation logic lives here yet -- this package only
// uploads and logs, same scope the brief itself asked for.
const express = require('express');
const multer = require('multer');
const sp = require('./sharepoint-client.js');
const db = require('./db.js');
const { getClient, listAll, getCompanyUdfValueToNameMap } = require('@dashboard/autotask-client');
const contractServices = require('@dashboard/contract-services');
const { parseFoxitFile, derivePeriodFromRows } = require('./parse-foxit.js');
const { foxitQuantityByCompanyId, currentFoxitContractSnapshot, foxitMarginStatus, MIN_MARKUP_PERCENT } = require('./reconcile-foxit.js');
const { parseAussieBroadbandFile } = require('./parse-aussie-broadband.js');
const { reconcileAussieBroadband, MIN_MARKUP_PERCENT: AB_MIN_MARKUP_PERCENT } = require('./reconcile-aussie-broadband.js');
const { parseEasyDmarcFile } = require('./parse-easydmarc.js');
const { reconcileEasyDmarc, groupEasyDmarcByClient, COST_PER_DOMAIN: EASYDMARC_COST_PER_DOMAIN } = require('./reconcile-easydmarc.js');
const { parseExclaimerPdf } = require('./parse-exclaimer.js');
const { groupExclaimerInvoicesByCompany, reconcileExclaimerGroup, MIN_MARKUP_PERCENT: EXCLAIMER_MIN_MARKUP_PERCENT } = require('./reconcile-exclaimer.js');
const { parseHuntressFile } = require('./parse-huntress.js');
const { reconcileHuntress, groupHuntressByClient, FALLBACK_COST_PER_ENDPOINT: HUNTRESS_FALLBACK_COST_PER_ENDPOINT } = require('./reconcile-huntress.js');
const { parseHuntressInvoicePdf } = require('./parse-huntress-invoice.js');
const itglue = require('@dashboard/itglue-client');

// 15MB matches @dashboard/vicyber-reports' own multer config, the other
// spreadsheet-upload page on this dashboard -- comfortably covers a real
// supplier statement (spreadsheet or PDF) with room to spare.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const router = express.Router();

// "Loaded" -- confirmed live (Nov 2026): the original bare
// "Supplier Docs/Reconcile/<Supplier>/<Year>" tree was moved here by hand,
// alongside a new sibling "Supplier Docs/Reconcile/Incoming" (a flat
// landing zone Invoice Intake drops a copy of any Excel/CSV email
// attachment into -- see invoice-intake/ingest.js). Dashboard uploads
// always go under Loaded, never Incoming.
const DESTINATION_ROOT = 'Supplier Docs/Reconcile/Loaded';

// A flat sibling of Reconcile/Loaded and Reconcile/Incoming -- by request
// ("A file that is not recognised when reconciling... should be removed
// and dumped in the Supplier Docs/Reconcile/File Not Recognised folder";
// corrected from an initially-wrong "Supplier Docs/File Not Recognised"
// location). No per-supplier/year structure, same "flat landing zone for a
// human to sort out" convention Reconcile/Incoming already follows -- see
// moveUnrecognisedFile() below for how a file actually ends up here.
const NOT_RECOGNISED_PATH = 'Supplier Docs/Reconcile/File Not Recognised';

// Same path invoice-intake/ingest.js's own copyReconcileAttachments() uses
// (a plain string constant, not imported -- see sharepoint-client.js's own
// comment on why this package doesn't reach into invoice-intake's). A
// flat landing zone shared by EVERY supplier's own Excel/CSV email
// attachments -- sortIncomingFiles() below is what actually sorts a given
// supplier's own files out of it into Loaded/<supplier>/<year>.
const RECONCILE_INCOMING_PATH = 'Supplier Docs/Reconcile/Incoming';

// The suppliers named in the original brief, kept in that order -- shown
// first in the page's own supplier picker, ahead of anything typed since
// (db.js's own listKnownSuppliers()). Typing any OTHER name is always
// allowed too (see client.js) -- this list exists to make the common
// cases one click, not to gate which suppliers can be used.
const STARTER_SUPPLIERS = [
  'Access4',
  'Aussie Broadband',
  'Foxit (from Pax8)',
  'Netsip (Over the Wire)',
  'EasyDMARC',
  'Exclaimer',
  'Huntress',
  'Keeper Security',
  'SLIDE',
  'TPG',
  'TelcoInABox',
  'Manage Protect',
];

// The one supplier with real reconciliation logic so far -- matched
// against db.js's own `supplier` column (exactly as typed/picked on the
// upload form), not a separate id.
const FOXIT_SUPPLIER_NAME = 'Foxit (from Pax8)';
const AUSSIE_BROADBAND_SUPPLIER_NAME = 'Aussie Broadband';
const EASYDMARC_SUPPLIER_NAME = 'EasyDMARC';
const EXCLAIMER_SUPPLIER_NAME = 'Exclaimer';
const HUNTRESS_SUPPLIER_NAME = 'Huntress';

// Exclaimer's real source is ALREADY filed elsewhere -- Invoice Intake's
// own Supplier Docs/Invoices/FILED/Exclaimer/<Year>/<Month>/ tree (one PDF
// per client per month), not this package's own Loaded/Incoming upload
// flow -- by request (Nov 2026), "let's see if we can get Exclaimer
// reconciliation inputs from the PDFs in Supplier Docs/Invoices/FILED/
// Exclaimer". Read-only: nothing is ever uploaded, renamed or moved here.
const EXCLAIMER_FILED_ROOT = 'Supplier Docs/Invoices/FILED/Exclaimer';

// A supplier's own folder name is usually just its display name, sanitised
// -- Netsip is the one exception (by request, Nov 2026: "list this as
// Netsip (Over the Wire)... set the folder just as Netsip").
const SUPPLIER_FOLDER_NAME_OVERRIDES = {
  'Netsip (Over the Wire)': 'Netsip',
};
function folderNameForSupplier(supplierName) {
  return SUPPLIER_FOLDER_NAME_OVERRIDES[supplierName] || sanitisePathPart(supplierName);
}

// Every supplier files under its own Year subfolder -- Loaded/<supplier>/<year>/
// -- including EasyDMARC (by request, Nov 2026: reversing an earlier "no
// Year folder needed" direction). Netsip's own Year folder has a further
// Client subfolder level underneath (by request -- "there are a lot of
// files per month... breaking them down... by client"), but that's never
// built here: listSupplierFiles() discovers however deep a supplier's own
// files actually sit by recursing into real folders, so this function only
// ever needs to name the Year level.
function supplierFolderPath(supplierName, year) {
  return `${DESTINATION_ROOT}/${folderNameForSupplier(supplierName)}/${year}`;
}

const ACCEPTED_EXTENSIONS = new Set(['pdf', 'xlsx', 'xls', 'csv']);
function extensionOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

// Strips characters invalid in a SharePoint folder/file name -- same set
// invoice-intake/filename.js's own sanitisePart() strips, copied rather
// than imported (see sharepoint-client.js's own comment on why this
// package doesn't reach into invoice-intake's).
function sanitisePathPart(s) {
  return String(s || '')
    .replace(/[/\\:*?"<>|]/g, '')
    .trim();
}

// Appends " (2)", " (3)", ... until free -- same dedupe invoice-intake's
// own filename.js uses, copied for the same "small enough to duplicate,
// not worth a shared package" reason as sharepoint-client.js.
function dedupeFilename(desiredName, existingNames) {
  const existingLower = new Set(existingNames.map((n) => n.toLowerCase()));
  if (!existingLower.has(desiredName.toLowerCase())) return desiredName;
  const dotIndex = desiredName.lastIndexOf('.');
  const base = dotIndex > 0 ? desiredName.slice(0, dotIndex) : desiredName;
  const ext = dotIndex > 0 ? desiredName.slice(dotIndex) : '';
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!existingLower.has(candidate.toLowerCase())) return candidate;
  }
  throw new Error(`Could not find a free filename for "${desiredName}" after 999 attempts.`);
}

// Moves a file that failed to parse during reconciliation out of
// Loaded/<supplier>/<year> and into the flat NOT_RECOGNISED_PATH above --
// by request, so a genuinely unreadable/wrong-format file doesn't keep
// breaking reconciliation for the rest of its period every time it's run,
// and isn't left sitting unexplained among good files. Prefixed with the
// supplier's own name (the destination folder is flat, with no
// supplier/year structure of its own, so this is the only thing that keeps
// a file's origin visible once it's moved) -- the Year/Month is usually
// already in the original name via monthPrefixedFilename()'s own
// convention, so isn't re-added here. Logged either way; a failure to move
// (the file already being gone, a transient SharePoint error, ...) is
// swallowed, not thrown -- this is a side effect of reconciliation, and
// must never turn a would-be-successful reconcile of every OTHER file in
// the period into a hard failure just because the cleanup step itself
// couldn't complete.
async function moveUnrecognisedFile(driveId, sourceFolderPath, supplierName, fileName, reason) {
  try {
    const destFolderId = await sp.ensureFolderPath(driveId, NOT_RECOGNISED_PATH);
    const existingNames = (await sp.listFolderChildren(driveId, NOT_RECOGNISED_PATH)).map((f) => f.name);
    const desiredName = `${sanitisePathPart(supplierName)} - ${fileName}`;
    const finalName = dedupeFilename(desiredName, existingNames);
    await sp.moveFile(driveId, sourceFolderPath, fileName, destFolderId, finalName);
    console.error(`Supplier Reconciliation: "${fileName}" (${supplierName}) not recognised -- moved to "${NOT_RECOGNISED_PATH}/${finalName}": ${reason}`);
  } catch (err) {
    console.error(`Supplier Reconciliation: "${fileName}" (${supplierName}) not recognised, but failed to move it out of the way:`, err.response?.data || err.message);
  }
}

// Strips a leading "YYYY-MM-DD, " (invoice-intake's own buildFilename()
// date-separator convention, see that package's filename.js -- every file
// it drops into Reconcile/Incoming starts this way) or a plain "YYYY-MM "
// (this package's own monthPrefixedFilename() convention, in case a file
// was already partly normalised) before re-applying the correct "YYYY-MM "
// prefix -- used only by sortIncomingFiles() below, never for an upload
// through the normal form (stripMonthPrefix() above already covers that
// simpler, single-prefix case).
function stripLeadingDatePrefix(name) {
  return name.replace(/^\d{4}-\d{2}-\d{2},\s*/, '').replace(/^\d{4}-\d{2}\s+/, '');
}

// Same regex addFileToPeriods() above already uses to read a "YYYY-MM"
// period straight off a Loaded file's own name -- reused here to read the
// same thing off an Incoming file's own leading "YYYY-MM-DD" date
// (invoice-intake's own buildFilename() convention). This is the only
// period signal available at all for Aussie Broadband/EasyDMARC once a
// file is still sitting in Incoming -- neither export FORMAT carries a
// usable period in its own content (parse-aussie-broadband.js's own
// from_date/to_date is a wholesale billing CYCLE, not aligned to a
// calendar month; parse-easydmarc.js has no date field at all) -- so
// unlike Foxit (derivePeriodFromRows(), content-authoritative), these two
// fall back to whatever date invoice-intake's own extraction already put
// on the file.
function periodFromFilenamePrefix(name) {
  const m = /^(\d{4})-(\d{2})\b/.exec(name);
  return m ? { year: m[1], month: m[2], monthKey: `${m[1]}-${m[2]}` } : null;
}

// Per-supplier "is this my file, and what period does it belong to" --
// used only by sortIncomingFiles() below. Reuses the EXACT same parser
// each supplier's own /…-reconcile route already trusts as the "do I
// recognise this" test, rather than a separate filename-sniffing
// heuristic -- a parse failure here means simply "not this supplier's
// file", not an error (the caller treats it that way, see
// sortIncomingFiles()). Returns `{ year, month, monthKey }` when a period
// could be determined, or `{ year: null, month: null, monthKey: null }`
// when the file parses but no period can be determined either way -- the
// caller leaves that one in Incoming rather than guess where to file it.
function recognizeIncomingFile(supplierName, buffer, originalName) {
  if (supplierName === FOXIT_SUPPLIER_NAME) {
    const rows = parseFoxitFile(buffer); // throws if not a real Foxit export
    const monthKey = derivePeriodFromRows(rows);
    return monthKey ? { year: monthKey.slice(0, 4), month: monthKey.slice(5, 7), monthKey } : { year: null, month: null, monthKey: null };
  }
  if (supplierName === AUSSIE_BROADBAND_SUPPLIER_NAME) {
    parseAussieBroadbandFile(buffer); // throws if not a real Aussie Broadband/Carbon export
    return periodFromFilenamePrefix(originalName) || { year: null, month: null, monthKey: null };
  }
  if (supplierName === EASYDMARC_SUPPLIER_NAME) {
    parseEasyDmarcFile(buffer); // throws if not a real EasyDMARC export
    return periodFromFilenamePrefix(originalName) || { year: null, month: null, monthKey: null };
  }
  if (supplierName === HUNTRESS_SUPPLIER_NAME) {
    parseHuntressFile(buffer); // throws if not a real Huntress billing export
    // Same reasoning as Aussie Broadband/EasyDMARC above -- Huntress's own
    // export carries no date/period field at all, so the only period
    // signal available is the Incoming file's own leading "YYYY-MM-DD"
    // date (invoice-intake's own buildFilename() convention).
    return periodFromFilenamePrefix(originalName) || { year: null, month: null, monthKey: null };
  }
  return null; // no parser for this supplier at all -- nothing to recognise
}

// Before listing a supplier's own Loaded files (GET /files below), sort
// any of ITS OWN files currently sitting in the shared Reconcile/Incoming
// landing zone into Loaded/<supplier>/<year>, with a corrected filename --
// by request ("When a Supplier button is pressed, check the Incoming
// folder and move new files for this supplier to their right place in
// Loaded/{Supplier}... Fix filenames and dates as required by each
// supplier reconciliation"). Only for suppliers with a real parser (Foxit/
// Aussie Broadband/EasyDMARC, per recognizeIncomingFile() above) -- every
// other supplier (Access4, Netsip, a custom-typed name, ...) has no
// parser to recognise a file by, so this is a silent no-op for them; a
// file that belongs to one of THOSE still just sits in Incoming until a
// human sorts it, unchanged. A file this call doesn't recognise (wrong
// supplier, genuinely unrecognisable by ANYONE, or recognised but with no
// determinable period) is simply left alone, never moved to
// NOT_RECOGNISED_PATH from here -- that only ever happens to a file
// that's ALREADY in Loaded and fails to parse there (see
// moveUnrecognisedFile() above); a shared Incoming folder legitimately
// holds files belonging to several different suppliers at once, so "this
// supplier's button didn't claim it" is the normal case for most files
// in it, not a problem to flag.
async function sortIncomingFiles(driveId, supplierName) {
  if (![FOXIT_SUPPLIER_NAME, AUSSIE_BROADBAND_SUPPLIER_NAME, EASYDMARC_SUPPLIER_NAME, HUNTRESS_SUPPLIER_NAME].includes(supplierName)) return [];

  let incomingFiles;
  try {
    incomingFiles = (await sp.listFolderChildren(driveId, RECONCILE_INCOMING_PATH)).filter((f) => !f.folder && ACCEPTED_EXTENSIONS.has(extensionOf(f.name)));
  } catch (err) {
    if (err.response?.status === 404) return []; // Incoming doesn't exist yet -- nothing to sort
    throw err;
  }
  if (incomingFiles.length === 0) return [];

  const moved = [];
  for (const file of incomingFiles) {
    let buffer;
    try {
      buffer = await sp.downloadFile(driveId, RECONCILE_INCOMING_PATH, file.name);
    } catch (err) {
      console.error(`Supplier Reconciliation: could not download Incoming/"${file.name}" while sorting for "${supplierName}":`, err.response?.data || err.message);
      continue;
    }

    let recognized;
    try {
      recognized = recognizeIncomingFile(supplierName, buffer, file.name);
    } catch {
      continue; // not this supplier's file -- leave it for another supplier's own button, or a human
    }
    if (!recognized || !recognized.monthKey) {
      if (recognized) {
        console.error(`Supplier Reconciliation: Incoming/"${file.name}" recognised as "${supplierName}" but has no determinable period -- left in Incoming for a human to sort.`);
      }
      continue;
    }

    const { year, month, monthKey } = recognized;
    try {
      const folderPath = supplierFolderPath(supplierName, year);
      const destFolderId = await sp.ensureFolderPath(driveId, folderPath);
      const existingNames = (await sp.listFolderChildren(driveId, folderPath)).map((f) => f.name);
      const desiredName = monthPrefixedFilename(year, month, stripLeadingDatePrefix(file.name));
      const finalName = dedupeFilename(desiredName, existingNames);
      await sp.moveFile(driveId, RECONCILE_INCOMING_PATH, file.name, destFolderId, finalName);
      console.log(`Supplier Reconciliation: sorted Incoming/"${file.name}" -> Loaded/${folderNameForSupplier(supplierName)}/${year}/"${finalName}" (${supplierName}, ${monthKey}).`);
      moved.push({ name: file.name, finalName, monthKey });
    } catch (err) {
      console.error(`Supplier Reconciliation: recognised Incoming/"${file.name}" as "${supplierName}" (${monthKey}) but failed to move it:`, err.response?.data || err.message);
    }
  }
  return moved;
}

// Prefixes "YYYY-MM " onto the uploaded filename, by request -- no
// separate per-month SharePoint folder ("I don't want separate folders
// per month though"), the month lives in the document name itself
// instead, numeric not a month name. Lets the Dashboard later group a
// supplier's files by Year/Month straight off the real filenames in
// SharePoint, which also survives backloading old files whose upload
// DATE would otherwise say nothing true about which period they cover.
// Idempotent -- a file already named with that exact prefix (someone
// re-uploading something already correctly named) is left alone rather
// than double-prefixed.
function monthPrefixedFilename(year, month, originalName) {
  const prefix = `${year}-${String(month).padStart(2, '0')}`;
  if (new RegExp(`^${prefix}\\b`).test(originalName)) return originalName;
  return `${prefix} ${originalName}`;
}

// Removes any existing "YYYY-MM " prefix -- used before re-applying a
// CORRECTED one (see the Foxit self-healing rename in /upload and
// /foxit-reconcile below), so a file never ends up double- or
// wrongly-prefixed.
function stripMonthPrefix(name) {
  return name.replace(/^\d{4}-\d{2}\s+/, '');
}

// Every real file SharePoint has for this supplier, grouped into periods
// by each filename's own "YYYY-MM" prefix (monthPrefixedFilename() above)
// -- by request, this is the authoritative "what files exist" view, not
// db.js's own upload log (which only knows about Dashboard-driven
// uploads; a file moved/placed there by hand, e.g. out of
// Reconcile/Incoming, is invisible to that log but must still show up
// here). A file with no recognizable prefix (pre-dating this convention,
// or never renamed) lands in its own `monthKey: null` "unknown period"
// group rather than being dropped -- still listed, just not groupable or
// reconcilable by period until it's renamed. Newest period first.
function addFileToPeriods(periods, file, fallbackYear) {
  const m = /^(\d{4})-(\d{2})\b/.exec(file.name);
  const key = m ? `${m[1]}-${m[2]}` : 'unknown';
  if (!periods.has(key)) {
    periods.set(key, { year: m ? m[1] : fallbackYear, month: m ? m[2] : null, monthKey: m ? key : null, files: [] });
  }
  periods.get(key).files.push({ name: file.name, webUrl: file.webUrl, size: file.size, clientFolder: file.clientFolder || null });
}

// Recurses into however many real folder levels a supplier actually uses
// (Netsip's own Year folder has a further Client level; every other
// supplier has none) -- `child.folder` is Graph's own facet, present only
// on folders, so this never needs to guess or try-and-catch its way
// through an unknown depth. `parentFolderName` carries the name of
// whichever folder is the file's own IMMEDIATE parent, but only when
// that's a level DEEPER than the Year folder itself (i.e. a Client
// folder, for Netsip) -- stays null for every other supplier, whose files
// sit directly in the Year folder with no such distinction. Used for the
// month-to-month churn markers in the Files browser (by request, Nov
// 2026): matching "the same client" by which folder a file sits in,
// never by its own filename (which varies -- invoice numbers, occasional
// "(2)" suffixes).
async function collectFilesRecursively(driveId, folderPath, parentFolderName = null) {
  const children = await sp.listFolderChildren(driveId, folderPath);
  const files = [];
  for (const child of children) {
    if (child.folder) {
      files.push(...(await collectFilesRecursively(driveId, `${folderPath}/${child.name}`, child.name)));
    } else {
      files.push({ ...child, clientFolder: parentFolderName });
    }
  }
  return files;
}

// Exclaimer's own TRUE period is each invoice's own subscription START
// date (parse-exclaimer.js's own `periodMonthKey`) -- never the Year/Month
// folder it happens to be filed under. Confirmed live (Nov 2026, "the
// invoice filing is based on invoice date... we are going to have to use
// the content and base it on start dates"): Invoice Intake files by
// invoice/received date, which is NOT the same thing as which billing
// period an invoice covers -- two "duplicate-looking" same-folder
// invoices turned out to be a client switching from monthly to annual
// billing mid-cycle, where the new annual invoice's own start date is
// literally the day after the old monthly invoice's own end date (so by
// content they belong to two different, correct periods, Sep and Oct --
// folder-based grouping had wrongly put them both in Oct).
//
// This means building the periods list requires parsing every real PDF
// up front (not just reading folder/file names, which is all every other
// supplier's own Files browser needs) -- cached for
// EXCLAIMER_INVOICES_CACHE_TTL_MS, same reasoning/shape as
// @dashboard/autotask-client's own getCompanyUdfValueToNameMap() cache,
// so a Files-browser visit and a Reconcile click moments later don't each
// re-parse the whole real set from scratch.
const EXCLAIMER_INVOICES_CACHE_TTL_MS = 20 * 60 * 1000;
let exclaimerInvoicesCache = null; // { data, expiresAt }
let exclaimerInvoicesInFlight = null;

async function fetchAllExclaimerInvoices() {
  const driveId = await sp.resolveDriveId();
  let years;
  try {
    years = await sp.listFolderChildren(driveId, EXCLAIMER_FILED_ROOT);
  } catch (err) {
    if (err.response?.status === 404) return [];
    throw err;
  }
  const items = [];
  for (const year of years.filter((y) => y.folder)) {
    const months = await sp.listFolderChildren(driveId, `${EXCLAIMER_FILED_ROOT}/${year.name}`);
    for (const month of months.filter((m) => m.folder && /^\d{2}$/.test(m.name))) {
      const folderPath = `${EXCLAIMER_FILED_ROOT}/${year.name}/${month.name}`;
      const files = (await sp.listFolderChildren(driveId, folderPath)).filter((f) => !f.folder && /\.pdf$/i.test(f.name));
      for (const file of files) {
        try {
          const buffer = await sp.downloadFile(driveId, folderPath, file.name);
          const invoice = await parseExclaimerPdf(buffer);
          items.push({ invoice, fileName: file.name, fileUrl: file.webUrl, folderPath, parseError: null });
        } catch (err) {
          console.error(`Supplier Reconciliation: Exclaimer invoice "${file.name}" failed:`, err.message);
          items.push({ invoice: null, fileName: file.name, fileUrl: file.webUrl, folderPath, parseError: err.message });
        }
      }
    }
  }

  // A real invoice occasionally gets filed twice under a slightly
  // different name (confirmed live, same invoice number both times,
  // e.g. Blake Sign Co #2296028, Uniq You #2382172) -- kept once.
  const seenInvoiceNumbers = new Set();
  return items.filter((item) => {
    if (!item.invoice?.invoiceNumber) return true;
    if (seenInvoiceNumbers.has(item.invoice.invoiceNumber)) return false;
    seenInvoiceNumbers.add(item.invoice.invoiceNumber);
    return true;
  });
}

async function getAllExclaimerInvoices() {
  if (exclaimerInvoicesCache && Date.now() < exclaimerInvoicesCache.expiresAt) return exclaimerInvoicesCache.data;
  if (!exclaimerInvoicesInFlight) {
    exclaimerInvoicesInFlight = fetchAllExclaimerInvoices()
      .then((data) => {
        exclaimerInvoicesCache = { data, expiresAt: Date.now() + EXCLAIMER_INVOICES_CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        exclaimerInvoicesInFlight = null;
      });
  }
  return exclaimerInvoicesInFlight;
}

async function listExclaimerFiledPeriods() {
  const items = await getAllExclaimerInvoices();
  const periods = new Map(); // monthKey (or 'unknown') -> { year, month, monthKey, files }
  for (const item of items) {
    const key = item.invoice?.periodMonthKey || 'unknown';
    if (!periods.has(key)) {
      const [year, month] = key === 'unknown' ? [null, null] : key.split('-');
      periods.set(key, { year, month, monthKey: key === 'unknown' ? null : key, files: [] });
    }
    periods.get(key).files.push({ name: item.fileName, webUrl: item.fileUrl, size: null, clientFolder: null });
  }
  return [...periods.values()].sort((a, b) => (b.monthKey || '').localeCompare(a.monthKey || ''));
}

// Huntress Labs Incorporated bills the whole MSP account as ONE line, not
// per end-client (see parse-huntress-invoice.js's own comment) -- so
// unlike Exclaimer's own fetchAllExclaimerInvoices(), only the real $/
// endpoint RATE is wanted here, not a reconciliation input. By request
// (Jan 2027): try the newest invoice first; if it can't be read, walk
// backward through PRIOR invoices (oldest-first within this loop's own
// newest-to-oldest folder order) until one parses -- "if an invoice can't
// be found, use whatever the price is on the latest prior invoice".
// HUNTRESS_FALLBACK_COST_PER_ENDPOINT (server.js's own route) is the last
// resort only, used when NOTHING in the whole filed history parses.
const HUNTRESS_INVOICES_ROOT = 'Supplier Docs/Invoices/FILED/Huntress Labs Incorporated';
const HUNTRESS_RATE_CACHE_TTL_MS = 20 * 60 * 1000;
let huntressRateCache = null; // { data, expiresAt }
let huntressRateInFlight = null;

async function fetchLatestHuntressRate() {
  const driveId = await sp.resolveDriveId();
  let years;
  try {
    years = await sp.listFolderChildren(driveId, HUNTRESS_INVOICES_ROOT);
  } catch (err) {
    if (err.response?.status === 404) return null;
    throw err;
  }
  const yearFolders = years.filter((y) => y.folder && /^\d{4}$/.test(y.name)).sort((a, b) => b.name.localeCompare(a.name));
  for (const year of yearFolders) {
    const months = await sp.listFolderChildren(driveId, `${HUNTRESS_INVOICES_ROOT}/${year.name}`);
    const monthFolders = months.filter((m) => m.folder && /^\d{2}$/.test(m.name)).sort((a, b) => b.name.localeCompare(a.name));
    for (const month of monthFolders) {
      const folderPath = `${HUNTRESS_INVOICES_ROOT}/${year.name}/${month.name}`;
      const files = (await sp.listFolderChildren(driveId, folderPath)).filter((f) => !f.folder && /\.pdf$/i.test(f.name));
      for (const file of files) {
        try {
          const buffer = await sp.downloadFile(driveId, folderPath, file.name);
          const parsed = await parseHuntressInvoicePdf(buffer);
          if (parsed) {
            return { unitPrice: parsed.unitPrice, monthKey: `${year.name}-${month.name}`, fileName: file.name, fileUrl: file.webUrl };
          }
        } catch (err) {
          console.error(`Supplier Reconciliation: Huntress invoice "${file.name}" failed:`, err.message);
        }
      }
      // This month's own files didn't yield a readable rate -- keep
      // walking back to the prior month/year rather than stopping here.
    }
  }
  return null; // nothing in the whole filed history parsed
}

async function getLatestHuntressRate() {
  if (huntressRateCache && Date.now() < huntressRateCache.expiresAt) return huntressRateCache.data;
  if (!huntressRateInFlight) {
    huntressRateInFlight = fetchLatestHuntressRate()
      .then((data) => {
        huntressRateCache = { data, expiresAt: Date.now() + HUNTRESS_RATE_CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        huntressRateInFlight = null;
      });
  }
  return huntressRateInFlight;
}

async function listSupplierFiles(supplierName) {
  if (supplierName === EXCLAIMER_SUPPLIER_NAME) return listExclaimerFiledPeriods();

  const driveId = await sp.resolveDriveId();
  const supplierPath = `${DESTINATION_ROOT}/${folderNameForSupplier(supplierName)}`;
  const periods = new Map(); // monthKey (or 'unknown') -> { year, month, monthKey, files }

  let yearFolders;
  try {
    yearFolders = await sp.listFolderChildren(driveId, supplierPath);
  } catch (err) {
    if (err.response?.status === 404) return []; // nothing uploaded for this supplier yet
    throw err;
  }

  for (const yearFolder of yearFolders) {
    // A file can end up filed directly under Loaded/<supplier>/ instead of
    // inside a proper Year subfolder -- still listed, just under its own
    // name as the fallback "year".
    const files = yearFolder.folder ? await collectFilesRecursively(driveId, `${supplierPath}/${yearFolder.name}`) : [yearFolder];
    for (const file of files) addFileToPeriods(periods, file, yearFolder.name);
  }
  return [...periods.values()].sort((a, b) => (b.monthKey || '').localeCompare(a.monthKey || ''));
}

router.get('/files', async (req, res) => {
  const supplier = sanitisePathPart(req.query.supplier || '');
  if (!supplier) return res.status(400).json({ error: 'A supplier is required.' });
  try {
    // By request -- see sortIncomingFiles()'s own comment. Its own
    // failure (a genuine SharePoint/network problem, not just "nothing to
    // sort") is swallowed here rather than failing the whole request --
    // the Files browser should still show whatever's already in Loaded
    // even when this side step couldn't run.
    let movedFromIncoming = [];
    try {
      const driveId = await sp.resolveDriveId();
      movedFromIncoming = await sortIncomingFiles(driveId, supplier);
    } catch (err) {
      console.error(`Supplier Reconciliation: Incoming-sort step failed for "${supplier}":`, err.response?.data || err.message);
    }
    const periods = await listSupplierFiles(supplier);
    res.json({ supplier, periods, movedFromIncoming });
  } catch (err) {
    console.error('Supplier Reconciliation: list files failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not list files: ${err.response?.data?.error?.message || err.message}` });
  }
});

router.get('/suppliers', (req, res) => {
  const known = db.listKnownSuppliers();
  const extra = known.filter((s) => !STARTER_SUPPLIERS.includes(s)).sort((a, b) => a.localeCompare(b));
  res.json({ suppliers: [...STARTER_SUPPLIERS, ...extra] });
});

// Every known supplier's own latest REAL period (or null, if nothing's
// been filed for them at all) -- feeds the page's own per-supplier status
// button row, by request (Nov 2026). A separate route from GET /suppliers
// above (not that same response, enriched) -- this one does a real
// SharePoint folder listing per supplier (listSupplierFiles(), cheap but
// not free), while /suppliers itself stays the fast, sync, local-only
// list that just populates the upload form's own free-text autocomplete.
router.get('/supplier-status', async (req, res) => {
  const known = db.listKnownSuppliers();
  const names = [...STARTER_SUPPLIERS, ...known.filter((s) => !STARTER_SUPPLIERS.includes(s)).sort((a, b) => a.localeCompare(b))];
  try {
    const suppliers = await Promise.all(
      names.map(async (name) => {
        const periods = await listSupplierFiles(name);
        const latest = periods.find((p) => p.monthKey) || null; // periods is already newest-first, 'unknown' sorts last
        // The distinct file type(s) behind the latest period -- by
        // request (Nov 2026), shown in grey next to the supplier's own
        // button label ("yes there will be some PDFs later" -- not every
        // supplier is CSV/XLSX only).
        const fileTypes = latest ? [...new Set(latest.files.map((f) => extensionOf(f.name)).filter(Boolean))].sort() : [];
        return { name, latestMonthKey: latest ? latest.monthKey : null, fileTypes };
      })
    );
    res.json({ suppliers });
  } catch (err) {
    console.error('Supplier Reconciliation: supplier status failed:', err.response?.data || err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/uploads', (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 300, 1000);
    res.json({
      uploads: db.listUploads({ limit }).map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        supplier: r.supplier,
        year: r.year,
        month: r.month,
        filename: r.filename,
        fileUrl: r.file_url,
        uploadedByName: r.uploaded_by_name,
      })),
    });
  } catch (err) {
    console.error('Supplier Reconciliation: list uploads failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Foxit (from Pax8) reconciliation -- for one PERIOD (year+month), either
// explicitly requested (the Files browser's own "Reconcile this period"
// button, by request Nov 2026 -- "a button next to any Period Year-Month
// and process a reconciliation for that month... on the fly") or, when no
// period is given, the most recent one SharePoint actually has (the
// page's own default view). Always re-downloaded fresh from SharePoint
// and re-queried against Autotask live every call -- nothing cached, so
// re-running this later (after a contract's fixed up, or a newer file's
// been added) always reflects the current real state of both sides. A
// period can hold MORE THAN ONE file ("some suppliers will have multiple
// files for a month") -- every file in it is parsed and merged before
// comparing, not just the first.
//
// Per-company companyId -> Autotask company name comes from the
// "Name:PAX8" Companies UDF (by request, Nov 2026) -- same
// getCompanyUdfValueToNameMap() mechanism every other "Name:<System>"
// UDF on this dashboard already uses (Name:TPP, Name:Ingram Micro, ...).
// A company_id with no Name:PAX8 match at all is reported as `unmatched`
// -- distinct from `no_contract_line` (matched to a real Autotask
// Company, but that company has no "Foxit PDF Editor+" contract line for
// the invoiced month) -- the two call for different follow-up (go add
// the UDF match, vs. go check why the contract's missing/differently
// named).
//
// One live Autotask call PER matched company (contractServices.buildReport
// scoped with exactClient=true) rather than one unscoped account-wide
// call -- confirmed live this is the only fast option: an unscoped call
// fetches every contract system-wide for the month (~1,900 of them) and
// takes far too long. Fine at today's scale (a handful of Foxit clients);
// worth revisiting if this list grows into the hundreds.
router.get('/foxit-reconcile', async (req, res) => {
  try {
    const periods = await listSupplierFiles(FOXIT_SUPPLIER_NAME);
    let period;
    if (req.query.year && req.query.month) {
      const monthKey = `${sanitisePathPart(req.query.year)}-${String(sanitisePathPart(req.query.month)).padStart(2, '0')}`;
      period = periods.find((p) => p.monthKey === monthKey) || null;
    } else {
      period = periods.find((p) => p.monthKey) || null; // newest REAL period -- periods is already newest-first, 'unknown' sorts last
    }
    if (!period) return res.json({ period: null, rows: [], notRecognised: [] });

    const driveId = await sp.resolveDriveId();
    const folderPath = supplierFolderPath(FOXIT_SUPPLIER_NAME, period.year);
    const csvRows = [];
    // A file that fails to PARSE (wrong format, corrupt, not a real Foxit
    // export) is moved to NOT_RECOGNISED_PATH and excluded from `period`
    // below, rather than aborting the whole period -- by request. A
    // download failure (network, permissions, ...) is a different kind of
    // problem and is deliberately left OUTSIDE this try/catch, so it still
    // fails the whole request same as before.
    const notRecognised = [];
    for (const file of [...period.files]) {
      const buffer = await sp.downloadFile(driveId, folderPath, file.name);
      try {
        csvRows.push(...parseFoxitFile(buffer));
      } catch (err) {
        notRecognised.push({ name: file.name, reason: err.message });
        await moveUnrecognisedFile(driveId, folderPath, FOXIT_SUPPLIER_NAME, file.name, err.message);
        period.files = period.files.filter((f) => f.name !== file.name);
      }
    }

    const { totals, costs, changes } = foxitQuantityByCompanyId(csvRows);

    // Content is authoritative over the filename, by request (Nov 2026)
    // -- "use the column end_period as the Year & Month... and rename the
    // file accordingly". Self-heals every time this runs, not just once:
    // if a file's own end_period disagrees with what its name currently
    // claims (or it has no recognisable prefix at all), every file in
    // this period is renamed to match, and the REST of this request uses
    // the corrected month -- never the stale one -- to query Autotask.
    const truePeriod = derivePeriodFromRows(csvRows);
    const monthKey = truePeriod || period.monthKey;
    if (truePeriod && truePeriod !== period.monthKey) {
      const [trueYear, trueMonth] = truePeriod.split('-');
      if (trueYear !== period.year) {
        // A rename alone can't fix this -- the file's own content says it
        // belongs under a DIFFERENT Year folder entirely, and renameFile()
        // only ever renames in place. Flagged, not auto-moved -- moving a
        // file to a different year folder is a bigger action to take
        // without being asked.
        console.error(
          `Supplier Reconciliation: Foxit file(s) in ${period.year} have end_period pointing to ${truePeriod} (different YEAR) -- not auto-moved, needs a look: ${period.files.map((f) => f.name).join(', ')}`
        );
      } else {
        for (const file of period.files) {
          const correctedName = monthPrefixedFilename(trueYear, trueMonth, stripMonthPrefix(file.name));
          if (correctedName === file.name) continue;
          try {
            const renamed = await sp.renameFile(driveId, folderPath, file.name, correctedName);
            console.log(`Supplier Reconciliation: corrected Foxit filename "${file.name}" -> "${correctedName}" (end_period says ${truePeriod}, name said ${period.monthKey || 'no period'})`);
            file.name = correctedName;
            file.webUrl = renamed.webUrl;
          } catch (err) {
            console.error(`Supplier Reconciliation: failed to rename "${file.name}" to "${correctedName}":`, err.response?.data || err.message);
          }
        }
        period.month = trueMonth;
        period.monthKey = truePeriod;
      }
    }

    const client = await getClient();
    const pax8Map = await getCompanyUdfValueToNameMap(client, 'Name:PAX8'); // companyId -> Autotask company name

    const rows = await Promise.all(
      [...totals.keys()].map(async (companyId) => {
        const pax8Quantity = totals.get(companyId);
        const companyNameFromCsv = csvRows.find((r) => r.companyId === companyId)?.companyName || companyId;
        const autotaskCompanyName = pax8Map.get(companyId) || null;

        let snapshot = null;
        if (autotaskCompanyName) {
          const report = await contractServices.buildReport(monthKey, 'Foxit', autotaskCompanyName, true);
          const company = (report.byCompany || [])[0];
          snapshot = company ? currentFoxitContractSnapshot(company.rows) : { units: 0, cost: 0, sell: 0 };
        }
        const hasContractLine = !!snapshot && snapshot.units > 0;

        let status;
        if (!autotaskCompanyName) status = 'unmatched';
        else if (!hasContractLine) status = 'no_contract_line';
        else if (snapshot.units === pax8Quantity) status = 'match';
        else status = 'mismatch';

        // Cost is Pax8's own real charge for this company (costs.get(),
        // summed off the uploaded invoice itself) -- never Autotask's own
        // recorded Cost field, by request (Nov 2026): "the cost... I'm
        // interested in is the cost that the supplier is actually
        // charging us, the Autotask cost can be excluded in all cases".
        // Sell stays Autotask's own configured client billing price (only
        // Autotask knows that), defaulting to 0 when there's no contract
        // line at all to read it from -- same "show the known cost, still
        // calculate the Diff against a $0 Sell" pattern just applied to
        // Aussie Broadband. This surfaces exactly the case Autotask-only
        // Cost used to hide entirely: a client Pax8 is billing for with NO
        // Foxit contract line in Autotask at all shows up here as a full,
        // unrecovered cost -- a real revenue gap, not a "--".
        const cost = costs.get(companyId) || 0;
        const sell = hasContractLine ? snapshot.sell : 0;
        const margin = foxitMarginStatus(cost, sell);

        return {
          companyId,
          companyName: autotaskCompanyName || companyNameFromCsv,
          matchedToAutotask: !!autotaskCompanyName,
          pax8Quantity,
          contractQuantity: snapshot ? snapshot.units : null,
          contractCost: cost,
          contractSell: sell,
          marginPercent: margin ? margin.percent : null,
          marginGood: margin ? margin.good : null,
          status,
          recentChanges: changes.get(companyId) || [],
        };
      })
    );
    rows.sort((a, b) => a.companyName.localeCompare(b.companyName));

    res.json({
      period: { year: period.year, month: period.month, monthKey: period.monthKey, files: period.files },
      minMarkupPercent: MIN_MARKUP_PERCENT,
      rows,
      notRecognised,
    });
  } catch (err) {
    console.error('Supplier Reconciliation: Foxit reconcile failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not run the Foxit reconciliation: ${err.response?.data?.error?.message || err.message}` });
  }
});

// Aussie Broadband reconciliation -- for one PERIOD (year+month), same
// shape as /foxit-reconcile above (explicit, or the most recent real
// period when omitted). Matches entirely by the circuit ID (AVC/OVC)
// embedded in an Autotask contract service's own name -- by request (Nov
// 2026): "If we match by AVC and OVC on the service items within active
// contracts we will not need to match by client name and multiples will
// be handled automatically". Unlike Foxit, there is no per-client UDF
// lookup or per-company Autotask call at all -- ONE account-wide (but
// scoped) contractServices.buildReport() call, restricted to active
// contracts whose name starts with "Internet" (confirmed live, both the
// scoping and the speed: a bare beginsWith-on-contractName query alone
// returns in a couple of seconds against ~180 real contracts; the full
// report with every company/service resolved took under a minute against
// the real ~100 active ones -- survivable for an on-demand Reconcile
// click, unlike the truly unscoped "every contract system-wide" query
// that made Foxit's own first attempt too slow to use at all), covers
// every circuit regardless of which client it belongs to.
router.get('/aussie-broadband-reconcile', async (req, res) => {
  try {
    const periods = await listSupplierFiles(AUSSIE_BROADBAND_SUPPLIER_NAME);
    let period;
    if (req.query.year && req.query.month) {
      const monthKey = `${sanitisePathPart(req.query.year)}-${String(sanitisePathPart(req.query.month)).padStart(2, '0')}`;
      period = periods.find((p) => p.monthKey === monthKey) || null;
    } else {
      period = periods.find((p) => p.monthKey) || null; // newest REAL period -- periods is already newest-first, 'unknown' sorts last
    }
    if (!period) return res.json({ period: null, rows: [], notRecognised: [] });

    const driveId = await sp.resolveDriveId();
    const folderPath = supplierFolderPath(AUSSIE_BROADBAND_SUPPLIER_NAME, period.year);
    const circuits = [];
    const noCircuitRows = [];
    // See the Foxit route's own identical comment above -- a PARSE failure
    // (not a real Aussie Broadband/Carbon export) moves the file aside
    // and is excluded from this period, rather than failing the whole
    // request; a download failure stays outside this try/catch.
    const notRecognised = [];
    for (const file of [...period.files]) {
      const buffer = await sp.downloadFile(driveId, folderPath, file.name);
      try {
        const parsed = parseAussieBroadbandFile(buffer);
        circuits.push(...parsed.circuits);
        noCircuitRows.push(...parsed.noCircuitRows);
      } catch (err) {
        notRecognised.push({ name: file.name, reason: err.message });
        await moveUnrecognisedFile(driveId, folderPath, AUSSIE_BROADBAND_SUPPLIER_NAME, file.name, err.message);
        period.files = period.files.filter((f) => f.name !== file.name);
      }
    }

    // The same circuit could in principle appear in more than one file
    // within the same period (e.g. a correction re-issued) -- merged by
    // summing, same "a period's own total is every file in it combined"
    // rule Foxit's own per-company totals already follow.
    const mergedByCircuit = new Map();
    for (const c of circuits) {
      if (!mergedByCircuit.has(c.avcOvc)) mergedByCircuit.set(c.avcOvc, { ...c });
      else mergedByCircuit.get(c.avcOvc).amount += c.amount;
    }

    const report = await contractServices.buildReport(period.monthKey, '', '', false, { namePrefix: 'Internet', activeOnly: true });
    const autotaskRows = report.byCompany.flatMap((c) => c.rows);

    const rows = reconcileAussieBroadband([...mergedByCircuit.values()], autotaskRows);
    rows.sort((a, b) => (a.companyName || a.clientNameFromCsv || '').localeCompare(b.companyName || b.clientNameFromCsv || ''));

    res.json({
      period: { year: period.year, month: period.month, monthKey: period.monthKey, files: period.files },
      minMarkupPercent: AB_MIN_MARKUP_PERCENT,
      rows,
      // Rows with no AVC/OVC at all (e.g. the rare mobile broadband line)
      // -- by request, "if AVC is blank we will need another plan" --
      // not reconciled at all for now, just counted so nothing silently
      // vanishes from view.
      noCircuitCount: noCircuitRows.length,
      notRecognised,
    });
  } catch (err) {
    console.error('Supplier Reconciliation: Aussie Broadband reconcile failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not run the Aussie Broadband reconciliation: ${err.response?.data?.error?.message || err.message}` });
  }
});

// EasyDMARC reconciliation -- for one PERIOD, same shape as
// /foxit-reconcile and /aussie-broadband-reconcile above. No per-domain
// dollar amount exists in EasyDMARC's own export at all (confirmed live --
// see parse-easydmarc.js), and clients aren't billed per-domain yet (by
// request, Nov 2026): this is a flat $10/domain cost-recognition + IT Glue
// coverage check, not a Cost/Sell margin comparison. Every domain in the
// period is looked up against IT Glue's own account-wide domain list (one
// bulk @dashboard/itglue-client call, same "cheap enough to always refetch
// live" choice Aussie Broadband's own scoped Autotask call already makes)
// -- a domain IT Glue has never heard of is reported `missing` (flagged
// RED on the page), by request ("Domains not found in IT Glue should be
// reported as Missing").
router.get('/easydmarc-reconcile', async (req, res) => {
  try {
    const periods = await listSupplierFiles(EASYDMARC_SUPPLIER_NAME);
    let period;
    if (req.query.year && req.query.month) {
      const monthKey = `${sanitisePathPart(req.query.year)}-${String(sanitisePathPart(req.query.month)).padStart(2, '0')}`;
      period = periods.find((p) => p.monthKey === monthKey) || null;
    } else {
      period = periods.find((p) => p.monthKey) || null; // newest REAL period -- periods is already newest-first, 'unknown' sorts last
    }
    if (!period) return res.json({ period: null, clients: [], missing: [], notRecognised: [] });

    const driveId = await sp.resolveDriveId();
    const folderPath = supplierFolderPath(EASYDMARC_SUPPLIER_NAME, period.year);
    // The same domain could appear in more than one file within the same
    // period (e.g. two exports covering overlapping groups) -- deduped by
    // domain name, not summed, since it's a flat per-domain cost, not a
    // per-line quantity like Foxit's. Only `billable` domains are kept --
    // EasyDMARC's own "Billable Domain" column (Nov 2026 export) is the
    // authoritative signal for what's actually being charged for; a
    // removed/non-billable domain exists on the account without costing
    // anything, so it's excluded here rather than reconciled at $10.
    const domainsByName = new Map();
    let excludedNotBillable = 0;
    // See the Foxit route's own identical comment above -- a PARSE failure
    // moves the file aside and is excluded from this period, rather than
    // failing the whole request; a download failure stays outside this
    // try/catch.
    const notRecognised = [];
    for (const file of [...period.files]) {
      const buffer = await sp.downloadFile(driveId, folderPath, file.name);
      let parsedRows;
      try {
        parsedRows = parseEasyDmarcFile(buffer);
      } catch (err) {
        notRecognised.push({ name: file.name, reason: err.message });
        await moveUnrecognisedFile(driveId, folderPath, EASYDMARC_SUPPLIER_NAME, file.name, err.message);
        period.files = period.files.filter((f) => f.name !== file.name);
        continue;
      }
      for (const row of parsedRows) {
        if (!row.billable) {
          excludedNotBillable++;
          continue;
        }
        if (!domainsByName.has(row.domain)) domainsByName.set(row.domain, row);
      }
    }

    const itGlueDomains = await itglue.fetchAllDomainsGroupedByOrg();
    const itGlueDomainsByName = new Map();
    for (const d of itGlueDomains) {
      const key = itglue.normalizeDomainName(d.name);
      if (!itGlueDomainsByName.has(key)) itGlueDomainsByName.set(key, d);
    }

    const client = await getClient();
    const rows = await reconcileEasyDmarc(client, [...domainsByName.values()], itGlueDomainsByName);
    const { clients, missing } = groupEasyDmarcByClient(rows);

    res.json({
      period: { year: period.year, month: period.month, monthKey: period.monthKey, files: period.files },
      costPerDomain: EASYDMARC_COST_PER_DOMAIN,
      totalCost: rows.length * EASYDMARC_COST_PER_DOMAIN,
      domainCount: rows.length,
      missingCount: missing.length,
      excludedNotBillable,
      clients,
      missing,
      notRecognised,
    });
  } catch (err) {
    console.error('Supplier Reconciliation: EasyDMARC reconcile failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not run the EasyDMARC reconciliation: ${err.response?.data?.error?.message || err.message}` });
  }
});

// Real name of the "Managed Support Plan" item every Tech Cover Elite
// contract carries -- confirmed live (Jan 2027) against several real
// companies' own contracts (Lenard's Chicken, Pacgold, Uniq You).
const TECH_COVER_ELITE_MANAGED_SUPPORT_PLAN_ITEM = 'Tech Cover Elite - Managed Support Plan';

// Huntress reconciliation -- for one PERIOD, same shape as
// /easydmarc-reconcile above. No Huntress/EDR contract service line
// exists in Autotask at all (confirmed live, Dec 2026) -- "Managed AV" is
// bundled per-USER into Tech Cover Elite/Essentials, not billed per-
// endpoint -- so this is a $/endpoint cost-recognition + company-match
// check, not a Cost/Sell margin comparison. Matching is by company name
// (see reconcile-huntress.js's own comment for why a full bulk company
// fetch, not a per-row Autotask query, is needed to survive this
// account's real "(HO)" franchise-naming convention and case
// differences).
//
// By request (Jan 2027), two things added on top of that: the EDR
// endpoint count is shown next to each matched client's own Tech Cover
// Elite "Managed Support Plan" seat count (informational only -- see
// reconcile-huntress.js's own comment on why this is a looser sanity
// check, not an exact-match rule), and the $/endpoint rate is read from
// the real latest Huntress invoice when one is available
// (getLatestHuntressRate() above), falling back to
// HUNTRESS_FALLBACK_COST_PER_ENDPOINT otherwise.
router.get('/huntress-reconcile', async (req, res) => {
  try {
    const periods = await listSupplierFiles(HUNTRESS_SUPPLIER_NAME);
    let period;
    if (req.query.year && req.query.month) {
      const monthKey = `${sanitisePathPart(req.query.year)}-${String(sanitisePathPart(req.query.month)).padStart(2, '0')}`;
      period = periods.find((p) => p.monthKey === monthKey) || null;
    } else {
      period = periods.find((p) => p.monthKey) || null; // newest REAL period -- periods is already newest-first, 'unknown' sorts last
    }
    if (!period) return res.json({ period: null, clients: [], unresolved: [], notRecognised: [] });

    const driveId = await sp.resolveDriveId();
    const folderPath = supplierFolderPath(HUNTRESS_SUPPLIER_NAME, period.year);
    // The same org could appear in more than one file within the same
    // period (e.g. a correction re-issued) -- merged by summing, same "a
    // period's own total is every file in it combined" rule every other
    // supplier's own per-period totals already follow.
    const parsedRows = [];
    // See the Foxit route's own identical comment above -- a PARSE
    // failure moves the file aside and is excluded from this period,
    // rather than failing the whole request; a download failure stays
    // outside this try/catch.
    const notRecognised = [];
    for (const file of [...period.files]) {
      const buffer = await sp.downloadFile(driveId, folderPath, file.name);
      try {
        parsedRows.push(...parseHuntressFile(buffer));
      } catch (err) {
        notRecognised.push({ name: file.name, reason: err.message });
        await moveUnrecognisedFile(driveId, folderPath, HUNTRESS_SUPPLIER_NAME, file.name, err.message);
        period.files = period.files.filter((f) => f.name !== file.name);
      }
    }

    const client = await getClient();
    // Companies, the Tech Cover Elite Managed Support Plan report, and the
    // latest invoice rate are all independent of each other and of the
    // parsing above, so fetched in parallel.
    const [companies, managedSupportReport, latestRate] = await Promise.all([
      listAll(client.companies, [{ op: 'gte', field: 'id', value: 0 }]),
      contractServices.buildReport(period.monthKey, 'Managed Support Plan', '', false, { namePrefix: 'Tech Cover Elite', activeOnly: true }),
      getLatestHuntressRate(),
    ]);

    const managedServicesCountByCompanyId = new Map();
    for (const company of managedSupportReport.byCompany) {
      // A discount/credit line (e.g. "Discount (TCEL) [Max(U*/2,U1)]") can
      // share this exact same serviceItemName -- confirmed live (Jan
      // 2027): its own `units` is still positive (e.g. 19), but its period
      // `price` is negative (units * a negative per-unit override price),
      // which is the only real signal distinguishing it from a genuine
      // seat line. By request: excluded from the seat count, not just
      // counted at face value.
      const total = company.rows
        .filter((r) => r.serviceItemName === TECH_COVER_ELITE_MANAGED_SUPPORT_PLAN_ITEM && r.price >= 0)
        .reduce((sum, r) => sum + r.units, 0);
      if (total > 0) managedServicesCountByCompanyId.set(company.companyId, total);
    }

    const costPerEndpoint = latestRate?.unitPrice || HUNTRESS_FALLBACK_COST_PER_ENDPOINT;
    const { rows, uncostedCount, uncostedProducts } = await reconcileHuntress(companies, parsedRows, costPerEndpoint, managedServicesCountByCompanyId);
    const { clients, unresolved } = groupHuntressByClient(rows);

    res.json({
      period: { year: period.year, month: period.month, monthKey: period.monthKey, files: period.files },
      costPerEndpoint,
      costSource: latestRate ? { monthKey: latestRate.monthKey, fileName: latestRate.fileName, fileUrl: latestRate.fileUrl } : null,
      totalCost: rows.reduce((sum, r) => sum + r.cost, 0),
      endpointCount: rows.reduce((sum, r) => sum + r.quantity, 0),
      unresolvedCount: unresolved.length,
      uncostedCount,
      uncostedProducts,
      clients,
      unresolved,
      notRecognised,
    });
  } catch (err) {
    console.error('Supplier Reconciliation: Huntress reconcile failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not run the Huntress reconciliation: ${err.response?.data?.error?.message || err.message}` });
  }
});

// Exclaimer reconciliation -- usually one PDF invoice per client per real
// period (see listExclaimerFiledPeriods()'s own comment on why "period"
// means each invoice's own subscription start date, never the Year/Month
// folder it's filed under), read straight from Invoice Intake's own
// already-filed tree, never uploaded/renamed/moved here. A single bad PDF
// (unreadable, or content this parser doesn't recognise) is reported as
// its own failed row rather than aborting the whole period -- by request,
// every other supplier's reconciliation already treats one bad input as
// a partial result, not a hard failure.
//
// A client can still, rarely, have more than one genuinely real invoice
// in the SAME true period (not yet seen live, but possible) -- grouped by
// resolved company and summed into one row rather than shown twice. This
// is now a true edge case, not the common case it looked like before
// periods were keyed by folder: confirmed live, the Nov 2026 "Macemark
// and SES appear twice" case was actually a client switching from
// monthly to annual billing mid-cycle, which period-by-start-date already
// separates into two different (correct) periods on its own -- see
// reconcile-exclaimer.js's own groupExclaimerInvoicesByCompany()/
// reconcileExclaimerGroup(), still here for the genuine same-period case.
router.get('/exclaimer-reconcile', async (req, res) => {
  try {
    const periods = await listExclaimerFiledPeriods();
    let period;
    if (req.query.year && req.query.month) {
      const monthKey = `${sanitisePathPart(req.query.year)}-${String(sanitisePathPart(req.query.month)).padStart(2, '0')}`;
      period = periods.find((p) => p.monthKey === monthKey) || null;
    } else {
      period = periods.find((p) => p.monthKey) || null; // newest REAL period -- 'unknown' sorts last
    }
    if (!period) return res.json({ period: null, rows: [] });

    const allItems = await getAllExclaimerInvoices();
    const periodItems = allItems.filter((item) => (item.invoice?.periodMonthKey || null) === period.monthKey);
    const parsed = periodItems.filter((item) => item.invoice);
    const failedRows = periodItems
      .filter((item) => !item.invoice)
      .map((item) => ({
        clientNameFromPdf: null,
        companyName: null,
        companyUrl: null,
        matchedToAutotask: false,
        fileName: item.fileName,
        fileUrl: item.fileUrl,
        parseError: item.parseError,
      }));

    const client = await getClient();
    const exclaimerUdfMap = await getCompanyUdfValueToNameMap(client, 'Name:Exclaimer'); // accountRef -> Autotask company name
    const groups = await groupExclaimerInvoicesByCompany(client, parsed, exclaimerUdfMap);
    const groupRows = await Promise.all(groups.map(({ company, items }) => reconcileExclaimerGroup(client, period.monthKey, company, items)));
    const rows = [...groupRows.map((r) => ({ ...r, parseError: null })), ...failedRows];
    rows.sort((a, b) => (a.companyName || a.clientNameFromPdf || a.fileName).localeCompare(b.companyName || b.clientNameFromPdf || b.fileName));

    res.json({
      period: { year: period.year, month: period.month, monthKey: period.monthKey, files: period.files },
      minMarkupPercent: EXCLAIMER_MIN_MARKUP_PERCENT,
      rows,
    });
  } catch (err) {
    console.error('Supplier Reconciliation: Exclaimer reconcile failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not run the Exclaimer reconciliation: ${err.response?.data?.error?.message || err.message}` });
  }
});

router.post('/upload', upload.single('file'), async (req, res) => {
  const supplier = sanitisePathPart(req.body.supplier);
  const year = sanitisePathPart(req.body.year);
  const month = sanitisePathPart(req.body.month);
  if (!supplier) return res.status(400).json({ error: 'A supplier name is required.' });
  if (!/^\d{4}$/.test(year)) return res.status(400).json({ error: 'A 4-digit year is required.' });
  if (!/^(1[0-2]|[1-9])$/.test(month)) return res.status(400).json({ error: 'A month (1-12) is required.' });
  if (!req.file) return res.status(400).json({ error: 'A file is required.' });
  const ext = extensionOf(req.file.originalname);
  if (!ACCEPTED_EXTENSIONS.has(ext)) {
    return res.status(400).json({ error: `"${ext || req.file.originalname}" isn't a spreadsheet or PDF -- accepted types: PDF, XLSX, XLS, CSV.` });
  }
  if (!sp.sharepointReconcileConfigured()) {
    return res.status(500).json({ error: 'SharePoint access is not configured -- see .env.example (AZURE_INVOICE_INTAKE_SP_*).' });
  }

  try {
    // Content is authoritative over whatever was typed in, for Foxit
    // specifically (by request, Nov 2026 -- "use the column end_period as
    // the Year & Month") -- every other supplier has no parser yet, so
    // the typed Year/Month is still all there is to go on for them.
    let effectiveYear = year;
    let effectiveMonth = month;
    if (supplier === FOXIT_SUPPLIER_NAME) {
      try {
        const truePeriod = derivePeriodFromRows(parseFoxitFile(req.file.buffer));
        if (truePeriod) [effectiveYear, effectiveMonth] = truePeriod.split('-');
      } catch {
        // Not a readable Foxit export (wrong file type, corrupt, etc.) --
        // fall through to the typed Year/Month, same as any other supplier.
      }
    }

    const driveId = await sp.resolveDriveId();
    const folderPath = supplierFolderPath(supplier, effectiveYear);
    await sp.ensureFolderPath(driveId, folderPath);
    const existingNames = (await sp.listFolderChildren(driveId, folderPath)).map((f) => f.name);
    const desiredName = monthPrefixedFilename(effectiveYear, effectiveMonth, req.file.originalname);
    const finalName = dedupeFilename(desiredName, existingNames);

    const uploaded = await sp.uploadFile(driveId, folderPath, finalName, req.file.buffer, req.file.mimetype);

    db.recordUpload({
      supplier,
      year: effectiveYear,
      month: effectiveMonth,
      filename: finalName,
      fileUrl: uploaded.webUrl || null,
      uploadedByName: req.session.user.name,
      uploadedByEmail: req.session.user.email,
    });

    res.json({ ok: true, filename: finalName, fileUrl: uploaded.webUrl || null });
  } catch (err) {
    console.error('Supplier Reconciliation: upload failed:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not upload this file: ${err.response?.data?.error?.message || err.message}` });
  }
});

module.exports = router;
