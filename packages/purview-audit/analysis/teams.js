const { TEAMS_OPERATIONS } = require('./operations');

// One finding for all Teams-workload activity -- spec section 4.2 only
// asks to analyse Teams-associated FILE access/previews/downloads/
// sharing (which already flow through OneDrive/SharePoint's own
// operations and detectors above), not to re-detect those same file
// events a second time here. This summarizer only reports Teams'
// own session-level activity (e.g. TeamsSessionStarted), and
// deliberately does NOT equate a Teams session with a confirmed file
// download (spec section 4.2: "do not equate previews with confirmed
// retained downloads" -- the same discipline applied to Teams' own
// session activity, which proves a session happened, not what was
// done with any file inside it).
function summarizeTeamsActivity(events) {
  const teamsEvents = events.filter((e) => TEAMS_OPERATIONS.has(e.operation) || e.workload === 'MicrosoftTeams');
  if (teamsEvents.length === 0) return [];

  const times = teamsEvents.map((e) => e.creation_date_utc).filter(Boolean).sort();
  return [
    {
      category: 'teams_activity',
      title: `Microsoft Teams activity -- ${teamsEvents.length} event(s)`,
      summary: { eventCount: teamsEvents.length, operations: [...new Set(teamsEvents.map((e) => e.operation))] },
      earliestEventUtc: times[0] || null,
      latestEventUtc: times[times.length - 1] || null,
      eventIds: teamsEvents.map((e) => e.id),
    },
  ];
}

module.exports = { summarizeTeamsActivity };
