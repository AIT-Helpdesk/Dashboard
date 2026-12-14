const express = require('express');
const XLSX = require('xlsx');
const db = require('../db');
const { runDeterministicAnalysis } = require('../analysis/run-analysis');
const { applyEventFilters } = require('../analysis/event-filters');
const { DOWNLOAD_OPERATIONS, SHARING_OPERATIONS } = require('../analysis/operations');
const { buildWatchSummary, WATCH_CONFIG_DEFAULTS } = require('../analysis/watch');
const { detectSequences, describeSequences } = require('../analysis/sequences');
const DEFAULT_CONFIG = require('../analysis/config');
const { isDashboardAdmin } = require('@dashboard/shell/registry.js');

// Watch's three editable signals (Mailbox Rule/Large Deletes/Large Mail
// Moves), defaults merged with whatever's actually stored in
// db.js's watch_config -- a partially-stored override (e.g. only
// largeDeleteMinCount was ever saved) still gets every OTHER field's
// real default, never undefined.
function effectiveWatchConfig() {
  return { ...WATCH_CONFIG_DEFAULTS, ...db.getWatchConfig() };
}

// Same rule client.js's own isLikelyUrl() uses for the Events table's Link
// column -- ObjectId is a real SharePoint/OneDrive URL for download
// operations, some other opaque id for everything else.
function isLikelyUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

// Exchange-family events' own ObjectId is a mailbox GUID, not anything a
// technician can read (by request, Dec 2026 -- "should show the item...
// Sender, Recipient, Subject if possible"). Confirmed live against this
// dashboard's own real sample data (not guessed): MailSubmission carries
// Subject/P1Sender/P2Sender/Recipients at AuditData's top level (none of
// those are in field-extractor.js's MAPPED_AUDIT_DATA_KEYS, so they land
// in extra_fields_json); ExchangeAdmin (a cmdlet run, not a mail item) has
// no Subject at all, just a Parameters name/value array describing what
// was configured -- summarized instead, since there's no mail item to
// name. Real ExchangeItem/ExchangeItemGroup/ExchangeAggregatedOperation
// events aren't present in any sample pulled so far, so this only acts on
// them if they also happen to carry one of these same confirmed field
// names -- never a guessed field name for a schema never seen live.
const EXCHANGE_ITEM_RECORD_TYPES = new Set(['ExchangeAdmin', 'ExchangeItem', 'ExchangeItemGroup', 'ExchangeAggregatedOperation', 'MailSubmission']);
function deriveExchangeItemIdentity(e) {
  if (!EXCHANGE_ITEM_RECORD_TYPES.has(e.record_type)) return null;
  let extra;
  try {
    extra = JSON.parse(e.extra_fields_json || '{}');
  } catch {
    return null;
  }
  if (extra.Subject) {
    const sender = extra.P2Sender || extra.P1Sender || null;
    const recipients = Array.isArray(extra.Recipients) ? extra.Recipients.join(', ') : null;
    const parts = [`"${extra.Subject}"`];
    if (sender) parts.push(`From: ${sender}`);
    if (recipients) parts.push(`To: ${recipients}`);
    return parts.join(' -- ');
  }
  if (Array.isArray(extra.Parameters) && extra.Parameters.length > 0) {
    return extra.Parameters
      .filter((p) => p && p.Name)
      .map((p) => `${p.Name}: ${p.Value}`)
      .join('; ');
  }
  return null;
}

const router = express.Router();
router.use(express.json());

// Search section (Analysis tab, by request Dec 2026) -- Date Range/
// UserId/Operation (multi-select). `/events` reads these off the query
// string (GET); `/analyze` reads the same shape off the JSON body (POST)
// so Run Analysis can be scoped to the same criteria as the Events table.
function filtersFromQuery(query) {
  const operations = []
    .concat(query.operations || [])
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  return {
    dateFrom: query.dateFrom ? String(query.dateFrom).trim() : null,
    dateTo: query.dateTo ? String(query.dateTo).trim() : null,
    userId: query.userId ? String(query.userId).trim() : null,
    workload: query.workload ? String(query.workload).trim() : null,
    operations,
  };
}
function filtersFromBody(body) {
  const operations = Array.isArray(body?.operations) ? body.operations.map((v) => String(v).trim()).filter(Boolean) : [];
  return {
    dateFrom: body?.dateFrom ? String(body.dateFrom).trim() : null,
    dateTo: body?.dateTo ? String(body.dateTo).trim() : null,
    userId: body?.userId ? String(body.userId).trim() : null,
    workload: body?.workload ? String(body.workload).trim() : null,
    operations,
  };
}
// filtersFromQuery/filtersFromBody always return a fully-shaped object,
// never null -- this is what tells apart "genuinely filtered" from "every
// field just happens to be empty," so a no-criteria run is stored/treated
// as unfiltered (null), not as an empty-but-present filter set.
function filtersAreEmpty(f) {
  return !f.dateFrom && !f.dateTo && !f.userId && !f.workload && f.operations.length === 0;
}

function eventToJson(e) {
  return {
    id: e.id,
    sourceFileId: e.source_file_id,
    eventRecordId: e.event_record_id,
    creationDateUtc: e.creation_date_utc,
    creationDateLocal: e.creation_date_local,
    userId: e.user_id,
    operation: e.operation,
    workload: e.workload,
    recordType: e.record_type,
    clientIp: e.client_ip,
    userAgent: e.user_agent,
    objectId: e.object_id,
    sourceFileName: e.source_file_name,
    itemIdentity: deriveExchangeItemIdentity(e),
    sourceRelativeUrl: e.source_relative_url,
    siteUrl: e.site_url,
    applicationId: e.application_id,
    deviceName: e.device_name,
    deviceId: e.device_id,
    sharingType: e.sharing_type,
    targetUserOrGroupName: e.target_user_or_group_name,
    zipFileName: e.zip_file_name,
    correlationId: e.correlation_id,
    isParseError: !!e.is_parse_error,
    parseErrorMessage: e.parse_error_message,
  };
}

router.post('/investigations/:id/analyze', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const rawFilters = filtersFromBody(req.body);
    const filters = filtersAreEmpty(rawFilters) ? null : rawFilters;
    const { matchedEventCount } = runDeterministicAnalysis(investigationId, {
      runByEmail: req.session.user.email,
      runByName: req.session.user.name,
      filters,
    });
    const findings = db.listFindings(investigationId);
    db.logActivity({
      investigationId,
      userEmail: req.session.user.email,
      userName: req.session.user.name,
      action: 'analysis_run',
      detail: { findingCount: findings.length, matchedEventCount, filters },
    });
    res.json({ findingCount: findings.length, matchedEventCount });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: run analysis failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// The filters (if any) the current analysis run used -- so the Report
// tabs (routes/reports.js is a separate view entirely) can show a "data
// period" line that matches what was actually analyzed, by request Dec
// 2026 ("still shows the full date range ... instead of the selected
// date range").
router.get('/investigations/:id/current-run-filters', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  res.json({ filters: db.getCurrentAnalysisRunFilters(investigationId) });
});

router.get('/investigations/:id/summary', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    // Search section's own live counts (by request, Dec 2026) -- the
    // Analysis tab calls this same route twice: once with no query
    // params at all for the main (unfiltered) summary cards, and again
    // with dateFrom/dateTo/userId/operations as the search fields change,
    // for the second "Results" counts section inside the Search box.
    // Scoping via the shared applyEventFilters() keeps this in lockstep
    // with /events and /analyze -- never a separate, divergent count.
    const events = applyEventFilters(db.getEventsForInvestigation(investigationId), filtersFromQuery(req.query));
    const accounts = new Set();
    const filesAccessed = new Set();
    const downloadedFiles = new Set();
    const zipFiles = new Set();
    const ips = new Set();
    let downloadEvents = 0;
    let modifications = 0;
    let sharingEvents = 0;
    let earliest = null;
    let latest = null;

    for (const e of events) {
      if (e.user_id) accounts.add(e.user_id);
      if (e.object_id) filesAccessed.add(e.object_id);
      if (e.client_ip) ips.add(e.client_ip);
      if (DOWNLOAD_OPERATIONS.has(e.operation)) {
        downloadEvents += 1;
        if (e.object_id) downloadedFiles.add(e.object_id);
      }
      if (e.operation === 'FileModified') modifications += 1;
      if (SHARING_OPERATIONS.has(e.operation)) sharingEvents += 1;
      if (e.zip_file_name) zipFiles.add(e.zip_file_name);
      if (e.creation_date_utc) {
        if (!earliest || e.creation_date_utc < earliest) earliest = e.creation_date_utc;
        if (!latest || e.creation_date_utc > latest) latest = e.creation_date_utc;
      }
    }

    res.json({
      totalRecords: events.length,
      uniqueAccounts: accounts.size,
      filesAccessed: filesAccessed.size,
      downloadEvents,
      distinctDownloadedFiles: downloadedFiles.size,
      modifications,
      sharingEvents,
      bulkZipOperations: zipFiles.size,
      uniqueOriginatingIps: ips.size,
      earliestEventUtc: earliest,
      latestEventUtc: latest,
      requestedPeriodStart: investigation.requested_period_start,
      requestedPeriodEnd: investigation.requested_period_end,
    });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Watch section (by request, Dec 2026, "above the Activity Clusters") --
// always computed live, never dependent on Run Analysis having been
// clicked, same "always current" treatment /summary's own cards
// already get. Accepts the same filters shape as /summary: unfiltered
// on the panel's initial load, then re-scoped by the client as the
// Search fields change and after Run Analysis (by request, Dec 2026,
// "the counts in the Watch section do not seem to change based on the
// new Search set or Run Analysis").
router.get('/investigations/:id/watch', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const events = applyEventFilters(db.getEventsForInvestigation(investigationId), filtersFromQuery(req.query));
    res.json({ items: buildWatchSummary(events, DEFAULT_CONFIG, effectiveWatchConfig()) });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: watch summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Sequences (by request, Dec 2026) -- same "always live, never depends
// on Run Analysis" treatment as /watch above, and shares its config
// (effectiveWatchConfig) so a broadened Mailbox Rule/Delete/Mail Move
// operation list affects Sequences the same way it affects Watch.
router.get('/investigations/:id/sequences', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const events = applyEventFilters(db.getEventsForInvestigation(investigationId), filtersFromQuery(req.query));
    res.json({ matches: detectSequences(events, effectiveWatchConfig()), definitions: describeSequences(effectiveWatchConfig()) });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: sequence detection failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Mirrors routes/evidence.js's own eventDetailJson() -- same full shape
// (extraFields included) so the Watch drill-down modal can reuse
// client.js's own exchangeItemIdentity() helper exactly like the Finding
// Evidence modal already does, rather than a second, thinner shape.
function watchEventDetailJson(e) {
  return {
    id: e.id,
    creationDateUtc: e.creation_date_utc,
    creationDateLocal: e.creation_date_local,
    userId: e.user_id,
    operation: e.operation,
    workload: e.workload,
    recordType: e.record_type,
    clientIp: e.client_ip,
    objectId: e.object_id,
    sourceFileName: e.source_file_name,
    extraFields: JSON.parse(e.extra_fields_json || '{}'),
    isParseError: !!e.is_parse_error,
  };
}
router.get('/investigations/:id/watch/:key/events', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const events = applyEventFilters(db.getEventsForInvestigation(investigationId), filtersFromQuery(req.query));
    const item = buildWatchSummary(events, DEFAULT_CONFIG, effectiveWatchConfig()).find((i) => i.key === req.params.key);
    if (!item) return res.status(404).json({ error: 'Unknown Watch item.' });
    const idSet = new Set(item.eventIds);
    const matchingEvents = events.filter((e) => idSet.has(e.id));
    res.json({ label: item.label, count: item.count, events: matchingEvents.map(watchEventDetailJson) });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: watch item events failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Watch config (by request, Dec 2026, "is this configurable... do you
// think we've done enough") -- admin-only to edit, same isDashboardAdmin
// gate announcements/server.js's own delete route uses, open to any
// signed-in user to VIEW (so a non-admin tech can at least see what
// thresholds/operation lists are in effect, same "read-only display +
// a note why" treatment the SaaS Alerts Smart View design already
// settled on for its own Scoring Weights tab).
const WATCH_CONFIG_LIST_KEYS = ['mailboxRuleOperations', 'deleteOperations', 'mailMoveOperations', 'mailSendOperations'];
const WATCH_CONFIG_NUMBER_KEYS = ['largeDeleteWindowMinutes', 'largeDeleteMinCount', 'largeMailMoveWindowMinutes', 'largeMailMoveMinCount'];

router.get('/watch-config', (req, res) => {
  res.json({ config: effectiveWatchConfig(), defaults: WATCH_CONFIG_DEFAULTS, editable: isDashboardAdmin(req) });
});

router.put('/watch-config', (req, res) => {
  if (!isDashboardAdmin(req)) return res.status(403).json({ error: 'Only the dashboard admin can edit the Watch configuration.' });
  const body = req.body || {};
  const values = {};
  try {
    for (const key of WATCH_CONFIG_LIST_KEYS) {
      if (body[key] === undefined) continue;
      if (!Array.isArray(body[key])) throw new Error(`${key} must be a list of operation names.`);
      const cleaned = body[key].map((v) => String(v).trim()).filter(Boolean);
      if (cleaned.length === 0) throw new Error(`${key} needs at least one operation name.`);
      values[key] = cleaned;
    }
    for (const key of WATCH_CONFIG_NUMBER_KEYS) {
      if (body[key] === undefined) continue;
      const n = Number(body[key]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`${key} must be a whole number of at least 1.`);
      values[key] = n;
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  db.setWatchConfig(values, req.session.user?.email, req.session.user?.name);
  res.json({ config: effectiveWatchConfig() });
});

// Filterable event table (spec section 9). Filtering is done in JS over
// the full in-memory event list rather than building a dynamic SQL WHERE
// clause -- this feature's own event counts (hundreds to low thousands
// per investigation, confirmed against two real samples: 318 and 1,225
// rows) are small enough that this is simple and fast enough; revisit
// with real SQL filtering only if a genuinely large investigation shows
// this doesn't hold.
router.get('/investigations/:id/events', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    let events = db.getEventsForInvestigation(investigationId);
    const { operation, workload, account, search } = req.query;
    if (operation) events = events.filter((e) => e.operation === operation);
    if (workload) events = events.filter((e) => e.workload === workload);
    if (account) events = events.filter((e) => (e.user_id || '').toLowerCase() === String(account).toLowerCase());
    if (search) {
      const term = String(search).toLowerCase();
      events = events.filter((e) =>
        [e.source_file_name, e.object_id, e.client_ip, e.user_id, e.operation].some((v) => v && String(v).toLowerCase().includes(term))
      );
    }
    events = applyEventFilters(events, filtersFromQuery(req.query));
    res.json({ events: events.map(eventToJson), totalCount: events.length });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: list events failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Events export, as .xlsx with a real clickable hyperlink on the Link
// column (by request, Dec 2026 -- "can you make the links clickable?"),
// instead of CSV. Takes just the filters (same small shape /analyze
// already accepts) and re-derives the matching events server-side --
// an investigation with tens of thousands of events sent back as the
// request BODY instead blew straight through Express's json() body-size
// limit (413). Same filtering logic as /events, so this always matches
// exactly what's on screen.
router.post('/investigations/:id/events/export-xlsx', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const rawFilters = filtersFromBody(req.body);
    const filters = filtersAreEmpty(rawFilters) ? null : rawFilters;
    const events = applyEventFilters(db.getEventsForInvestigation(investigationId), filters).map(eventToJson);
    const header = ['Time (Local)', 'Account', 'Operation', 'Workload', 'File/Object', 'Link', 'IP'];
    const rows = events.map((e) => [
      e.creationDateLocal || e.creationDateUtc || '',
      e.userId || '',
      e.operation || '',
      e.workload || '',
      e.itemIdentity || e.sourceFileName || e.objectId || '',
      isLikelyUrl(e.objectId) ? e.objectId : '',
      e.clientIp || '',
    ]);
    const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
    const LINK_COL = 5;
    rows.forEach((row, i) => {
      const url = row[LINK_COL];
      if (!url) return;
      const cellRef = XLSX.utils.encode_cell({ r: i + 1, c: LINK_COL });
      ws[cellRef].l = { Target: url };
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Events');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const slug = (investigation.client_name || 'investigation').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${slug}-events.xlsx"`);
    res.send(buffer);
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: export events xlsx failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/investigations/:id/findings', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const findings = db.listFindings(investigationId);
    res.json({
      findings: findings.map((f) => ({
        id: f.id,
        category: f.category,
        title: f.title,
        summary: JSON.parse(f.summary_json || '{}'),
        earliestEventUtc: f.earliest_event_utc,
        latestEventUtc: f.latest_event_utc,
      })),
    });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: list findings failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
