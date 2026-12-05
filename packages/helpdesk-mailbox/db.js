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
// Added after move_log's first real version -- guarded ALTER, same
// pattern packages/shell/activity-log-db.js's own visit_id column
// addition already uses, so an already-created table on disk picks it
// up. `message_id` above is Graph's own id, valid only until the NEXT
// move (it's folder-scoped -- see graph-client.js's own comment); this
// stays stable for the life of the message, for whatever future email-
// tracking use needs to follow one message across more than one move.
const hasInternetMessageId = db.prepare("SELECT 1 FROM pragma_table_info('move_log') WHERE name = 'internet_message_id'").get();
if (!hasInternetMessageId) db.exec('ALTER TABLE move_log ADD COLUMN internet_message_id TEXT');

// "Who" is handling an email -- a dashboard-side organisational note, by
// request (Dec 2026, "Add a column for Who"), NOT written back to the
// mailbox itself via Graph (unlike categories/flag/move) -- there's no
// real Outlook field for "assigned technician", and this is purely this
// dashboard's own bookkeeping. One row per message, UPSERTed (editable
// state, not an audit trail like move_log above) -- a blank/null `who`
// deletes the row outright rather than keeping an empty assignment
// around forever for a message that may no longer even be in the Inbox.
//
// Keyed on internetMessageId, NOT Graph's own `id` (confirmed, Dec 2026 --
// a real problem spotted: Graph's id is folder-scoped, so moving a
// message -- a feature already on this page -- silently orphaned any
// assignment keyed on it). internetMessageId is part of the message's
// content, not its storage location, so it survives a move. This table
// predates that fix and was keyed on message_id in its first version;
// since "who" is non-critical, re-settable, local-only state (not an
// audit trail), the guarded migration below just drops and recreates it
// rather than attempting to carry forward rows that have no recorded
// internetMessageId to re-key onto anyway.
const whoTableHasOldSchema = db.prepare("SELECT 1 FROM pragma_table_info('message_who') WHERE name = 'message_id'").get();
if (whoTableHasOldSchema) db.exec('DROP TABLE message_who');
db.exec(`
  CREATE TABLE IF NOT EXISTS message_who (
    internet_message_id TEXT PRIMARY KEY,
    who TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT NOT NULL,
    updated_by_name TEXT
  );
`);

function setWho(internetMessageId, who, { userEmail, userName }) {
  const trimmed = (who || '').trim();
  if (!trimmed) {
    db.prepare('DELETE FROM message_who WHERE internet_message_id = $id').run({ $id: internetMessageId });
    return null;
  }
  db.prepare(
    `INSERT INTO message_who (internet_message_id, who, updated_at, updated_by_email, updated_by_name)
     VALUES ($id, $who, $at, $userEmail, $userName)
     ON CONFLICT(internet_message_id) DO UPDATE SET who = excluded.who, updated_at = excluded.updated_at,
       updated_by_email = excluded.updated_by_email, updated_by_name = excluded.updated_by_name`
  ).run({ $id: internetMessageId, $who: trimmed, $at: new Date().toISOString(), $userEmail: userEmail, $userName: userName || null });
  return trimmed;
}

// One query for every CURRENTLY-listed message's "who", rather than one
// query per row -- same "narrow at the query, not in a loop" convention
// every other bulk lookup on this dashboard follows. Returns a plain
// {internetMessageId: who} map; a message with no assignment is simply
// absent.
function getWhoMap(internetMessageIds) {
  if (!internetMessageIds || internetMessageIds.length === 0) return {};
  const placeholders = internetMessageIds.map((_, i) => `$id${i}`).join(', ');
  const params = {};
  internetMessageIds.forEach((id, i) => {
    params[`$id${i}`] = id;
  });
  const rows = db.prepare(`SELECT internet_message_id, who FROM message_who WHERE internet_message_id IN (${placeholders})`).all(params);
  const map = {};
  for (const row of rows) map[row.internet_message_id] = row.who;
  return map;
}

// Ticket column (by request, Dec 2026) -- editable, initially populated
// from whatever ticket number server.js's own extractTicketNumber() finds
// in the subject, but a technician can correct it (the auto-detect can
// be a false match, or a reply's subject can carry a DIFFERENT ticket's
// number than the one that actually applies).
//
// Unlike message_who above, a blank edit does NOT delete the row. The
// row's mere EXISTENCE is what distinguishes "never touched -- keep
// showing the subject's auto-detected number" from "a technician
// deliberately cleared it" -- if blank deleted the row the same way Who
// does, a deliberate clear would silently snap back to the (possibly
// wrong) auto-detected value on the very next load, which defeats the
// point of being able to correct it.
db.exec(`
  CREATE TABLE IF NOT EXISTS message_ticket (
    internet_message_id TEXT PRIMARY KEY,
    ticket TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT NOT NULL,
    updated_by_name TEXT
  );
`);

function setTicket(internetMessageId, ticket, { userEmail, userName }) {
  const trimmed = (ticket || '').trim();
  db.prepare(
    `INSERT INTO message_ticket (internet_message_id, ticket, updated_at, updated_by_email, updated_by_name)
     VALUES ($id, $ticket, $at, $userEmail, $userName)
     ON CONFLICT(internet_message_id) DO UPDATE SET ticket = excluded.ticket, updated_at = excluded.updated_at,
       updated_by_email = excluded.updated_by_email, updated_by_name = excluded.updated_by_name`
  ).run({ $id: internetMessageId, $ticket: trimmed, $at: new Date().toISOString(), $userEmail: userEmail, $userName: userName || null });
  return trimmed;
}

// Only messages with an EXPLICIT stored row come back here (including a
// deliberately-blank one) -- server.js's own fallback to the subject's
// auto-detected number only applies to a message that's absent from this
// map entirely.
function getTicketMap(internetMessageIds) {
  if (!internetMessageIds || internetMessageIds.length === 0) return {};
  const placeholders = internetMessageIds.map((_, i) => `$id${i}`).join(', ');
  const params = {};
  internetMessageIds.forEach((id, i) => {
    params[`$id${i}`] = id;
  });
  const rows = db.prepare(`SELECT internet_message_id, ticket FROM message_ticket WHERE internet_message_id IN (${placeholders})`).all(params);
  const map = {};
  for (const row of rows) map[row.internet_message_id] = row.ticket;
  return map;
}

// "From Client" tab support (Dec 2026) -- keyed on the SENDER ADDRESS,
// not the message, since "is this address a known Autotask contact" is a
// property of the address, not any one email. Persisted (not just an
// in-memory TTL cache) so a CONFIRMED contact is never re-queried again.
//
// A "no" is NOT cached forever, though -- caught live (Dec 2026): a
// permanent "no" means a brand new client's or a brand new employee's
// very first-ever email gets permanently marked "not a client", even
// after they're added as a real Autotask Contact five minutes later.
// "Once assessed, don't reprocess" only holds for a confirmed YES; a "no"
// is really "not a contact AS OF this check" and has to be allowed to go
// stale and get re-checked, or new contacts could never self-correct.
const FROM_CLIENT_NEGATIVE_RECHECK_MS = 4 * 60 * 60 * 1000; // 4 hours
db.exec(`
  CREATE TABLE IF NOT EXISTS from_client_cache (
    sender_address TEXT PRIMARY KEY,
    is_from_client INTEGER NOT NULL,
    checked_at TEXT NOT NULL
  );
`);

function getFromClientMap(senderAddresses) {
  if (!senderAddresses || senderAddresses.length === 0) return {};
  const placeholders = senderAddresses.map((_, i) => `$a${i}`).join(', ');
  const params = {};
  senderAddresses.forEach((a, i) => {
    params[`$a${i}`] = a;
  });
  const rows = db
    .prepare(`SELECT sender_address, is_from_client, checked_at FROM from_client_cache WHERE sender_address IN (${placeholders})`)
    .all(params);
  const map = {};
  const now = Date.now();
  for (const row of rows) {
    const isFromClient = !!row.is_from_client;
    // A stale "no" is treated as if it were never cached at all -- the
    // caller (resolveFromClientFlags) re-queries Autotask for anything
    // missing from this map, so leaving it out here is what triggers the
    // re-check.
    if (!isFromClient && now - new Date(row.checked_at).getTime() > FROM_CLIENT_NEGATIVE_RECHECK_MS) continue;
    map[row.sender_address] = isFromClient;
  }
  return map;
}

function setFromClientBatch(entries) {
  const at = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO from_client_cache (sender_address, is_from_client, checked_at)
     VALUES ($addr, $isFromClient, $at)
     ON CONFLICT(sender_address) DO UPDATE SET is_from_client = excluded.is_from_client, checked_at = excluded.checked_at`
  );
  for (const { senderAddress, isFromClient } of entries) {
    stmt.run({ $addr: senderAddress, $isFromClient: isFromClient ? 1 : 0, $at: at });
  }
}

// "From Internal" tab support (Dec 2026) -- same shape/reasoning as
// from_client_cache above (persisted per sender address, a confirmed
// match cached forever, a "no" re-checked periodically so a newly-hired
// staff member isn't stuck "not internal" forever), just checked against
// Autotask Resources instead of Contacts -- see server.js's
// resolveFromInternalFlags().
const FROM_INTERNAL_NEGATIVE_RECHECK_MS = 4 * 60 * 60 * 1000; // 4 hours
db.exec(`
  CREATE TABLE IF NOT EXISTS from_internal_cache (
    sender_address TEXT PRIMARY KEY,
    is_from_internal INTEGER NOT NULL,
    checked_at TEXT NOT NULL
  );
`);

function getFromInternalMap(senderAddresses) {
  if (!senderAddresses || senderAddresses.length === 0) return {};
  const placeholders = senderAddresses.map((_, i) => `$a${i}`).join(', ');
  const params = {};
  senderAddresses.forEach((a, i) => {
    params[`$a${i}`] = a;
  });
  const rows = db
    .prepare(`SELECT sender_address, is_from_internal, checked_at FROM from_internal_cache WHERE sender_address IN (${placeholders})`)
    .all(params);
  const map = {};
  const now = Date.now();
  for (const row of rows) {
    const isFromInternal = !!row.is_from_internal;
    if (!isFromInternal && now - new Date(row.checked_at).getTime() > FROM_INTERNAL_NEGATIVE_RECHECK_MS) continue;
    map[row.sender_address] = isFromInternal;
  }
  return map;
}

function setFromInternalBatch(entries) {
  const at = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO from_internal_cache (sender_address, is_from_internal, checked_at)
     VALUES ($addr, $isFromInternal, $at)
     ON CONFLICT(sender_address) DO UPDATE SET is_from_internal = excluded.is_from_internal, checked_at = excluded.checked_at`
  );
  for (const { senderAddress, isFromInternal } of entries) {
    stmt.run({ $addr: senderAddress, $isFromInternal: isFromInternal ? 1 : 0, $at: at });
  }
}

function recordMove({ userEmail, userName, messageId, internetMessageId, subject, fromAddress, destinationKey, destinationLabel }) {
  db.prepare(
    `INSERT INTO move_log (at, user_email, user_name, message_id, internet_message_id, subject, from_address, destination_key, destination_label)
     VALUES ($at, $userEmail, $userName, $messageId, $internetMessageId, $subject, $fromAddress, $destinationKey, $destinationLabel)`
  ).run({
    $at: new Date().toISOString(),
    $userEmail: userEmail,
    $userName: userName || null,
    $messageId: messageId,
    $internetMessageId: internetMessageId || null,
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

module.exports = {
  recordMove,
  listRecentMoves,
  setWho,
  getWhoMap,
  setTicket,
  getTicketMap,
  getFromClientMap,
  setFromClientBatch,
  getFromInternalMap,
  setFromInternalBatch,
};
