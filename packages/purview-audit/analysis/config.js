// Default detection thresholds -- overridable per analysis run (kept in
// analysis_runs.detection_config_json, so "configurable" per spec
// section 5 is also auditable: a technician can see exactly what
// thresholds produced a given set of findings).
module.exports = {
  // Concentrated download activity -- a cluster is "N or more downloads
  // within a rolling window of W minutes." 10 downloads in 30 minutes is
  // a starting point, not a researched number -- revisit once this has
  // run against more real investigations than the two sample files this
  // was built against (file 2's own 1,225 FileDownloaded rows would
  // produce clusters almost continuously at this threshold, which is
  // the correct behavior for that file -- it IS a sustained bulk
  // download, not a single burst).
  concentratedDownloadWindowMinutes: 30,
  concentratedDownloadMinCount: 10,
  // Repeated access -- "repeated" means 3 or more events against the
  // same (account, object) pair.
  repeatedAccessMinCount: 3,
  // Watch section's own thresholds (Large Deletes/Large Mail Moves,
  // Mailbox Rule operation list) deliberately do NOT live here -- they're
  // admin-editable via db.js's watch_config table, with their defaults
  // in analysis/watch.js's own WATCH_CONFIG_DEFAULTS, not duplicated in
  // this shared file.
};
