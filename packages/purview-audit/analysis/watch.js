const { AUTH_OPERATIONS } = require('./operations');
const { detectConcentratedDownloads } = require('./concentrated-downloads');
const { detectBulkZipDownloads } = require('./bulk-zip');
const { detectSharingActivity } = require('./sharing-links');

// Defaults for the Watch/Sequences signals that were genuinely
// unverified/arbitrary when first built (by request, Dec 2026, "is this
// configurable... do you think we've done enough") -- admin-editable via
// db.js's watch_config table (see routes/analysis.js's GET/PUT
// /watch-config), these are only the FALLBACK when no override is
// stored. mailSendOperations backs Sequences only, not a Watch card;
// everything else here backs a Watch card too. Sign-in (AUTH_OPERATIONS,
// above) and the three detectors this file reuses wholesale (Bulk ZIP/
// Concentrated Download/Sharing) are deliberately NOT here -- they're
// already verified against real investigation data and shared with
// Activity Clusters' own findings, so editing them here would risk the
// two views silently disagreeing.
const WATCH_CONFIG_DEFAULTS = {
  // Mailbox rule cmdlets -- real, documented Exchange admin cmdlet names
  // (an ExchangeAdmin record's own Operation value IS the literal cmdlet
  // name run, confirmed live elsewhere in this feature against a real
  // sample -- e.g. "Set-MailboxCalendarConfiguration"), not a guess at
  // what a customer's own data happens to contain. A classic account-
  // compromise indicator (attacker sets an inbox rule to hide/forward
  // mail) -- shown even at zero, same "report what the records show, say
  // nothing was found rather than hide the check" convention the rest of
  // this file's own detectors already follow.
  mailboxRuleOperations: ['New-InboxRule', 'Set-InboxRule', 'Remove-InboxRule', 'Enable-InboxRule', 'Disable-InboxRule', 'UpdateInboxRules'],
  // SharePoint/OneDrive + Exchange delete operations -- real, documented
  // Office 365 Management Activity API operation names (same schema
  // record-type-labels.js's own enum is sourced from), not invented for
  // this feature. Never verified against a real investigation that
  // actually contains any of these yet.
  deleteOperations: [
    'FileDeleted',
    'FileDeletedFirstStageRecycleBin',
    'FileDeletedSecondStageRecycleBin',
    'FolderDeleted',
    'FolderDeletedFirstStageRecycleBin',
    'FolderDeletedSecondStageRecycleBin',
    'FileRecycled',
    'FolderRecycled',
    'SoftDelete',
    'HardDelete',
    'MoveToDeletedItems',
  ],
  // Real, documented Exchange mailbox-item move operations -- same "never
  // verified against real data yet" caveat as deleteOperations above.
  mailMoveOperations: ['Move', 'MoveToFolder'],
  // Exchange mail-send operations -- used only by Sequences' own
  // Sign-in -> Mailbox Rule -> Mail Send chain (analysis/sequences.js),
  // not by any Watch card. "Send" itself has been seen live in this
  // feature (a real ExchangeItem record's own Operation value); SendAs/
  // SendOnBehalf are real, documented Exchange audit operations but not
  // yet seen in a real investigation processed here.
  mailSendOperations: ['Send', 'SendAs', 'SendOnBehalf'],
  // Windowed-cluster thresholds (N+ events within a rolling W-minute
  // window) -- a starting point, not a researched number, same caveat
  // concentrated-downloads.js's own config entry already carries.
  largeDeleteWindowMinutes: 30,
  largeDeleteMinCount: 10,
  largeMailMoveWindowMinutes: 30,
  largeMailMoveMinCount: 10,
};

// Chain-links consecutive events into clusters whenever the gap to the
// PREVIOUS event in the chain is within windowMs -- same algorithm
// concentrated-downloads.js's own detectConcentratedDownloads() uses,
// kept as its own small copy here (rather than exported/shared) since
// that file's own version is scoped to DOWNLOAD_OPERATIONS specifically
// and isn't set up to take an arbitrary operation set.
function clusterByGap(events, windowMs) {
  const sorted = events.filter((e) => e.creation_date_utc).sort((a, b) => a.creation_date_utc.localeCompare(b.creation_date_utc));
  const clusters = [];
  let current = [];
  for (const e of sorted) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const gapMs = new Date(e.creation_date_utc).getTime() - new Date(prev.creation_date_utc).getTime();
      if (gapMs > windowMs) {
        clusters.push(current);
        current = [];
      }
    }
    current.push(e);
  }
  if (current.length > 0) clusters.push(current);
  return clusters;
}

function timesOf(events) {
  const times = events.map((e) => e.creation_date_utc).filter(Boolean).sort();
  return { earliestEventUtc: times[0] || null, latestEventUtc: times[times.length - 1] || null };
}

// A flat count of every matching event -- for Sign-in and Mailbox Rule,
// where ANY occurrence is worth seeing (a single new inbox rule matters;
// there's no sensible "too few to report" floor the way there is for a
// delete/move burst).
function simpleCountItem(events, { key, label, operations }) {
  const matched = events.filter((e) => operations.has(e.operation));
  return { key, label, count: matched.length, eventIds: matched.map((e) => e.id), ...timesOf(matched) };
}

// Count = events belonging to a cluster that met the threshold, not
// every matching event account-wide -- consistent with how
// Concentrated Download Activity itself is already reported elsewhere
// on this page (a handful of scattered deletes over a week isn't the
// same signal as 15 deletes in 20 minutes).
function windowedCountItem(events, { key, label, operations, windowMinutes, minCount }) {
  const matched = events.filter((e) => operations.has(e.operation));
  const clusters = clusterByGap(matched, windowMinutes * 60 * 1000).filter((c) => c.length >= minCount);
  const clusteredEvents = clusters.flat();
  return {
    key,
    label,
    count: clusteredEvents.length,
    clusterCount: clusters.length,
    eventIds: clusteredEvents.map((e) => e.id),
    ...timesOf(clusteredEvents),
  };
}

// Wraps an existing detector's own findings array (Bulk ZIP/Concentrated
// Download/Sharing already return `{summary.eventCount, eventIds,
// earliestEventUtc, latestEventUtc}` per cluster) into one combined Watch
// item -- reusing the finding objects' own already-computed fields
// rather than re-deriving them from scratch.
function fromFindings(findings, { key, label }) {
  const times = findings.reduce(
    (acc, f) => ({
      earliestEventUtc: !acc.earliestEventUtc || (f.earliestEventUtc && f.earliestEventUtc < acc.earliestEventUtc) ? f.earliestEventUtc : acc.earliestEventUtc,
      latestEventUtc: !acc.latestEventUtc || (f.latestEventUtc && f.latestEventUtc > acc.latestEventUtc) ? f.latestEventUtc : acc.latestEventUtc,
    }),
    { earliestEventUtc: null, latestEventUtc: null }
  );
  return {
    key,
    label,
    count: findings.reduce((sum, f) => sum + (f.summary?.eventCount ?? f.eventIds.length), 0),
    clusterCount: findings.length,
    eventIds: findings.flatMap((f) => f.eventIds),
    ...times,
  };
}

// Live "Watch" scorecard (by request, Dec 2026) -- a quick-scan layer
// ABOVE Activity Clusters, always computed fresh from whatever events
// are currently in scope (same "always current, never depends on Run
// Analysis having been clicked" treatment the Summary cards already
// get), reusing the SAME pure detector functions Activity Clusters
// itself runs for Bulk ZIP/Concentrated Download/Sharing so the two
// views can never silently disagree on what counts. Every item is shown
// even at zero -- the point is showing what WAS checked, not just what
// fired. `watchConfig` is the CALLER's merged config (defaults +
// routes/analysis.js's own DB-stored admin overrides) for the three
// editable signals -- falls back to WATCH_CONFIG_DEFAULTS field-by-field
// so a partially-stored override never leaves a signal half-configured.
function buildWatchSummary(events, runAnalysisConfig, watchConfig = {}) {
  const mailboxRuleOperations = new Set(watchConfig.mailboxRuleOperations ?? WATCH_CONFIG_DEFAULTS.mailboxRuleOperations);
  const deleteOperations = new Set(watchConfig.deleteOperations ?? WATCH_CONFIG_DEFAULTS.deleteOperations);
  const mailMoveOperations = new Set(watchConfig.mailMoveOperations ?? WATCH_CONFIG_DEFAULTS.mailMoveOperations);

  const zipFindings = detectBulkZipDownloads(events);
  const downloadFindings = detectConcentratedDownloads(events, runAnalysisConfig);
  const sharingFindings = detectSharingActivity(events);

  return [
    simpleCountItem(events, { key: 'sign_in', label: 'Sign-in Activity', operations: AUTH_OPERATIONS }),
    simpleCountItem(events, { key: 'mailbox_rule', label: 'Mailbox Rule Changes', operations: mailboxRuleOperations }),
    fromFindings(zipFindings, { key: 'bulk_zip', label: 'Bulk ZIP Downloads' }),
    windowedCountItem(events, {
      key: 'large_deletes',
      label: 'Large Delete Activity',
      operations: deleteOperations,
      windowMinutes: watchConfig.largeDeleteWindowMinutes ?? WATCH_CONFIG_DEFAULTS.largeDeleteWindowMinutes,
      minCount: watchConfig.largeDeleteMinCount ?? WATCH_CONFIG_DEFAULTS.largeDeleteMinCount,
    }),
    windowedCountItem(events, {
      key: 'large_mail_moves',
      label: 'Large Mail Move Activity',
      operations: mailMoveOperations,
      windowMinutes: watchConfig.largeMailMoveWindowMinutes ?? WATCH_CONFIG_DEFAULTS.largeMailMoveWindowMinutes,
      minCount: watchConfig.largeMailMoveMinCount ?? WATCH_CONFIG_DEFAULTS.largeMailMoveMinCount,
    }),
    fromFindings(downloadFindings, { key: 'concentrated_download', label: 'Concentrated Download Activity' }),
    fromFindings(sharingFindings, { key: 'external_sharing', label: 'External / Anonymous Sharing' }),
  ];
}

module.exports = { buildWatchSummary, WATCH_CONFIG_DEFAULTS };
