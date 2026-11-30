// Staff activity tracking -- by request (Nov 2026): sign-ins, and for each
// page visit, when it was opened, whether and when its own data actually
// loaded, and when it was left -- "I only wanted to know if they loaded
// the page data. Some pages don't immediately load the data." Entirely
// generic (app.js's loadPage() and its existing global fetch wrap), no
// per-page code. Same `node:sqlite` DatabaseSync + WAL pattern, and the
// SAME shared packages/shell/data.db file, every other shell-level table
// here already uses (favorites-db.js, udf-system-matches-db.js).
//
// Lives in packages/shell (not its own page package) because the WRITE
// side has to be reachable by every signed-in user from any page, not
// just whoever can see the Activity Log viewer itself -- see
// server.js's own POST /api/activity-log/track, registered directly
// alongside /api/favorites, outside any one page's own restrictedTo
// gating. packages/activity-log (the viewer page, admin-only) requires
// this file directly for its own read-only queries, same
// @dashboard/shell/<file>.js cross-package convention every other
// shell-level helper here already uses.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

// Shared/service mailboxes (e.g. a Helpdesk account several people or an
// automated process sign into) never represent one real staff member's
// own behaviour, so they're excluded from tracking entirely -- by
// request (Nov 2026), "Do not track Helpdesk@ambientit.com.au". Checked
// once, here, inside recordEvent() itself, so every caller (auth.js's own
// login event, the POST /api/activity-log/track route) is covered
// without each needing its own copy of this check. Comma-separated,
// case-insensitive, same convention as ADMIN_FULL_ACCESS/CONTRACT_MANAGER
// (registry.js/contract-manager-permissions.js) -- set via
// ACTIVITY_LOG_EXCLUDED_EMAILS in the repo-root .env.
function excludedEmails() {
  return (process.env.ACTIVITY_LOG_EXCLUDED_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS activity_events (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT,
    event_type TEXT NOT NULL,
    page_id TEXT,
    visit_id TEXT,
    details TEXT
  );
`);
// visit_id was added after this table's first real version (still during
// initial development, no real rows existed yet) -- guarded ALTER so an
// already-created table on disk picks it up rather than erroring on a
// column SQLite never created.
const hasVisitId = db
  .prepare("SELECT 1 FROM pragma_table_info('activity_events') WHERE name = 'visit_id'")
  .get();
if (!hasVisitId) db.exec('ALTER TABLE activity_events ADD COLUMN visit_id TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_activity_events_created_at ON activity_events (created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_activity_events_email ON activity_events (email)');
db.exec('CREATE INDEX IF NOT EXISTS idx_activity_events_visit_id ON activity_events (visit_id)');

// Event types: 'login' (auth.js, no page/visit), and three page-visit
// events sharing one visit_id (app.js's loadPage()) -- 'page_view' (the
// page was clicked/navigated to), 'page_data_loaded' (the FIRST
// successful fetch to that page's own /api/<pageId>/* namespace since
// opening it -- detected generically off the existing window.fetch wrap,
// no per-page code needed), and 'page_leave' (navigated away, or closed
// the tab). By request (Nov 2026): "I only wanted to know if they loaded
// the page data. Some pages don't immediately load the data" -- a
// page_view with no matching page_data_loaded is exactly that case.
function recordEvent({ email, name, eventType, pageId, visitId, details }) {
  if (excludedEmails().includes((email || '').toLowerCase())) return;
  db.prepare(
    'INSERT INTO activity_events (created_at, email, name, event_type, page_id, visit_id, details) VALUES ($now, $email, $name, $eventType, $pageId, $visitId, $details)'
  ).run({
    $now: new Date().toISOString(),
    $email: email,
    $name: name || null,
    $eventType: eventType,
    $pageId: pageId || null,
    $visitId: visitId || null,
    $details: details || null,
  });
}

// Newest first, every filter optional/ANDed -- the viewer's own filter
// row (packages/activity-log/client.js) leaves any of these blank to mean
// "don't filter on this field". `limit` is capped the same way every
// other paginated list on this dashboard caps its own (e.g.
// supplier-reconcile/server.js's own GET /uploads).
function listEvents({ email, eventType, pageId, from, to, limit } = {}) {
  const clauses = [];
  const params = {};
  if (email) {
    clauses.push('email = $email');
    params.$email = email;
  }
  if (eventType) {
    clauses.push('event_type = $eventType');
    params.$eventType = eventType;
  }
  if (pageId) {
    clauses.push('page_id = $pageId');
    params.$pageId = pageId;
  }
  if (from) {
    clauses.push('created_at >= $from');
    params.$from = from;
  }
  if (to) {
    clauses.push('created_at <= $to');
    params.$to = to;
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const cappedLimit = Math.min(Number(limit) || 500, 2000);
  return db.prepare(`SELECT * FROM activity_events ${where} ORDER BY created_at DESC LIMIT ${cappedLimit}`).all(params);
}

// Every distinct email/name pair seen so far, newest-active first -- feeds
// the viewer's own "User" filter dropdown, so it only ever lists real
// people who've actually generated an event, never a guessed/static list.
function listDistinctUsers() {
  return db
    .prepare(
      `SELECT email, name, MAX(created_at) as last_seen
       FROM activity_events
       GROUP BY email
       ORDER BY last_seen DESC`
    )
    .all();
}

// Pivots the three page-visit events (page_view/page_data_loaded/
// page_leave) that share one visit_id into a single row -- the actual
// shape the viewer wants ("did this visit's data ever load, and when did
// each step happen"), rather than three separate rows a reader would
// have to cross-reference by hand. `dataLoadedAt` is null whenever the
// page's own data never successfully loaded during that visit -- the
// exact signal behind "some pages don't immediately load the data".
// Filters apply to the underlying rows before grouping -- fine at the
// date-range granularity the viewer's own date-only inputs use; a
// `from`/`to` that lands strictly between two of one visit's own events
// is an edge case not worth extra complexity for.
function listVisits({ email, pageId, from, to, limit } = {}) {
  const clauses = ['visit_id IS NOT NULL'];
  const params = {};
  if (email) {
    clauses.push('email = $email');
    params.$email = email;
  }
  if (pageId) {
    clauses.push('page_id = $pageId');
    params.$pageId = pageId;
  }
  if (from) {
    clauses.push('created_at >= $from');
    params.$from = from;
  }
  if (to) {
    clauses.push('created_at <= $to');
    params.$to = to;
  }
  const where = `WHERE ${clauses.join(' AND ')}`;
  const cappedLimit = Math.min(Number(limit) || 500, 2000);
  return db
    .prepare(
      `SELECT
         visit_id as visitId,
         email,
         MAX(name) as name,
         MAX(page_id) as pageId,
         MIN(CASE WHEN event_type = 'page_view' THEN created_at END) as openedAt,
         MIN(CASE WHEN event_type = 'page_data_loaded' THEN created_at END) as dataLoadedAt,
         MIN(CASE WHEN event_type = 'page_leave' THEN created_at END) as leftAt
       FROM activity_events
       ${where}
       GROUP BY visit_id
       ORDER BY openedAt DESC
       LIMIT ${cappedLimit}`
    )
    .all(params);
}

module.exports = { recordEvent, listEvents, listVisits, listDistinctUsers };
