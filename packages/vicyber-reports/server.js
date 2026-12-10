const express = require('express');
const multer = require('multer');
const { getClient, listAll, parseWildcard } = require('@dashboard/autotask-client');
const { parseViCyberWorkbook } = require('./parse');
const {
  createReport,
  listReportsForClient,
  getReport,
  listFindingsForReport,
  deleteReport,
  listReportClientsDistinct,
  listCustomerKeys,
  getCustomerKeyByClientId,
  addCustomerKey,
  getReportNarrative,
  upsertReportNarrativeDraft,
  saveReportNarrativeEdit,
  getCompareNarrative,
  upsertCompareNarrativeDraft,
  saveCompareNarrativeEdit,
  getClientSummaryNarrative,
  upsertClientSummaryNarrativeDraft,
  saveClientSummaryNarrativeEdit,
  getClientSummaryCompareNarrative,
  upsertClientSummaryCompareNarrativeDraft,
  saveClientSummaryCompareNarrativeEdit,
} = require('./db');
const { diffFindings } = require('./compare');
const { generateReportNarrative } = require('./narrative/generate-report-narrative');
const { generateCompareNarrative } = require('./narrative/generate-compare-narrative');
const { generateClientSummary } = require('./narrative/generate-client-summary');
const { generateClientSummaryCompare } = require('./narrative/generate-client-summary-compare');
const { buildRmmStatusByHostname, rmmStatusForFinding } = require('./datto-match');

// In-memory only -- a scan spreadsheet is parsed once, right here, never
// written to disk itself (only the rows it produces are, into data.db).
// 15MB cap matches @dashboard/voice-scheduler's own multer config, the one
// other real file-upload page on this dashboard -- plenty for a text-heavy
// xlsx like this one (the real sample file checked during design was well
// under 1MB).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const router = express.Router();
// Not applied by the shell automatically (registry.js's mountPageRouterImpl
// mounts each page's router bare) -- without this, req.body is undefined on
// every JSON POST/PUT below (narrative generate/save, customer-keys add),
// same fix tab-page-server.js/rollout-tracker-server.js already needed.
// Harmless alongside the multer /upload route below -- express.json() only
// touches requests whose Content-Type is application/json.
router.use(express.json());

// Same shape as @dashboard/check-client's own GET /resolve-client -- a
// free-text (wildcard by default, exact when ticked) Autotask Company name
// search, used here so a report can be filed against a REAL Autotask
// Client chosen explicitly, never guessed from the spreadsheet's own
// "Asset Owner" column (see parse.js's own comment for why that column
// isn't trusted).
router.get('/resolve-client', async (req, res) => {
  const clientSearch = (req.query.client || '').trim();
  const exactClient = req.query.exactClient === 'true';
  if (!clientSearch) return res.json({ matches: [] });
  try {
    const client = await getClient();
    const clientWildcard = exactClient ? { op: 'eq', value: clientSearch } : parseWildcard(clientSearch);
    const matchFilter = clientWildcard
      ? [{ op: clientWildcard.op, field: 'companyName', value: clientWildcard.value }]
      : [{ op: 'eq', field: 'companyName', value: clientSearch }];
    const matches = await listAll(client.companies, matchFilter);
    res.json({
      matches: matches
        .map((c) => ({ id: c.id, companyName: c.companyName }))
        .sort((a, b) => a.companyName.localeCompare(b.companyName)),
    });
  } catch (err) {
    console.error('ViCyber Reports: resolve-client failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Per-customer ViCyber API Key (by request, Dec 2026) -- the general list
// never includes the key itself (only id/clientId/clientName, enough to
// populate Client Choice); the key is only ever returned for ONE resolved
// client, via the :clientId route below, when that client is selected.
router.get('/customer-keys', (req, res) => {
  try {
    res.json({ customerKeys: listCustomerKeys().map((r) => ({ id: r.id, clientId: r.client_id, clientName: r.client_name })) });
  } catch (err) {
    console.error('ViCyber Reports: list customer keys failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/customer-keys/:clientId', (req, res) => {
  const clientId = Number(req.params.clientId);
  try {
    const row = getCustomerKeyByClientId(clientId);
    if (!row) return res.status(404).json({ error: 'No API Key recorded for this client.' });
    res.json({ customerKey: { clientId: row.client_id, clientName: row.client_name, apiKey: row.api_key } });
  } catch (err) {
    console.error('ViCyber Reports: get customer key failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/customer-keys', (req, res) => {
  const clientId = Number((req.body || {}).clientId);
  const clientName = ((req.body || {}).clientName || '').trim();
  const apiKey = ((req.body || {}).apiKey || '').trim();
  if (!clientId || !clientName) return res.status(400).json({ error: 'A resolved Autotask Client is required.' });
  if (!apiKey) return res.status(400).json({ error: 'An API Key is required.' });
  try {
    addCustomerKey({ clientId, clientName, apiKey, createdByEmail: req.session.user.email, createdByName: req.session.user.name });
    res.json({ ok: true });
  } catch (err) {
    // node:sqlite names the failing UNIQUE constraint in err.message --
    // inspected here to tell the two real "rejected" cases apart (a
    // reused key vs. a customer that already has one) instead of a
    // generic 500; confirmed live against a real constraint violation
    // before shipping this (see session notes).
    if (/UNIQUE constraint failed: customer_keys\.api_key/.test(err.message)) {
      return res.status(409).json({ error: 'This API Key is already recorded for another customer.' });
    }
    if (/UNIQUE constraint failed: customer_keys\.client_id/.test(err.message)) {
      return res.status(409).json({ error: 'This customer already has an API Key recorded.' });
    }
    console.error('ViCyber Reports: add customer key failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Client Choice's own source (by request, Dec 2026) -- the UNION of every
// client with a key recorded AND every client with at least one uploaded
// report, so a client who already has report history never gets stranded
// just because nobody's entered their key yet. A client in both lists
// gets hasApiKey: true (the keyed copy wins the merge below).
router.get('/selectable-clients', (req, res) => {
  try {
    const withReports = listReportClientsDistinct().map((r) => ({ clientId: r.client_id, clientName: r.client_name, hasApiKey: false }));
    const keyed = listCustomerKeys().map((r) => ({ clientId: r.client_id, clientName: r.client_name, hasApiKey: true }));
    const byId = new Map();
    for (const c of withReports) byId.set(c.clientId, c);
    for (const c of keyed) byId.set(c.clientId, c);
    const clients = [...byId.values()].sort((a, b) => a.clientName.localeCompare(b.clientName));
    res.json({ clients });
  } catch (err) {
    console.error('ViCyber Reports: list selectable clients failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/reports', (req, res) => {
  const clientId = Number(req.query.clientId);
  if (!clientId) return res.status(400).json({ error: 'Query param "clientId" is required.' });
  try {
    const reports = listReportsForClient(clientId);
    res.json({
      reports: reports.map((r) => ({
        id: r.id,
        filename: r.filename,
        uploadedAt: r.uploaded_at,
        uploadedByName: r.uploaded_by_name,
        counts: { endpoint: r.endpoint_count, webapp: r.webapp_count, network: r.network_count, darkweb: r.darkweb_count },
      })),
    });
  } catch (err) {
    console.error('ViCyber Reports: list reports failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/reports/:id', (req, res) => {
  const reportId = Number(req.params.id);
  try {
    const report = getReport(reportId);
    if (!report) return res.status(404).json({ error: 'Report not found.' });
    const findings = listFindingsForReport(reportId);
    const categories = { endpoint: [], webapp: [], network: [], darkweb: [] };
    for (const f of findings) categories[f.category].push(f);
    res.json({
      report: { id: report.id, clientId: report.client_id, clientName: report.client_name, filename: report.filename, uploadedAt: report.uploaded_at, uploadedByName: report.uploaded_by_name },
      categories,
    });
  } catch (err) {
    console.error('ViCyber Reports: get report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Permanently deletes an uploaded report and all of its findings, by
// request -- no soft-delete/undo, same "a real DELETE, confirmed client-side
// first" convention this dashboard already uses elsewhere (see client.js's
// own confirm() before calling this).
router.delete('/reports/:id', (req, res) => {
  const reportId = Number(req.params.id);
  try {
    const report = getReport(reportId);
    if (!report) return res.status(404).json({ error: 'Report not found.' });
    deleteReport(reportId);
    res.json({ ok: true });
  } catch (err) {
    console.error('ViCyber Reports: delete report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Client report for one uploaded scan ("View Selected") -- same
// draft/edited-json shape and Generate-only-writes-draft contract as
// @dashboard/purview-audit/routes/reports.js.
function narrativeJson(row) {
  if (!row) return null;
  return {
    draft: row.draft_json ? JSON.parse(row.draft_json) : null,
    edited: row.edited_json ? JSON.parse(row.edited_json) : null,
    generatedAt: row.generated_at,
    generatedByName: row.generated_by_name,
    lastEditedAt: row.last_edited_at,
    lastEditedByName: row.last_edited_by_name,
  };
}

router.get('/reports/:id/narrative', (req, res) => {
  const reportId = Number(req.params.id);
  const report = getReport(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  try {
    res.json({ narrative: narrativeJson(getReportNarrative(reportId)) });
  } catch (err) {
    console.error('ViCyber Reports: get report narrative failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/reports/:id/narrative/generate', async (req, res) => {
  const reportId = Number(req.params.id);
  const report = getReport(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  try {
    const findings = listFindingsForReport(reportId);
    if (findings.length === 0) return res.status(400).json({ error: 'This report has no findings to report on.' });
    const result = await generateReportNarrative(report, findings);
    if (!result.ok) return res.status(502).json({ error: result.error });
    upsertReportNarrativeDraft(reportId, result.json, req.session.user.email, req.session.user.name);
    res.json({ draft: result.json });
  } catch (err) {
    console.error('ViCyber Reports: generate report narrative failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.put('/reports/:id/narrative', (req, res) => {
  const reportId = Number(req.params.id);
  const report = getReport(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  const { content } = req.body || {};
  if (!content || typeof content !== 'object') return res.status(400).json({ error: 'Body "content" (object) is required.' });
  try {
    saveReportNarrativeEdit(reportId, content, req.session.user.email, req.session.user.name);
    res.json({ ok: true });
  } catch (err) {
    console.error('ViCyber Reports: save report narrative failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Resolves two report ids (either order) to {earlierReport, laterReport}
// by `uploaded_at` -- same resolution GET /compare below already does,
// factored out so the compare-narrative routes key on the identical
// earlier/later pair regardless of which id a caller passes as "from".
function resolveComparePair(fromId, toId) {
  const reportA = getReport(fromId);
  const reportB = getReport(toId);
  if (!reportA || !reportB) return null;
  const [earlierReport, laterReport] = reportA.uploaded_at <= reportB.uploaded_at ? [reportA, reportB] : [reportB, reportA];
  return { earlierReport, laterReport };
}

router.post('/upload', upload.single('file'), async (req, res) => {
  const clientId = Number(req.body.clientId);
  const clientName = (req.body.clientName || '').trim();
  if (!clientId || !clientName) return res.status(400).json({ error: 'A nominated Autotask Client is required.' });
  if (!req.file) return res.status(400).json({ error: 'A spreadsheet file is required.' });

  try {
    const categories = parseViCyberWorkbook(req.file.buffer);
    const totalFindings = Object.values(categories).reduce((sum, rows) => sum + rows.length, 0);
    if (totalFindings === 0) {
      return res.status(400).json({ error: 'No findings were recognized in this file -- is it a real ViCyber "scan_consolidated" export?' });
    }
    const reportId = createReport({
      clientId,
      clientName,
      filename: req.file.originalname,
      uploadedByEmail: req.session.user.email,
      uploadedByName: req.session.user.name,
      categories,
    });
    res.json({ reportId });
  } catch (err) {
    console.error('ViCyber Reports: upload failed:', err.message);
    res.status(500).json({ error: `Could not read this file: ${err.message}` });
  }
});

// `from`/`to` -- the two chosen reports, EITHER order (by request, this
// page doesn't make the user figure out which upload came first) -- always
// resolved to older/newer here by their own `uploaded_at`, never trusted
// from whichever order the two ids arrived in.
router.get('/compare', (req, res) => {
  const fromId = Number(req.query.from);
  const toId = Number(req.query.to);
  if (!fromId || !toId) return res.status(400).json({ error: 'Query params "from" and "to" (report ids) are required.' });
  if (fromId === toId) return res.status(400).json({ error: 'Pick two different reports to compare.' });
  try {
    const pair = resolveComparePair(fromId, toId);
    if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
    res.json(buildCompareData(pair.earlierReport, pair.laterReport));
  } catch (err) {
    console.error('ViCyber Reports: compare failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Client report for a compare result ("Compare Selected") -- same
// draft/edited-json shape as the single-report narrative above, keyed
// on the resolved earlier/later pair rather than whichever order "from"/
// "to" arrived in. Function declaration, hoisted -- usable above by the
// plain GET /compare route too, so both share the identical diff logic.
function buildCompareData(earlierReport, laterReport) {
  const earlierFindings = listFindingsForReport(earlierReport.id);
  const laterFindings = listFindingsForReport(laterReport.id);
  const categories = { endpoint: {}, webapp: {}, network: {}, darkweb: {} };
  for (const category of Object.keys(categories)) {
    categories[category] = diffFindings(
      earlierFindings.filter((f) => f.category === category),
      laterFindings.filter((f) => f.category === category)
    );
  }
  return {
    earlierReport: { id: earlierReport.id, filename: earlierReport.filename, uploadedAt: earlierReport.uploaded_at },
    laterReport: { id: laterReport.id, filename: laterReport.filename, uploadedAt: laterReport.uploaded_at },
    categories,
  };
}

router.get('/compare/narrative', (req, res) => {
  const fromId = Number(req.query.from);
  const toId = Number(req.query.to);
  if (!fromId || !toId) return res.status(400).json({ error: 'Query params "from" and "to" (report ids) are required.' });
  const pair = resolveComparePair(fromId, toId);
  if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
  try {
    res.json({ narrative: narrativeJson(getCompareNarrative(pair.earlierReport.id, pair.laterReport.id)) });
  } catch (err) {
    console.error('ViCyber Reports: get compare narrative failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/compare/narrative/generate', async (req, res) => {
  const fromId = Number((req.body || {}).from);
  const toId = Number((req.body || {}).to);
  if (!fromId || !toId) return res.status(400).json({ error: 'Body "from" and "to" (report ids) are required.' });
  const pair = resolveComparePair(fromId, toId);
  if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
  try {
    const compareData = buildCompareData(pair.earlierReport, pair.laterReport);
    const hasAnyFindings = Object.values(compareData.categories).some((c) => c.fixed.length + c.added.length + c.stillOpen.length > 0);
    if (!hasAnyFindings) return res.status(400).json({ error: 'There is nothing to report -- these two scans have no overlapping or differing findings.' });
    const result = await generateCompareNarrative(compareData);
    if (!result.ok) return res.status(502).json({ error: result.error });
    upsertCompareNarrativeDraft(pair.earlierReport.id, pair.laterReport.id, result.json, req.session.user.email, req.session.user.name);
    res.json({ draft: result.json });
  } catch (err) {
    console.error('ViCyber Reports: generate compare narrative failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.put('/compare/narrative', (req, res) => {
  const fromId = Number((req.body || {}).from);
  const toId = Number((req.body || {}).to);
  const { content } = req.body || {};
  if (!fromId || !toId) return res.status(400).json({ error: 'Body "from" and "to" (report ids) are required.' });
  if (!content || typeof content !== 'object') return res.status(400).json({ error: 'Body "content" (object) is required.' });
  const pair = resolveComparePair(fromId, toId);
  if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
  try {
    saveCompareNarrativeEdit(pair.earlierReport.id, pair.laterReport.id, content, req.session.user.email, req.session.user.name);
    res.json({ ok: true });
  } catch (err) {
    console.error('ViCyber Reports: save compare narrative failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Simplified, client-facing "Client Report" (by request, Dec 2026) -- a
// SEPARATE draft/edit cycle from the detailed narrative above (its own
// client_summary_narratives table), generated with its own prompt (brief,
// non-technical, reasons/pros-cons framing) and cross-referenced against
// live Datto RMM patch/reboot status for endpoint findings -- see
// datto-match.js.
router.get('/reports/:id/client-summary', (req, res) => {
  const reportId = Number(req.params.id);
  const report = getReport(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  try {
    res.json({ narrative: narrativeJson(getClientSummaryNarrative(reportId)) });
  } catch (err) {
    console.error('ViCyber Reports: get client summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/reports/:id/client-summary/generate', async (req, res) => {
  const reportId = Number(req.params.id);
  const report = getReport(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  try {
    const findings = listFindingsForReport(reportId);
    if (findings.length === 0) return res.status(400).json({ error: 'This report has no findings to report on.' });
    const rmmResult = await buildRmmStatusByHostname(report.client_id);
    const rmmByFinding = new Map(findings.map((f) => [f, rmmStatusForFinding(f, rmmResult)]));
    const result = await generateClientSummary(report, findings, rmmByFinding);
    if (!result.ok) return res.status(502).json({ error: result.error });
    upsertClientSummaryNarrativeDraft(reportId, result.json, req.session.user.email, req.session.user.name);
    res.json({ draft: result.json });
  } catch (err) {
    console.error('ViCyber Reports: generate client summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.put('/reports/:id/client-summary', (req, res) => {
  const reportId = Number(req.params.id);
  const report = getReport(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  const { content } = req.body || {};
  if (!content || typeof content !== 'object') return res.status(400).json({ error: 'Body "content" (object) is required.' });
  try {
    saveClientSummaryNarrativeEdit(reportId, content, req.session.user.email, req.session.user.name);
    res.json({ ok: true });
  } catch (err) {
    console.error('ViCyber Reports: save client summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/compare/client-summary', (req, res) => {
  const fromId = Number(req.query.from);
  const toId = Number(req.query.to);
  if (!fromId || !toId) return res.status(400).json({ error: 'Query params "from" and "to" (report ids) are required.' });
  const pair = resolveComparePair(fromId, toId);
  if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
  try {
    res.json({ narrative: narrativeJson(getClientSummaryCompareNarrative(pair.earlierReport.id, pair.laterReport.id)) });
  } catch (err) {
    console.error('ViCyber Reports: get compare client summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/compare/client-summary/generate', async (req, res) => {
  const fromId = Number((req.body || {}).from);
  const toId = Number((req.body || {}).to);
  if (!fromId || !toId) return res.status(400).json({ error: 'Body "from" and "to" (report ids) are required.' });
  const pair = resolveComparePair(fromId, toId);
  if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
  try {
    const compareData = buildCompareData(pair.earlierReport, pair.laterReport);
    const hasAnyFindings = Object.values(compareData.categories).some((c) => c.fixed.length + c.added.length + c.stillOpen.length > 0);
    if (!hasAnyFindings) return res.status(400).json({ error: 'There is nothing to report -- these two scans have no overlapping or differing findings.' });
    // Both reports in a compare pair are always the same client (one
    // Client's own report history) -- client_id is read off either report.
    const rmmResult = await buildRmmStatusByHostname(pair.earlierReport.client_id);
    const rmmByFinding = new Map();
    for (const c of Object.values(compareData.categories)) {
      for (const f of [...c.fixed, ...c.added, ...c.stillOpen]) rmmByFinding.set(f, rmmStatusForFinding(f, rmmResult));
    }
    const result = await generateClientSummaryCompare(compareData, rmmByFinding);
    if (!result.ok) return res.status(502).json({ error: result.error });
    upsertClientSummaryCompareNarrativeDraft(pair.earlierReport.id, pair.laterReport.id, result.json, req.session.user.email, req.session.user.name);
    res.json({ draft: result.json });
  } catch (err) {
    console.error('ViCyber Reports: generate compare client summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.put('/compare/client-summary', (req, res) => {
  const fromId = Number((req.body || {}).from);
  const toId = Number((req.body || {}).to);
  const { content } = req.body || {};
  if (!fromId || !toId) return res.status(400).json({ error: 'Body "from" and "to" (report ids) are required.' });
  if (!content || typeof content !== 'object') return res.status(400).json({ error: 'Body "content" (object) is required.' });
  const pair = resolveComparePair(fromId, toId);
  if (!pair) return res.status(404).json({ error: 'One or both reports were not found.' });
  try {
    saveClientSummaryCompareNarrativeEdit(pair.earlierReport.id, pair.laterReport.id, content, req.session.user.email, req.session.user.name);
    res.json({ ok: true });
  } catch (err) {
    console.error('ViCyber Reports: save compare client summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
