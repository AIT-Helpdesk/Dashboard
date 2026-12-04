const express = require('express');
const db = require('../db');
const { COMMON_TIMEZONES, isSupportedTimeZone } = require('../ingest/timezone');

const router = express.Router();
router.use(express.json());

router.get('/timezones', (req, res) => {
  res.json({ timezones: COMMON_TIMEZONES });
});

router.get('/investigations', (req, res) => {
  try {
    const investigations = db.listInvestigations();
    res.json({
      investigations: investigations.map((inv) => ({
        id: inv.id,
        clientName: inv.client_name,
        employeeName: inv.employee_name,
        investigatedAccount: inv.investigated_account,
        ticketReference: inv.ticket_reference,
        timezone: inv.timezone,
        status: inv.status,
        createdAt: inv.created_at,
        createdByName: inv.created_by_name,
      })),
    });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: list investigations failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/investigations', (req, res) => {
  const { clientName, employeeName, investigatedAccount, ticketReference, timezone, requestedPeriodStart, requestedPeriodEnd } = req.body || {};
  // Only Client Name is required, by request -- Employee Name,
  // Investigated Account and the requested period are all genuinely
  // optional ("I just want you to analyse the data").
  if (!clientName || !String(clientName).trim()) return res.status(400).json({ error: 'A client name is required.' });
  const tz = timezone || 'Australia/Brisbane';
  if (!isSupportedTimeZone(tz)) return res.status(400).json({ error: `"${tz}" is not a recognized timezone.` });
  try {
    const id = db.createInvestigation({
      clientName: String(clientName).trim(),
      employeeName: employeeName ? String(employeeName).trim() : null,
      investigatedAccount: investigatedAccount ? String(investigatedAccount).trim() : null,
      ticketReference: ticketReference ? String(ticketReference).trim() : null,
      timezone: tz,
      requestedPeriodStart: requestedPeriodStart || null,
      requestedPeriodEnd: requestedPeriodEnd || null,
      createdByEmail: req.session.user.email,
      createdByName: req.session.user.name,
    });
    db.logActivity({ investigationId: id, userEmail: req.session.user.email, userName: req.session.user.name, action: 'investigation_created', detail: { clientName } });
    res.json({ investigationId: id });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: create investigation failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/investigations/:id', (req, res) => {
  const id = Number(req.params.id);
  try {
    const inv = db.getInvestigation(id);
    if (!inv) return res.status(404).json({ error: 'Investigation not found.' });
    const sourceFiles = db.listSourceFiles(id);
    res.json({
      investigation: {
        id: inv.id,
        clientName: inv.client_name,
        employeeName: inv.employee_name,
        investigatedAccount: inv.investigated_account,
        ticketReference: inv.ticket_reference,
        timezone: inv.timezone,
        requestedPeriodStart: inv.requested_period_start,
        requestedPeriodEnd: inv.requested_period_end,
        originalSearchParams: inv.original_search_params_json ? JSON.parse(inv.original_search_params_json) : null,
        status: inv.status,
        createdAt: inv.created_at,
        createdByName: inv.created_by_name,
      },
      sourceFiles: sourceFiles.map((f) => ({
        id: f.id,
        filename: f.filename,
        rowCount: f.row_count,
        parseWarnings: JSON.parse(f.parse_warnings_json || '[]'),
        sharePointWebUrl: f.sharepoint_web_url,
        uploadedAt: f.uploaded_at,
        uploadedByName: f.uploaded_by_name,
      })),
    });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: get investigation failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

const VALID_STATUSES = new Set(['open', 'in_progress', 'closed']);

// Lets a technician fix up Employee Name / Investigated Account /
// Ticket Reference, or change Status, after an investigation's
// already been created -- there was previously no way to edit any of
// these once Create Investigation had been clicked.
router.patch('/investigations/:id', (req, res) => {
  const id = Number(req.params.id);
  const investigation = db.getInvestigation(id);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  const { employeeName, investigatedAccount, ticketReference, status } = req.body || {};
  if (status !== undefined && !VALID_STATUSES.has(status)) {
    return res.status(400).json({ error: `status must be one of: ${[...VALID_STATUSES].join(', ')}.` });
  }
  const fields = {};
  if (employeeName !== undefined) fields.employeeName = employeeName ? String(employeeName).trim() : null;
  if (investigatedAccount !== undefined) fields.investigatedAccount = investigatedAccount ? String(investigatedAccount).trim() : null;
  if (ticketReference !== undefined) fields.ticketReference = ticketReference ? String(ticketReference).trim() : null;
  if (status !== undefined) fields.status = status;
  try {
    db.updateInvestigation(id, fields);
    db.logActivity({ investigationId: id, userEmail: req.session.user.email, userName: req.session.user.name, action: 'investigation_updated', detail: fields });
    res.json({ ok: true });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: update investigation failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
