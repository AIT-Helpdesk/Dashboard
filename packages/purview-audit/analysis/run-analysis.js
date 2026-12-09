const db = require('../db');
const DEFAULT_CONFIG = require('./config');
const { applyEventFilters } = require('./event-filters');
const { detectConcentratedDownloads } = require('./concentrated-downloads');
const { detectBulkZipDownloads } = require('./bulk-zip');
const { detectDocumentCategories } = require('./categorize');
const { detectRepeatedAccess } = require('./repeated-access');
const { detectSharingActivity } = require('./sharing-links');
const { summarizeAuthDevices } = require('./auth-devices');
const { summarizeExchangeActivity } = require('./exchange');
const { summarizeTeamsActivity } = require('./teams');

// Runs every deterministic detector over one investigation's event set
// (optionally narrowed by `filters` -- the Analysis tab's own Search
// section, Date Range/UserId/Operation, Dec 2026) and replaces its
// findings in one transaction (db.replaceAnalysis). Raw events/source
// files are never touched -- regenerating never loses original evidence
// (spec section 10).
function runDeterministicAnalysis(investigationId, { runByEmail, runByName, configOverrides, filters } = {}) {
  const config = { ...DEFAULT_CONFIG, ...(configOverrides || {}) };
  const events = applyEventFilters(db.getEventsForInvestigation(investigationId), filters);

  const findings = [
    ...detectConcentratedDownloads(events, config),
    ...detectBulkZipDownloads(events),
    ...detectDocumentCategories(events),
    ...detectRepeatedAccess(events, config),
    ...detectSharingActivity(events),
    ...summarizeAuthDevices(events),
    ...summarizeExchangeActivity(events),
    ...summarizeTeamsActivity(events),
  ];

  const runId = db.replaceAnalysis(investigationId, { runByEmail, runByName, detectionConfig: config, findings, filters });
  return { runId, matchedEventCount: events.length };
}

module.exports = { runDeterministicAnalysis };
