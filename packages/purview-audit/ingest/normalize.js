const { toLocalWallClock } = require('./timezone');

// Fills in creationDateLocal (left null by field-extractor.js, which has
// no timezone context of its own) and dedupes across files WITHIN one
// investigation -- two overlapping Purview exports can genuinely contain
// the identical real event twice. Dedupes only on event_record_id
// (Purview's own RecordId), never on a looser match like matching
// timestamp+operation -- per spec section 4 ("dedupe only where event
// identifiers... justify it"). An event with no record id at all (a row
// that failed to parse) is never deduped against anything -- it's kept,
// since there's no safe identifier to dedupe it by.
function normalizeEvents(events, timezone, existingRecordIds) {
  const seenInThisBatch = new Set();
  const existing = new Set(existingRecordIds || []);
  const normalized = [];
  let duplicateCount = 0;
  for (const event of events) {
    event.creationDateLocal = toLocalWallClock(event.creationDateUtc, timezone);
    if (event.eventRecordId && (existing.has(event.eventRecordId) || seenInThisBatch.has(event.eventRecordId))) {
      duplicateCount += 1;
      continue;
    }
    if (event.eventRecordId) seenInThisBatch.add(event.eventRecordId);
    normalized.push(event);
  }
  return { events: normalized, duplicateCount };
}

module.exports = { normalizeEvents };
