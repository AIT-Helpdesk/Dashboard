// SaaS Alerts Smart View's own local cache of SaaS Alerts events, plus the
// pattern library, scoring config and per-client suppressions that drive it.
// node:sqlite (DatabaseSync), same zero-dependency convention Contract
// Checks/TC Elite Rollout/Workshop/SaaS Protection/Helpdesk Mailbox already
// use it for.
//
// This is a FOURTH SaaS Alerts package -- packages/saasalerts-alerts and
// packages/saasalerts-customers are both 100% live-API with no local DB and
// stay that way; this cache exists only to make this page's own cross-
// client "Top Stories" and multi-day repetition/spread scoring fast and
// reliable past the live API's own ~10k-row-per-call ceiling (see sync.js).
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    time TEXT NOT NULL,
    alert_status TEXT,
    joint_type TEXT NOT NULL,
    joint_desc TEXT,
    joint_desc_additional TEXT,
    operation TEXT,
    app_name TEXT,
    product_name TEXT,
    product_id TEXT,
    product_type TEXT,
    customer_id TEXT NOT NULL,
    customer_name TEXT,
    user_id TEXT,
    user_name TEXT,
    user_full_name TEXT,
    user_account_enabled INTEGER,
    ip TEXT,
    location_country TEXT,
    location_city TEXT,
    location_region TEXT,
    location_lat REAL,
    location_lon REAL,
    ip_owner TEXT,
    ip_company_name TEXT,
    ip_company_domain TEXT,
    ip_company_type TEXT,
    ip_asn TEXT,
    ip_asn_name TEXT,
    is_vpn INTEGER,
    is_known_abuser INTEGER,
    is_known_attacker INTEGER,
    is_tor INTEGER,
    is_datacenter INTEGER,
    is_anonymous INTEGER,
    is_bogon INTEGER,
    is_proxy INTEGER,
    vpn_score INTEGER,
    proxy_score INTEGER,
    threat_score INTEGER,
    trust_score INTEGER,
    device_os TEXT,
    device_is_mobile INTEGER,
    device_name TEXT,
    device_is_compliant INTEGER,
    device_is_mapped INTEGER,
    device_unify_status TEXT,
    logon_error TEXT,
    psa_ticket_number TEXT,
    psa_ticket_url TEXT,
    psa_ticket_id TEXT,
    power_filter_show_in_analysis INTEGER,
    power_filter_process_in_respond INTEGER,
    power_filter_create_psa_ticket INTEGER,
    raw_json TEXT NOT NULL,
    ingested_at TEXT NOT NULL
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_events_customer_time ON events (customer_id, time)');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_user_time ON events (user_id, time)');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_type_time ON events (joint_type, time)');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_time ON events (time)');
// Covering indexes (Dec 2026 -- "Client View ... takes a very long time ...
// so does loading Alert Type dropdown") for listCachedCustomers()/
// listCachedAlertTypes() below: without one, SQLite has no choice but to
// scan every row of `events` to answer even "just the distinct customers/
// types", and every row carries the full raw_json blob (confirmed live --
// this table is currently ~7GB for ~1.1M rows, so a bare table scan has to
// read all of that off disk even though the query only wants 2-3 small
// columns). A covering index lets SQLite answer the query from the index
// alone (confirmed via EXPLAIN QUERY PLAN: "SCAN events USING COVERING
// INDEX ..."), dropping each query from several seconds to well under
// 100ms on the real data. One-time cost to build on an existing large
// table (~4-8s measured locally) the first time the dev server starts
// after this change; free on every start after that.
db.exec('CREATE INDEX IF NOT EXISTS idx_events_customer_lookup ON events (customer_id, customer_name)');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_type_lookup ON events (joint_type, joint_desc)');

db.exec(`
  CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS scoring_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT,
    updated_by_name TEXT
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS patterns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    match_mode TEXT NOT NULL CHECK (match_mode IN ('chain_subset','same_type_threshold','same_type_spread','threat_intel','fallback')),
    joint_types TEXT,
    required_groups TEXT,
    min_occurrences INTEGER,
    min_distinct_users INTEGER,
    explanation_template TEXT,
    suggested_checks TEXT,
    priority INTEGER NOT NULL DEFAULT 100,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    created_by_email TEXT NOT NULL,
    created_by_name TEXT,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT NOT NULL,
    updated_by_name TEXT
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS pattern_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pattern_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    user_email TEXT NOT NULL,
    user_name TEXT,
    action TEXT NOT NULL,
    summary TEXT NOT NULL
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_pattern_history_pattern_id ON pattern_history (pattern_id)');

// Kept in THIS package's own data.db, not packages/shell/rmm-filter-
// exceptions-db.js -- a (client, alert type) suppression is only ever read
// by this feature's own scoring, unlike RMM Filters' exceptions which cross
// into What's On. See plan notes for the reasoning.
db.exec(`
  CREATE TABLE IF NOT EXISTS suppressions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    joint_type TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL,
    created_by_email TEXT NOT NULL,
    created_by_name TEXT NOT NULL,
    UNIQUE (customer_id, joint_type)
  )
`);

// ---- sync_state ----

function getSyncState(key) {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = $key').get({ $key: key });
  return row ? row.value : null;
}

function setSyncState(key, value) {
  db.prepare(
    `INSERT INTO sync_state (key, value, updated_at) VALUES ($key, $value, $at)
     ON CONFLICT(key) DO UPDATE SET value = $value, updated_at = $at`
  ).run({ $key: key, $value: value, $at: new Date().toISOString() });
}

// ---- scoring_config ----

// Defaults live here, in code -- scoring_config only ever stores an
// OVERRIDE row per key. getScoringConfig() merges stored rows over these
// defaults, so a key nobody's ever tuned still works, and a brand new
// config key added later needs no migration/backfill of existing rows.
const SCORING_CONFIG_DEFAULTS = {
  chain_window_minutes: 180,
  chain_points_per_distinct_type: 15,
  chain_max_types_counted: 6,
  repetition_window_minutes: 1440,
  repetition_points_per_doubling: 12,
  repetition_occurrence_cap: 500,
  spread_window_minutes: 1440,
  spread_points_per_user: 4,
  spread_user_cap: 25,
  spread_min_users_to_count: 3,
  threat_major_points: 30,
  threat_major_event_cap: 3,
  threat_minor_points: 10,
  threat_minor_event_cap: 3,
  threat_score_boost_threshold: 80,
  trust_score_penalty_threshold: 20,
  multi_lens_multiplier_2: 1.5,
  multi_lens_multiplier_3: 2.0,
  top_stories_min_score: 20,
  top_stories_limit: 50,
  sync_poll_interval_minutes: 15,
  sync_overlap_buffer_minutes: 10,
  backfill_days: 30,
  events_retention_days_low: 21,
  events_retention_days_medium_critical: 180,
};

function getScoringConfig() {
  const rows = db.prepare('SELECT key, value FROM scoring_config').all();
  const overrides = {};
  for (const row of rows) {
    try {
      overrides[row.key] = JSON.parse(row.value);
    } catch {
      // Malformed override row -- ignore it and fall back to the default
      // rather than let one bad row break every other config value.
    }
  }
  return { ...SCORING_CONFIG_DEFAULTS, ...overrides };
}

function updateScoringConfig(partial, { userEmail, userName }) {
  const at = new Date().toISOString();
  for (const [key, value] of Object.entries(partial)) {
    if (!(key in SCORING_CONFIG_DEFAULTS)) continue; // never let an unknown key sneak into storage
    db.prepare(
      `INSERT INTO scoring_config (key, value, updated_at, updated_by_email, updated_by_name) VALUES ($key, $value, $at, $userEmail, $userName)
       ON CONFLICT(key) DO UPDATE SET value = $value, updated_at = $at, updated_by_email = $userEmail, updated_by_name = $userName`
    ).run({ $key: key, $value: JSON.stringify(value), $at: at, $userEmail: userEmail, $userName: userName || null });
  }
  return getScoringConfig();
}

// ---- events ----

// Every column the vendor event is flattened into, in column order matching
// the CREATE TABLE above -- kept as one explicit list so the upsert and the
// row-shaping below can't silently drift apart.
const EVENT_COLUMNS = [
  'event_id', 'time', 'alert_status', 'joint_type', 'joint_desc', 'joint_desc_additional', 'operation', 'app_name',
  'product_name', 'product_id', 'product_type', 'customer_id', 'customer_name', 'user_id', 'user_name', 'user_full_name',
  'user_account_enabled', 'ip', 'location_country', 'location_city', 'location_region', 'location_lat', 'location_lon',
  'ip_owner', 'ip_company_name', 'ip_company_domain', 'ip_company_type', 'ip_asn', 'ip_asn_name',
  'is_vpn', 'is_known_abuser', 'is_known_attacker', 'is_tor', 'is_datacenter', 'is_anonymous', 'is_bogon', 'is_proxy',
  'vpn_score', 'proxy_score', 'threat_score', 'trust_score',
  'device_os', 'device_is_mobile', 'device_name', 'device_is_compliant', 'device_is_mapped', 'device_unify_status',
  'logon_error', 'psa_ticket_number', 'psa_ticket_url', 'psa_ticket_id',
  'power_filter_show_in_analysis', 'power_filter_process_in_respond', 'power_filter_create_psa_ticket',
  'raw_json', 'ingested_at',
];

const UPSERT_EVENT_SQL = `
  INSERT INTO events (${EVENT_COLUMNS.join(', ')})
  VALUES (${EVENT_COLUMNS.map((c) => `$${c}`).join(', ')})
  ON CONFLICT(event_id) DO UPDATE SET
    ${EVENT_COLUMNS.filter((c) => c !== 'event_id')
      .map((c) => `${c} = $${c}`)
      .join(', ')}
`;
const upsertEventStmt = db.prepare(UPSERT_EVENT_SQL);

// Flattens one raw SaaS Alerts event (see sync.js's flattenEvent()) into the
// exact param object upsertEventStmt expects. Booleans are stored as 0/1
// (node:sqlite has no native boolean column type); every optional field is
// nulled rather than left undefined, since node:sqlite rejects undefined
// bind params.
function upsertEvent(flat) {
  const params = {};
  for (const col of EVENT_COLUMNS) {
    const key = `$${col}`;
    const value = flat[col];
    params[key] = value === undefined ? null : value;
  }
  upsertEventStmt.run(params);
}

function pruneOldEvents() {
  const config = getScoringConfig();
  const lowCutoff = new Date(Date.now() - config.events_retention_days_low * 86400000).toISOString();
  const otherCutoff = new Date(Date.now() - config.events_retention_days_medium_critical * 86400000).toISOString();
  const lowResult = db.prepare("DELETE FROM events WHERE alert_status = 'low' AND time < $cutoff").run({ $cutoff: lowCutoff });
  const otherResult = db.prepare("DELETE FROM events WHERE alert_status != 'low' AND time < $cutoff").run({ $cutoff: otherCutoff });
  setSyncState('last_prune_at', new Date().toISOString());
  return { lowDeleted: Number(lowResult.changes), otherDeleted: Number(otherResult.changes) };
}

function countEvents() {
  return db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
}

function maxEventTime() {
  const row = db.prepare('SELECT MAX(time) AS t FROM events').get();
  return row ? row.t : null;
}

// ---- distinct customers/alert types present in the cache ----

function listCachedCustomers() {
  return db.prepare('SELECT DISTINCT customer_id AS id, customer_name AS name FROM events WHERE customer_id IS NOT NULL ORDER BY customer_name').all();
}

// `sinceISO`, when given, must match whatever window the caller's own
// events-browsing query uses (server.js's /alert-types and
// /alert-types/:jointType/events) -- otherwise the count badge shown here
// can list occurrences the events list itself won't display (confirmed
// live, Dec 2026: a type's "(23)" badge with zero events shown underneath,
// because the two routes used different windows).
function listCachedAlertTypes(customerId, sinceISO) {
  const where = [];
  const params = {};
  if (customerId) {
    where.push('customer_id = $customerId');
    params.$customerId = customerId;
  }
  if (sinceISO) {
    where.push('time >= $sinceISO');
    params.$sinceISO = sinceISO;
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return db
    .prepare(`SELECT joint_type AS jointType, joint_desc AS jointDesc, COUNT(*) AS count FROM events ${whereClause} GROUP BY joint_type, joint_desc ORDER BY count DESC`)
    .all(params);
}

// ---- suppressions ----

function listSuppressions(customerId) {
  if (customerId) return db.prepare('SELECT * FROM suppressions WHERE customer_id = $customerId ORDER BY joint_type').all({ $customerId: customerId });
  return db.prepare('SELECT * FROM suppressions ORDER BY customer_name, joint_type').all();
}

function addSuppression({ customerId, customerName, jointType, note }, { userEmail, userName }) {
  db.prepare(
    `INSERT INTO suppressions (customer_id, customer_name, joint_type, note, created_at, created_by_email, created_by_name)
     VALUES ($customerId, $customerName, $jointType, $note, $at, $userEmail, $userName)
     ON CONFLICT(customer_id, joint_type) DO UPDATE SET note = $note, customer_name = $customerName`
  ).run({
    $customerId: customerId,
    $customerName: customerName,
    $jointType: jointType,
    $note: note || null,
    $at: new Date().toISOString(),
    $userEmail: userEmail,
    $userName: userName || null,
  });
}

function removeSuppression(id) {
  const result = db.prepare('DELETE FROM suppressions WHERE id = $id').run({ $id: id });
  return Number(result.changes) > 0;
}

// Set of "customerId|jointType" keys, for a cheap filter lookup.
function suppressedKeySet() {
  const rows = db.prepare('SELECT customer_id, joint_type FROM suppressions').all();
  return new Set(rows.map((r) => `${r.customer_id}|${r.joint_type}`));
}

// ---- patterns ----

function parseJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToPattern(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || null,
    matchMode: row.match_mode,
    jointTypes: parseJsonArray(row.joint_types),
    requiredGroups: parseJsonArray(row.required_groups),
    minOccurrences: row.min_occurrences,
    minDistinctUsers: row.min_distinct_users,
    explanationTemplate: row.explanation_template || null,
    suggestedChecks: row.suggested_checks || null,
    priority: row.priority,
    active: !!row.active,
    createdAt: row.created_at,
    createdByEmail: row.created_by_email,
    createdByName: row.created_by_name,
    updatedAt: row.updated_at,
    updatedByEmail: row.updated_by_email,
    updatedByName: row.updated_by_name,
  };
}

function addPatternHistory(patternId, action, summary, { userEmail, userName }) {
  db.prepare(
    `INSERT INTO pattern_history (pattern_id, at, user_email, user_name, action, summary)
     VALUES ($patternId, $at, $userEmail, $userName, $action, $summary)`
  ).run({ $patternId: patternId, $at: new Date().toISOString(), $userEmail: userEmail, $userName: userName || null, $action: action, $summary: summary });
}

function describePatternFields(fields) {
  const parts = [`mode: ${fields.matchMode}`];
  if (fields.jointTypes && fields.jointTypes.length) parts.push(`types: ${fields.jointTypes.join(', ')}`);
  if (fields.requiredGroups && fields.requiredGroups.length) parts.push(`groups: ${JSON.stringify(fields.requiredGroups)}`);
  if (fields.minOccurrences != null) parts.push(`min occurrences: ${fields.minOccurrences}`);
  if (fields.minDistinctUsers != null) parts.push(`min distinct users: ${fields.minDistinctUsers}`);
  if (fields.priority != null) parts.push(`priority: ${fields.priority}`);
  if (fields.active === false) parts.push('(inactive)');
  return parts.join(', ');
}

function listPatterns() {
  return db.prepare('SELECT * FROM patterns ORDER BY priority, id').all().map(rowToPattern);
}

function listActivePatterns() {
  return db.prepare('SELECT * FROM patterns WHERE active = 1 ORDER BY priority, id').all().map(rowToPattern);
}

function getPattern(id) {
  return rowToPattern(db.prepare('SELECT * FROM patterns WHERE id = $id').get({ $id: id }));
}

function createPattern(fields, { userEmail, userName }) {
  const at = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO patterns (
        name, description, match_mode, joint_types, required_groups, min_occurrences, min_distinct_users,
        explanation_template, suggested_checks, priority, active, created_at, created_by_email, created_by_name, updated_at, updated_by_email, updated_by_name
      ) VALUES (
        $name, $description, $matchMode, $jointTypes, $requiredGroups, $minOccurrences, $minDistinctUsers,
        $explanationTemplate, $suggestedChecks, $priority, $active, $at, $userEmail, $userName, $at, $userEmail, $userName
      )`
    )
    .run({
      $name: fields.name,
      $description: fields.description || null,
      $matchMode: fields.matchMode,
      $jointTypes: fields.jointTypes && fields.jointTypes.length ? JSON.stringify(fields.jointTypes) : null,
      $requiredGroups: fields.requiredGroups && fields.requiredGroups.length ? JSON.stringify(fields.requiredGroups) : null,
      $minOccurrences: fields.minOccurrences ?? null,
      $minDistinctUsers: fields.minDistinctUsers ?? null,
      $explanationTemplate: fields.explanationTemplate || null,
      $suggestedChecks: fields.suggestedChecks || null,
      $priority: fields.priority ?? 100,
      $active: fields.active === false ? 0 : 1,
      $at: at,
      $userEmail: userEmail,
      $userName: userName || null,
    });
  const id = Number(result.lastInsertRowid);
  addPatternHistory(id, 'created', describePatternFields(fields), { userEmail, userName });
  return getPattern(id);
}

const PATTERN_FIELDS = [
  'name', 'description', 'matchMode', 'jointTypes', 'requiredGroups', 'minOccurrences', 'minDistinctUsers',
  'explanationTemplate', 'suggestedChecks', 'priority', 'active',
];
const PATTERN_COLUMN_FOR = {
  name: 'name',
  description: 'description',
  matchMode: 'match_mode',
  jointTypes: 'joint_types',
  requiredGroups: 'required_groups',
  minOccurrences: 'min_occurrences',
  minDistinctUsers: 'min_distinct_users',
  explanationTemplate: 'explanation_template',
  suggestedChecks: 'suggested_checks',
  priority: 'priority',
  active: 'active',
};

function updatePattern(id, fields, { userEmail, userName }) {
  const existing = getPattern(id);
  if (!existing) return null;
  const merged = { ...existing, ...fields };
  const sets = [];
  const params = { $id: id, $at: new Date().toISOString(), $userEmail: userEmail, $userName: userName || null };
  for (const key of PATTERN_FIELDS) {
    if (!(key in fields)) continue;
    const column = PATTERN_COLUMN_FOR[key];
    const paramName = `$${key}`;
    sets.push(`${column} = ${paramName}`);
    if (key === 'active') params[paramName] = fields[key] === false ? 0 : 1;
    else if (key === 'jointTypes' || key === 'requiredGroups') params[paramName] = fields[key] && fields[key].length ? JSON.stringify(fields[key]) : null;
    else params[paramName] = fields[key] ?? null;
  }
  if (sets.length > 0) {
    db.prepare(`UPDATE patterns SET ${sets.join(', ')}, updated_at = $at, updated_by_email = $userEmail, updated_by_name = $userName WHERE id = $id`).run(params);
  }
  addPatternHistory(id, 'updated', describePatternFields(merged), { userEmail, userName });
  return getPattern(id);
}

function deletePattern(id, { userEmail, userName }) {
  const existing = getPattern(id);
  if (!existing) return false;
  addPatternHistory(id, 'deleted', describePatternFields(existing), { userEmail, userName });
  db.prepare('DELETE FROM patterns WHERE id = $id').run({ $id: id });
  return true;
}

function duplicatePattern(id, { userEmail, userName }) {
  const existing = getPattern(id);
  if (!existing) return null;
  return createPattern({ ...existing, name: `${existing.name} (copy)` }, { userEmail, userName });
}

function listPatternHistory(id) {
  return db.prepare('SELECT * FROM pattern_history WHERE pattern_id = $id ORDER BY at DESC').all({ $id: id });
}

// ---- seed data (first run only) ----

function seedDefaultsIfEmpty() {
  const existing = db.prepare('SELECT COUNT(*) AS n FROM patterns').get().n;
  if (existing > 0) return;
  const actor = { userEmail: 'system@ambientit.com.au', userName: 'System (seed)' };
  createPattern(
    {
      name: 'Mailbox takeover chain',
      description: 'A location/login anomaly followed by mailbox or MFA manipulation for the same user in a short window -- classic account-takeover shape.',
      matchMode: 'chain_subset',
      requiredGroups: [
        ['outside.own.location', 'mfa.login.failure [Outside Approved Location]', 'conditional.access.violation [Outside Approved Location]', 'login.failure'],
        ['update.mailbox.setting', 'email.forwarding.rule.enabled', 'mass.mailbox.delete', 'multifactor.auth.disabled'],
      ],
      explanationTemplate: 'A location/login anomaly followed by mailbox or MFA manipulation for {user} at {client} in a short window -- classic account-takeover shape.',
      suggestedChecks: 'Confirm the login location with the user.\nCheck for new or unknown mail forwarding rules.\nReview recent MFA method changes.\nConsider forcing a password reset.',
      priority: 10,
    },
    actor
  );
  createPattern(
    {
      name: 'Mass downloads by one person',
      description: 'One person downloaded/uploaded far more files than usual in the window -- each occurrence alone looks routine, the volume does not.',
      matchMode: 'same_type_threshold',
      jointTypes: ['saas.alerts.download.lp.trigger', 'file.download.local.device', 'file.event.upload', 'saas.alerts.upload.lp.trigger'],
      minOccurrences: 50,
      explanationTemplate: '{user} at {client} triggered "{jointType}" {count} times in the scoring window -- each occurrence alone looks routine, the volume does not.',
      suggestedChecks: 'Confirm with the user\'s manager whether this volume is expected.\nCheck what was downloaded/shared.\nConfirm current employment status if departing.',
      priority: 20,
    },
    actor
  );
  createPattern(
    {
      name: 'Same alert across many users',
      description: "This alert type is firing broadly across the client, not just for one person -- may point at a client-wide misconfiguration, a phishing campaign, or a false-positive worth suppressing.",
      matchMode: 'same_type_spread',
      minDistinctUsers: 5,
      explanationTemplate: '"{jointType}" fired for {count} different users at {client} in the scoring window -- may be a phishing wave, a password spray, or a false-positive worth suppressing.',
      suggestedChecks: 'Check whether the same source IP/ASN appears across the affected users.\nWarn the client if this looks like a coordinated attempt.\nConsider adding a suppression here if this is a known noisy alert type for this client.',
      priority: 30,
    },
    actor
  );
  createPattern(
    {
      name: 'Known-malicious-IP login',
      description: 'A login-shaped event came from an IP already flagged as a known attacker/abuser/Tor node, or with a very high threat score / very low trust score.',
      matchMode: 'threat_intel',
      jointTypes: [
        'login.success', 'login.failure', 'ms.shell.login.success', 'enterprise.application.login.success',
        'outside.own.location', 'mfa.login.failure [Outside Approved Location]', 'conditional.access.violation [Outside Approved Location]',
      ],
      explanationTemplate: 'A login-shaped event for {user} at {client} came from an IP already flagged as known-malicious or high-threat/low-trust.',
      suggestedChecks: 'Immediately verify the login with the user.\nConsider blocking the IP/ASN.\nForce an MFA re-registration.',
      priority: 40,
    },
    actor
  );
  createPattern(
    {
      name: 'Generic fallback',
      description: 'No named pattern recognized yet -- still scored and shown on score alone, so a brand-new alert type is never silently dropped.',
      matchMode: 'fallback',
      explanationTemplate: 'No named pattern recognized yet -- {count} alert type(s) for {user} at {client} in the scoring window, surfaced on score alone.',
      suggestedChecks: 'Review the underlying alerts in the timeline below and judge on the details.',
      priority: 1000,
    },
    actor
  );
}
seedDefaultsIfEmpty();

module.exports = {
  getSyncState,
  setSyncState,
  getScoringConfig,
  updateScoringConfig,
  upsertEvent,
  pruneOldEvents,
  countEvents,
  maxEventTime,
  listCachedCustomers,
  listCachedAlertTypes,
  listSuppressions,
  addSuppression,
  removeSuppression,
  suppressedKeySet,
  listPatterns,
  listActivePatterns,
  getPattern,
  createPattern,
  updatePattern,
  deletePattern,
  duplicatePattern,
  listPatternHistory,
  // exposed for scoring.js / server.js query needs
  db,
};
