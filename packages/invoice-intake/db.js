// Invoice Intake's own persistent run history -- added so the new
// dashboard log page (client.js/server.js) has something real to read.
// Before this, the only record of what a run did was invoice-intake.log
// (overwritten every run, per DEPLOYMENT.md's own "> not >>" note) and
// invoice-intake-state.json (just a cursor + retry counts, not a
// human-readable history). This gives every attachment outcome -- worked
// or failed -- a permanent row, independent of the log file.
//
// Same node:sqlite (DatabaseSync) + WAL pattern as every other
// page-with-real-data on this dashboard (TC Elite Rollout, Workshop,
// Contract Checks) -- zero new runtime dependencies, no native-binary-on-
// Windows risk, and WAL means the long-running shell server (reading, for
// the log page) and the Task Scheduler-launched ingest.js (writing, every
// 15 min, as a separate process) can both touch data.db at once. As a
// bonus, this file now matches scripts/backup-databases.js's own
// `packages/*/data.db` auto-discovery pattern, so it starts getting
// nightly-backed-up for free, same as every other page's database.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  -- One row per ingest.js invocation (one Task Scheduler firing).
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    ok INTEGER,                    -- NULL while in progress; 1/0 once finished
    message TEXT,                  -- the same one-line summary ingest.js already logs to console
    processed_count INTEGER,
    files_written_count INTEGER,
    skipped_count INTEGER,
    failed_count INTEGER
  );

  -- One row per attachment outcome (status='ok'/'fail'), plus one row per
  -- message skipped outright for having no qualifying attachment
  -- (status='skipped', attachment_name NULL). This is the actual "log of
  -- processed records" the summary page reads -- supplier/customer/
  -- description/documentDate are only ever populated on an 'ok' row (the
  -- extracted fields from extract.js); 'fail' rows instead carry reason.
  -- kind (see migrateAddKind() below) tells a real invoice filing apart
  -- from a copyReconcileAttachments() side-effect row.
  CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    created_at TEXT NOT NULL,
    message_id TEXT,
    email_subject TEXT,
    attachment_name TEXT,
    status TEXT NOT NULL,          -- 'ok' | 'fail' | 'skipped'
    final_filename TEXT,
    supplier TEXT,
    customer TEXT,
    description TEXT,
    document_date TEXT,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_records_created ON records(created_at);
  CREATE INDEX IF NOT EXISTS idx_records_status ON records(status);
  CREATE INDEX IF NOT EXISTS idx_records_run ON records(run_id);
`);

// Adds final_file_url to an already-existing records table -- by request,
// a direct link to the file ingest.js just uploaded to SharePoint
// (Graph's own driveItem.webUrl from the upload response, captured at
// recordOutcome() time below -- not reconstructed later from the
// destination path, which would need its own site/library lookup and
// could drift if the destination folder ever moves). Plain nullable ADD
// COLUMN, same pragma_table_info guard every migration on this dashboard
// uses -- a row written before this existed just has no link (the log
// page falls back to plain filename text for those).
function migrateAddFinalFileUrl() {
  const columns = db.prepare(`SELECT name FROM pragma_table_info('records')`).all();
  if (columns.some((c) => c.name === 'final_file_url')) return;
  db.exec(`ALTER TABLE records ADD COLUMN final_file_url TEXT`);
}
migrateAddFinalFileUrl();

// Adds `kind` to an already-existing records table -- by request, so
// ingest.js's copyReconcileAttachments() (the Excel/CSV files it copies to
// Reconcile/Incoming for @dashboard/supplier-reconcile, a side effect
// entirely separate from invoice filing) can write a row here too, without
// being mistaken for one. NULL (not 'invoice') on every row recordOutcome()
// writes without an explicit kind -- including every row written before
// this column existed -- so nothing already in the database needs a
// backfill; countsByStatus() below treats NULL and 'invoice' identically.
function migrateAddKind() {
  const columns = db.prepare(`SELECT name FROM pragma_table_info('records')`).all();
  if (columns.some((c) => c.name === 'kind')) return;
  db.exec(`ALTER TABLE records ADD COLUMN kind TEXT`);
}
migrateAddKind();

function nowIso() {
  return new Date().toISOString();
}

function startRun() {
  const info = db.prepare(`INSERT INTO runs (started_at) VALUES (?)`).run(nowIso());
  return Number(info.lastInsertRowid);
}

function finishRun(runId, { ok, message, processedCount, filesWrittenCount, skippedCount, failedCount }) {
  db.prepare(
    `UPDATE runs SET finished_at = $finishedAt, ok = $ok, message = $message, processed_count = $processedCount,
       files_written_count = $filesWrittenCount, skipped_count = $skippedCount, failed_count = $failedCount
     WHERE id = $id`
  ).run({
    $finishedAt: nowIso(),
    $ok: ok ? 1 : 0,
    $message: message,
    $processedCount: processedCount,
    $filesWrittenCount: filesWrittenCount,
    $skippedCount: skippedCount,
    $failedCount: failedCount,
    $id: runId,
  });
}

function recordOutcome(runId, rec) {
  db.prepare(
    `INSERT INTO records
       (run_id, created_at, message_id, email_subject, attachment_name, status, final_filename, final_file_url, supplier, customer, description, document_date, reason, kind)
     VALUES
       ($runId, $createdAt, $messageId, $emailSubject, $attachmentName, $status, $finalFilename, $finalFileUrl, $supplier, $customer, $description, $documentDate, $reason, $kind)`
  ).run({
    $runId: runId,
    $createdAt: nowIso(),
    $messageId: rec.messageId || null,
    $emailSubject: rec.emailSubject || null,
    $attachmentName: rec.attachmentName || null,
    $status: rec.status,
    $finalFilename: rec.finalFilename || null,
    $finalFileUrl: rec.finalFileUrl || null,
    $supplier: rec.supplier || null,
    $customer: rec.customer || null,
    $description: rec.description || null,
    $documentDate: rec.documentDate || null,
    $reason: rec.reason || null,
    $kind: rec.kind || null,
  });
}

// Keeps the log from growing forever on a job that fires every 15 minutes,
// all day, indefinitely -- 180 days comfortably covers anything anyone
// would realistically want to look back at (the brief never asked for
// long-term retention; the SharePoint uploads themselves are the real
// permanent record). Runs are deleted alongside once nothing in `records`
// still references them -- never partially: a run with ANY surviving
// record stays, so its summary line keeps making sense against the rows
// still shown under it.
const RETENTION_DAYS = 180;
function pruneOldRecords() {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`DELETE FROM records WHERE created_at < ?`).run(cutoff);
  db.prepare(`DELETE FROM runs WHERE started_at < ? AND id NOT IN (SELECT DISTINCT run_id FROM records)`).run(cutoff);
}

// The log page's main list -- newest first, optionally narrowed to one
// status ('ok'/'fail'/'skipped') and/or a free-text search; either
// omitted/falsy means don't filter on it. `limit` is a hard cap (the page
// always asks for one), not a page size with a separate total -- by
// request this is a recent-activity log, not a paginated archive. `search`
// matches across every column someone would actually recognise a record
// by -- same "OR a LIKE across the relevant text columns, one shared
// param" shape access4-sms/db.js's own listMessageLog() already uses for
// its search box.
function listRecords({ status, limit = 300, search } = {}) {
  const where = [];
  const params = [];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    where.push(`(
      email_subject LIKE ? OR
      attachment_name LIKE ? OR
      final_filename LIKE ? OR
      supplier LIKE ? OR
      customer LIKE ? OR
      description LIKE ? OR
      reason LIKE ?
    )`);
    params.push(like, like, like, like, like, like, like);
  }
  const sql = `SELECT * FROM records ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);
  return db.prepare(sql).all(...params);
}

// Counts per status, for the summary stat tiles -- `sinceIso` null means
// all-time. Invoice rows only (kind IS NULL/'invoice') -- by request, these
// tiles have always meant "invoice filing health"; a reconcile-copy row
// (kind='reconcile') still shows in the records table below, just doesn't
// get folded into these counts and skew what they mean.
function countsByStatus(sinceIso) {
  const rows = sinceIso
    ? db.prepare(`SELECT status, COUNT(*) as n FROM records WHERE created_at >= ? AND (kind IS NULL OR kind = 'invoice') GROUP BY status`).all(sinceIso)
    : db.prepare(`SELECT status, COUNT(*) as n FROM records WHERE (kind IS NULL OR kind = 'invoice') GROUP BY status`).all();
  const result = { ok: 0, fail: 0, skipped: 0 };
  for (const row of rows) result[row.status] = row.n;
  return result;
}

function getLastRun() {
  return db.prepare(`SELECT * FROM runs ORDER BY started_at DESC LIMIT 1`).get() || null;
}

module.exports = { startRun, finishRun, recordOutcome, pruneOldRecords, listRecords, countsByStatus, getLastRun };
