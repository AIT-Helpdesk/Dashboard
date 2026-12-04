const express = require('express');
const db = require('../db');

const router = express.Router();
router.use(express.json());

function eventDetailJson(e) {
  return {
    id: e.id,
    sourceFileId: e.source_file_id,
    sourceRowNumber: e.source_row_number,
    eventRecordId: e.event_record_id,
    creationDateUtc: e.creation_date_utc,
    creationDateLocal: e.creation_date_local,
    userId: e.user_id,
    operation: e.operation,
    workload: e.workload,
    recordType: e.record_type,
    clientIp: e.client_ip,
    userAgent: e.user_agent,
    objectId: e.object_id,
    sourceFileName: e.source_file_name,
    sourceRelativeUrl: e.source_relative_url,
    siteUrl: e.site_url,
    applicationId: e.application_id,
    deviceName: e.device_name,
    deviceId: e.device_id,
    sharingType: e.sharing_type,
    targetUserOrGroupName: e.target_user_or_group_name,
    zipFileName: e.zip_file_name,
    correlationId: e.correlation_id,
    extraFields: JSON.parse(e.extra_fields_json || '{}'),
    // Raw CSV row + raw AuditData JSON -- shown verbatim (never
    // re-interpreted) so a technician can confirm a generated finding
    // against the real underlying record before it goes anywhere near a
    // client (spec section 16's own "View Evidence" requirement). The
    // client-side renderer escapes all of this as plain text, never
    // innerHTML, per spec section 12's untrusted-content handling.
    rawRow: JSON.parse(e.raw_row_json || '{}'),
    auditData: e.audit_data_json ? JSON.parse(e.audit_data_json) : null,
    isParseError: !!e.is_parse_error,
    parseErrorMessage: e.parse_error_message,
  };
}

router.get('/investigations/:id/events/:eventId', (req, res) => {
  const investigationId = Number(req.params.id);
  const eventId = Number(req.params.eventId);
  try {
    const event = db.getEvent(eventId, investigationId);
    if (!event) return res.status(404).json({ error: 'Event not found for this investigation.' });
    res.json({ event: eventDetailJson(event) });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: get event failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/investigations/:id/findings/:findingId/evidence', (req, res) => {
  const investigationId = Number(req.params.id);
  const findingId = Number(req.params.findingId);
  try {
    const finding = db.getFinding(findingId, investigationId);
    if (!finding) return res.status(404).json({ error: 'Finding not found for this investigation.' });
    const eventIds = db.getFindingEventIds(findingId);
    const events = db.getEventsByIds(eventIds, investigationId);
    res.json({
      finding: {
        id: finding.id,
        category: finding.category,
        title: finding.title,
        summary: JSON.parse(finding.summary_json || '{}'),
      },
      events: events.map(eventDetailJson),
    });
  } catch (err) {
    console.error('Microsoft 365 Audit Analysis: get finding evidence failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
