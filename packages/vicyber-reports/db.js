// ViCyber Reports' own persistent data -- one row per uploaded scan
// spreadsheet (`reports`) and one row per individual finding inside it
// (`findings`), so a later upload for the same Client can be compared
// against an earlier one (Fixed/New/Still Open, see compare.js). Same
// `node:sqlite` DatabaseSync + WAL shape every other page's db.js on this
// dashboard already uses (see @dashboard/announcements/db.js for the house
// style this follows).
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    -- The Autotask Client this upload was NOMINATED for, by request -- never
    -- trusted from the spreadsheet's own "Asset Owner" column, which is
    -- ViCyber's own internal account name and can genuinely disagree with
    -- the real Autotask Client (confirmed live against a real sample file:
    -- "Asset Owner" read "Fairway Capital" throughout a report that was
    -- actually for "Flow Financial").
    client_id INTEGER NOT NULL,
    client_name TEXT NOT NULL,
    filename TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    uploaded_by_email TEXT,
    uploaded_by_name TEXT,
    -- Denormalized per-category counts, by request-adjacent convenience --
    -- lets the "past reports for this Client" list show at a glance without
    -- a second query/join against findings for every row in that list.
    endpoint_count INTEGER NOT NULL DEFAULT 0,
    webapp_count INTEGER NOT NULL DEFAULT 0,
    network_count INTEGER NOT NULL DEFAULT 0,
    darkweb_count INTEGER NOT NULL DEFAULT 0
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_reports_client ON reports(client_id, uploaded_at)');

// Per-customer ViCyber API Key (by request, Dec 2026) -- one row per
// Autotask Client, `client_id` UNIQUE (one key per customer -- adding a
// second for an already-registered customer is rejected, not a silent
// replace) and `api_key` UNIQUE (a key can't be recorded against two
// different customers). Both constraints are enforced by SQLite itself;
// server.js's own POST /customer-keys inspects which one fired to report
// the specific reason back, rather than a generic failure.
db.exec(`
  CREATE TABLE IF NOT EXISTS customer_keys (
    id INTEGER PRIMARY KEY,
    client_id INTEGER NOT NULL UNIQUE,
    client_name TEXT NOT NULL,
    api_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    created_by_email TEXT,
    created_by_name TEXT
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS findings (
    id INTEGER PRIMARY KEY,
    report_id INTEGER NOT NULL REFERENCES reports(id),
    category TEXT NOT NULL CHECK (category IN ('endpoint', 'webapp', 'network', 'darkweb')),
    -- One normalized "what this finding is about" column across all 4 of
    -- ViCyber's own very different sheet shapes -- Endpoint's own
    -- "Asset/IP", WebApp's own "URL", Network's own "Host:Port", DarkWeb's
    -- own "Account" (see parse.js). This (plus category + title) is the
    -- whole comparison key compare.js diffs two reports on.
    device TEXT NOT NULL,
    severity TEXT,
    -- "Vulnerability" on Endpoint/WebApp/Network; a fixed "Exposed
    -- Credential" label on DarkWeb (its own "Password Exposed" column is
    -- the finding's VALUE, not a finding TYPE -- kept in details instead,
    -- see parse.js's own comment).
    title TEXT NOT NULL,
    detected_date TEXT,
    -- Every category's own "Recommendation" column is pulled out to its own
    -- column (present on all 4 sheets, confirmed live) rather than buried in
    -- details below, since it's the one field genuinely worth showing
    -- consistently across every category.
    recommendation TEXT,
    -- Whatever's left that's genuinely category-specific (CVE ID/Threat/Ref
    -- for Endpoint, Threat/Impact for WebApp, Port/Description/Ref for
    -- Network, Found Location/Date Of Leak for DarkWeb) -- one flexible JSON
    -- column rather than a sparse table of 10+ mostly-NULL columns, same
    -- '<col>_json'-style convention @dashboard/contract-checks/db.js already
    -- uses for its own variable-shape data.
    details_json TEXT NOT NULL DEFAULT '{}'
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_findings_report ON findings(report_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_findings_report_category ON findings(report_id, category)');

// AI-drafted, technician-edited client report for ONE uploaded scan
// ("View Selected") -- same draft/edited split as
// @dashboard/purview-audit/db.js's own `reports` table: `draft_json` is
// the last raw AI output (kept for audit/diff, never rendered directly),
// `edited_json` is the only thing ever rendered or copied.
db.exec(`
  CREATE TABLE IF NOT EXISTS report_narratives (
    id INTEGER PRIMARY KEY,
    report_id INTEGER NOT NULL UNIQUE REFERENCES reports(id),
    draft_json TEXT,
    edited_json TEXT,
    generated_at TEXT,
    generated_by_email TEXT,
    generated_by_name TEXT,
    last_edited_at TEXT,
    last_edited_by_email TEXT,
    last_edited_by_name TEXT
  );
`);

// Same shape, but for a COMPARE result (two scans diffed) rather than one
// upload -- keyed on the pair, always stored earlier-report-first to
// match GET /compare's own earlier/later resolution (by `uploaded_at`),
// so looking a pair up never depends on which order the two ids were
// clicked in.
db.exec(`
  CREATE TABLE IF NOT EXISTS compare_narratives (
    id INTEGER PRIMARY KEY,
    earlier_report_id INTEGER NOT NULL REFERENCES reports(id),
    later_report_id INTEGER NOT NULL REFERENCES reports(id),
    draft_json TEXT,
    edited_json TEXT,
    generated_at TEXT,
    generated_by_email TEXT,
    generated_by_name TEXT,
    last_edited_at TEXT,
    last_edited_by_email TEXT,
    last_edited_by_name TEXT,
    UNIQUE(earlier_report_id, later_report_id)
  );
`);

// Simplified, client-facing version of the same report (by request, Dec
// 2026) -- SEPARATE from report_narratives above, not a relabeling of it:
// that detailed technical draft (device/CVE-level, see the "Technical
// Report" tab) stays exactly as it was; this is a second, independent
// AI-drafted document, brief and non-technical, generated with its own
// prompt (see narrative/prompts.js's buildClientSummaryPrompt) and edited/
// saved completely independently -- editing one never touches the other.
db.exec(`
  CREATE TABLE IF NOT EXISTS client_summary_narratives (
    id INTEGER PRIMARY KEY,
    report_id INTEGER NOT NULL UNIQUE REFERENCES reports(id),
    draft_json TEXT,
    edited_json TEXT,
    generated_at TEXT,
    generated_by_email TEXT,
    generated_by_name TEXT,
    last_edited_at TEXT,
    last_edited_by_email TEXT,
    last_edited_by_name TEXT
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS client_summary_compare_narratives (
    id INTEGER PRIMARY KEY,
    earlier_report_id INTEGER NOT NULL REFERENCES reports(id),
    later_report_id INTEGER NOT NULL REFERENCES reports(id),
    draft_json TEXT,
    edited_json TEXT,
    generated_at TEXT,
    generated_by_email TEXT,
    generated_by_name TEXT,
    last_edited_at TEXT,
    last_edited_by_email TEXT,
    last_edited_by_name TEXT,
    UNIQUE(earlier_report_id, later_report_id)
  );
`);

function nowIso() {
  return new Date().toISOString();
}

// Inserts one report + all its findings as a single transaction -- either
// the whole upload lands, or none of it does, never a half-written report
// if something throws partway through a long findings list.
function createReport({ clientId, clientName, filename, uploadedByEmail, uploadedByName, categories }) {
  const counts = {
    endpoint: (categories.endpoint || []).length,
    webapp: (categories.webapp || []).length,
    network: (categories.network || []).length,
    darkweb: (categories.darkweb || []).length,
  };
  db.exec('BEGIN');
  try {
    const insertReport = db.prepare(`
      INSERT INTO reports (client_id, client_name, filename, uploaded_at, uploaded_by_email, uploaded_by_name, endpoint_count, webapp_count, network_count, darkweb_count)
      VALUES ($clientId, $clientName, $filename, $uploadedAt, $uploadedByEmail, $uploadedByName, $endpointCount, $webappCount, $networkCount, $darkwebCount)
    `);
    const result = insertReport.run({
      $clientId: clientId,
      $clientName: clientName,
      $filename: filename,
      $uploadedAt: nowIso(),
      $uploadedByEmail: uploadedByEmail || null,
      $uploadedByName: uploadedByName || null,
      $endpointCount: counts.endpoint,
      $webappCount: counts.webapp,
      $networkCount: counts.network,
      $darkwebCount: counts.darkweb,
    });
    const reportId = Number(result.lastInsertRowid);

    const insertFinding = db.prepare(`
      INSERT INTO findings (report_id, category, device, severity, title, detected_date, recommendation, details_json)
      VALUES ($reportId, $category, $device, $severity, $title, $detectedDate, $recommendation, $detailsJson)
    `);
    for (const category of ['endpoint', 'webapp', 'network', 'darkweb']) {
      for (const f of categories[category] || []) {
        insertFinding.run({
          $reportId: reportId,
          $category: category,
          $device: f.device,
          $severity: f.severity || null,
          $title: f.title,
          $detectedDate: f.detectedDate || null,
          $recommendation: f.recommendation || null,
          $detailsJson: JSON.stringify(f.details || {}),
        });
      }
    }
    db.exec('COMMIT');
    return reportId;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function listReportsForClient(clientId) {
  return db
    .prepare('SELECT * FROM reports WHERE client_id = ? ORDER BY uploaded_at DESC')
    .all(clientId);
}

function getReport(reportId) {
  return db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
}

// Every client with at least one uploaded report -- so Client Choice (see
// server.js's GET /selectable-clients) never strands a client's existing
// report history behind "no API Key recorded yet" (by request, Dec 2026).
// GROUP BY client_id picks one arbitrary row's client_name per group (a
// SQLite extension) -- fine here, it's only ever used as a display label
// and a client's name doesn't vary between their own report rows.
function listReportClientsDistinct() {
  return db.prepare('SELECT client_id, client_name FROM reports GROUP BY client_id').all();
}

// Maps the raw snake_case SQLite columns to the camelCase shape every
// caller (compare.js, server.js's own JSON responses, client.js) actually
// reads -- `detected_date` -> `detectedDate` in particular; left as the raw
// column name here, this silently read back as `undefined` everywhere
// downstream (the Detected column's own real bug, found live).
function rowToFinding(r) {
  return {
    id: r.id,
    reportId: r.report_id,
    category: r.category,
    device: r.device,
    severity: r.severity,
    title: r.title,
    detectedDate: r.detected_date,
    recommendation: r.recommendation,
    details: JSON.parse(r.details_json || '{}'),
  };
}

function listFindingsForReport(reportId) {
  return db.prepare('SELECT * FROM findings WHERE report_id = ?').all(reportId).map(rowToFinding);
}

// Permanently removes a report and every one of its findings -- by request
// ("an option to delete a report"), a single transaction so a crash
// mid-delete never leaves orphaned findings with no parent report.
function deleteReport(reportId) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM findings WHERE report_id = ?').run(reportId);
    // A deleted report can't still have a narrative of its own, or be
    // part of a now half-missing compare pair -- cleaned up in the same
    // transaction so neither table is left pointing at a report that no
    // longer exists.
    db.prepare('DELETE FROM report_narratives WHERE report_id = ?').run(reportId);
    db.prepare('DELETE FROM compare_narratives WHERE earlier_report_id = ? OR later_report_id = ?').run(reportId, reportId);
    db.prepare('DELETE FROM client_summary_narratives WHERE report_id = ?').run(reportId);
    db.prepare('DELETE FROM client_summary_compare_narratives WHERE earlier_report_id = ? OR later_report_id = ?').run(reportId, reportId);
    const result = db.prepare('DELETE FROM reports WHERE id = ?').run(reportId);
    db.exec('COMMIT');
    return result.changes > 0;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---- report_narratives (View Selected's own client report) ----

function getReportNarrative(reportId) {
  return db.prepare('SELECT * FROM report_narratives WHERE report_id = ?').get(reportId);
}

function upsertReportNarrativeDraft(reportId, draft, generatedByEmail, generatedByName) {
  const at = nowIso();
  const existing = getReportNarrative(reportId);
  if (existing) {
    db.prepare('UPDATE report_narratives SET draft_json = ?, generated_at = ?, generated_by_email = ?, generated_by_name = ? WHERE id = ?').run(
      JSON.stringify(draft),
      at,
      generatedByEmail || null,
      generatedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO report_narratives (report_id, draft_json, generated_at, generated_by_email, generated_by_name) VALUES (?, ?, ?, ?, ?)'
    ).run(reportId, JSON.stringify(draft), at, generatedByEmail || null, generatedByName || null);
  }
}

function saveReportNarrativeEdit(reportId, editedContent, editedByEmail, editedByName) {
  const at = nowIso();
  const existing = getReportNarrative(reportId);
  if (existing) {
    db.prepare('UPDATE report_narratives SET edited_json = ?, last_edited_at = ?, last_edited_by_email = ?, last_edited_by_name = ? WHERE id = ?').run(
      JSON.stringify(editedContent),
      at,
      editedByEmail || null,
      editedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO report_narratives (report_id, edited_json, last_edited_at, last_edited_by_email, last_edited_by_name) VALUES (?, ?, ?, ?, ?)'
    ).run(reportId, JSON.stringify(editedContent), at, editedByEmail || null, editedByName || null);
  }
}

// ---- compare_narratives (Compare Selected's own client report) ----
// `earlierId`/`laterId` must already be resolved (lower uploaded_at
// first) by the caller -- same contract GET /compare itself follows.

function getCompareNarrative(earlierId, laterId) {
  return db.prepare('SELECT * FROM compare_narratives WHERE earlier_report_id = ? AND later_report_id = ?').get(earlierId, laterId);
}

function upsertCompareNarrativeDraft(earlierId, laterId, draft, generatedByEmail, generatedByName) {
  const at = nowIso();
  const existing = getCompareNarrative(earlierId, laterId);
  if (existing) {
    db.prepare('UPDATE compare_narratives SET draft_json = ?, generated_at = ?, generated_by_email = ?, generated_by_name = ? WHERE id = ?').run(
      JSON.stringify(draft),
      at,
      generatedByEmail || null,
      generatedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO compare_narratives (earlier_report_id, later_report_id, draft_json, generated_at, generated_by_email, generated_by_name) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(earlierId, laterId, JSON.stringify(draft), at, generatedByEmail || null, generatedByName || null);
  }
}

function saveCompareNarrativeEdit(earlierId, laterId, editedContent, editedByEmail, editedByName) {
  const at = nowIso();
  const existing = getCompareNarrative(earlierId, laterId);
  if (existing) {
    db.prepare('UPDATE compare_narratives SET edited_json = ?, last_edited_at = ?, last_edited_by_email = ?, last_edited_by_name = ? WHERE id = ?').run(
      JSON.stringify(editedContent),
      at,
      editedByEmail || null,
      editedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO compare_narratives (earlier_report_id, later_report_id, edited_json, last_edited_at, last_edited_by_email, last_edited_by_name) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(earlierId, laterId, JSON.stringify(editedContent), at, editedByEmail || null, editedByName || null);
  }
}

// ---- client_summary_narratives (View Selected's simplified Client Report)
// -- identical accessor shape to report_narratives above, just a separate
// table (see its own CREATE TABLE comment for why).

function getClientSummaryNarrative(reportId) {
  return db.prepare('SELECT * FROM client_summary_narratives WHERE report_id = ?').get(reportId);
}

function upsertClientSummaryNarrativeDraft(reportId, draft, generatedByEmail, generatedByName) {
  const at = nowIso();
  const existing = getClientSummaryNarrative(reportId);
  if (existing) {
    db.prepare('UPDATE client_summary_narratives SET draft_json = ?, generated_at = ?, generated_by_email = ?, generated_by_name = ? WHERE id = ?').run(
      JSON.stringify(draft),
      at,
      generatedByEmail || null,
      generatedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO client_summary_narratives (report_id, draft_json, generated_at, generated_by_email, generated_by_name) VALUES (?, ?, ?, ?, ?)'
    ).run(reportId, JSON.stringify(draft), at, generatedByEmail || null, generatedByName || null);
  }
}

function saveClientSummaryNarrativeEdit(reportId, editedContent, editedByEmail, editedByName) {
  const at = nowIso();
  const existing = getClientSummaryNarrative(reportId);
  if (existing) {
    db.prepare('UPDATE client_summary_narratives SET edited_json = ?, last_edited_at = ?, last_edited_by_email = ?, last_edited_by_name = ? WHERE id = ?').run(
      JSON.stringify(editedContent),
      at,
      editedByEmail || null,
      editedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO client_summary_narratives (report_id, edited_json, last_edited_at, last_edited_by_email, last_edited_by_name) VALUES (?, ?, ?, ?, ?)'
    ).run(reportId, JSON.stringify(editedContent), at, editedByEmail || null, editedByName || null);
  }
}

// ---- client_summary_compare_narratives (Compare Selected's simplified
// Client Report) -- identical accessor shape to compare_narratives above.

function getClientSummaryCompareNarrative(earlierId, laterId) {
  return db.prepare('SELECT * FROM client_summary_compare_narratives WHERE earlier_report_id = ? AND later_report_id = ?').get(earlierId, laterId);
}

function upsertClientSummaryCompareNarrativeDraft(earlierId, laterId, draft, generatedByEmail, generatedByName) {
  const at = nowIso();
  const existing = getClientSummaryCompareNarrative(earlierId, laterId);
  if (existing) {
    db.prepare('UPDATE client_summary_compare_narratives SET draft_json = ?, generated_at = ?, generated_by_email = ?, generated_by_name = ? WHERE id = ?').run(
      JSON.stringify(draft),
      at,
      generatedByEmail || null,
      generatedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO client_summary_compare_narratives (earlier_report_id, later_report_id, draft_json, generated_at, generated_by_email, generated_by_name) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(earlierId, laterId, JSON.stringify(draft), at, generatedByEmail || null, generatedByName || null);
  }
}

function saveClientSummaryCompareNarrativeEdit(earlierId, laterId, editedContent, editedByEmail, editedByName) {
  const at = nowIso();
  const existing = getClientSummaryCompareNarrative(earlierId, laterId);
  if (existing) {
    db.prepare('UPDATE client_summary_compare_narratives SET edited_json = ?, last_edited_at = ?, last_edited_by_email = ?, last_edited_by_name = ? WHERE id = ?').run(
      JSON.stringify(editedContent),
      at,
      editedByEmail || null,
      editedByName || null,
      existing.id
    );
  } else {
    db.prepare(
      'INSERT INTO client_summary_compare_narratives (earlier_report_id, later_report_id, edited_json, last_edited_at, last_edited_by_email, last_edited_by_name) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(earlierId, laterId, JSON.stringify(editedContent), at, editedByEmail || null, editedByName || null);
  }
}

// ---- customer_keys ----

function listCustomerKeys() {
  return db.prepare('SELECT id, client_id, client_name FROM customer_keys ORDER BY client_name').all();
}

function getCustomerKeyByClientId(clientId) {
  return db.prepare('SELECT * FROM customer_keys WHERE client_id = ?').get(clientId);
}

// Throws the raw SQLite error on a UNIQUE violation (either column) --
// left for the caller (server.js) to inspect and report the specific
// reason, rather than swallowed/generalized here.
function addCustomerKey({ clientId, clientName, apiKey, createdByEmail, createdByName }) {
  db.prepare('INSERT INTO customer_keys (client_id, client_name, api_key, created_at, created_by_email, created_by_name) VALUES (?, ?, ?, ?, ?, ?)').run(
    clientId,
    clientName,
    apiKey,
    nowIso(),
    createdByEmail || null,
    createdByName || null
  );
}

module.exports = {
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
};
