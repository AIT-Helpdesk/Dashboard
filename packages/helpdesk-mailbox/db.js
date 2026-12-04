// Helpdesk Mailbox's own audit trail of move-to-folder actions -- a
// package-local data.db (same node:sqlite + WAL pattern as every other
// page's own db.js, e.g. packages/packages-received/db.js), NOT the
// shell's shared activity_events table (packages/shell/activity-log-db.js):
// that table is deliberately scoped to staff usage tracking (login,
// page_view, page_data_loaded, page_leave -- see its own header comment),
// not a general business-action audit log, so a "who moved what, where"
// record gets its own table here instead of being squeezed into a table
// meant for something else. Append-only -- no update/delete -- this is an
// audit trail, not editable state.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS move_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    user_email TEXT NOT NULL,
    user_name TEXT,
    message_id TEXT NOT NULL,
    subject TEXT,
    from_address TEXT,
    destination_key TEXT NOT NULL,
    destination_label TEXT NOT NULL
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_move_log_at ON move_log (at)');

function recordMove({ userEmail, userName, messageId, subject, fromAddress, destinationKey, destinationLabel }) {
  db.prepare(
    `INSERT INTO move_log (at, user_email, user_name, message_id, subject, from_address, destination_key, destination_label)
     VALUES ($at, $userEmail, $userName, $messageId, $subject, $fromAddress, $destinationKey, $destinationLabel)`
  ).run({
    $at: new Date().toISOString(),
    $userEmail: userEmail,
    $userName: userName || null,
    $messageId: messageId,
    $subject: subject || null,
    $fromAddress: fromAddress || null,
    $destinationKey: destinationKey,
    $destinationLabel: destinationLabel,
  });
}

// Newest first -- not surfaced in the page's own UI yet (out of scope for
// this pass), but available for a future "recent moves" view without a
// schema change.
function listRecentMoves(limit = 200) {
  return db.prepare('SELECT * FROM move_log ORDER BY at DESC LIMIT $limit').all({ $limit: Math.min(limit, 1000) });
}

module.exports = { recordMove, listRecentMoves };
