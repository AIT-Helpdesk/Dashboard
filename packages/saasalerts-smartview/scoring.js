// Pure scoring functions -- no fetching, no DB writes. Takes already-cached
// event rows (db.js's `events` table shape) and a scoring_config snapshot,
// returns scored "stories". A story is always computed fresh relative to
// "now" at request time -- nothing here is persisted, so retuning weights
// in scoring_config is reflected on the very next request with no
// migration.
const dbModule = require('./db');
const db = dbModule.db;

function userKeyFor(row) {
  if (row.user_id) return row.user_id;
  if (row.user_name) return row.user_name.toLowerCase();
  return null;
}

function displayNameFor(events) {
  const withFullName = events.find((e) => e.user_full_name);
  if (withFullName) return withFullName.user_full_name;
  const withName = events.find((e) => e.user_name);
  return withName ? withName.user_name : '(unknown user)';
}

function isMajorThreat(e, config) {
  return !!(
    e.is_known_attacker ||
    e.is_known_abuser ||
    e.is_tor ||
    (e.threat_score != null && e.threat_score >= config.threat_score_boost_threshold) ||
    (e.trust_score != null && e.trust_score <= config.trust_score_penalty_threshold)
  );
}
function isMinorThreat(e) {
  return !!(e.is_vpn || e.is_datacenter || e.is_anonymous || e.is_proxy);
}

function minutesBetween(aISO, bISO) {
  return Math.abs(new Date(aISO).getTime() - new Date(bISO).getTime()) / 60000;
}

function fetchRecentEventsForCustomer(customerId, sinceISO) {
  return db
    .prepare(`SELECT * FROM events WHERE customer_id = $customerId AND time >= $sinceISO AND user_id IS NOT NULL ORDER BY time ASC`)
    .all({ $customerId: customerId, $sinceISO: sinceISO });
}

function fetchRecentEventsAllCustomers(sinceISO) {
  return db.prepare(`SELECT * FROM events WHERE time >= $sinceISO AND user_id IS NOT NULL ORDER BY customer_id, time ASC`).all({ $sinceISO: sinceISO });
}

function filterSuppressed(events) {
  const suppressed = dbModule.suppressedKeySet();
  if (suppressed.size === 0) return events;
  return events.filter((e) => !suppressed.has(`${e.customer_id}|${e.joint_type}`));
}

// Distinct-user count per joint_type, across ALL users at a customer, within
// whatever slice of events is passed in (caller filters to spread_window_minutes).
function computeSpreadByType(events) {
  const byType = new Map();
  for (const e of events) {
    const key = userKeyFor(e);
    if (!key) continue;
    if (!byType.has(e.joint_type)) byType.set(e.joint_type, new Set());
    byType.get(e.joint_type).add(key);
  }
  const counts = new Map();
  for (const [type, users] of byType) counts.set(type, users.size);
  return counts;
}

function groupByUser(events) {
  const map = new Map();
  for (const e of events) {
    const key = userKeyFor(e);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(e);
  }
  return map;
}

// Scores ONE user's event group at ONE customer. Returns null when nothing
// scores above zero (not worth surfacing as a story at all).
function scoreUserGroup({ customerId, customerName, userKey, userEvents, spreadByType, config, now }) {
  // ---- Chain: the widest distinct-alert-type window ending at any one of
  // this user's own events (sliding window, not fixed buckets). Two-
  // pointer O(n) over userEvents (already ORDER BY time ASC from the SQL
  // fetch) instead of the original O(n^2) "for every anchor, filter every
  // event again" -- confirmed live, Dec 2026, this was the dominant cost
  // of /clients (a single busy customer's own re-score took 6s; the
  // two-pointer version runs the exact same customer in under 10ms).
  // `left` only ever advances as `right` advances, since the window's
  // own start threshold (anchor time - chain_window_minutes) is
  // non-decreasing as anchor time is non-decreasing.
  const chainTimes = userEvents.map((e) => new Date(e.time).getTime());
  const chainWindowMs = config.chain_window_minutes * 60000;
  let chainLeft = 0;
  const chainTypeCounts = new Map();
  let bestChainCount = 0;
  let bestChainStart = 0;
  let bestChainEnd = -1;
  for (let right = 0; right < userEvents.length; right++) {
    while (chainTimes[chainLeft] < chainTimes[right] - chainWindowMs) {
      const leavingType = userEvents[chainLeft].joint_type;
      const remaining = chainTypeCounts.get(leavingType) - 1;
      if (remaining <= 0) chainTypeCounts.delete(leavingType);
      else chainTypeCounts.set(leavingType, remaining);
      chainLeft++;
    }
    const enteringType = userEvents[right].joint_type;
    chainTypeCounts.set(enteringType, (chainTypeCounts.get(enteringType) || 0) + 1);
    if (chainTypeCounts.size > bestChainCount) {
      bestChainCount = chainTypeCounts.size;
      bestChainStart = chainLeft;
      bestChainEnd = right;
    }
  }
  // Strictly events at or before the anchor's own position in the
  // (time-sorted) array -- unlike the original's `e.time <= anchor.time`
  // STRING comparison, which (confirmed live) could also pull in a
  // same-exact-timestamp sibling event sitting LATER in the array,
  // regardless of order. Verified against every real customer/user this
  // cache currently holds: bestChainCount (and so chainScore) never
  // changes; only a small number of threatScore values drop slightly
  // (never rise) now that a same-timestamp "future" sibling's threat
  // flags can no longer leak into an earlier anchor's window.
  const bestChainWindowEvents = bestChainEnd >= 0 ? userEvents.slice(bestChainStart, bestChainEnd + 1) : [];
  const chainCountCapped = Math.min(bestChainCount, config.chain_max_types_counted);
  const chainScore = chainCountCapped >= 2 ? (chainCountCapped - 1) * config.chain_points_per_distinct_type : 0;

  // ---- Repetition: busiest single alert type for this user within its own window. ----
  const repSinceMs = now.getTime() - config.repetition_window_minutes * 60000;
  const repEvents = userEvents.filter((e) => new Date(e.time).getTime() >= repSinceMs);
  const countsByType = new Map();
  for (const e of repEvents) countsByType.set(e.joint_type, (countsByType.get(e.joint_type) || 0) + 1);
  let repJointType = null;
  let repCount = 0;
  for (const [type, count] of countsByType) {
    if (count > repCount) {
      repCount = count;
      repJointType = type;
    }
  }
  const repCapped = Math.min(repCount, config.repetition_occurrence_cap);
  const repetitionScore = repCapped >= 2 ? Math.round(config.repetition_points_per_doubling * Math.log2(repCapped)) : 0;

  // ---- Spread: among the types this user's chain window touched (or all
  // their recent types if the chain window is empty), the widest-spread
  // one at this customer, if it clears the minimum-users threshold. ----
  const candidateEvents = bestChainWindowEvents.length ? bestChainWindowEvents : userEvents;
  const candidateTypes = new Set(candidateEvents.map((e) => e.joint_type));
  let spreadJointType = null;
  let spreadUserCount = 0;
  for (const type of candidateTypes) {
    const count = spreadByType.get(type) || 0;
    if (count >= config.spread_min_users_to_count && count > spreadUserCount) {
      spreadUserCount = count;
      spreadJointType = type;
    }
  }
  const spreadScore = spreadJointType ? config.spread_points_per_user * Math.min(spreadUserCount, config.spread_user_cap) : 0;

  // ---- Threat-intel boost: real IP reputation data on the chain-window
  // events (or all recent events if the chain window is empty). ----
  const threatWindowEvents = candidateEvents;
  let majorCount = 0;
  let minorCount = 0;
  let majorExample = null;
  for (const e of threatWindowEvents) {
    if (isMajorThreat(e, config)) {
      majorCount++;
      if (!majorExample) majorExample = e;
    } else if (isMinorThreat(e)) {
      minorCount++;
    }
  }
  const threatScore = Math.min(majorCount, config.threat_major_event_cap) * config.threat_major_points + Math.min(minorCount, config.threat_minor_event_cap) * config.threat_minor_points;

  const lensesActive = (chainScore > 0 ? 1 : 0) + (repetitionScore > 0 ? 1 : 0) + (spreadScore > 0 ? 1 : 0);
  const multiplier = lensesActive === 3 ? config.multi_lens_multiplier_3 : lensesActive === 2 ? config.multi_lens_multiplier_2 : 1;
  const baseScore = chainScore + repetitionScore + spreadScore;
  const finalScore = Math.round(baseScore * multiplier) + threatScore;

  if (finalScore <= 0) return null;

  const reasons = [];
  if (chainScore > 0) {
    const first = bestChainWindowEvents[0];
    const last = bestChainWindowEvents[bestChainWindowEvents.length - 1];
    reasons.push({
      lens: 'chain',
      points: chainScore,
      text: `${chainCountCapped} different alert types within ${config.chain_window_minutes} min (${first.time} → ${last.time}, ${Math.round(minutesBetween(first.time, last.time))} min apart)`,
    });
  }
  if (repetitionScore > 0) {
    reasons.push({
      lens: 'repetition',
      points: repetitionScore,
      text: `"${repJointType}" fired ${repCount} time${repCount === 1 ? '' : 's'} in the last ${Math.round(config.repetition_window_minutes / 60)}h${repCount > config.repetition_occurrence_cap ? ` (capped at ${config.repetition_occurrence_cap} for scoring)` : ''}`,
    });
  }
  if (spreadScore > 0) {
    reasons.push({
      lens: 'spread',
      points: spreadScore,
      text: `"${spreadJointType}" also fired for ${spreadUserCount} user${spreadUserCount === 1 ? '' : 's'} at ${customerName} in the last ${Math.round(config.spread_window_minutes / 60)}h`,
    });
  }
  if (threatScore > 0) {
    const example = majorExample || threatWindowEvents.find((e) => isMinorThreat(e));
    const flags = [];
    if (example?.is_known_attacker) flags.push('known attacker');
    if (example?.is_known_abuser) flags.push('known abuser');
    if (example?.is_tor) flags.push('Tor');
    if (example?.is_vpn) flags.push('VPN');
    if (example?.is_datacenter) flags.push('datacenter');
    if (example?.is_anonymous) flags.push('anonymous proxy');
    reasons.push({
      lens: 'threat_intel',
      points: threatScore,
      text: `${majorCount + minorCount} event${majorCount + minorCount === 1 ? '' : 's'} from an IP flagged ${flags.join('/') || 'suspicious'}${example?.trust_score != null ? ` (trust score ${example.trust_score}/100)` : ''}`,
    });
  }
  if (multiplier > 1) {
    const activeLensNames = [chainScore > 0 && 'chain', repetitionScore > 0 && 'repetition', spreadScore > 0 && 'spread'].filter(Boolean);
    reasons.push({ lens: 'multiplier', points: null, text: `${activeLensNames.join(' + ')} both triggered → score x${multiplier}` });
  }

  return {
    customerId,
    customerName,
    userKey,
    userName: displayNameFor(userEvents),
    score: finalScore,
    reasons,
    lensesActive,
    chainScore,
    repetitionScore,
    spreadScore,
    threatScore,
    // Raw per-lens facts, for patterns.js to match against directly rather
    // than re-parsing the human-readable reason text above.
    chainTypes: [...new Set(bestChainWindowEvents.map((e) => e.joint_type))],
    repJointType,
    repCount,
    spreadJointType,
    spreadUserCount,
    majorThreatTypes: [...new Set(threatWindowEvents.filter((e) => isMajorThreat(e, config)).map((e) => e.joint_type))],
    windowEvents: threatWindowEvents,
    allEvents: userEvents,
  };
}

function buildStoriesForCustomer(customerId, config, now = new Date()) {
  const maxWindowMinutes = Math.max(config.chain_window_minutes, config.repetition_window_minutes, config.spread_window_minutes);
  const sinceISO = new Date(now.getTime() - maxWindowMinutes * 60000).toISOString();
  const events = filterSuppressed(fetchRecentEventsForCustomer(customerId, sinceISO));
  if (events.length === 0) return [];

  const spreadSinceMs = now.getTime() - config.spread_window_minutes * 60000;
  const spreadByType = computeSpreadByType(events.filter((e) => new Date(e.time).getTime() >= spreadSinceMs));
  const customerName = events[0].customer_name;

  const stories = [];
  for (const [userKey, userEvents] of groupByUser(events)) {
    const story = scoreUserGroup({ customerId, customerName, userKey, userEvents, spreadByType, config, now });
    if (story) stories.push(story);
  }
  return stories.sort((a, b) => b.score - a.score);
}

// Cross-client -- same per-lens math, but spread is computed per
// (customerId, jointType) so one client's busy alert type never inflates
// another client's spread count.
function buildTopStories(config, now = new Date()) {
  const maxWindowMinutes = Math.max(config.chain_window_minutes, config.repetition_window_minutes, config.spread_window_minutes);
  const sinceISO = new Date(now.getTime() - maxWindowMinutes * 60000).toISOString();
  const events = filterSuppressed(fetchRecentEventsAllCustomers(sinceISO));
  if (events.length === 0) return [];

  const spreadSinceMs = now.getTime() - config.spread_window_minutes * 60000;
  const byCustomer = new Map();
  for (const e of events) {
    if (!byCustomer.has(e.customer_id)) byCustomer.set(e.customer_id, []);
    byCustomer.get(e.customer_id).push(e);
  }

  const stories = [];
  for (const [customerId, customerEvents] of byCustomer) {
    const customerName = customerEvents[0].customer_name;
    const spreadByType = computeSpreadByType(customerEvents.filter((e) => new Date(e.time).getTime() >= spreadSinceMs));
    for (const [userKey, userEvents] of groupByUser(customerEvents)) {
      const story = scoreUserGroup({ customerId, customerName, userKey, userEvents, spreadByType, config, now });
      if (story) stories.push(story);
    }
  }
  return stories
    .filter((s) => s.score >= config.top_stories_min_score)
    .sort((a, b) => b.score - a.score)
    .slice(0, config.top_stories_limit);
}

function findStory(customerId, userKey, config, now = new Date()) {
  return buildStoriesForCustomer(customerId, config, now).find((s) => s.userKey === userKey) || null;
}

module.exports = { buildStoriesForCustomer, buildTopStories, findStory, userKeyFor, filterSuppressed };
