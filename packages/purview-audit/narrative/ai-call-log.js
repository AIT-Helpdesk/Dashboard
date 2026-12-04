const db = require('../db');

// Reviving the JSONL-audit-of-every-AI-call discipline the now-deleted
// packages/report used (git commit 0631c52), as a table here instead of
// a file -- this package already has a real db, and genuinely needs
// this to be browsable per-investigation (spec section 16's own
// evidence-traceability requirement). Logs every call regardless of
// outcome, including a failed/malformed response -- the audit trail
// covers what was ASKED, not just what succeeded.
function logAiCall({ investigationId, reportKind, userEmail, userName, model, findings, result }) {
  db.logAiCall({
    investigationId,
    reportKind,
    userEmail,
    userName,
    model,
    findingsSent: findings.map((f) => ({ category: f.category, title: f.title })),
    narrativeReturnedRaw: result.rawText || null,
    narrativeReturnedJson: result.ok ? result.json : null,
    parseOk: !!result.ok,
    errorMessage: result.ok ? null : result.error,
  });
}

module.exports = { logAiCall };
