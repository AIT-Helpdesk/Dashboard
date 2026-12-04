// General-purpose UTC <-> IANA-timezone conversion for this feature's
// own SELECTABLE reporting timezone (spec section 2: "Select reporting
// timezone; default to Australia/Brisbane"). Deliberately NOT this
// dashboard's existing aestToUtcIso()/todayAestKey() helpers
// (@dashboard/autotask-client) -- those are hardcoded to a fixed +10h
// AEST offset for this dashboard's own always-AEST pages, never DST-
// aware and never any other zone. This feature needs a REAL IANA zone
// conversion (Intl.DateTimeFormat), confirmed as the house convention
// for general timezone work (no luxon/dayjs/date-fns dependency exists
// anywhere in this repo -- none needed here either).

// A curated list for the picker -- every Australian zone plus UTC. Not
// exhaustive: a technician investigating an overseas account can still
// type any valid IANA zone name; isSupportedTimeZone() below validates
// whatever's actually submitted, it doesn't restrict to this list.
const COMMON_TIMEZONES = [
  { value: 'Australia/Brisbane', label: 'Brisbane (AEST, no DST)' },
  { value: 'Australia/Sydney', label: 'Sydney (AEST/AEDT)' },
  { value: 'Australia/Melbourne', label: 'Melbourne (AEST/AEDT)' },
  { value: 'Australia/Adelaide', label: 'Adelaide (ACST/ACDT)' },
  { value: 'Australia/Perth', label: 'Perth (AWST, no DST)' },
  { value: 'Australia/Darwin', label: 'Darwin (ACST, no DST)' },
  { value: 'Australia/Hobart', label: 'Hobart (AEST/AEDT)' },
  { value: 'UTC', label: 'UTC' },
];

function isSupportedTimeZone(timeZone) {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    // Intl.supportedValuesOf isn't implemented in every JS engine, but is
    // confirmed present in this repo's own Node runtime (used nowhere
    // else yet, but it's a standard Node 20+ API) -- falls back to the
    // "does constructing a formatter with it throw" check below if it's
    // ever unavailable, so this never hard-fails on a runtime without it.
    if (typeof Intl.supportedValuesOf === 'function') {
      return Intl.supportedValuesOf('timeZone').includes(timeZone);
    }
  } catch {
    // fall through to the formatter check
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

// Returns a local "wall clock" string with NO timezone suffix (deliberately
// -- the timezone is a separate, already-known field on the investigation,
// not re-stated per event; same "datetime-local has no zone suffix"
// convention used elsewhere on this dashboard for local-time display).
// Returns null for an invalid/unparseable input rather than throwing --
// callers (field-extractor.js) treat a null the same as any other
// not-established value, never invented.
function toLocalWallClock(utcIso, ianaTimeZone) {
  if (!utcIso) return null;
  const date = new Date(utcIso);
  if (Number.isNaN(date.getTime())) return null;
  if (!isSupportedTimeZone(ianaTimeZone)) return null;
  // 'en-CA' gives YYYY-MM-DD part ordering, convenient for building an
  // ISO-shaped string directly from the formatted parts.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ianaTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  // A midnight boundary can format the hour as "24" under hour12:false in
  // some engines -- normalized to "00" so the string stays a valid ISO-
  // shaped local timestamp either way.
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}:${get('second')}`;
}

module.exports = { COMMON_TIMEZONES, isSupportedTimeZone, toLocalWallClock };
