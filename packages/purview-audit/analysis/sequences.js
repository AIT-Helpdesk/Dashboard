const { DOWNLOAD_OPERATIONS, SHARING_OPERATIONS } = require('./operations');
const { WATCH_CONFIG_DEFAULTS } = require('./watch');

// Cross-signal sequence detection (by request, Dec 2026 -- "are we
// identifying clusters of different activities that indicate a sequence
// of events like foreign login, create mail rule, large send, delete,
// or move... any combination of suspicious events would need to be
// caught"). NEW and separate from both Activity Clusters (single-
// category findings) and Watch (single-category live counts) -- this is
// the first and only place in purview-audit that correlates DIFFERENT
// categories together, per user, in order. Shares its admin-configurable
// operation lists with Watch (mailboxRuleOperations/deleteOperations/
// mailMoveOperations/mailSendOperations) so broadening one never leaves
// the other silently out of step.
//
// The account-takeover family below is built as a STAGE combination, not
// a hand-written list of fixed triples (by request, "maybe we need an
// initial step, then possible subsequent steps to identify any 3 part
// combination") -- Stage 1 (how the session started) x Stage 2 (what
// changed about the account) x Stage 3 (the data action that followed)
// is generated as a full cartesian product, so e.g. adding a second
// Stage 2 option later (a forwarding-address change, say) automatically
// produces a new combination against every Stage 1/3 option too, rather
// than needing a new sequence object hand-written for every case.
//
// Matching is a GREEDY earliest-valid-chain search, not an exhaustive
// search of every possible ordering -- for each step in sequence order,
// it picks the earliest qualifying event at or after the previous
// step's chosen time (or, for a step needing minOccurrences > 1, the
// time of the Nth such event). Simple and deterministic, but it can
// miss a later chain satisfying a different, non-earliest choice at an
// earlier step -- acceptable for a first version.
//
// No time-window cap on a match (removed by request, Dec 2026 -- "I
// think we don't need the 48 hour restriction. Just analyse what's in
// the data") -- a match only requires the steps to occur in order,
// however far apart, bounded only by whatever date range the
// investigation's own data actually covers. The observed span between
// first and last step is still computed and shown (spanHours below) so
// a technician can judge plausibility themselves, it's just no longer
// used to reject a match.
//
// Known real gap, stated plainly rather than implied away: "Sign-in"
// below means ANY successful sign-in. This feature has no IP
// geolocation anywhere (auth-devices.js's own comment says so
// explicitly) -- it cannot tell a foreign/unusual-location sign-in from
// a routine one, so a match is not proof the sign-in itself was
// anomalous, only that these steps happened in this order.
function sequenceDefinitions(watchConfig) {
  const mailboxRuleOps = new Set(watchConfig.mailboxRuleOperations ?? WATCH_CONFIG_DEFAULTS.mailboxRuleOperations);
  const deleteOps = new Set(watchConfig.deleteOperations ?? WATCH_CONFIG_DEFAULTS.deleteOperations);
  const mailMoveOps = new Set(watchConfig.mailMoveOperations ?? WATCH_CONFIG_DEFAULTS.mailMoveOperations);
  const mailSendOps = new Set(watchConfig.mailSendOperations ?? WATCH_CONFIG_DEFAULTS.mailSendOperations);

  // Stage 1 -- how the session started.
  const initialAccessOptions = [
    { key: 'sign_in', label: 'Sign-in', steps: [{ key: 'sign_in', label: 'Sign-in', operations: new Set(['UserLoggedIn']) }] },
    {
      key: 'brute_force_sign_in',
      label: '3+ Failed Sign-ins → Successful Sign-in',
      steps: [
        { key: 'sign_in_failed', label: 'Failed Sign-in', operations: new Set(['UserLoginFailed']), minOccurrences: 3 },
        { key: 'sign_in_success', label: 'Successful Sign-in', operations: new Set(['UserLoggedIn']) },
      ],
    },
  ];

  // Stage 2 -- what the attacker changed about the account/mailbox
  // itself. One option today; written as a list so a second kind of
  // manipulation (e.g. a forwarding-address change) slots in later
  // without touching the combination logic below.
  const accountManipulationOptions = [
    { key: 'mailbox_rule', label: 'Mailbox Rule Change', steps: [{ key: 'mailbox_rule', label: 'Mailbox Rule Change', operations: mailboxRuleOps }] },
  ];

  // Stage 3 -- the data action that follows. Each option is independent
  // -- if a user's events satisfy more than one (moved mail AND deleted
  // items, say), each shows up as its own separate match, not merged
  // into one vaguer finding.
  const dataActionOptions = [
    { key: 'mail_move', label: 'Mail Move', steps: [{ key: 'mail_move', label: 'Mail Move', operations: mailMoveOps }] },
    { key: 'mail_send', label: 'Mail Send', steps: [{ key: 'mail_send', label: 'Mail Send', operations: mailSendOps }] },
    { key: 'delete', label: 'Delete Activity', steps: [{ key: 'delete', label: 'Delete Activity', operations: deleteOps }] },
    { key: 'download', label: 'Download', steps: [{ key: 'download', label: 'Download', operations: DOWNLOAD_OPERATIONS }] },
  ];

  const accountTakeoverChains = [];
  for (const initial of initialAccessOptions) {
    for (const manipulation of accountManipulationOptions) {
      for (const action of dataActionOptions) {
        accountTakeoverChains.push({
          key: `${initial.key}__${manipulation.key}__${action.key}`,
          name: `${initial.label} → ${manipulation.label} → ${action.label}`,
          steps: [...initial.steps, ...manipulation.steps, ...action.steps],
        });
      }
    }
  }

  // Two more 2-step patterns, deliberately OUTSIDE the combination above
  // -- neither starts with a sign-in or a mailbox rule change, so they
  // don't belong to the same Stage 1/2/3 family.
  const otherSequences = [
    {
      key: 'download_then_delete',
      name: 'Download → Delete Activity',
      steps: [
        { key: 'download', label: 'Download', operations: DOWNLOAD_OPERATIONS },
        { key: 'delete', label: 'Delete Activity', operations: deleteOps },
      ],
    },
    {
      key: 'share_then_pull',
      name: 'External/Anonymous Sharing → Download',
      steps: [
        { key: 'external_sharing', label: 'External/Anonymous Sharing', operations: SHARING_OPERATIONS },
        { key: 'download', label: 'Download', operations: DOWNLOAD_OPERATIONS },
      ],
    },
  ];

  return [...accountTakeoverChains, ...otherSequences];
}

// Plain, JSON-serializable version of sequenceDefinitions() for display
// (by request, Dec 2026, "I still don't understand how this covers any
// of those cases" -- the actual chain rules weren't visible anywhere in
// the UI before this) -- drops the operations Sets (already editable,
// by name, on the Watch Configuration modal) and keeps just what a
// technician needs to see what's being checked: each sequence's name and
// its ordered step labels.
function describeSequences(watchConfig) {
  return sequenceDefinitions(watchConfig).map((sequence) => ({
    key: sequence.key,
    name: sequence.name,
    steps: sequence.steps.map((step) => ({ key: step.key, label: step.label, minOccurrences: step.minOccurrences || 1 })),
  }));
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

module.exports = { detectSequences, sequenceDefinitions, describeSequences };
