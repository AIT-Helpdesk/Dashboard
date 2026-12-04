const { ACCESS_OPERATIONS, DOWNLOAD_OPERATIONS, SYNC_OPERATIONS, PREVIEW_OPERATIONS } = require('./operations');

// Groups by (account, object) pair -- "repeated" means this many-or-more
// total events against the SAME file by the SAME account. Keeps total
// event count and the per-semantic breakdown (access/download/sync/
// preview) separate, per spec section 5 ("distinguish total event
// counts from unique file counts" -- here, the distinguishing axis is
// access TYPE, not file identity, since this finding is already scoped
// to one file). Dedupe is NOT applied here beyond what normalize.js
// already did at ingest (by event_record_id) -- every real event in the
// range counts, since a second genuinely-recorded access is itself the
// finding, not noise to collapse away.
function detectRepeatedAccess(events, config) {
  const byPair = new Map();
  for (const e of events) {
    if (!e.user_id || !e.object_id) continue;
    const key = `${e.user_id}\u0000${e.object_id}`;
    if (!byPair.has(key)) byPair.set(key, { userId: e.user_id, objectId: e.object_id, events: [] });
    byPair.get(key).events.push(e);
  }

  const findings = [];
  for (const { userId, objectId, events: pairEvents } of byPair.values()) {
    if (pairEvents.length < config.repeatedAccessMinCount) continue;
    const times = pairEvents.map((e) => e.creation_date_utc).filter(Boolean).sort();
    findings.push({
      category: 'repeated_access',
      title: `Repeated activity on one file by ${userId} -- ${pairEvents.length} total event(s)`,
      summary: {
        userId,
        objectId,
        totalEvents: pairEvents.length,
        accessCount: pairEvents.filter((e) => ACCESS_OPERATIONS.has(e.operation)).length,
        downloadCount: pairEvents.filter((e) => DOWNLOAD_OPERATIONS.has(e.operation)).length,
        syncCount: pairEvents.filter((e) => SYNC_OPERATIONS.has(e.operation)).length,
        previewCount: pairEvents.filter((e) => PREVIEW_OPERATIONS.has(e.operation)).length,
      },
      earliestEventUtc: times[0] || null,
      latestEventUtc: times[times.length - 1] || null,
      eventIds: pairEvents.map((e) => e.id),
    });
  }
  return findings;
}

module.exports = { detectRepeatedAccess };
