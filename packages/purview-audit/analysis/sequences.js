const { DOWNLOAD_OPERATIONS, SHARING_OPERATIONS } = require('./operations');
const { WATCH_CONFIG_DEFAULTS } = require('./watch');

// Cross-signal sequence detection (by request, Dec 2026 -- "are we
// identifying clusters of different activities that indicate a sequence
// of events like foreign login, create mail rule, large send, delete,
// or move"). NEW and separate from both Activity Clusters (single-
// category findings) and Watch (single-category live counts) -- this is
// the first and only place in purview-audit that correlates DIFFERENT
// categories together, per user, in order. Shares its three
// admin-configurable operation lists with Watch (mailboxRuleOperations/
// deleteOperations/mailMoveOperations) so broadening one never leaves
// the other silently out of step.
//
// Matching is a GREEDY earliest-valid-chain search, not an exhaustive
// search of every possible ordering -- for each step in sequence order,
// it picks the earliest qualifying event at or after the previous
// step's chosen time (or, for a step needing minOccurrences > 1, the
// time of the Nth such event). Simple and deterministic, but it can
// miss a later, tighter chain if picking the earliest option at one
// step causes a later step's window check to fail when a different
// choice would have passed -- acceptable for a first version.
//
// Known real gap, stated plainly rather than implied away: "Sign-in"
// below means ANY successful sign-in. This feature has no IP
// geolocation anywhere (auth-devices.js's own comment says so
// explicitly) -- it cannot tell a foreign/unusual-location sign-in from
// a routine one, so a match is not proof the sign-in itself was
// anomalous, only that these steps happened in this order within the
// stated window.
function sequenceDefinitions(watchConfig) {
  const mailboxRuleOps = new Set(watchConfig.mailboxRuleOperations ?? WATCH_CONFIG_DEFAULTS.mailboxRuleOperations);
  const deleteOps = new Set(watchConfig.deleteOperations ?? WATCH_CONFIG_DEFAULTS.deleteOperations);
  const mailMoveOps = new Set(watchConfig.mailMoveOperations ?? WATCH_CONFIG_DEFAULTS.mailMoveOperations);

  return [
    {
      key: 'mailbox_takeover_chain',
      name: 'Sign-in → Mailbox Rule → Mail Move/Send',
      windowHours: 48,
      steps: [
        { key: 'sign_in', label: 'Sign-in', operations: new Set(['UserLoggedIn']) },
        { key: 'mailbox_rule', label: 'Mailbox Rule Change', operations: mailboxRuleOps },
        { key: 'mail_move', label: 'Mail Move/Send', operations: mailMoveOps },
      ],
    },
    {
      key: 'brute_force_takeover',
      name: '3+ Failed Sign-ins → Successful Sign-in → Mailbox Rule',
      windowHours: 24,
      steps: [
        { key: 'sign_in_failed', label: 'Failed Sign-in', operations: new Set(['UserLoginFailed']), minOccurrences: 3 },
        { key: 'sign_in_success', label: 'Successful Sign-in', operations: new Set(['UserLoggedIn']) },
        { key: 'mailbox_rule', label: 'Mailbox Rule Change', operations: mailboxRuleOps },
      ],
    },
    {
      key: 'download_then_delete',
      name: 'Download → Delete Activity',
      windowHours: 24,
      steps: [
        { key: 'download', label: 'Download', operations: DOWNLOAD_OPERATIONS },
        { key: 'delete', label: 'Delete Activity', operations: deleteOps },
      ],
    },
    {
      key: 'share_then_pull',
      name: 'External/Anonymous Sharing → Download',
      windowHours: 24,
      steps: [
        { key: 'external_sharing', label: 'External/Anonymous Sharing', operations: SHARING_OPERATIONS },
        { key: 'download', label: 'Download', operations: DOWNLOAD_OPERATIONS },
      ],
    },
  ];
}

function matchSequenceForUser(sequence, userEvents) {
  let cursorTime = null;
  const chosenSteps = [];
  for (const step of sequence.steps) {
    const candidates = userEvents.filter(
      (e) => step.operations.has(e.operation) && e.creation_date_utc && (cursorTime === null || e.creation_date_utc >= cursorTime)
    );
    const need = step.minOccurrences || 1;
    if (candidates.length < need) return null;
    const anchor = candidates[need - 1];
    chosenSteps.push({ key: step.key, label: step.label, time: anchor.creation_date_utc, eventId: anchor.id, operation: anchor.operation });
    cursorTime = anchor.creation_date_utc;
  }
  const firstTime = chosenSteps[0].time;
  const lastTime = chosenSteps[chosenSteps.length - 1].time;
  const spanHours = (new Date(lastTime).getTime() - new Date(firstTime).getTime()) / 3600000;
  if (spanHours > sequence.windowHours) return null;
  return { steps: chosenSteps, firstEventUtc: firstTime, lastEventUtc: lastTime, spanHours };
}

function detectSequences(events, watchConfig) {
  const byUser = new Map();
  for (const e of events) {
    if (!e.user_id || !e.creation_date_utc) continue;
    if (!byUser.has(e.user_id)) byUser.set(e.user_id, []);
    byUser.get(e.user_id).push(e);
  }
  for (const list of byUser.values()) list.sort((a, b) => a.creation_date_utc.localeCompare(b.creation_date_utc));

  const sequences = sequenceDefinitions(watchConfig);
  const matches = [];
  for (const [userId, userEvents] of byUser) {
    for (const sequence of sequences) {
      const match = matchSequenceForUser(sequence, userEvents);
      if (match) {
        matches.push({
          sequenceKey: sequence.key,
          sequenceName: sequence.name,
          userId,
          steps: match.steps,
          firstEventUtc: match.firstEventUtc,
          lastEventUtc: match.lastEventUtc,
          spanHours: match.spanHours,
          eventIds: match.steps.map((s) => s.eventId),
        });
      }
    }
  }
  matches.sort((a, b) => (a.firstEventUtc < b.firstEventUtc ? 1 : -1));
  return matches;
}

module.exports = { detectSequences, sequenceDefinitions };
