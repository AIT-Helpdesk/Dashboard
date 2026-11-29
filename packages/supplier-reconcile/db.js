// Supplier Reconciliation's own upload log -- just enough to show what's
// been filed and where, same node:sqlite (DatabaseSync) + WAL house style
// every other page's own data.db already uses on this dashboard. No
// reconciliation logic lives here yet -- by request, this is step one
// ("for the moment, allow the upload of a file... let's slowly expand
// from there"); this table is deliberately just a record of uploads, not
// a model of what's inside any of them.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS uploads (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    supplier TEXT NOT NULL,
    year TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_url TEXT,
    uploaded_by_name TEXT,
    uploaded_by_email TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_uploads_created ON uploads(created_at);
  CREATE INDEX IF NOT EXISTS idx_uploads_supplier ON uploads(supplier);
`);

// Adds month to an already-existing uploads table -- by request (Nov
// 2026): no separate per-month SharePoint folder ("I don't want separate
// folders per month though"), the month instead goes into the document
// name itself as a "YYYY-MM" prefix (see server.js's own
// monthPrefixedFilename()). Plain nullable ADD COLUMN, same
// pragma_table_info guard every migration on this dashboard uses -- a row
// uploaded before this existed just has no month recorded.
function migrateAddMonth() {
  const columns = db.prepare(`SELECT name FROM pragma_table_info('uploads')`).all();
  if (columns.some((c) => c.name === 'month')) return;
  db.exec(`ALTER TABLE uploads ADD COLUMN month TEXT`);
}
migrateAddMonth();

function nowIso() {
  return new Date().toISOString();
}

function recordUpload({ supplier, year, month, filename, fileUrl, uploadedByName, uploadedByEmail }) {
  db.prepare(
    `INSERT INTO uploads (created_at, supplier, year, month, filename, file_url, uploaded_by_name, uploaded_by_email)
     VALUES ($createdAt, $supplier, $year, $month, $filename, $fileUrl, $uploadedByName, $uploadedByEmail)`
  ).run({
    $createdAt: nowIso(),
    $supplier: supplier,
    $year: year,
    $month: month || null,
    $filename: filename,
    $fileUrl: fileUrl || null,
    $uploadedByName: uploadedByName || null,
    $uploadedByEmail: uploadedByEmail || null,
  });
}

// Newest first, every upload -- a recent-activity log, not a paginated
// archive, same "hard cap, no separate total" convention invoice-intake's
// own listRecords() already uses.
function listUploads({ limit = 300 } = {}) {
  return db.prepare(`SELECT * FROM uploads ORDER BY created_at DESC LIMIT ?`).all(limit);
}

// Every distinct supplier name seen so far, newest-used first -- feeds the
// page's own autocomplete alongside the fixed starter list, so a supplier
// typed once (even a brand-new one not in that list) is suggested again
// next time without any code change -- the actual mechanism behind
// "slowly expand from there".
function listKnownSuppliers() {
  return db.prepare(`SELECT supplier, MAX(created_at) as last_used FROM uploads GROUP BY supplier ORDER BY last_used DESC`).all().map((r) => r.supplier);
}

module.exports = { recordUpload, listUploads, listKnownSuppliers };
