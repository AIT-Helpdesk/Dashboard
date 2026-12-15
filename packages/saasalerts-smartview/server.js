const express = require('express');
const { getCompanyUrl } = require('@dashboard/autotask-client');
const { isDashboardAdmin } = require('@dashboard/shell/registry.js');
const db = require('./db');
const scoring = require('./scoring');
const patterns = require('./patterns');
const sync = require('./sync');

// Not applied by the shell automatically (registry.js's mountPageRouterImpl
// mounts each page's router bare) -- same fix every page with a JSON
// POST/PUT body needs, confirmed convention in rmm-filters/server.js.
const router = express.Router();
router.use(express.json());

// Starts the backfill/poll loop once, when this router is first required by
// the shell at process startup -- sync.js itself guards against a second
// call ever doing anything.
sync.startSync();

function requireUser(req, res) {
  if (!req.session?.user) {
    res.status(401).json({ error: 'Not signed in.' });
    return null;
  }
  return req.session.user;
}

function storyToJson(story) {
  return {
    storyId: `${encodeURIComponent(story.customerId)}::${encodeURIComponent(story.userKey)}`,
    customerId: story.customerId,
    customerName: story.customerName,
    userName: story.userName,
    score: story.score,
    lensesActive: story.lensesActive,
    reasons: story.reasons,
  };
}

async function attachAutotaskUrl(customerId) {
  // SaaS Alerts Customers already carries the mappedToPSA link -- reused
  // directly rather than re-fetching/re-deriving it, same lookup
  // saasalerts-alerts/server.js's getAutotaskUrlByCustomerId() does, just
  // not cached here since this is a low-traffic, on-demand detail call.
  try {
    const { get } = require('@dashboard/saasalerts-client');
    const customers = await get('/reports/customers');
    const customer = customers.find((c) => c.id === customerId);
    const mapping = (customer?.mappedToPSA || []).find((m) => m.product === 'autotaskpsa');
    return mapping ? await getCompanyUrl(mapping.mappedTo) : null;
  } catch {
    return null;
  }
}

function eventToTimelineRow(e) {
  return {
    time: e.time,
    severity: e.alert_status,
    jointType: e.joint_type,
    jointDesc: e.joint_desc,
    detail: e.joint_desc_additional,
    ip: e.ip,
    location: [e.location_city, e.location_region, e.location_country].filter(Boolean).join(', ') || null,
    // ISO 2-letter code confirmed live (e.g. "AU", "US", "PH") -- a login
    // from outside Australia is the single highest-signal thing in this
    // column, by request, so it's surfaced as its own flag rather than
    // making the client re-parse the combined `location` string above.
    isForeignLocation: !!(e.location_country && e.location_country !== 'AU'),
    threatFlags: ['is_known_attacker', 'is_known_abuser', 'is_tor', 'is_vpn', 'is_datacenter', 'is_anonymous', 'is_proxy'].filter((k) => e[k]),
    trustScore: e.trust_score,
    threatScore: e.threat_score,
    ticketNumber: e.psa_ticket_number,
    ticketUrl: e.psa_ticket_url,
  };
}

// ---- Clients ----

// Short TTL cache -- same convention as topStoriesCache below. This route
// re-scores EVERY cached customer just to sort the client picker (confirmed
// live, Dec 2026, this was the dominant cost of "Loading clients..." taking
// a very long time -- ~19s for 216 customers before the scoring.js chain
// algorithm fix, still ~1s after it since it's still one full re-score per
// customer on every request).
const CLIENTS_TTL_MS = 2 * 60 * 1000;
let clientsCache = null; // { data, expiresAt }

router.get('/clients', (req, res) => {
  try {
    if (!clientsCache || Date.now() > clientsCache.expiresAt) {
      const customers = db.listCachedCustomers();
      const config = db.getScoringConfig();
      const withScores = customers.map((c) => {
        const stories = scoring.buildStoriesForCustomer(c.id, config);
        return { id: c.id, name: c.name, topScore: stories.length ? stories[0].score : 0, storyCount: stories.length };
      });
      withScores.sort((a, b) => b.topScore - a.topScore);
      clientsCache = { data: withScores, expiresAt: Date.now() + CLIENTS_TTL_MS };
    }
    res.json({ clients: clientsCache.data });
  } catch (err) {
    console.error('SaaS Alerts Smart View: list clients failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/clients/:customerId/stories', (req, res) => {
  try {
    const config = db.getScoringConfig();
    const stories = scoring.buildStoriesForCustomer(req.params.customerId, config);
    res.json({ stories: stories.map(storyToJson) });
  } catch (err) {
    console.error('SaaS Alerts Smart View: client stories failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- Story detail (inline expand target, not a top-level view) ----

router.get('/stories/:storyId', async (req, res) => {
  try {
    const [customerId, userKey] = req.params.storyId.split('::').map(decodeURIComponent);
    if (!customerId || !userKey) return res.status(400).json({ error: 'Malformed story id.' });
    const config = db.getScoringConfig();
    const story = scoring.findStory(customerId, userKey, config);
    if (!story) return res.status(404).json({ error: 'Story not found -- it may have aged out of the current scoring window.' });
    const pattern = patterns.matchPattern(story, db.listActivePatterns());
    const autotaskUrl = await attachAutotaskUrl(customerId);
    res.json({
      story: storyToJson(story),
      pattern,
      autotaskUrl,
      timeline: story.allEvents.map(eventToTimelineRow).sort((a, b) => a.time.localeCompare(b.time)),
    });
  } catch (err) {
    console.error('SaaS Alerts Smart View: story detail failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- Alert view ----

// Alert View's own browse window -- deliberately NOT config.spread_window_minutes.
// That's an internal scoring-engine constant (the 24h window for the cross-
// user spread lens), unrelated to a human browsing an alert type's history.
// Reusing it here was a real bug, confirmed live Dec 2026: the dropdown's
// count badge showed "Add Recipient Permission (23)" even though every one
// of those 23 events was 5+ days old, so the 24h-windowed events list
// underneath always showed none of them. The count (listCachedAlertTypes)
// and the events list below now share this same window, so the badge always
// matches what picking it will show. EVENTS_LIMIT guards the high-volume
// noise types (e.g. "File Event - Opened" has 300k+ rows within 30 days) --
// capped to the most recent N, with the true total still reported separately
// so the client can show "showing most recent N of TOTAL".
const ALERT_VIEW_LOOKBACK_DAYS = 30;
const ALERT_VIEW_EVENTS_LIMIT = 1000;
function alertViewSinceISO() {
  return new Date(Date.now() - ALERT_VIEW_LOOKBACK_DAYS * 24 * 60 * 60000).toISOString();
}

router.get('/alert-types', (req, res) => {
  try {
    res.json({ alertTypes: db.listCachedAlertTypes(req.query.customerId || null, alertViewSinceISO()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/alert-types/:jointType/events', (req, res) => {
  try {
    const jointType = decodeURIComponent(req.params.jointType);
    const sinceISO = alertViewSinceISO();
    const dbRaw = db.db;
    const countParams = req.query.customerId
      ? { $jointType: jointType, $customerId: req.query.customerId, $sinceISO: sinceISO }
      : { $jointType: jointType, $sinceISO: sinceISO };
    const totalCount = (req.query.customerId
      ? dbRaw.prepare('SELECT COUNT(*) AS c FROM events WHERE joint_type = $jointType AND customer_id = $customerId AND time >= $sinceISO').get(countParams)
      : dbRaw.prepare('SELECT COUNT(*) AS c FROM events WHERE joint_type = $jointType AND time >= $sinceISO').get(countParams)
    ).c;
    const rowParams = { ...countParams, $limit: ALERT_VIEW_EVENTS_LIMIT };
    const rows = req.query.customerId
      ? dbRaw.prepare('SELECT * FROM events WHERE joint_type = $jointType AND customer_id = $customerId AND time >= $sinceISO ORDER BY time DESC LIMIT $limit').all(rowParams)
      : dbRaw.prepare('SELECT * FROM events WHERE joint_type = $jointType AND time >= $sinceISO ORDER BY time DESC LIMIT $limit').all(rowParams);
    const suppressed = db.suppressedKeySet();
    const visible = rows.filter((e) => req.query.showSuppressed === 'true' || !suppressed.has(`${e.customer_id}|${e.joint_type}`));
    res.json({
      jointType,
      totalCount,
      events: visible.map((e) => ({ ...eventToTimelineRow(e), customerId: e.customer_id, customerName: e.customer_name, userName: e.user_full_name || e.user_name })),
    });
  } catch (err) {
    console.error('SaaS Alerts Smart View: alert-type events failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- Top Stories (cross-client) ----

const TOP_STORIES_TTL_MS = 2 * 60 * 1000;
let topStoriesCache = null; // { data, expiresAt }

router.get('/top-stories', (req, res) => {
  try {
    if (!topStoriesCache || Date.now() > topStoriesCache.expiresAt) {
      const config = db.getScoringConfig();
      const stories = scoring.buildTopStories(config);
      topStoriesCache = { data: stories.map(storyToJson), expiresAt: Date.now() + TOP_STORIES_TTL_MS };
    }
    res.json({ stories: topStoriesCache.data });
  } catch (err) {
    console.error('SaaS Alerts Smart View: top stories failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---- Pattern library (open to any signed-in tech) ----

router.get('/patterns', (req, res) => res.json({ patterns: db.listPatterns() }));
router.get('/patterns/:id/history', (req, res) => res.json({ history: db.listPatternHistory(Number(req.params.id)) }));

router.post('/patterns', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  try {
    const created = db.createPattern(req.body || {}, { userEmail: user.email, userName: user.name });
    res.json({ pattern: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/patterns/:id', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const updated = db.updatePattern(Number(req.params.id), req.body || {}, { userEmail: user.email, userName: user.name });
  if (!updated) return res.status(404).json({ error: 'Pattern not found.' });
  res.json({ pattern: updated });
});

router.delete('/patterns/:id', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const ok = db.deletePattern(Number(req.params.id), { userEmail: user.email, userName: user.name });
  if (!ok) return res.status(404).json({ error: 'Pattern not found.' });
  res.json({ ok: true });
});

router.post('/patterns/:id/duplicate', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const created = db.duplicatePattern(Number(req.params.id), { userEmail: user.email, userName: user.name });
  if (!created) return res.status(404).json({ error: 'Pattern not found.' });
  res.json({ pattern: created });
});

// ---- Suppressions / exceptions (open to any signed-in tech) ----

router.get('/exceptions', (req, res) => res.json({ exceptions: db.listSuppressions(req.query.customerId || null) }));

router.post('/exceptions', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const { customerId, customerName, jointType, note } = req.body || {};
  if (!customerId || !customerName || !jointType) return res.status(400).json({ error: 'customerId, customerName and jointType are required.' });
  db.addSuppression({ customerId, customerName, jointType, note }, { userEmail: user.email, userName: user.name });
  res.json({ ok: true });
});

router.delete('/exceptions/:id', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const ok = db.removeSuppression(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: 'Exception not found.' });
  res.json({ ok: true });
});

// ---- Scoring config (admin-only to edit) ----

router.get('/scoring-config', (req, res) => {
  res.json({ config: db.getScoringConfig(), editable: isDashboardAdmin(req) });
});

router.put('/scoring-config', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  if (!isDashboardAdmin(req)) return res.status(403).json({ error: 'Only the dashboard admin can change scoring weights.' });
  const updated = db.updateScoringConfig(req.body || {}, { userEmail: user.email, userName: user.name });
  res.json({ config: updated });
});

// ---- Sync status/manual trigger ----

router.get('/sync/status', (req, res) => {
  res.json({
    eventCount: db.countEvents(),
    backfillComplete: db.getSyncState('backfill_complete') === 'true',
    cursorMaxTime: db.getSyncState('cursor_max_time'),
    lastRunAt: db.getSyncState('last_run_at'),
    lastRunStatus: db.getSyncState('last_run_status'),
    lastRunError: db.getSyncState('last_run_error'),
    lastPruneAt: db.getSyncState('last_prune_at'),
  });
});

router.post('/sync/run', async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  try {
    await sync.runOnce();
    res.json({ ok: true, eventCount: db.countEvents() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
