// Microsoft 365 Audit Analysis's own persistent data -- same node:sqlite
// DatabaseSync + WAL shape every other page's db.js on this dashboard
// already uses (see @dashboard/vicyber-reports/db.js for the house style
// this follows). One data.db file, auto-discovered and backed up nightly
// by scripts/backup-databases.js -- no changes needed there for a new
// package.
//
// investigation_id is denormalized directly onto every table (not just
// reached via a join chain), by deliberate choice -- vicyber-reports'
// own client_id-on-the-top-level-table pattern is the PRINCIPLE this
// follows (never trust an uploaded file's own content for whose data it
// is; every read is scoped), but this schema nests far deeper
// (investigation -> source_files -> events -> findings -> finding_events,
// plus reports/notes/ai_call_log/activity_log all under one
// investigation), so repeating investigation_id on every table means no
// query at any depth can blend two investigations' data, without relying
// on a long join chain to prove isolation.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS investigations (
    id INTEGER PRIMARY KEY,
    client_name TEXT NOT NULL,
    -- Only Client Name is required, by request -- Employee Name,
    -- Investigated Account and the requested period are all genuinely
    -- optional, filled in when known, never demanded up front just to
    -- run an analysis ("I just want you to analyse the data").
    employee_name TEXT,
    investigated_account TEXT,
    ticket_reference TEXT,
    timezone TEXT NOT NULL DEFAULT 'Australia/Brisbane',
    requested_period_start TEXT,
    requested_period_end TEXT,
    -- Populated only when an export's own metadata actually carries the
    -- original search parameters -- never guessed/invented otherwise. See
    -- ingest/field-extractor.js.
    original_search_params_json TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    created_by_email TEXT,
    created_by_name TEXT,
    updated_at TEXT NOT NULL
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS source_files (
    id INTEGER PRIMARY KEY,
    investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    filename TEXT NOT NULL,
    -- The original file's bytes are NOT duplicated here -- they're
    -- uploaded to SharePoint synchronously as part of ingest (see
    -- routes/upload.js), and this is the only durable copy. By request
    -- ("no need for the Blob") -- parsed once from the in-memory multer
    -- buffer, same "parse once, never written to disk itself" reasoning
    -- @dashboard/vicyber-reports already documents, then the buffer is
    -- discarded once its SharePoint upload succeeds. "Retain original
    -- uploaded files for technician inspection" (spec section 3) is
    -- satisfied by sharepoint_web_url below, not a second local copy.
    sharepoint_web_url TEXT NOT NULL,
    row_count INTEGER NOT NULL DEFAULT 0,
    parse_warnings_json TEXT NOT NULL DEFAULT '[]',
    uploaded_at TEXT NOT NULL,
    uploaded_by_email TEXT,
    uploaded_by_name TEXT
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_source_files_investigation ON source_files(investigation_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    source_file_id INTEGER NOT NULL REFERENCES source_files(id),
    source_row_number INTEGER NOT NULL,
    event_record_id TEXT,
    creation_date_utc TEXT,
    creation_date_local TEXT,
    user_id TEXT,
    operation TEXT,
    workload TEXT,
    record_type TEXT,
    client_ip TEXT,
    user_agent TEXT,
    object_id TEXT,
    source_file_name TEXT,
    source_relative_url TEXT,
    site_url TEXT,
    application_id TEXT,
    device_name TEXT,
    device_id TEXT,
    sharing_type TEXT,
    target_user_or_group_name TEXT,
    zip_file_name TEXT,
    correlation_id TEXT,
    -- Anything extracted beyond the named columns above (see
    -- field-extractor.js's EXTRA_FIELD_KEYS).
    extra_fields_json TEXT NOT NULL DEFAULT '{}',
    -- The AuditData column's own parsed JSON, verbatim.
    audit_data_json TEXT,
    -- The original CSV row, verbatim, exactly as xlsx returned it --
    -- technician inspection of record (section 3) never depends on
    -- field-extractor.js having read something correctly.
    raw_row_json TEXT NOT NULL,
    is_parse_error INTEGER NOT NULL DEFAULT 0,
    parse_error_message TEXT
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_events_investigation_time ON events(investigation_id, creation_date_utc)');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_investigation_record ON events(investigation_id, event_record_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS analysis_runs (
    id INTEGER PRIMARY KEY,
    investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    run_at TEXT NOT NULL,
    run_by_email TEXT,
    run_by_name TEXT,
    -- The exact thresholds used for this run -- makes "configurable"
    -- (spec section 5) also auditable, not just adjustable.
    detection_config_json TEXT NOT NULL DEFAULT '{}'
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_analysis_runs_investigation ON analysis_runs(investigation_id)');

// Migration: filters_json (Dec 2026) -- the Search section's own Date
// Range/UserId/Operation, if any were active when this run was started.
// Needed so the Client Report/Internal Assessment tabs can show the
// actual date range a run covered instead of always the full
// investigation's span, even though those tabs are a separate view from
// the Analysis tab that ran it. Same idempotent ALTER-TABLE-ADD-COLUMN
// pattern packages/announcements/db.js already uses.
function migrateAddAnalysisRunFilters() {
  const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'analysis_runs'`).get();
  if (!current || current.sql.includes('filters_json')) return;
  db.exec('ALTER TABLE analysis_runs ADD COLUMN filters_json TEXT');
}
migrateAddAnalysisRunFilters();

db.exec(`
  CREATE TABLE IF NOT EXISTS findings (
    id INTEGER PRIMARY KEY,
    investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    analysis_run_id INTEGER NOT NULL REFERENCES analysis_runs(id),
    category TEXT NOT NULL CHECK (category IN (
      'concentrated_download', 'bulk_zip', 'repeated_access', 'sharing_activity',
      'document_category', 'auth_device', 'exchange_activity', 'teams_activity'
    )),
    -- A neutral, deterministic string -- never "suspicious"/"deliberate"/
    -- any intent language. See analysis/*'s own title-building helpers.
    title TEXT NOT NULL,
    -- Counts/distinct-file counts/IPs/duration -- the actual numbers, not
    -- prose. The AI narrative step reads this, never the raw events.
    summary_json TEXT NOT NULL DEFAULT '{}',
    earliest_event_utc TEXT,
    latest_event_utc TEXT
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_findings_investigation ON findings(investigation_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(analysis_run_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS finding_events (
    finding_id INTEGER NOT NULL REFERENCES findings(id),
    event_id INTEGER NOT NULL REFERENCES events(id),
    PRIMARY KEY (finding_id, event_id)
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_finding_events_event ON finding_events(event_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    kind TEXT NOT NULL CHECK (kind IN ('client', 'internal')),
    -- The last raw AI output -- kept for audit/diff, NEVER rendered or
    -- copied directly. See narrative/ai-call-log.js's own comment on why
    -- this is distinct from ai_call_log below.
    draft_json TEXT,
    -- Technician-edited -- the ONLY thing ever rendered or copied. See
    -- reporting/validators.js.
    edited_json TEXT,
    generated_at TEXT,
    generated_by_email TEXT,
    generated_by_name TEXT,
    last_edited_at TEXT,
    last_edited_by_email TEXT,
    last_edited_by_name TEXT,
    UNIQUE(investigation_id, kind)
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_reports_investigation ON reports(investigation_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS technician_notes (
    id INTEGER PRIMARY KEY,
    investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    note_text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by_email TEXT,
    created_by_name TEXT
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_technician_notes_investigation ON technician_notes(investigation_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS ai_call_log (
    id INTEGER PRIMARY KEY,
    -- NOT a REFERENCES investigations(id) FK, deliberately -- node:sqlite
    -- enforces foreign keys by default (confirmed live), and this table
    -- is explicitly designed to survive deleteInvestigation() (a
    -- compliance record that something happened must outlast the
    -- underlying data being purged). An enforced FK here would make
    -- deletion itself throw a constraint violation the moment an
    -- investigation with any logged AI call was deleted.
    investigation_id INTEGER NOT NULL,
    report_kind TEXT NOT NULL CHECK (report_kind IN ('client', 'internal')),
    at TEXT NOT NULL,
    user_email TEXT,
    user_name TEXT,
    model TEXT NOT NULL,
    findings_sent_json TEXT NOT NULL,
    narrative_returned_raw TEXT,
    narrative_returned_json TEXT,
    parse_ok INTEGER NOT NULL DEFAULT 0,
    error_message TEXT
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_ai_call_log_investigation ON ai_call_log(investigation_id)');

db.exec(`
  CREATE TABLE IF NOT EXISTS activity_log (
    id INTEGER PRIMARY KEY,
    -- Not an enforced FK -- same reasoning as ai_call_log above.
    investigation_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    user_email TEXT,
    user_name TEXT,
    action TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}'
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_activity_log_investigation ON activity_log(investigation_id)');

// Watch section's own tunable detection settings (by request, Dec 2026,
// "is this configurable... do you think we've done enough") -- global
// (not per-investigation, unlike everything above), admin-only to edit
// (see routes/analysis.js's own isDashboardAdmin gate), same flat
// key/value-JSON shape the SaaS Alerts Smart View design already settled
// on for its own scoring_config. Only covers the three Watch signals
// that were genuinely unverified/arbitrary when first built
// (analysis/watch.js's own WATCH_CONFIG_DEFAULTS) -- Sign-in, Bulk ZIP,
// Concentrated Download and External Sharing stay on their existing,
// already-verified-against-real-data logic, unaffected by this table.
db.exec(`
  CREATE TABLE IF NOT EXISTS watch_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT,
    updated_by_email TEXT,
    updated_by_name TEXT
  );
`);

function nowIso() {
  return new Date().toISOString();
}

// ---- investigations ----

function createInvestigation({ clientName, employeeName, investigatedAccount, ticketReference, timezone, requestedPeriodStart, requestedPeriodEnd, createdByEmail, createdByName }) {
  const at = nowIso();
  const result = db
    .prepare(
      `INSERT INTO investigations (client_name, employee_name, investigated_account, ticket_reference, timezone, requested_period_start, requested_period_end, status, created_at, created_by_email, created_by_name, updated_at)
       VALUES ($clientName, $employeeName, $investigatedAccount, $ticketReference, $timezone, $requestedPeriodStart, $requestedPeriodEnd, 'open', $at, $createdByEmail, $createdByName, $at)`
    )
    .run({
      $clientName: clientName,
      $employeeName: employeeName || null,
      $investigatedAccount: investigatedAccount || null,
      $ticketReference: ticketReference || null,
      $timezone: timezone || 'Australia/Brisbane',
      $requestedPeriodStart: requestedPeriodStart || null,
      $requestedPeriodEnd: requestedPeriodEnd || null,
      $at: at,
      $createdByEmail: createdByEmail || null,
      $createdByName: createdByName || null,
    });
  return Number(result.lastInsertRowid);
}

function listInvestigations() {
  return db.prepare('SELECT * FROM investigations ORDER BY created_at DESC').all();
}

function getInvestigation(id) {
  return db.prepare('SELECT * FROM investigations WHERE id = ?').get(id);
}

// Partial update -- only the fields actually present in `fields` are
// touched, so callers never have to re-send the whole record just to
// change one of Employee Name / Investigated Account / Ticket
// Reference / Status (Amber asked how to edit these after creation --
// there was previously no way to).
function updateInvestigation(id, fields) {
  const columns = { employeeName: 'employee_name', investigatedAccount: 'investigated_account', ticketReference: 'ticket_reference', status: 'status' };
  const sets = [];
  const params = { $id: id, $updatedAt: nowIso() };
  for (const [key, column] of Object.entries(columns)) {
    if (fields[key] === undefined) continue;
    sets.push(`${column} = $${key}`);
    params[`$${key}`] = fields[key];
  }
  if (sets.length === 0) return;
  sets.push('updated_at = $updatedAt');
  db.prepare(`UPDATE investigations SET ${sets.join(', ')} WHERE id = $id`).run(params);
}

function updateInvestigationSearchParams(id, originalSearchParams) {
  db.prepare('UPDATE investigations SET original_search_params_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(originalSearchParams || {}),
    nowIso(),
    id
  );
}

// ---- source_files ----

// sharePointWebUrl is required -- by the time this is called, the
// original file has already been uploaded to SharePoint (see
// routes/upload.js); there is no local copy of the bytes to fall back
// to, so a row is never created without a real archive location.
function insertSourceFile({ investigationId, filename, sharePointWebUrl, rowCount, parseWarnings, uploadedByEmail, uploadedByName }) {
  const result = db
    .prepare(
      `INSERT INTO source_files (investigation_id, filename, sharepoint_web_url, row_count, parse_warnings_json, uploaded_at, uploaded_by_email, uploaded_by_name)
       VALUES ($investigationId, $filename, $sharePointWebUrl, $rowCount, $parseWarningsJson, $uploadedAt, $uploadedByEmail, $uploadedByName)`
    )
    .run({
      $investigationId: investigationId,
      $filename: filename,
      $sharePointWebUrl: sharePointWebUrl,
      $rowCount: rowCount,
      $parseWarningsJson: JSON.stringify(parseWarnings || []),
      $uploadedAt: nowIso(),
      $uploadedByEmail: uploadedByEmail || null,
      $uploadedByName: uploadedByName || null,
    });
  return Number(result.lastInsertRowid);
}

function listSourceFiles(investigationId) {
  return db
    .prepare('SELECT id, investigation_id, filename, row_count, parse_warnings_json, sharepoint_web_url, uploaded_at, uploaded_by_email, uploaded_by_name FROM source_files WHERE investigation_id = ? ORDER BY uploaded_at ASC')
    .all(investigationId);
}

// ---- events ----

// Inserts every parsed event for one source file as a single transaction
// -- either the whole file's rows land, or none of them do, never a
// half-written file if something throws partway through a long event
// list.
function insertEvents(investigationId, sourceFileId, events) {
  db.exec('BEGIN');
  try {
    const insert = db.prepare(`
      INSERT INTO events (
        investigation_id, source_file_id, source_row_number, event_record_id,
        creation_date_utc, creation_date_local, user_id, operation, workload, record_type,
        client_ip, user_agent, object_id, source_file_name, source_relative_url, site_url,
        application_id, device_name, device_id, sharing_type, target_user_or_group_name,
        zip_file_name, correlation_id, extra_fields_json, audit_data_json, raw_row_json,
        is_parse_error, parse_error_message
      ) VALUES (
        $investigationId, $sourceFileId, $sourceRowNumber, $eventRecordId,
        $creationDateUtc, $creationDateLocal, $userId, $operation, $workload, $recordType,
        $clientIp, $userAgent, $objectId, $sourceFileName, $sourceRelativeUrl, $siteUrl,
        $applicationId, $deviceName, $deviceId, $sharingType, $targetUserOrGroupName,
        $zipFileName, $correlationId, $extraFieldsJson, $auditDataJson, $rawRowJson,
        $isParseError, $parseErrorMessage
      )
    `);
    for (const e of events) {
      insert.run({
        $investigationId: investigationId,
        $sourceFileId: sourceFileId,
        $sourceRowNumber: e.sourceRowNumber,
        $eventRecordId: e.eventRecordId ?? null,
        $creationDateUtc: e.creationDateUtc ?? null,
        $creationDateLocal: e.creationDateLocal ?? null,
        $userId: e.userId ?? null,
        $operation: e.operation ?? null,
        $workload: e.workload ?? null,
        $recordType: e.recordType ?? null,
        $clientIp: e.clientIp ?? null,
        $userAgent: e.userAgent ?? null,
        $objectId: e.objectId ?? null,
        $sourceFileName: e.sourceFileName ?? null,
        $sourceRelativeUrl: e.sourceRelativeUrl ?? null,
        $siteUrl: e.siteUrl ?? null,
        $applicationId: e.applicationId ?? null,
        $deviceName: e.deviceName ?? null,
        $deviceId: e.deviceId ?? null,
        $sharingType: e.sharingType ?? null,
        $targetUserOrGroupName: e.targetUserOrGroupName ?? null,
        $zipFileName: e.zipFileName ?? null,
        $correlationId: e.correlationId ?? null,
        $extraFieldsJson: JSON.stringify(e.extraFields || {}),
        $auditDataJson: e.auditData != null ? JSON.stringify(e.auditData) : null,
        $rawRowJson: JSON.stringify(e.rawRow || {}),
        $isParseError: e.isParseError ? 1 : 0,
        $parseErrorMessage: e.parseErrorMessage ?? null,
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function listEventRecordIds(investigationId) {
  return db
    .prepare('SELECT event_record_id FROM events WHERE investigation_id = ? AND event_record_id IS NOT NULL')
    .all(investigationId)
    .map((r) => r.event_record_id);
}

function getEventsForInvestigation(investigationId) {
  return db.prepare('SELECT * FROM events WHERE investigation_id = ? ORDER BY creation_date_utc ASC').all(investigationId);
}

function getEvent(eventId, investigationId) {
  return db.prepare('SELECT * FROM events WHERE id = ? AND investigation_id = ?').get(eventId, investigationId);
}

function getEventsByIds(eventIds, investigationId) {
  if (eventIds.length === 0) return [];
  const placeholders = eventIds.map(() => '?').join(',');
  return db
    .prepare(`SELECT * FROM events WHERE investigation_id = ? AND id IN (${placeholders}) ORDER BY creation_date_utc ASC`)
    .all(investigationId, ...eventIds);
}

function countEvents(investigationId) {
  return db.prepare('SELECT COUNT(*) AS n FROM events WHERE investigation_id = ?').get(investigationId).n;
}

// ---- analysis_runs / findings / finding_events ----

// One transaction: a new analysis_runs row, then every finding + its
// finding_events links, with this investigation's PRIOR findings/
// finding_events/analysis_runs removed first -- regenerating never
// accumulates stale findings, and never touches events/source_files (the
// original evidence), satisfying "regenerate without losing original
// evidence" (spec section 10).
function replaceAnalysis(investigationId, { runByEmail, runByName, detectionConfig, findings, filters }) {
  db.exec('BEGIN');
  try {
    const oldRuns = db.prepare('SELECT id FROM analysis_runs WHERE investigation_id = ?').all(investigationId).map((r) => r.id);
    for (const runId of oldRuns) {
      db.prepare('DELETE FROM finding_events WHERE finding_id IN (SELECT id FROM findings WHERE analysis_run_id = ?)').run(runId);
      db.prepare('DELETE FROM findings WHERE analysis_run_id = ?').run(runId);
    }
    db.prepare('DELETE FROM analysis_runs WHERE investigation_id = ?').run(investigationId);

    const runResult = db
      .prepare('INSERT INTO analysis_runs (investigation_id, run_at, run_by_email, run_by_name, detection_config_json, filters_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(investigationId, nowIso(), runByEmail || null, runByName || null, JSON.stringify(detectionConfig || {}), filters ? JSON.stringify(filters) : null);
    const runId = Number(runResult.lastInsertRowid);

    const insertFinding = db.prepare(`
      INSERT INTO findings (investigation_id, analysis_run_id, category, title, summary_json, earliest_event_utc, latest_event_utc)
      VALUES ($investigationId, $runId, $category, $title, $summaryJson, $earliestEventUtc, $latestEventUtc)
    `);
    const insertFindingEvent = db.prepare('INSERT INTO finding_events (finding_id, event_id) VALUES (?, ?)');
    for (const f of findings) {
      const result = insertFinding.run({
        $investigationId: investigationId,
        $runId: runId,
        $category: f.category,
        $title: f.title,
        $summaryJson: JSON.stringify(f.summary || {}),
        $earliestEventUtc: f.earliestEventUtc ?? null,
        $latestEventUtc: f.latestEventUtc ?? null,
      });
      const findingId = Number(result.lastInsertRowid);
      for (const eventId of f.eventIds || []) {
        insertFindingEvent.run(findingId, eventId);
      }
    }
    db.exec('COMMIT');
    return runId;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function listFindings(investigationId) {
  return db.prepare('SELECT * FROM findings WHERE investigation_id = ? ORDER BY earliest_event_utc ASC').all(investigationId);
}

// The filters (if any) the CURRENT analysis run used -- at most one
// analysis_runs row ever exists per investigation (replaceAnalysis above
// always clears prior runs first), so this is just that row's own
// filters_json. Null when no run has happened yet, or the run that did
// happen wasn't filtered -- callers should fall back to the whole
// investigation in either case.
function getCurrentAnalysisRunFilters(investigationId) {
  const row = db.prepare('SELECT filters_json FROM analysis_runs WHERE investigation_id = ?').get(investigationId);
  if (!row || !row.filters_json) return null;
  try {
    return JSON.parse(row.filters_json);
  } catch (err) {
    return null;
  }
}

function getFinding(findingId, investigationId) {
  return db.prepare('SELECT * FROM findings WHERE id = ? AND investigation_id = ?').get(findingId, investigationId);
}

function getFindingEventIds(findingId) {
  return db.prepare('SELECT event_id FROM finding_events WHERE finding_id = ?').all(findingId).map((r) => r.event_id);
}

// ---- reports ----

function getReport(investigationId, kind) {
  return db.prepare('SELECT * FROM reports WHERE investigation_id = ? AND kind = ?').get(investigationId, kind);
}

function upsertReportDraft(investigationId, kind, draft, generatedByEmail, generatedByName) {
  const at = nowIso();
  const existing = getReport(investigationId, kind);
  if (existing) {
    db.prepare('UPDATE reports SET draft_json = ?, generated_at = ?, generated_by_email = ?, generated_by_name = ? WHERE id = ?').run(
      JSON.stringify(draft),
      at,
      generatedByEmail || null,
      generatedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO reports (investigation_id, kind, draft_json, generated_at, generated_by_email, generated_by_name) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(investigationId, kind, JSON.stringify(draft), at, generatedByEmail || null, generatedByName || null);
  }
}

function saveReportEdit(investigationId, kind, editedContent, editedByEmail, editedByName) {
  const at = nowIso();
  const existing = getReport(investigationId, kind);
  if (existing) {
    db.prepare('UPDATE reports SET edited_json = ?, last_edited_at = ?, last_edited_by_email = ?, last_edited_by_name = ? WHERE id = ?').run(
      JSON.stringify(editedContent),
      at,
      editedByEmail || null,
      editedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO reports (investigation_id, kind, edited_json, last_edited_at, last_edited_by_email, last_edited_by_name) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(investigationId, kind, JSON.stringify(editedContent), at, editedByEmail || null, editedByName || null);
  }
}

// ---- technician_notes ----

function addTechnicianNote(investigationId, noteText, createdByEmail, createdByName) {
  db.prepare('INSERT INTO technician_notes (investigation_id, note_text, created_at, created_by_email, created_by_name) VALUES (?, ?, ?, ?, ?)').run(
    investigationId,
    noteText,
    nowIso(),
    createdByEmail || null,
    createdByName || null
  );
}

function listTechnicianNotes(investigationId) {
  return db.prepare('SELECT * FROM technician_notes WHERE investigation_id = ? ORDER BY created_at ASC').all(investigationId);
}

// ---- ai_call_log ----

function logAiCall({ investigationId, reportKind, userEmail, userName, model, findingsSent, narrativeReturnedRaw, narrativeReturnedJson, parseOk, errorMessage }) {
  db.prepare(
    `INSERT INTO ai_call_log (investigation_id, report_kind, at, user_email, user_name, model, findings_sent_json, narrative_returned_raw, narrative_returned_json, parse_ok, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    investigationId,
    reportKind,
    nowIso(),
    userEmail || null,
    userName || null,
    model,
    JSON.stringify(findingsSent),
    narrativeReturnedRaw ?? null,
    narrativeReturnedJson != null ? JSON.stringify(narrativeReturnedJson) : null,
    parseOk ? 1 : 0,
    errorMessage ?? null
  );
}

function listAiCallLog(investigationId) {
  return db.prepare('SELECT * FROM ai_call_log WHERE investigation_id = ? ORDER BY at ASC').all(investigationId);
}

// ---- activity_log ----

function logActivity({ investigationId, userEmail, userName, action, detail }) {
  db.prepare('INSERT INTO activity_log (investigation_id, at, user_email, user_name, action, detail_json) VALUES (?, ?, ?, ?, ?, ?)').run(
    investigationId,
    nowIso(),
    userEmail || null,
    userName || null,
    action,
    JSON.stringify(detail || {})
  );
}

function listActivityLog(investigationId) {
  return db.prepare('SELECT * FROM activity_log WHERE investigation_id = ? ORDER BY at ASC').all(investigationId);
}

// ---- watch_config ----

function getWatchConfig() {
  const rows = db.prepare('SELECT key, value_json FROM watch_config').all();
  const out = {};
  for (const r of rows) {
    try {
      out[r.key] = JSON.parse(r.value_json);
    } catch (err) {
      // Malformed stored value -- skip it, let the caller's own default
      // for this key stand in rather than throwing the whole config read.
    }
  }
  return out;
}

function setWatchConfig(values, updatedByEmail, updatedByName) {
  const at = nowIso();
  const stmt = db.prepare(`
    INSERT INTO watch_config (key, value_json, updated_at, updated_by_email, updated_by_name)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by_email = excluded.updated_by_email, updated_by_name = excluded.updated_by_name
  `);
  for (const [key, value] of Object.entries(values)) {
    stmt.run(key, JSON.stringify(value), at, updatedByEmail || null, updatedByName || null);
  }
}

// ---- deletion ----

// Permanently removes an investigation and everything evidentiary about
// it (source files, events, findings, reports, notes) as one
// transaction -- but PRESERVES ai_call_log/activity_log rows, a
// compliance record that something happened must survive the underlying
// data being purged.
function deleteInvestigation(investigationId) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM finding_events WHERE finding_id IN (SELECT id FROM findings WHERE investigation_id = ?)').run(investigationId);
    db.prepare('DELETE FROM findings WHERE investigation_id = ?').run(investigationId);
    db.prepare('DELETE FROM analysis_runs WHERE investigation_id = ?').run(investigationId);
    db.prepare('DELETE FROM reports WHERE investigation_id = ?').run(investigationId);
    db.prepare('DELETE FROM technician_notes WHERE investigation_id = ?').run(investigationId);
    db.prepare('DELETE FROM events WHERE investigation_id = ?').run(investigationId);
    db.prepare('DELETE FROM source_files WHERE investigation_id = ?').run(investigationId);
    const result = db.prepare('DELETE FROM investigations WHERE id = ?').run(investigationId);
    db.exec('COMMIT');
    return result.changes > 0;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = {
  createInvestigation,
  listInvestigations,
  getInvestigation,
  updateInvestigation,
  updateInvestigationSearchParams,
  insertSourceFile,
  listSourceFiles,
  insertEvents,
  listEventRecordIds,
  getEventsForInvestigation,
  getEvent,
  getEventsByIds,
  countEvents,
  replaceAnalysis,
  getCurrentAnalysisRunFilters,
  listFindings,
  getFinding,
  getFindingEventIds,
  getReport,
  upsertReportDraft,
  saveReportEdit,
  addTechnicianNote,
  listTechnicianNotes,
  logAiCall,
  listAiCallLog,
  logActivity,
  listActivityLog,
  getWatchConfig,
  setWatchConfig,
  deleteInvestigation,
};
