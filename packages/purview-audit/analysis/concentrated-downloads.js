const { DOWNLOAD_OPERATIONS } = require('./operations');

// Chain-links consecutive download events into one cluster whenever the
// gap to the PREVIOUS event in the chain is within windowMinutes -- a
// long sustained burst (confirmed live: one real sample file is 1,222
// of 1,225 rows all ZIP-associated downloads) correctly becomes ONE
// cluster rather than many overlapping ones, while two genuinely
// separate bursts stay separate. Described neutrally -- counts/files/
// duration only, never "suspicious"/"deliberate" (spec section 5).
function detectConcentratedDownloads(events, config) {
  const downloads = events
    .filter((e) => DOWNLOAD_OPERATIONS.has(e.operation) && e.creation_date_utc)
    .sort((a, b) => a.creation_date_utc.localeCompare(b.creation_date_utc));
  const windowMs = config.concentratedDownloadWindowMinutes * 60 * 1000;

  const clusters = [];
  let current = [];
  for (const e of downloads) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const gapMs = new Date(e.creation_date_utc).getTime() - new Date(prev.creation_date_utc).getTime();
      if (gapMs > windowMs) {
        clusters.push(current);
        current = [];
      }
    }
    current.push(e);
  }
  if (current.length > 0) clusters.push(current);

  return clusters.filter((c) => c.length >= config.concentratedDownloadMinCount).map(buildClusterFinding);
}

function buildClusterFinding(clusterEvents) {
  const distinctFiles = new Set(clusterEvents.map((e) => e.object_id).filter(Boolean));
  const distinctSites = new Set(clusterEvents.map((e) => e.site_url).filter(Boolean));
  const distinctIps = new Set(clusterEvents.map((e) => e.client_ip).filter(Boolean));
  const earliest = clusterEvents[0].creation_date_utc;
  const latest = clusterEvents[clusterEvents.length - 1].creation_date_utc;
  const durationMinutes = Math.max(0, Math.round((new Date(latest).getTime() - new Date(earliest).getTime()) / 60000));
  return {
    category: 'concentrated_download',
    title: `Concentrated download activity -- ${clusterEvents.length} downloads over ${durationMinutes} minute(s)`,
    summary: {
      eventCount: clusterEvents.length,
      distinctFiles: distinctFiles.size,
      distinctSites: distinctSites.size,
      distinctIps: distinctIps.size,
      durationMinutes,
    },
    earliestEventUtc: earliest,
    latestEventUtc: latest,
    eventIds: clusterEvents.map((e) => e.id),
  };
}

module.exports = { detectConcentratedDownloads };
