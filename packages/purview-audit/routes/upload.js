const express = require('express');
const multer = require('multer');
const db = require('../db');
const { parseAuditCsv } = require('../ingest/csv-parser');
const { normalizeEvents } = require('../ingest/normalize');
const { resolveClientFolderPath, sanitisePathPart } = require('../client-folder-bucket');
const sp = require('../sharepoint-client');

// Same multer convention repeated verbatim across every other upload
// page on this dashboard -- memoryStorage, never diskStorage. Raised to
// 100MB/file (above the shared 15MB default) because Purview audit CSV
// exports run much larger than the other upload pages' files.
// upload.array() (not .single()) -- new call shape for this dashboard,
// since this is the first page where "one or more files for the same
// upload" is a real requirement (spec section 2).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

const router = express.Router();
router.use(express.json());

// Prefixed with the investigation id + an upload timestamp, by choice --
// guarantees no SharePoint filename collision without an extra
// list-then-dedupe Graph call (unlike supplier-reconcile's own
// dedupeFilename(), which lists the destination folder first because its
// own files are more likely to share a literal name across uploads).
// Purview's own export filenames are already GUID-like in practice, but
// a technician could still rename one before uploading, so this doesn't
// rely on that.
function uniqueSharePointFilename(investigationId, originalFilename) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${investigationId}_${stamp}_${sanitisePathPart(originalFilename)}`;
}

router.post('/investigations/:id/upload', upload.array('files', 10), async (req, res) => {
  const investigationId = Number(req.params.id);
  const investigation = db.getInvestigation(investigationId);
  if (!investigation) return res.status(404).json({ error: 'Investigation not found.' });
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'At least one CSV file is required.' });
  if (!sp.sharepointConfigured()) {
    return res.status(400).json({ error: 'SharePoint isn\'t configured on this server (missing AZURE_INVOICE_INTAKE_SP_* env vars) -- the original file can\'t be archived.' });
  }

  const folderPath = resolveClientFolderPath(investigation.client_name);
  const results = [];
  const errors = [];

  for (const file of req.files) {
    try {
      // Parsed from the in-memory multer buffer, never written to local
      // disk -- same "parse once, never persisted as a local file"
      // reasoning @dashboard/vicyber-reports already documents.
      const { events, warnings, rowCount } = parseAuditCsv(file.buffer, file.originalname);
      const existingRecordIds = db.listEventRecordIds(investigationId);
      const { events: normalized, duplicateCount } = normalizeEvents(events, investigation.timezone, existingRecordIds);
      if (duplicateCount > 0) {
        warnings.push(`${duplicateCount} event(s) in this file were already recorded for this investigation (same Purview RecordId) -- skipped, not inserted again.`);
      }

      // Archived to SharePoint BEFORE the database row is created -- a
      // source_files row is never created without a real archive
      // location (db.js's own insertSourceFile() requires it), so a
      // SharePoint failure here fails the whole file's upload rather
      // than silently recording a row with nowhere the original
      // actually lives.
      const driveId = await sp.resolveDriveId();
      await sp.ensureFolderPath(driveId, folderPath);
      const uploadedFilename = uniqueSharePointFilename(investigationId, file.originalname);
      const uploadResult = await sp.uploadFile(driveId, folderPath, uploadedFilename, file.buffer, file.mimetype || 'text/csv');

      const sourceFileId = db.insertSourceFile({
        investigationId,
        filename: file.originalname,
        sharePointWebUrl: uploadResult.webUrl,
        rowCount,
        parseWarnings: warnings,
        uploadedByEmail: req.session.user.email,
        uploadedByName: req.session.user.name,
      });
      db.insertEvents(investigationId, sourceFileId, normalized);
      db.logActivity({
        investigationId,
        userEmail: req.session.user.email,
        userName: req.session.user.name,
        action: 'file_uploaded',
        detail: { filename: file.originalname, rowCount, eventsInserted: normalized.length, duplicateCount },
      });

      results.push({
        sourceFileId,
        filename: file.originalname,
        rowCount,
        eventsInserted: normalized.length,
        duplicateCount,
        warnings,
        sharePointWebUrl: uploadResult.webUrl,
      });
    } catch (err) {
      console.error(`Microsoft 365 Audit Analysis: upload failed for "${file.originalname}":`, err.response?.data || err.message);
      errors.push({ filename: file.originalname, error: err.response?.data?.error?.message || err.message });
    }
  }

  if (results.length === 0) {
    return res.status(500).json({ error: 'None of the uploaded files could be processed.', fileErrors: errors });
  }
  res.json({ results, fileErrors: errors });
});

module.exports = router;
