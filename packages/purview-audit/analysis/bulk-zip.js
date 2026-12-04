// Groups by ZipFileName -- confirmed live, a real export carries the
// SAME zip filename on EVERY FileDownloaded row for every file that was
// part of that one zip download (one sample file: 1,222 of 1,225 rows
// shared a handful of distinct zip names), so grouping by that value
// directly reconstructs "which files were in this zip" as ONE finding
// per real zip operation -- never one finding per member file (spec
// section 5: "do not treat every associated file as a separate ZIP
// operation"). Never infers or states deliberateness -- a ZIP download
// is a recorded technical event, not evidence of intent.
function detectBulkZipDownloads(events) {
  const byZip = new Map();
  for (const e of events) {
    if (!e.zip_file_name) continue;
    if (!byZip.has(e.zip_file_name)) byZip.set(e.zip_file_name, []);
    byZip.get(e.zip_file_name).push(e);
  }

  const findings = [];
  for (const [zipFileName, memberEvents] of byZip) {
    const distinctFiles = new Set(memberEvents.map((e) => e.object_id).filter(Boolean));
    const distinctSourceLocations = new Set(memberEvents.map((e) => e.source_relative_url).filter(Boolean));
    const times = memberEvents.map((e) => e.creation_date_utc).filter(Boolean).sort();
    findings.push({
      category: 'bulk_zip',
      title: `Bulk ZIP download -- "${zipFileName}" (${distinctFiles.size} file(s))`,
      summary: {
        zipFileName,
        eventCount: memberEvents.length,
        distinctFiles: distinctFiles.size,
        distinctSourceLocations: distinctSourceLocations.size,
      },
      earliestEventUtc: times[0] || null,
      latestEventUtc: times[times.length - 1] || null,
      eventIds: memberEvents.map((e) => e.id),
    });
  }
  return findings;
}

module.exports = { detectBulkZipDownloads };
