const { SHARING_OPERATIONS } = require('./operations');

// Groups by object -- one finding per shared file, listing every
// sharing-related operation and SharingLinkScope value seen for it.
// Deliberately does NOT collapse "link created" and "link used" into
// one undifferentiated count -- the real operations (AnonymousLinkUsed,
// SharingLinkUsed, SharingInvitationCreated, ...) stay distinct in the
// summary, since spec section 8B explicitly requires distinguishing
// link creation, link use, and proven external access rather than
// treating them as equivalent.
function detectSharingActivity(events) {
  const byObject = new Map();
  for (const e of events) {
    if (!SHARING_OPERATIONS.has(e.operation) || !e.object_id) continue;
    if (!byObject.has(e.object_id)) byObject.set(e.object_id, []);
    byObject.get(e.object_id).push(e);
  }

  const findings = [];
  for (const [objectId, objEvents] of byObject) {
    const times = objEvents.map((e) => e.creation_date_utc).filter(Boolean).sort();
    findings.push({
      category: 'sharing_activity',
      title: `Sharing activity on one file -- ${objEvents.length} event(s)`,
      summary: {
        objectId,
        eventCount: objEvents.length,
        operations: [...new Set(objEvents.map((e) => e.operation))],
        sharingScopesSeen: [...new Set(objEvents.map((e) => e.sharing_type).filter(Boolean))],
      },
      earliestEventUtc: times[0] || null,
      latestEventUtc: times[times.length - 1] || null,
      eventIds: objEvents.map((e) => e.id),
    });
  }
  return findings;
}

module.exports = { detectSharingActivity };
