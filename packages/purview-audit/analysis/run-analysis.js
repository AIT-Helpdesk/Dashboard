const db = require('../db');
const DEFAULT_CONFIG = require('./config');
const { detectConcentratedDownloads } = require('./concentrated-downloads');
const { detectBulkZipDownloads } = require('./bulk-zip');
const { detectDocumentCategories } = require('./categorize');
const { detectRepeatedAccess } = require('./repeated-access');
const { detectSharingActivity } = require('./sharing-links');
const { summarizeAuthDevices } = require('./auth-devices');
const { summarizeExchangeActivity } = require('./exchange');
const { summarizeTeamsActivity } = require('./teams');

// Runs every deterministic detector over one investigation's full event
// set and replaces its findings in one transaction (db.replaceAnalysis).
// Raw events/source files are never touched -- regenerating never loses
// original evidence (spec section 10).
function runDeterministicAnalysis(investigationId, { runByEmail, runByName, configOverrides } = {}) {
  const config = { ...DEFAULT_CONFIG, ...(configOverrides || {}) };
  const events = db.getEventsForInvestigation(investigationId);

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

  return db.replaceAnalysis(investigationId, { runByEmail, runByName, detectionConfig: config, findings });
}

module.exports = { runDeterministicAnalysis };
