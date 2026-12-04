const express = require('express');
const db = require('../db');
const { generateClientReport } = require('../narrative/generate-client-report');
const { generateInternalAssessment } = require('../narrative/generate-internal-assessment');
const { validateNoSpeculation } = require('../reporting/validators');

const router = express.Router();
router.use(express.json());

const VALID_KINDS = new Set(['client', 'internal']);

function reportJson(report) {
  if (!report) return null;
  return {
    draft: report.draft_json ? JSON.parse(report.draft_json) : null,
    edited: report.edited_json ? JSON.parse(report.edited_json) : null,
    generatedAt: report.generated_at,
    generatedByName: report.generated_by_name,
    lastEditedAt: report.last_edited_at,
    lastEditedByName: report.last_edited_by_name,
  };
}

router.get('/investigations/:id/reports/:kind', (req, res) => {
  const investigationId = Number(req.params.id);
  const kind = req.params.kind;
  if (!VALID_KINDS.has(kind)) return res.status(400).json({ error: 'kind must be "client" or "internal".' });
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    res.json({ report: reportJson(db.getReport(investigationId, kind)) });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: get report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Generation only ever writes draft_json -- the UI copies that into an
// editable form and SAVES to edited_json separately (PUT below).
// edited_json is the only thing ever rendered/copied, mirroring
// @dashboard/live-reports' own "edited-form-is-source-of-truth-at-
// export-time" principle. A fresh Generate overwrites the previous
// draft but never touches edited_json -- a technician who already
// edited a prior draft doesn't lose that work just by re-generating
// (they'd need to deliberately re-copy the new draft over their edits
// via the UI's own "load draft into editor" action).
router.post('/investigations/:id/reports/:kind/generate', async (req, res) => {
  const investigationId = Number(req.params.id);
  const kind = req.params.kind;
  if (!VALID_KINDS.has(kind)) return res.status(400).json({ error: 'kind must be "client" or "internal".' });
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  try {
    const findings = db.listFindings(investigationId);
    if (findings.length === 0) {
      return res.status(400).json({ error: 'No findings yet -- run analysis first.' });
    }
    const generator = kind === 'client' ? generateClientReport : generateInternalAssessment;
    const result = await generator(investigation, findings, { userEmail: req.session.user.email, userName: req.session.user.name });
    if (!result.ok) return res.status(502).json({ error: result.error });
    db.upsertReportDraft(investigationId, kind, result.json, req.session.user.email, req.session.user.name);
    db.logActivity({ investigationId, userEmail: req.session.user.email, userName: req.session.user.name, action: 'report_generated', detail: { kind } });
    res.json({ draft: result.json });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: generate report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.put('/investigations/:id/reports/:kind', (req, res) => {
  const investigationId = Number(req.params.id);
  const kind = req.params.kind;
  if (!VALID_KINDS.has(kind)) return res.status(400).json({ error: 'kind must be "client" or "internal".' });
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  const { content } = req.body || {};
  if (!content || typeof content !== 'object') return res.status(400).json({ error: 'Body "content" (object) is required.' });
  try {
    db.saveReportEdit(investigationId, kind, content, req.session.user.email, req.session.user.name);
    db.logActivity({ investigationId, userEmail: req.session.user.email, userName: req.session.user.name, action: 'report_edited', detail: { kind } });
    res.json({ ok: true });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: save report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Checked against the EDITED text at Copy time (client.js sends whatever
// plain text it's about to put on the clipboard) -- never just the raw
// AI draft, since an edit could reintroduce speculative wording just as
// easily as the model could.
router.post('/investigations/:id/reports/:kind/validate', (req, res) => {
  const { text } = req.body || {};
  res.json(validateNoSpeculation(text || ''));
});

router.get('/investigations/:id/notes', (req, res) => {
  const investigationId = Number(req.params.id);
  try {
    const notes = db.listTechnicianNotes(investigationId);
    res.json({ notes: notes.map((n) => ({ id: n.id, text: n.note_text, createdAt: n.created_at, createdByName: n.created_by_name })) });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: list notes failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/investigations/:id/notes', (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  const { text } = req.body || {};
  if (!text || !String(text).trim()) return res.status(400).json({ error: 'Note text is required.' });
  try {
    db.addTechnicianNote(investigationId, String(text).trim(), req.session.user.email, req.session.user.name);
    db.logActivity({ investigationId, userEmail: req.session.user.email, userName: req.session.user.name, action: 'note_added', detail: {} });
    res.json({ ok: true });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: add note failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
