// Parses one uploaded Purview audit CSV buffer into row objects. Uses
// `xlsx` (SheetJS), not a CSV-specific library -- the house convention
// confirmed across @dashboard/supplier-reconcile's own parse-*.js files,
// which correctly handles a quoted field with an embedded comma the way
// a hand-rolled split(',') would not (a real Purview AuditData cell is
// exactly that: one big quoted field full of commas).
const XLSX = require('xlsx');
const { extractEventFields } = require('./field-extractor');

// Parses the buffer into row objects, then maps each one through
// field-extractor.js. Per-row failures (AuditData that didn't parse as
// JSON) are flagged on that one event (isParseError/parseErrorMessage),
// never dropped and never allowed to fail the whole file -- a technician
// still needs to see and inspect a row that didn't parse cleanly.
function parseAuditCsv(buffer, filename) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const warnings = [];
  if (rawRows.length === 0) {
    warnings.push(`"${filename}" contained no data rows.`);
  }

  const events = rawRows.map((rawRow, index) => {
    // sheet_to_json's own row index is 0-based and excludes the header
    // row -- +2 gives the real spreadsheet row number (1-based, header
    // is row 1), which is what a technician opening the original file
    // in Excel would actually see.
    const sourceRowNumber = index + 2;
    const event = extractEventFields(rawRow, sourceRowNumber);
    if (event.isParseError) {
      warnings.push(`Row ${sourceRowNumber}: ${event.parseErrorMessage}`);
    }
    if (!event.creationDateUtc) {
      warnings.push(`Row ${sourceRowNumber}: CreationDate did not parse ("${rawRow.CreationDate}") -- this event has no usable timestamp.`);
    }
    return event;
  });

  return { events, warnings, rowCount: rawRows.length };
}

module.exports = { parseAuditCsv };
