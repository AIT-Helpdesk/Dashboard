// Backfill + incremental poll of SaaS Alerts events into this package's own
// local cache (db.js). A brand-new, independent always-on caller against the
// vendor API -- started conservatively (15 min default poll interval, see
// plan notes referencing saas-protection's own "always-on warmer" lesson)
// and self-rescheduling, so a changed sync_poll_interval_minutes takes
// effect on the very next run with no restart needed.
const { get } = require('@dashboard/saasalerts-client');
const db = require('./db');

// Confirmed against the real API (same constant/reasoning as
// saasalerts-alerts/server.js's own SIZE_CAP): `size` silently returns ZERO
// rows somewhere between 10,000 and 12,000, rather than erroring or
// clamping.
const SIZE_CAP = 10000;
const SEVERITIES = ['critical', 'medium', 'low']; // unlike saasalerts-alerts, Smart View needs low too -- see plan

function toBool(v) {
  return v === true ? 1 : v === false ? 0 : null;
}

function midpointISO(startISO, endISO) {
  const mid = (new Date(startISO).getTime() + new Date(endISO).getTime()) / 2;
  return new Date(mid).toISOString();
}

// Flattens one raw SaaS Alerts event into the exact shape db.upsertEvent()
// expects. Every field is read defensively (optional chaining) -- a vendor
// event missing a field we expect must never crash ingestion, it should
// just leave that column null.
function flattenEvent(e) {
  const ticket = (e.psaTicket || []).find((t) => t.type === 'autotaskpsa' && t.link) || (e.psaTicket || [])[0];
  const ipInfo = e.location?.ipInfo;
  const threat = ipInfo?.threat;
  const scores = threat?.scores;
  const rules = e.powerFilter?.rules;
  return {
    event_id: e.eventId,
    time: e.time,
    alert_status: e.alertStatus || null,
    joint_type: e.jointType || null,
    joint_desc: e.jointDesc || null,
    joint_desc_additional: e.jointDescAdditional || null,
    operation: e.operation || null,
    app_name: e.appName || null,
    product_name: e.product?.name || null,
    product_id: e.product?.id || null,
    product_type: e.product?.type || null,
    customer_id: e.customer?.id || null,
    customer_name: e.customer?.name || null,
    user_id: e.user?.id || null,
    user_name: e.user?.name || null,
    user_full_name: e.user?.fullName || null,
    user_account_enabled: toBool(e.user?.accountEnabled),
    ip: e.ip || null,
    location_country: e.location?.country || null,
    location_city: e.location?.city || null,
    location_region: e.location?.region || null,
    location_lat: Array.isArray(e.location?.ll) ? e.location.ll[0] : null,
    location_lon: Array.isArray(e.location?.ll) ? e.location.ll[1] : null,
    ip_owner: e.location?.ip_owner || null,
    ip_company_name: ipInfo?.company?.name || null,
    ip_company_domain: ipInfo?.company?.domain || null,
    ip_company_type: ipInfo?.company?.type || null,
    ip_asn: ipInfo?.asn?.asn || null,
    ip_asn_name: ipInfo?.asn?.name || null,
    is_vpn: toBool(threat?.is_vpn),
    is_known_abuser: toBool(threat?.is_known_abuser),
    is_known_attacker: toBool(threat?.is_known_attacker),
    is_tor: toBool(threat?.is_tor),
    is_datacenter: toBool(threat?.is_datacenter),
    is_anonymous: toBool(threat?.is_anonymous),
    is_bogon: toBool(threat?.is_bogon),
    is_proxy: toBool(threat?.is_proxy),
    vpn_score: scores?.vpn_score ?? null,
    proxy_score: scores?.proxy_score ?? null,
    threat_score: scores?.threat_score ?? null,
    trust_score: scores?.trust_score ?? null,
    device_os: e.device?.sourceInfo?.os || null,
    device_is_mobile: toBool(e.device?.sourceInfo?.isMobile),
    device_name: e.device?.sourceInfo?.deviceName || null,
    device_is_compliant: toBool(e.device?.sourceInfo?.isCompliant),
    device_is_mapped: toBool(e.device?.isMapped),
    device_unify_status: e.device?.unifyStatus || null,
    logon_error: e.logonError == null ? null : typeof e.logonError === 'string' ? e.logonError : JSON.stringify(e.logonError),
    psa_ticket_number: ticket?.ticketNumber || null,
    psa_ticket_url: ticket?.link || null,
    psa_ticket_id: ticket?.ticketId != null ? String(ticket.ticketId) : ticket?.psaTicketId || null,
    power_filter_show_in_analysis: toBool(rules?.showInAnalysis),
    power_filter_process_in_respond: toBool(rules?.processInRespond),
    power_filter_create_psa_ticket: toBool(rules?.createPSATicket),
    raw_json: JSON.stringify(e),
    ingested_at: new Date().toISOString(),
  };
}

// @dashboard/saasalerts-client's own axios instance has a deliberate 20s
// timeout (shared dashboard-wide, not something this one caller should
// change) -- a bulk historical backfill makes far more calls than any
// other page ever has, so it's the one caller likely to hit an occasional
// transient timeout. Retry a couple of times with a short backoff rather
// than letting one slow call abort the whole run.
async function getWithRetry(path, params, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await get(path, params);
    } catch (err) {
      if (i === attempts) throw err;
      console.warn(`SaaS Alerts Smart View: ${path} attempt ${i} failed (${err.message}), retrying...`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * i));
    }
  }
}

// Recursive bisecting fetch -- count first (cheap, uncapped), and only ever
// list-fetch a range whose count is already known to be <= SIZE_CAP,
// splitting in half otherwise. Generalizes saasalerts-alerts/server.js's own
// fetchAlertsInRange() to handle a single day whose count alone exceeds the
// cap (confirmed real account-wide low-severity volume is ~93k/24h).
async function fetchAndIngestChunk(alertStatus, startISO, endISO) {
  const { total } = await getWithRetry('/reports/events/count', { start: startISO, end: endISO, alertStatus });
  if (!total) return 0;
  if (total > SIZE_CAP) {
    const midISO = midpointISO(startISO, endISO);
    if (midISO === startISO || midISO === endISO) {
      // Range has collapsed to an instant and still exceeds the cap --
      // genuinely can't split further. Log and move on rather than loop
      // forever; this would need sub-second real traffic to ever happen.
      console.warn(`SaaS Alerts Smart View: ${alertStatus} events at ${startISO} exceed ${SIZE_CAP} and can't be split further -- some will be missed.`);
      const rows = await getWithRetry('/reports/events', { start: startISO, end: endISO, alertStatus, size: SIZE_CAP, timeSort: 'asc' });
      for (const e of rows) ingestOne(e);
      return rows.length;
    }
    const first = await fetchAndIngestChunk(alertStatus, startISO, midISO);
    const second = await fetchAndIngestChunk(alertStatus, midISO, endISO);
    return first + second;
  }
  const rows = await getWithRetry('/reports/events', { start: startISO, end: endISO, alertStatus, size: total, timeSort: 'asc' });
  for (const e of rows) ingestOne(e);
  return rows.length;
}

function ingestOne(e) {
  if (!e.eventId || !e.time || !e.customer?.id || !e.jointType) {
    // Missing one of the fields this whole design keys/indexes on --
    // skip rather than store a row that can never be matched/deduped/
    // grouped correctly. Not expected to happen on real data (confirmed
    // present on every sample pulled live), but don't crash the whole
    // backfill over one malformed record.
    return;
  }
  db.upsertEvent(flattenEvent(e));
}

async function fetchAndIngestRange(startISO, endISO) {
  let count = 0;
  for (const alertStatus of SEVERITIES) {
    count += await fetchAndIngestChunk(alertStatus, startISO, endISO);
  }
  return count;
}

async function runBackfill() {
  const config = db.getScoringConfig();
  const endISO = new Date().toISOString();
  const startISO = new Date(Date.now() - config.backfill_days * 86400000).toISOString();
  console.log(`SaaS Alerts Smart View: starting initial backfill, ${config.backfill_days} days (${startISO} -> ${endISO})...`);
  const count = await fetchAndIngestRange(startISO, endISO);
  const maxTime = db.maxEventTime();
  db.setSyncState('cursor_max_time', maxTime || endISO);
  db.setSyncState('backfill_complete', 'true');
  db.setSyncState('last_run_at', new Date().toISOString());
  db.setSyncState('last_run_status', 'ok');
  console.log(`SaaS Alerts Smart View: backfill complete, ${count} events ingested.`);
}

async function runIncrementalSync() {
  const config = db.getScoringConfig();
  const cursor = db.getSyncState('cursor_max_time');
  const nowISO = new Date().toISOString();
  const startISO = cursor ? new Date(new Date(cursor).getTime() - config.sync_overlap_buffer_minutes * 60000).toISOString() : new Date(Date.now() - config.backfill_days * 86400000).toISOString();
  const count = await fetchAndIngestRange(startISO, nowISO);
  // Advance the cursor only to the max `time` actually ingested, never to
  // "now" -- stays honest about what's confirmed landed even if the vendor
  // call above was partial/slow.
  const maxTime = db.maxEventTime();
  if (maxTime) db.setSyncState('cursor_max_time', maxTime);
  db.setSyncState('last_run_at', new Date().toISOString());
  db.setSyncState('last_run_status', 'ok');
  return count;
}

async function maybePrune() {
  const lastPruneAt = db.getSyncState('last_prune_at');
  if (lastPruneAt && Date.now() - new Date(lastPruneAt).getTime() < 24 * 3600 * 1000) return;
  const result = db.pruneOldEvents();
  console.log(`SaaS Alerts Smart View: pruned ${result.lowDeleted} low-severity + ${result.otherDeleted} medium/critical events past retention.`);
}

// Kill switch (by request, Dec 2026 -- "I need to be able to control
// whether the SaaS Alerts Backload is allowed to run") for the backfill
// specifically, not the whole sync job: a stuck/erroring backfill
// restarts its ENTIRE 30-day range from scratch on every retry (no
// checkpointing within one run yet -- see runBackfill()'s own comment),
// so this lets production pause that repeated full-range churn without
// a code rollback, while incremental sync/pruning stay untouched once
// backfill_complete is already true. Defaults to ON (today's behaviour)
// so leaving it unset changes nothing. Like every other .env value in
// this app, process.env is only read at process startup -- flipping
// this still needs a server restart to take effect, it's just not
// cached a second time in a module-level constant on top of that.
function backloadEnabled() {
  return (process.env.SAASALERTS_BACKLOAD || 'ON').trim().toUpperCase() !== 'OFF';
}

async function runOnce() {
  try {
    if (db.getSyncState('backfill_complete') !== 'true') {
      if (!backloadEnabled()) {
        console.log('SaaS Alerts Smart View: backfill skipped (SAASALERTS_BACKLOAD=OFF).');
        return;
      }
      await runBackfill();
    } else {
      const count = await runIncrementalSync();
      if (count > 0) console.log(`SaaS Alerts Smart View: incremental sync ingested ${count} events.`);
    }
    await maybePrune();
  } catch (err) {
    console.error('SaaS Alerts Smart View: sync run failed:', err.message);
    db.setSyncState('last_run_at', new Date().toISOString());
    db.setSyncState('last_run_status', 'error');
    db.setSyncState('last_run_error', err.message);
  }
}

let started = false;

function startSync() {
  if (started) return; // guards against the shell ever requiring this module twice
  started = true;
  async function loop() {
    await runOnce();
    const config = db.getScoringConfig();
    setTimeout(loop, config.sync_poll_interval_minutes * 60 * 1000).unref();
  }
  loop();
}

module.exports = { startSync, runOnce, flattenEvent };
