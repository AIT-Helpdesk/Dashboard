// Maps one raw Purview CSV row (+ its own parsed AuditData JSON) into
// this feature's canonical event shape (spec section 3's field list).
// Reconciled against two REAL sample exports (Dec 2026) before writing
// this, not against the spec's field names alone -- several of them
// don't match the real AuditData schema exactly:
//
// - "DeviceName" in the spec -> the real field is `DeviceDisplayName`.
// - "DeviceId" in the spec -> the real field lives NESTED at
//   `AppAccessContext.DeviceId`, not at AuditData's own top level, and
//   is an empty string (not absent) when not established -- treated the
//   same as missing.
// - "SharingType" in the spec -> the real field is `SharingLinkScope`
//   ("Uninitialized"/"Anyone" seen live); a separate `Permission` field
//   ("None"/"Edit" seen live) also exists but isn't in the spec's named
//   list -- kept in extraFields rather than invented a dedicated column
//   for something not asked for.
// - "TargetUserOrGroupName" -- not present on any operation in either
//   real sample (it's a real, documented Microsoft field, just not
//   exercised by these two files' own operation types) -- still checked
//   for, never dropped from the mapping, just usually null.
//
// Also confirmed live: RecordId (top-level) always equals AuditData.Id,
// and top-level CreationDate always equals AuditData.CreationTime + "Z"
// -- so this reads the simpler top-level columns for both rather than
// requiring AuditData to have parsed successfully just to get a
// timestamp or an id.
const { recordTypeLabel } = require('./record-type-labels');

// AuditData's own top-level keys this file pulls into named fields below
// -- excluded from extraFields so nothing is duplicated between a named
// column and the catch-all. Everything else in AuditData (including the
// whole AppAccessContext object) lands in extraFields verbatim, never
// silently dropped.
const MAPPED_AUDIT_DATA_KEYS = new Set([
  'Id',
  'CreationTime',
  'UserId',
  'Operation',
  'RecordType',
  'Workload',
  'ClientIP',
  'UserAgent',
  'ObjectId',
  'SourceFileName',
  'SourceRelativeUrl',
  'SiteUrl',
  'ApplicationId',
  'DeviceDisplayName',
  'DeviceId',
  'SharingLinkScope',
  'TargetUserOrGroupName',
  'ZipFileName',
  'CorrelationId',
]);

// A real export's CreationDate carries a trailing space and a 7-digit
// sub-second fraction (e.g. `"2026-12-03T20:02:40.0000000Z "`) --
// confirmed live that the UNTRIMMED value throws `RangeError: Invalid
// time value` from `new Date()`, which would silently fail EVERY
// event's own timestamp if this trim were missed. Returns null (never
// a guessed/synthesized date) for anything that still doesn't parse
// after trimming.
function parseCreationDateUtc(rawValue) {
  if (rawValue == null) return null;
  const trimmed = String(rawValue).trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Empty string is how a real export represents "not established" for
// several AuditData fields (confirmed live for DeviceId) -- treated the
// same as a missing/null value everywhere in this file, never kept as a
// real value a technician might mistake for "confirmed blank."
function nullIfBlank(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function extractEventFields(rawRow, sourceRowNumber) {
  const recordTypeCodeRaw = rawRow.RecordType;
  const recordTypeCode = recordTypeCodeRaw != null && recordTypeCodeRaw !== '' ? Number(recordTypeCodeRaw) : null;
  const recordTypeIsValidNumber = recordTypeCode != null && !Number.isNaN(recordTypeCode);
  const label = recordTypeIsValidNumber ? recordTypeLabel(recordTypeCode) : null;

  let auditData = null;
  let parseErrorMessage = null;
  const rawAuditData = rawRow.AuditData;
  if (rawAuditData != null && rawAuditData !== '') {
    try {
      auditData = JSON.parse(rawAuditData);
    } catch (err) {
      parseErrorMessage = `AuditData did not parse as JSON: ${err.message}`;
    }
  } else {
    parseErrorMessage = 'AuditData column was empty.';
  }

  const creationDateUtc = parseCreationDateUtc(rawRow.CreationDate);

  const extraFields = {};
  if (auditData && typeof auditData === 'object') {
    for (const [key, value] of Object.entries(auditData)) {
      if (!MAPPED_AUDIT_DATA_KEYS.has(key)) extraFields[key] = value;
    }
  }
  if (rawRow.AssociatedAdminUnits != null) extraFields.AssociatedAdminUnits = rawRow.AssociatedAdminUnits;
  if (rawRow.AssociatedAdminUnitsNames != null) extraFields.AssociatedAdminUnitsNames = rawRow.AssociatedAdminUnitsNames;
  // The raw numeric code is always kept, even when a label is also
  // resolved -- the label is Microsoft's own documented name for it,
  // not an invented interpretation, but the raw fact (the code itself)
  // stays available regardless.
  if (recordTypeIsValidNumber) extraFields.recordTypeCode = recordTypeCode;

  const deviceId = nullIfBlank(auditData?.AppAccessContext?.DeviceId || auditData?.DeviceId);

  return {
    sourceRowNumber,
    eventRecordId: nullIfBlank(rawRow.RecordId),
    creationDateUtc,
    // Filled in afterward by normalize.js, once the investigation's own
    // reporting timezone is known -- this function itself has no
    // timezone context and never guesses one.
    creationDateLocal: null,
    userId: nullIfBlank(rawRow.UserId) || nullIfBlank(auditData?.UserId),
    operation: nullIfBlank(rawRow.Operation) || nullIfBlank(auditData?.Operation),
    workload: nullIfBlank(auditData?.Workload),
    // The resolved Microsoft label when the numeric code is in
    // record-type-labels.js's own verified table; otherwise the raw
    // numeric code itself (never an invented label for an unlisted
    // code) -- recordTypeCode is still separately available in
    // extraFields either way.
    recordType: label || (recordTypeIsValidNumber ? String(recordTypeCode) : null),
    clientIp: nullIfBlank(auditData?.ClientIP),
    userAgent: nullIfBlank(auditData?.UserAgent),
    objectId: nullIfBlank(auditData?.ObjectId),
    sourceFileName: nullIfBlank(auditData?.SourceFileName),
    sourceRelativeUrl: nullIfBlank(auditData?.SourceRelativeUrl),
    siteUrl: nullIfBlank(auditData?.SiteUrl),
    applicationId: nullIfBlank(auditData?.ApplicationId),
    deviceName: nullIfBlank(auditData?.DeviceDisplayName),
    deviceId,
    sharingType: nullIfBlank(auditData?.SharingLinkScope),
    targetUserOrGroupName: nullIfBlank(auditData?.TargetUserOrGroupName),
    zipFileName: nullIfBlank(auditData?.ZipFileName),
    correlationId: nullIfBlank(auditData?.CorrelationId),
    extraFields,
    auditData,
    rawRow,
    isParseError: parseErrorMessage != null,
    parseErrorMessage,
  };
}

module.exports = { extractEventFields };
