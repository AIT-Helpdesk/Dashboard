// Helpdesk Inbound's own audit trail of move-to-folder actions -- a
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
// A snapshot of the email's own categories AT THE TIME of this move (by
// request, Dec 2026 -- "is it possible to show the Categories here"),
// same reasoning as subject/from_address above: a snapshot captured at
// log time, not a live lookup (the message may no longer even be in a
// folder we can cheaply search by the time the Activity Log is viewed).
// JSON-encoded array, same convention as Graph's own categories field.
// Blank on rows logged before this column existed -- nothing to show
// for those, not an error.
const hasMoveCategories = db.prepare("SELECT 1 FROM pragma_table_info('move_log') WHERE name = 'categories'").get();
if (!hasMoveCategories) db.exec('ALTER TABLE move_log ADD COLUMN categories TEXT');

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

// "From Client"/"From Vendor" tab support (Dec 2026) -- keyed on the
// SENDER'S DOMAIN, not the message or even the exact address, since
// "which kind of Autotask company owns this domain" is a property of the
// domain (by request: "When checking email addresses / domains in
// autotask ... when the domain is found on a client record"). Persisted
// (not just an in-memory TTL cache) so a CONFIRMED domain is never
// re-queried again. classification is 'client' | 'vendor' | 'none' --
// see server.js's resolveDomainCategoryFlags() for how the three are
// told apart and how an ambiguous domain (matches both a Vendor/Supplier
// company AND a regular one) resolves to 'client' ("just in case").
//
// A "none" is NOT cached forever, though -- same reasoning the previous
// per-address From Client cache had: a permanent "none" would mean a
// brand new client's or vendor's very first-ever email stays
// unclassified forever, even after their domain is added to Autotask
// five minutes later.
const DOMAIN_CATEGORY_NEGATIVE_RECHECK_MS = 4 * 60 * 60 * 1000; // 4 hours
db.exec(`
  CREATE TABLE IF NOT EXISTS domain_category_cache (
    domain TEXT PRIMARY KEY,
    classification TEXT NOT NULL,
    checked_at TEXT NOT NULL
  );
`);

function getDomainCategoryMap(domains) {
  if (!domains || domains.length === 0) return {};
  const placeholders = domains.map((_, i) => `$d${i}`).join(', ');
  const params = {};
  domains.forEach((d, i) => {
    params[`$d${i}`] = d;
  });
  const rows = db
    .prepare(`SELECT domain, classification, checked_at FROM domain_category_cache WHERE domain IN (${placeholders})`)
    .all(params);
  const map = {};
  const now = Date.now();
  for (const row of rows) {
    // A stale "none" is treated as if it were never cached at all -- the
    // caller (resolveDomainCategoryFlags) re-queries Autotask for
    // anything missing from this map, so leaving it out here is what
    // triggers the re-check.
    if (row.classification === 'none' && now - new Date(row.checked_at).getTime() > DOMAIN_CATEGORY_NEGATIVE_RECHECK_MS) continue;
    map[row.domain] = row.classification;
  }
  return map;
}

function setDomainCategoryBatch(entries) {
  const at = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO domain_category_cache (domain, classification, checked_at)
     VALUES ($domain, $classification, $at)
     ON CONFLICT(domain) DO UPDATE SET classification = excluded.classification, checked_at = excluded.checked_at`
  );
  for (const { domain, classification } of entries) {
    stmt.run({ $domain: domain, $classification: classification, $at: at });
  }
}

// Filing/My Mail tabs' own "Client" column (by request, Dec 2026) --
// caches the batched exact-address/domain company resolution
// (resolveClientForMessages in server.js) so a refresh doesn't re-query
// Autotask for every address on every page load. One table, two kinds
// of key ("addr:<email>" for an exact contact-email match, "domain:
// <domain>" for the domain-level fallback), same "a miss is re-checked
// periodically, a hit is cached indefinitely" reasoning as
// domain_category_cache above -- a brand new client's first-ever email
// shouldn't stay unresolved forever just because it was looked up five
// minutes before their domain was added to Autotask.
const CLIENT_LOOKUP_NEGATIVE_RECHECK_MS = 4 * 60 * 60 * 1000; // 4 hours
db.exec(`
  CREATE TABLE IF NOT EXISTS client_lookup_cache (
    lookup_key TEXT PRIMARY KEY,
    company_id INTEGER,
    company_name TEXT,
    checked_at TEXT NOT NULL
  );
`);
// contact_id/contact_name (by request, Dec 2026 -- "use this person as
// the contact" for Filing's Send to Ticket) -- only ever populated for an
// "addr:" key resolved by an EXACT contact-email match; a "domain:" key's
// fallback match has no single contact to attribute it to and always
// leaves these null. Same guarded-ALTER-TABLE convention as
// learned_rules' own probable_action/default_categories additions above,
// since this cache may already hold real rows on disk.
const hasClientLookupContactId = db.prepare("SELECT 1 FROM pragma_table_info('client_lookup_cache') WHERE name = 'contact_id'").get();
if (!hasClientLookupContactId) db.exec('ALTER TABLE client_lookup_cache ADD COLUMN contact_id INTEGER');
const hasClientLookupContactName = db.prepare("SELECT 1 FROM pragma_table_info('client_lookup_cache') WHERE name = 'contact_name'").get();
if (!hasClientLookupContactName) db.exec('ALTER TABLE client_lookup_cache ADD COLUMN contact_name TEXT');

function getClientLookupMap(keys) {
  if (!keys || keys.length === 0) return {};
  const placeholders = keys.map((_, i) => `$k${i}`).join(', ');
  const params = {};
  keys.forEach((k, i) => {
    params[`$k${i}`] = k;
  });
  const rows = db
    .prepare(`SELECT lookup_key, company_id, company_name, contact_id, contact_name, checked_at FROM client_lookup_cache WHERE lookup_key IN (${placeholders})`)
    .all(params);
  const map = {};
  const now = Date.now();
  for (const row of rows) {
    if (row.company_id === null && now - new Date(row.checked_at).getTime() > CLIENT_LOOKUP_NEGATIVE_RECHECK_MS) continue;
    map[row.lookup_key] = row.company_id
      ? { companyId: row.company_id, companyName: row.company_name, contactId: row.contact_id || null, contactName: row.contact_name || null }
      : null;
  }
  return map;
}

function setClientLookupBatch(entries) {
  const at = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO client_lookup_cache (lookup_key, company_id, company_name, contact_id, contact_name, checked_at)
     VALUES ($key, $companyId, $companyName, $contactId, $contactName, $at)
     ON CONFLICT(lookup_key) DO UPDATE SET company_id = excluded.company_id, company_name = excluded.company_name, contact_id = excluded.contact_id, contact_name = excluded.contact_name, checked_at = excluded.checked_at`
  );
  for (const { key, companyId, companyName, contactId, contactName } of entries) {
    stmt.run({ $key: key, $companyId: companyId ?? null, $companyName: companyName ?? null, $contactId: contactId ?? null, $contactName: contactName ?? null, $at: at });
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

function recordMove({ userEmail, userName, messageId, internetMessageId, subject, fromAddress, destinationKey, destinationLabel, categories }) {
  db.prepare(
    `INSERT INTO move_log (at, user_email, user_name, message_id, internet_message_id, subject, from_address, destination_key, destination_label, categories)
     VALUES ($at, $userEmail, $userName, $messageId, $internetMessageId, $subject, $fromAddress, $destinationKey, $destinationLabel, $categories)`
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
    $categories: categories ? JSON.stringify(categories) : null,
  });
}

// Newest first -- surfaced in the page's own "Activity Log" view (by
// request, Dec 2026 -- "do we have any tracking on who did what with
// emails"), merged there with category_flag_log below.
function listRecentMoves(limit = 200) {
  return db.prepare('SELECT * FROM move_log ORDER BY at DESC LIMIT $limit').all({ $limit: Math.min(limit, 1000) });
}

// Categories/flag changes write straight to the mailbox itself (Graph)
// with no who/when record anywhere (by request, Dec 2026 -- same gap
// move_log above was built to close for moves). Same append-only shape
// as move_log, generalised for 2 action kinds instead of 1 -- before/
// after are stored as plain text (categories joined with ", ", flag as
// the raw flagStatus string) since this is a human-readable audit trail,
// not state anything re-reads structurally.
db.exec(`
  CREATE TABLE IF NOT EXISTS category_flag_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    user_email TEXT NOT NULL,
    user_name TEXT,
    message_id TEXT NOT NULL,
    internet_message_id TEXT,
    subject TEXT,
    from_address TEXT,
    action TEXT NOT NULL,
    before_value TEXT,
    after_value TEXT NOT NULL
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_category_flag_log_at ON category_flag_log (at)');
// Same categories-at-log-time snapshot as move_log's own (see its
// comment) -- for an action==='categories' row this just duplicates
// after_value (the categories already ARE the thing that changed), for
// an action==='flag' row it's the only place the categories at that
// moment are captured at all.
const hasCategoryFlagLogCategories = db.prepare("SELECT 1 FROM pragma_table_info('category_flag_log') WHERE name = 'categories'").get();
if (!hasCategoryFlagLogCategories) db.exec('ALTER TABLE category_flag_log ADD COLUMN categories TEXT');

// Also used for action==='who' (by request, Dec 2026 -- "can we log
// that", after confirming Who changes weren't in the Activity Log at
// all -- see server.js's own /messages/:id/who route). Who has no
// Graph-side categories of its own to snapshot the way flag does, but
// the caller passes the message's current ones anyway for the same
// "what else was true about this email at the time" context the other
// two actions already show.
function recordCategoryFlagChange({ userEmail, userName, messageId, internetMessageId, subject, fromAddress, action, before, after, categories }) {
  db.prepare(
    `INSERT INTO category_flag_log (at, user_email, user_name, message_id, internet_message_id, subject, from_address, action, before_value, after_value, categories)
     VALUES ($at, $userEmail, $userName, $messageId, $internetMessageId, $subject, $fromAddress, $action, $before, $after, $categories)`
  ).run({
    $at: new Date().toISOString(),
    $userEmail: userEmail,
    $userName: userName || null,
    $messageId: messageId,
    $internetMessageId: internetMessageId || null,
    $subject: subject || null,
    $fromAddress: fromAddress || null,
    $action: action,
    $before: before ?? null,
    $after: after,
    // For action==='categories' itself, `after` already IS the new
    // categories string (comma-joined) -- reuse it directly rather than
    // ask every call site to pass the same thing twice. For
    // action==='flag', the caller passes the message's own categories
    // separately (nothing else here captures them).
    $categories: categories ? JSON.stringify(categories) : action === 'categories' ? JSON.stringify(after ? after.split(', ').filter(Boolean) : []) : null,
  });
}

function listRecentCategoryFlagChanges(limit = 200) {
  return db.prepare('SELECT * FROM category_flag_log ORDER BY at DESC LIMIT $limit').all({ $limit: Math.min(limit, 1000) });
}

// Create Ticket / Add to Existing Ticket (by request, Dec 2026 -- "I'd
// like to view the create and append to ticket changes too") -- these
// already write a detailed operator audit note onto the real Autotask
// ticket itself (see server.js), but that lives in Autotask, not here;
// `detail` below is literally that SAME summary text, logged locally
// too so it shows up in this page's own Activity Log without having to
// go open the ticket in Autotask.
db.exec(`
  CREATE TABLE IF NOT EXISTS ticket_action_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    user_email TEXT NOT NULL,
    user_name TEXT,
    message_id TEXT NOT NULL,
    internet_message_id TEXT,
    subject TEXT,
    from_address TEXT,
    action TEXT NOT NULL,
    ticket_number TEXT,
    detail TEXT NOT NULL
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_action_log_at ON ticket_action_log (at)');
// Same categories-at-log-time snapshot as move_log's own (see its
// comment).
const hasTicketActionLogCategories = db.prepare("SELECT 1 FROM pragma_table_info('ticket_action_log') WHERE name = 'categories'").get();
if (!hasTicketActionLogCategories) db.exec('ALTER TABLE ticket_action_log ADD COLUMN categories TEXT');

function recordTicketAction({ userEmail, userName, messageId, internetMessageId, subject, fromAddress, action, ticketNumber, detail, categories }) {
  db.prepare(
    `INSERT INTO ticket_action_log (at, user_email, user_name, message_id, internet_message_id, subject, from_address, action, ticket_number, detail, categories)
     VALUES ($at, $userEmail, $userName, $messageId, $internetMessageId, $subject, $fromAddress, $action, $ticketNumber, $detail, $categories)`
  ).run({
    $at: new Date().toISOString(),
    $userEmail: userEmail,
    $userName: userName || null,
    $messageId: messageId,
    $internetMessageId: internetMessageId || null,
    $subject: subject || null,
    $fromAddress: fromAddress || null,
    $action: action,
    $ticketNumber: ticketNumber || null,
    $detail: detail,
    $categories: categories ? JSON.stringify(categories) : null,
  });
}

function listRecentTicketActions(limit = 200) {
  return db.prepare('SELECT * FROM ticket_action_log ORDER BY at DESC LIMIT $limit').all({ $limit: Math.min(limit, 1000) });
}

// Learned Rules (by request, Dec 2026) -- "a learning system for
// Monitoring emails ... a set of these will need to be kept in a table
// ... a lookup button ... to delete, edit, and duplicate these rules ...
// who marked the item ... should be recorded and a history of changes
// ... maintained". Deliberately NOT auto-moving/auto-ticketing anything
// (confirmed: "our actions as a result of these recognitions ... will
// only relate to which tab they appear on and how we might colour or
// flag the item ... human oversight will still apply") -- a rule only
// ever feeds the existing isMonitoring/isCritical tab-membership flags
// plus an outcome badge, same shape as the pre-existing env-var-driven
// MONITORING_PATTERNS/CRITICAL_KEYWORDS this extends (additively, not a
// replacement -- see server.js).
//
// Every match field is OPTIONAL and independent -- a blank field is
// never checked; every field that IS set must match (AND) for the rule
// to fire. sender_name/sender_address/subject are "cheap" (already in
// every inbox listing); recipient/body need an extra per-message Graph
// call (see server.js's matchLearnedRules()), so they're short-circuited
// to only run once the cheap fields already match.
//
// learned_rules_history is append-only and deliberately NOT cascade-
// deleted when a rule is removed -- same "audit trail outlives the
// editable state it describes" reasoning as move_log vs. message_who --
// so "what did rule #12 used to say before it was deleted" stays
// answerable.
db.exec(`
  CREATE TABLE IF NOT EXISTS learned_rules (
    id INTEGER PRIMARY KEY,
    target_tab TEXT NOT NULL,
    outcome TEXT,
    sender_name_pattern TEXT,
    sender_address_pattern TEXT,
    recipient_pattern TEXT,
    subject_pattern TEXT,
    body_pattern TEXT,
    note TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    created_by_email TEXT NOT NULL,
    created_by_name TEXT,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT NOT NULL,
    updated_by_name TEXT
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS learned_rules_history (
    id INTEGER PRIMARY KEY,
    rule_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    user_email TEXT NOT NULL,
    user_name TEXT,
    action TEXT NOT NULL,
    summary TEXT NOT NULL
  );
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_learned_rules_history_rule_id ON learned_rules_history (rule_id)');

// Guarded migration (by request, Dec 2026 -- "Can we not reuse
// numbers"): learned_rules' first version used a plain
// `INTEGER PRIMARY KEY`, which SQLite reuses (the lowest unused rowid)
// after a delete -- a later rule could then get an already-deleted
// rule's old id, making listRuleHistory() show BOTH rules' history
// mixed together as if they were one. AUTOINCREMENT (backed by SQLite's
// own sqlite_sequence tracking table) guarantees a strictly-increasing
// id for the life of this table, even across every row ever deleted.
// SQLite can't ALTER a PRIMARY KEY in place, so this recreates the
// table (copying every existing row over unchanged) the same one-time
// way message_who's own schema migration above does. Verified against
// a full copy of the real data.db before shipping: all rows preserved
// identically, idempotent on re-run, and a deleted id is never reused
// afterward -- see the session this was built in for the test.
const learnedRulesTableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='learned_rules'").get();
if (learnedRulesTableInfo && !/AUTOINCREMENT/i.test(learnedRulesTableInfo.sql)) {
  db.exec('ALTER TABLE learned_rules RENAME TO learned_rules_old');
  db.exec(`
    CREATE TABLE learned_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_tab TEXT NOT NULL,
      outcome TEXT,
      sender_name_pattern TEXT,
      sender_address_pattern TEXT,
      recipient_pattern TEXT,
      subject_pattern TEXT,
      body_pattern TEXT,
      note TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      created_by_email TEXT NOT NULL,
      created_by_name TEXT,
      updated_at TEXT NOT NULL,
      updated_by_email TEXT NOT NULL,
      updated_by_name TEXT
    );
  `);
  db.exec(`
    INSERT INTO learned_rules (id, target_tab, outcome, sender_name_pattern, sender_address_pattern, recipient_pattern, subject_pattern, body_pattern, note, active, created_at, created_by_email, created_by_name, updated_at, updated_by_email, updated_by_name)
    SELECT id, target_tab, outcome, sender_name_pattern, sender_address_pattern, recipient_pattern, subject_pattern, body_pattern, note, active, created_at, created_by_email, created_by_name, updated_at, updated_by_email, updated_by_name
    FROM learned_rules_old
  `);
  db.exec('DROP TABLE learned_rules_old');
  // Seeded past the highest id EVER used -- current rows AND
  // history-only ids from an already-deleted rule -- not just the
  // highest row that happens to still exist right now.
  const maxFromRules = db.prepare('SELECT MAX(id) AS m FROM learned_rules').get()?.m || 0;
  const maxFromHistory = db.prepare('SELECT MAX(rule_id) AS m FROM learned_rules_history').get()?.m || 0;
  const seed = Math.max(maxFromRules, maxFromHistory);
  const existingSeqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'learned_rules'").get();
  if (existingSeqRow) {
    if (existingSeqRow.seq < seed) db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(seed, 'learned_rules');
  } else if (seed > 0) {
    db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('learned_rules', seed);
  }
}

// probable_action (by request, Dec 2026 -- "make the hover more helpful
// ... if we have a field in Learned for 'Probable action' we can
// provide a note on what they should do with this email") -- guarded
// ALTER, same pattern move_log's own internet_message_id column
// addition already uses, since learned_rules may already hold real
// rules on disk.
const hasProbableAction = db.prepare("SELECT 1 FROM pragma_table_info('learned_rules') WHERE name = 'probable_action'").get();
if (!hasProbableAction) db.exec('ALTER TABLE learned_rules ADD COLUMN probable_action TEXT');

// default_categories (by request, Dec 2026 -- "add the ability to add
// default categories when the Learned Rule is applied") -- stored as a
// JSON array (unlike every other rule field, this one is a LIST, not a
// single string), (de)serialised ONLY here in rowToRule/create/update so
// every other layer (server.js/client.js) just sees/sends a plain JS
// array, same as every other field.
const hasDefaultCategories = db.prepare("SELECT 1 FROM pragma_table_info('learned_rules') WHERE name = 'default_categories'").get();
if (!hasDefaultCategories) db.exec('ALTER TABLE learned_rules ADD COLUMN default_categories TEXT');

const RULE_FIELDS = ['targetTab', 'outcome', 'senderNamePattern', 'senderAddressPattern', 'recipientPattern', 'subjectPattern', 'bodyPattern', 'note', 'probableAction', 'defaultCategories', 'active'];
const RULE_COLUMN_FOR = {
  targetTab: 'target_tab',
  outcome: 'outcome',
  senderNamePattern: 'sender_name_pattern',
  senderAddressPattern: 'sender_address_pattern',
  recipientPattern: 'recipient_pattern',
  subjectPattern: 'subject_pattern',
  bodyPattern: 'body_pattern',
  note: 'note',
  probableAction: 'probable_action',
  defaultCategories: 'default_categories',
  active: 'active',
};

function parseDefaultCategories(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    targetTab: row.target_tab,
    outcome: row.outcome || null,
    senderNamePattern: row.sender_name_pattern || null,
    senderAddressPattern: row.sender_address_pattern || null,
    recipientPattern: row.recipient_pattern || null,
    subjectPattern: row.subject_pattern || null,
    bodyPattern: row.body_pattern || null,
    note: row.note || null,
    probableAction: row.probable_action || null,
    defaultCategories: parseDefaultCategories(row.default_categories),
    active: !!row.active,
    createdAt: row.created_at,
    createdByEmail: row.created_by_email,
    createdByName: row.created_by_name,
    updatedAt: row.updated_at,
    updatedByEmail: row.updated_by_email,
    updatedByName: row.updated_by_name,
  };
}

function addHistory(ruleId, action, summary, { userEmail, userName }) {
  db.prepare(
    `INSERT INTO learned_rules_history (rule_id, at, user_email, user_name, action, summary)
     VALUES ($ruleId, $at, $userEmail, $userName, $action, $summary)`
  ).run({ $ruleId: ruleId, $at: new Date().toISOString(), $userEmail: userEmail, $userName: userName || null, $action: action, $summary: summary });
}

// One line per field describing what the rule actually says, for both
// the "created" history entry and for diffing on update -- e.g.
// "target: monitoring, outcome: failure, sender address: *@n-able.com,
// subject: \"backup failed\", note: \"N-able backup failure alerts\"".
function describeRuleFields(fields) {
  const parts = [`target: ${fields.targetTab}`];
  if (fields.outcome) parts.push(`outcome: ${fields.outcome}`);
  if (fields.senderNamePattern) parts.push(`sender name: "${fields.senderNamePattern}"`);
  if (fields.senderAddressPattern) parts.push(`sender address: "${fields.senderAddressPattern}"`);
  if (fields.recipientPattern) parts.push(`recipient: "${fields.recipientPattern}"`);
  if (fields.subjectPattern) parts.push(`subject: "${fields.subjectPattern}"`);
  if (fields.bodyPattern) parts.push(`body: "${fields.bodyPattern}"`);
  if (fields.note) parts.push(`note: "${fields.note}"`);
  if (fields.probableAction) parts.push(`probable action: "${fields.probableAction}"`);
  if (fields.defaultCategories && fields.defaultCategories.length > 0) parts.push(`default categories: ${fields.defaultCategories.join(', ')}`);
  if (fields.active === false) parts.push('(inactive)');
  return parts.join(', ');
}

function listRules() {
  return db.prepare('SELECT * FROM learned_rules ORDER BY target_tab, id').all().map(rowToRule);
}

function listActiveRulesFor(targetTab) {
  return db.prepare('SELECT * FROM learned_rules WHERE target_tab = $targetTab AND active = 1 ORDER BY id').all({ $targetTab: targetTab }).map(rowToRule);
}

function getRule(id) {
  return rowToRule(db.prepare('SELECT * FROM learned_rules WHERE id = $id').get({ $id: id }));
}

function createRule(fields, { userEmail, userName }) {
  const at = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO learned_rules (
        target_tab, outcome, sender_name_pattern, sender_address_pattern, recipient_pattern, subject_pattern, body_pattern, note, probable_action, default_categories, active,
        created_at, created_by_email, created_by_name, updated_at, updated_by_email, updated_by_name
      ) VALUES (
        $targetTab, $outcome, $senderNamePattern, $senderAddressPattern, $recipientPattern, $subjectPattern, $bodyPattern, $note, $probableAction, $defaultCategories, $active,
        $at, $userEmail, $userName, $at, $userEmail, $userName
      )`
    )
    .run({
      $targetTab: fields.targetTab,
      $outcome: fields.outcome || null,
      $senderNamePattern: fields.senderNamePattern || null,
      $senderAddressPattern: fields.senderAddressPattern || null,
      $recipientPattern: fields.recipientPattern || null,
      $subjectPattern: fields.subjectPattern || null,
      $bodyPattern: fields.bodyPattern || null,
      $note: fields.note || null,
      $probableAction: fields.probableAction || null,
      $defaultCategories: fields.defaultCategories && fields.defaultCategories.length > 0 ? JSON.stringify(fields.defaultCategories) : null,
      $active: fields.active === false ? 0 : 1,
      $at: at,
      $userEmail: userEmail,
      $userName: userName || null,
    });
  const id = Number(result.lastInsertRowid);
  addHistory(id, 'created', describeRuleFields(fields), { userEmail, userName });
  return getRule(id);
}

function updateRule(id, fields, { userEmail, userName }) {
  const existing = getRule(id);
  if (!existing) return null;
  const merged = { ...existing, ...fields };
  const sets = [];
  const params = { $id: id, $at: new Date().toISOString(), $userEmail: userEmail, $userName: userName || null };
  for (const key of RULE_FIELDS) {
    if (!(key in fields)) continue;
    const column = RULE_COLUMN_FOR[key];
    const paramName = `$${key}`;
    sets.push(`${column} = ${paramName}`);
    if (key === 'active') {
      params[paramName] = fields[key] === false ? 0 : 1;
    } else if (key === 'defaultCategories') {
      params[paramName] = fields[key] && fields[key].length > 0 ? JSON.stringify(fields[key]) : null;
    } else {
      params[paramName] = fields[key] || null;
    }
  }
  if (sets.length > 0) {
    db.prepare(`UPDATE learned_rules SET ${sets.join(', ')}, updated_at = $at, updated_by_email = $userEmail, updated_by_name = $userName WHERE id = $id`).run(params);
  }
  addHistory(id, 'updated', describeRuleFields(merged), { userEmail, userName });
  return getRule(id);
}

function deleteRule(id, { userEmail, userName }) {
  const existing = getRule(id);
  if (!existing) return false;
  addHistory(id, 'deleted', describeRuleFields(existing), { userEmail, userName });
  db.prepare('DELETE FROM learned_rules WHERE id = $id').run({ $id: id });
  return true;
}

// Duplicate keeps every field (including `active`) by default; the
// caller (the rules UI) can pass overrides -- e.g. a tweaked sender
// pattern -- same as a fresh createRule(), just pre-filled.
function duplicateRule(id, overrides, { userEmail, userName }) {
  const existing = getRule(id);
  if (!existing) return null;
  const fields = { ...existing, ...overrides };
  const created = createRule(fields, { userEmail, userName });
  addHistory(created.id, 'duplicated', `duplicated from rule #${id}`, { userEmail, userName });
  return created;
}

function listRuleHistory(ruleId) {
  return db.prepare('SELECT * FROM learned_rules_history WHERE rule_id = $ruleId ORDER BY at DESC').all({ $ruleId: ruleId });
}

// Plain key/value store (Dec 2026) -- first use is the Filing tab's own
// "only look back to 'now'" cutoff (server.js's own
// getOrInitAutoAttachSince()): computed once, the first time the Filing
// tab is ever loaded, then persisted here forever so a server restart
// never moves it forward again and re-widens the window.
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = $key').get({ $key: key });
  return row ? row.value : null;
}

function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES ($key, $value) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run({ $key: key, $value: value });
}

module.exports = {
  recordMove,
  listRecentMoves,
  recordCategoryFlagChange,
  listRecentCategoryFlagChanges,
  recordTicketAction,
  listRecentTicketActions,
  setWho,
  getWhoMap,
  setTicket,
  getTicketMap,
  getDomainCategoryMap,
  setDomainCategoryBatch,
  getClientLookupMap,
  setClientLookupBatch,
  getFromInternalMap,
  setFromInternalBatch,
  listRules,
  listActiveRulesFor,
  getRule,
  createRule,
  updateRule,
  deleteRule,
  duplicateRule,
  listRuleHistory,
  getSetting,
  setSetting,
};
