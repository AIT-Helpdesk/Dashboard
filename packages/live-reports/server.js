const express = require('express');
const { matchesWildcard, mapWithConcurrency, getClient, resolveSingleCompany, fetchByFieldIn, getPicklistLabels, listAll, parseWildcard } = require('@dashboard/autotask-client');
const dattoRmm = require('@dashboard/datto-rmm/lib.js');
// Datto RMM (Live) section -- reuses @dashboard/report-widgets' own
// buildDattoLiveDevicesComponent() in-process (same "reuse the sibling's
// own function, don't duplicate it" convention Check Client already
// established) rather than re-deriving the same check-in-freshness/
// device-type breakdown here a second time. That function used to live in
// @dashboard/meeting-prep/server.js -- moved to its own small package once
// Meeting Prep/Make Report/Service Actions were removed (superseded by
// this page) and this was the one piece of that package still needed.
const { buildDattoLiveDevicesComponent } = require('@dashboard/report-widgets');
// "Other Systems" section, by request ("summary data from other systems...
// SaaS Alerts, SaaS Protection, EDR, AutoElevate, Huntress") -- every one of
// these is a cross-vendor NAME match (this page has no Autotask company to
// resolve from, only a Datto RMM site name -- confirmed against the real
// device data, every match below is keyed off `siteName`, the real matched
// Datto site, not the user's own search term), reusing each vendor's own
// already-confirmed-live module rather than re-deriving any of them a
// second way. See each buildXSummary() below for what's actually available
// from each one.
const { get: saasAlertsGet } = require('@dashboard/saasalerts-client');
const { getSaasAlertsCustomers } = require('@dashboard/client-summary/installed-services.js');
const saasProtection = require('@dashboard/saas-protection/server.js');
const dattoEdr = require('@dashboard/client-summary/datto-edr.js');
const autoElevate = require('@dashboard/client-summary/autoelevate.js');
const huntress = require('@dashboard/client-summary/huntress.js');
const inky = require('@dashboard/client-summary/inky.js');
// Branded PDF export, by request ("add a button to create a pdf in
// Ambient iT colours and logo with all the info we have... add some AI
// recommendations and commentary") -- drawn directly with pdfkit (see
// pdf-template.js's own header), NOT a Puppeteer/Chrome HTML-to-PDF
// render as this first shipped -- confirmed live on production that
// launching a real browser from the AmbientDashboard Windows SERVICE
// (Local System, Session 0) fails every time, a well-documented and
// largely unfixable-from-code limitation of that execution context.
// pdfkit draws the PDF in-process, no second process launched at all.
const { buildReportPdf, CYBERSECURITY_EXPLANATIONS, SCORE_EXPLANATIONS } = require('./pdf-template.js');
const { hasAnthropicCredentials, buildCommentary } = require('./ai-commentary.js');
const { getCybersecurityServicesTable, getProactiveMaintenanceJobsTable } = require('./sharepoint-client.js');
const emailDomainProtection = require('./email-domain-protection.js');
const mailDomainProtection = require('./mail-domain-protection.js');
// The central shell database's own UDF-to-system reference table, by
// request -- read ONCE here (static, rarely-changing metadata: which real
// UDF a given system uses), rather than hardcoding "Name:SaaS Backups" as
// a literal string a second time in this file. See that module's own
// comment for the full list/reasoning.
const { getUdfSystemMatchBySystem } = require('@dashboard/shell/udf-system-matches-db.js');

// Generate Summary (AI narrative) gated to a named allow-list, by
// request -- same comma-separated-names-in-an-env-var convention
// packages/shell/registry.js's own adminFullAccessNames()/isAdminFullAccess()
// already use for "only Amber can edit shared nav structure" elsewhere on
// this dashboard, just kept local to this file since it's only this one
// page's own button being gated, not a dashboard-wide permission. Checked
// server-side on the real /commentary route below (not just used to hide
// the button in client.js) -- hiding a button is never real access
// control on its own.
function allowedReportAiNames() {
  return (process.env.ALLOW_REPORT_AI_GENERATION || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
function canGenerateReportAi(req) {
  const name = req.session?.user?.name?.trim().toLowerCase();
  return !!name && allowedReportAiNames().includes(name);
}

// Live Reports -- "Present to Client" -- by request: a live-pulled
// equivalent of Datto RMM's own canned "Executive Summary Report" (the
// scheduled-email PDF ZIP a TAM currently has to download by hand -- see
// Claude outputs/fetch_datto_report.py's own header for that flow). This
// reads straight off Datto's live device list on every search instead,
// via @dashboard/datto-rmm/lib.js's own getAllDevices()/getOpenAlerts() --
// the same functions Datto RMM's own account-wide overview page and Check
// Client's per-client Datto RMM section already use, not a new
// integration. First version, by request ("we will add more parts to
// this page as we go if I like what you create") -- Patch Management,
// Software Management, Antivirus, and Open Alerts only.
//
// Two figures from the real PDF -- Asset Management % and Monitoring %
// (the gauge's own top two figures in Datto's canned report) -- are
// Datto's own composite scores from its canned report engine; no v2 REST
// endpoint returns either one directly as a ready-made number. CONFIRMED
// this session, replacing an earlier narrower approximation: Datto's own
// real 4-factor Asset Management formula (Warranty Status/Disk Capacity/
// Memory Capacity/OS Support, straight-averaged -- see Datto's own glossary
// text in pdf-template.js's SCORE_EXPLANATIONS) CAN be rebuilt live --
// warrantyDate is a free field already on the bulk device list (no extra
// call), and disk-free%/memory come from the per-device
// /v2/audit/device/{deviceUid} endpoint (confirmed no bulk/list variant
// exists -- one extra API call PER DEVICE, bounded concurrency + a
// long-lived per-device cache below, so this cost is paid once per device
// per cache window, not on every page view). Monitoring's real formula is
// resolution-ratio per alert-priority tier (Score = (Raised-Unresolved)/
// Raised*100, averaged across Critical/High/Moderate/Low/Information),
// confirmed live via the site-scoped /v2/site/{siteUid}/alerts/open|
// resolved endpoints (see datto-rmm/lib.js's own getSiteAlertsBreakdown()).
// See assetManagementScore()/monitoringScore() below for the exact
// implementation of each. The gauge/Scorecard's own Overall Health Score blends these two
// in alongside the existing "Device Health Score Formula" (by request,
// "use them in the Health calculation... bring it up to what Datto RMM
// has"): each of Workstations/Servers gets its own Group Health Score
// (Patch*0.4 + Antivirus*0.4 + Software*0.2, each a weighted-average point
// value per device status, see PATCH_POINTS/ANTIVIRUS_POINTS/
// SOFTWARE_POINTS and groupSummary() below), combined Server*0.6 +
// Workstation*0.4 when both groups have devices (or just whichever one
// does) into one Device Health component, then Overall = Device Health*0.6
// + Asset Management*0.2 + Monitoring*0.2 (see computeOverallHealth()).
//
// Open Alerts by Priority is Critical/High only, same scope every other
// Datto RMM page on this dashboard already has (see lib.js's own
// getOpenAlerts() comment on why Moderate/Low/Information are excluded
// account-wide) -- not the real report's full 5-tier breakdown.

const router = express.Router();

// Own independent 20-minute cache, same convention Check Client's own
// Datto RMM section already uses for the exact same two underlying calls
// (getAllDevices()/getOpenAlerts() are both real multi-request pulls, the
// alerts one in particular ~14-20s cold) -- deliberately NOT shared with
// Check Client's cache instance, since each page's own cache is scoped to
// its own module, same as every other page-level cache on this dashboard.
const DATTO_CACHE_TTL_MS = 20 * 60 * 1000;
let devicesCache = null; // { data, expiresAt }
let devicesInFlight = null;
async function getCachedDevices(force) {
  if (!force && devicesCache && Date.now() < devicesCache.expiresAt) return devicesCache.data;
  if (!devicesInFlight) {
    devicesInFlight = dattoRmm
      .getAllDevices()
      .then((data) => {
        devicesCache = { data, expiresAt: Date.now() + DATTO_CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        devicesInFlight = null;
      });
  }
  return devicesInFlight;
}

// Per-device audit cache (disk free%/memory for Asset Management), keyed by
// deviceUid -- deliberately a SEPARATE, much longer-lived cache from
// devicesCache above: that one call is one full device-list fetch regardless
// of how many clients get viewed; this one is one API call PER DEVICE (no
// bulk variant exists -- see getDeviceAudit() in datto-rmm/lib.js), so a
// client with 60 devices costs 60 real calls on a cold cache. A 6-hour TTL
// (vs the other caches' 20 minutes) because disk-free%/memory genuinely
// don't change meaningfully within a day, and because re-warming all of
// them on every 20-minute window for every client viewed would add up fast.
// A single device's audit failing is caught and cached as null (one device
// dropping out of these 2 checks, not the whole report failing) -- same
// "degrade quietly" convention as this file's other per-item fetches.
const DEVICE_AUDIT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const deviceAuditCache = new Map(); // deviceUid -> { data, expiresAt }
async function getCachedDeviceAudit(deviceUid, force) {
  const cached = deviceAuditCache.get(deviceUid);
  if (!force && cached && Date.now() < cached.expiresAt) return cached.data;
  const data = await dattoRmm.getDeviceAudit(deviceUid).catch((err) => {
    console.error(`Live Reports: device audit failed (${deviceUid}):`, err.message);
    return null;
  });
  deviceAuditCache.set(deviceUid, { data, expiresAt: Date.now() + DEVICE_AUDIT_CACHE_TTL_MS });
  return data;
}

// Site-scoped alert Raised/Unresolved-by-priority breakdown (for Monitoring),
// keyed by siteUid -- its own cache, same 20-minute TTL as devicesCache
// above (cheap: bounded to one site's own alert volume, not the whole
// account). This is now also the SOLE source for Open Alerts
// (alertsByPriority/alertsTotalCount below), by request ("can it be
// restricted by leaving out informational alerts?" -- answer was no,
// Datto's API has no server-side priority filter, but this site-scoped
// endpoint sidesteps the whole problem: it was already being fetched for
// Monitoring, is genuinely scoped to just this client, and can't hit the
// account-wide safety cap the old getOpenAlerts()-based approach could).
const SITE_ALERTS_BREAKDOWN_CACHE_TTL_MS = DATTO_CACHE_TTL_MS;
const siteAlertsBreakdownCache = new Map(); // siteUid -> { data, expiresAt }
async function getCachedSiteAlertsBreakdown(siteUid, force) {
  const cached = siteAlertsBreakdownCache.get(siteUid);
  if (!force && cached && Date.now() < cached.expiresAt) return cached.data;
  const data = await dattoRmm.getSiteAlertsBreakdown(siteUid).catch((err) => {
    console.error(`Live Reports: site alerts breakdown failed (${siteUid}):`, err.message);
    return null;
  });
  siteAlertsBreakdownCache.set(siteUid, { data, expiresAt: Date.now() + SITE_ALERTS_BREAKDOWN_CACHE_TTL_MS });
  return data;
}

// "Workstation" = Desktop + Laptop, "Server" = Server -- matches the real
// PDF report's own "(Workstation, N%)"/"(Server, N%)" split (confirmed
// live this session against lib.js's deviceType values). Everything else
// (Printer, Network Device variants, Datto Continuity, Unknown) isn't a
// patch/software/AV-managed endpoint in Datto's own report either, so it's
// counted in totalDevices but left out of both breakdown groups.
const WORKSTATION_TYPES = new Set(['Desktop', 'Laptop']);
const SERVER_TYPES = new Set(['Server']);

// Raw Datto enum -> display label, confirmed live this session (see
// datto-rmm/lib.js's own mapDeviceSummary() comment) -- kept as plain
// label strings here (not colours; that's client.js's job) so this stays
// reusable if a second consumer of groupSummary() ever needs it.
function patchLabel(v) {
  const map = { FullyPatched: 'Fully Patched', RebootRequired: 'Reboot Required', NoPolicy: 'No Policy', ApprovedPending: 'Approved Pending', InstallError: 'Install Error', NoData: 'No Data' };
  return map[v] || 'No Data'; // null/undefined (device never audited) reads the same as Datto's own explicit "NoData"
}
function antivirusLabel(v) {
  const map = { RunningAndUpToDate: 'Running and Up to Date', RunningAndNotUpToDate: 'Not up to date', NotRunning: 'Not Running', NotDetected: 'Not Detected' };
  return map[v] || 'Not Detected'; // null/undefined (no AV product reporting at all) is the same real-world state as Datto's own "NotDetected"
}
function softwareLabel(v) {
  return v || 'Unmanaged';
}

function bucketCounts(devices, pick) {
  const counts = {};
  for (const d of devices) {
    const label = pick(d);
    counts[label] = (counts[label] || 0) + 1;
  }
  return counts;
}

// Point values per status, by request ("Device Health Score Formula") --
// a status's average point value across the group IS that category's
// score (not "% in the single best bucket", the old binary approach).
// Datto's own "Approved Pending / Assigned in SLA" vs "...past SLA" split
// isn't exposed anywhere in the v2 REST API (patchStatusRaw is a single
// flat ApprovedPending enum, no SLA-due-date field) -- treated as "in
// SLA" (90) throughout, the more common real-world case and the one that
// doesn't silently understate a client's score for data we don't have.
// Same reasoning for Software's "Assigned / Pending in SLA" tier: this
// account's softwareStatus only ever returns Unmanaged/Not Compliant/
// Compliant (confirmed live), so that tier never actually occurs here.
const PATCH_POINTS = {
  'Fully Patched': 100,
  'Reboot Required': 90,
  'Approved Pending': 90,
  'Install Error': 25,
  'No Policy': 0,
  'No Data': 0,
};
const ANTIVIRUS_POINTS = {
  'Running and Up to Date': 100,
  'Not up to date': 40,
  'Not Running': 0,
  'Not Detected': 0,
};
const SOFTWARE_POINTS = {
  Compliant: 100,
  'Not Compliant': 25,
  Unmanaged: 0,
};

function avgPoints(legend, points, total) {
  const sum = Object.entries(legend).reduce((s, [label, count]) => s + (points[label] ?? 0) * count, 0);
  return total ? sum / total : 0;
}

// One group's (Workstations' or Servers') own patch/software/antivirus
// breakdown + its own Group Health Score, by request:
//   Group Health Score = Patch*0.40 + Antivirus*0.40 + Software*0.20
// where each component is the group's own average point value (above),
// not a binary "% fully healthy" -- a group half Reboot Required/half
// Fully Patched now scores ~95 on Patch, not 50.
//
// `weights` lets a caller drop a component out of the HEALTH SCORE
// calc entirely without hiding its donut -- by request: Servers aren't
// patched/software-managed through Datto at all right now, so every
// server reads No Policy/Unmanaged (0 pts) on those two no matter how
// healthy it actually is, which was dragging Servers' score down for a
// reason that has nothing to do with real server health. Patch/
// Software legends and their own per-category % still render on the
// page either way (still useful info) -- only the weight going into
// healthScore changes.
function groupSummary(devices, weights = { patch: 0.4, antivirus: 0.4, software: 0.2 }) {
  const total = devices.length;
  if (total === 0) return null;
  const patch = bucketCounts(devices, (d) => patchLabel(d.patchStatusRaw));
  const antivirus = bucketCounts(devices, (d) => antivirusLabel(d.antivirusStatus));
  const software = bucketCounts(devices, (d) => softwareLabel(d.softwareStatus));
  const patchScore = avgPoints(patch, PATCH_POINTS, total);
  const antivirusScore = avgPoints(antivirus, ANTIVIRUS_POINTS, total);
  const softwareScore = avgPoints(software, SOFTWARE_POINTS, total);
  const healthScore = patchScore * weights.patch + antivirusScore * weights.antivirus + softwareScore * weights.software;
  return {
    total,
    patch: { legend: patch, score: Math.round(patchScore) },
    antivirus: { legend: antivirus, score: Math.round(antivirusScore) },
    software: { legend: software, score: Math.round(softwareScore) },
    healthScore,
  };
}

// Asset Management, Datto's own real 4-factor formula, by request ("I
// found the Asset Management and Monitoring info in Datto's Executive
// Summary Report... can you see if you can do something getting this info
// from Datto RMM") -- CONFIRMED live this session, replacing the earlier
// OS-support-only approximation. Datto's own canned report shows 4
// equally-weighted Passed/Failed checks, straight-averaged for the section
// score (confirmed off real screenshots of that report):
//   1. Device must have at least 15% free space on its System Drive
//   2. Device must have at least 7.8 GB of memory installed
//   3. Windows OS must still be supported by Microsoft
//   4. Device must be within warranty
// Each check scores independently as (% of devices with data on that check
// that PASS it) -- a device/client with no data at all for one check (e.g.
// warrantyDate never populated in Datto RMM for this client) drops that
// check out of the average entirely rather than counting it as a 0%, same
// "missing data isn't evidence of failure" reasoning isOsSupported() below
// already used before this rewrite.
//
// Disk-free%/memory need one /v2/audit/device/{deviceUid} call PER DEVICE
// (confirmed no bulk/list variant exists) -- fetched with bounded
// concurrency and a long-lived per-device cache (getCachedDeviceAudit()
// above) so this cost lands once per device per 6-hour window, not on
// every report view. Warranty uses the free `warrantyDate` field already on
// the bulk device list (no extra call).
//
// Datto's own real "unsupported OS" definition, confirmed off its own
// canned report: Windows 8.1 and under, or Windows Server 2012/2012 R2 and
// under. An earlier version of this list wrongly flagged Windows 10 as EOL
// (ahead of its real end-of-support date) and was corrected to match
// Datto's own definition -- but Windows 10 genuinely DID reach Microsoft's
// real end of mainstream security support on 2025-10-14, and is now (as of
// this update, Dec 2026) over a year past it, so it's added back here by
// request ("they can't be updated so that's bad") -- this is now ahead of
// Datto's own canned report, not behind it, on this one OS. Devices
// enrolled in Microsoft's separate paid Extended Security Updates program
// aren't distinguishable from this OS string alone, so this deliberately
// treats every Windows 10 device the same -- a device actually covered by
// ESU is a rare exception worth a human noting, not the default assumption.
const OS_EOL_PATTERNS = [
  /windows\s*xp/i,
  /windows\s*vista/i,
  /windows\s*7\b/i,
  /windows\s*8(\.1)?\b/i,
  /windows\s*10\b/i,
  /windows\s*server\s*2003/i,
  /windows\s*server\s*2008/i,
  /windows\s*server\s*2012\b/i, // matches both plain 2012 and "2012 R2"
];
function isOsSupported(osString) {
  if (!osString) return true; // no OS data at all is a gap in what we can see, not evidence the device is unsupported -- doesn't penalize the score
  return !OS_EOL_PATTERNS.some((re) => re.test(osString));
}

const DISK_FREE_PERCENT_THRESHOLD = 15;
const MEMORY_GB_THRESHOLD = 7.8;

function passRateOf(items, predicate) {
  if (items.length === 0) return null; // no data at all for this check -- drop it from the average, don't score it 0%
  return Math.round((items.filter(predicate).length / items.length) * 100);
}

// Returns the FULL per-check breakdown now, not just the rolled-up number --
// by request ("I thought you were going to give me some widgets and device
// info"), same reasoning this page already follows for every other section
// (the Scorecard shows a rolled-up % too, but Workstations/Servers below it
// show the real per-category breakdown, not just their own score). `audits`
// is the already-fetched (and cached) /v2/audit/device/{deviceUid} result
// per device -- fetched once by the route below (mapWithConcurrency +
// getCachedDeviceAudit()), passed in here rather than re-fetched, so this
// function itself is synchronous. Each check that genuinely has no data at
// all (`total: 0`) still appears in `checks` (so the on-screen/PDF table can
// show "no data" for it) but its `score` is null and it's excluded from the
// section average, same "missing data isn't evidence of failure" reasoning
// as before this rewrite.
function computeAssetManagementDetail(devices, audits) {
  if (devices.length === 0) return null;

  const withDisk = audits.filter((a) => a?.systemDiskFreePercent != null);
  const withMemory = audits.filter((a) => a?.memoryGB != null);
  const withWarranty = devices.filter((d) => d.warrantyDate);

  const checks = [
    { key: 'os', label: 'OS still supported by Microsoft', total: devices.length, passed: devices.filter((d) => isOsSupported(d.os)).length },
    { key: 'disk', label: `At least ${DISK_FREE_PERCENT_THRESHOLD}% free space on System Drive`, total: withDisk.length, passed: withDisk.filter((a) => a.systemDiskFreePercent >= DISK_FREE_PERCENT_THRESHOLD).length },
    { key: 'memory', label: `At least ${MEMORY_GB_THRESHOLD} GB of memory installed`, total: withMemory.length, passed: withMemory.filter((a) => a.memoryGB >= MEMORY_GB_THRESHOLD).length },
    { key: 'warranty', label: 'Device is within warranty', total: withWarranty.length, passed: withWarranty.filter((d) => new Date(d.warrantyDate).getTime() > Date.now()).length },
  ].map((c) => ({ ...c, score: c.total > 0 ? Math.round((c.passed / c.total) * 100) : null }));

  const scored = checks.filter((c) => c.score !== null);
  const score = scored.length > 0 ? Math.round(scored.reduce((sum, c) => sum + c.score, 0) / scored.length) : null;
  return { score, checks };
}

// Replacement Recommendation / Operating System donuts, in the Device
// Health section, by request ("Get the info from Datto RMM"). Live Datto
// RMM data -- NOT the periodically-ingested hardware-lifecycle report
// Meeting Prep's own equivalent widget pair reads (packages/meeting-prep/
// parsers/hardware-lifecycle.js, dated snapshots under meeting-prep/data/
// <client>/, weeks old by the time anyone looks at them). This page has no
// ingestion pipeline, so both are approximated from fields already live on
// the bulk device list, the same two fields Asset Management's own checks
// above already use: `d.os` (via isOsSupported()) for Operating System, and
// `d.warrantyDate` for Replacement Recommendation, bucketed by how much
// runway is left on it. Operating System is simplified to 2 categories
// (Supported/Unsupported) rather than Meeting Prep's 3, by request -- the
// richer "unsupported unless extended support arranged" middle tier isn't
// something isOsSupported() (or Datto's own live OS string) distinguishes.
const MS_PER_MONTH = (365.25 / 12) * 24 * 60 * 60 * 1000;

// Datto's own operatingSystem string carries a trailing dotted build/version
// number -- confirmed live against a real account's own devices (e.g.
// "Microsoft Windows 11 Business 10.0.26200", "Microsoft Windows 10 Pro
// 10.0.19045"), NOT the "(Build NNNNN)" parenthetical form first assumed --
// stripped here, by request ("Leave off build numbers"), for the per-name
// breakdown below. Both forms are stripped (the parenthetical one kept as a
// defensive fallback in case some device/OS type reports that way instead).
// isOsSupported() itself is unaffected (matched against the ORIGINAL string
// either way -- the EOL patterns it checks never look at build info in the
// first place).
function stripOsBuildNumber(os) {
  return (os || '')
    .replace(/\s*\(Build[^)]*\)/gi, '')
    .replace(/\s+\d+(\.\d+){2,}\s*$/, '')
    .trim();
}

function computeHardwareLifecycle(devices) {
  const osSupported = devices.filter((d) => isOsSupported(d.os)).length;
  const osUnsupported = devices.length - osSupported;

  // Distinct OS names (build numbers stripped), each tagged supported/
  // unsupported -- by request ("List what they are instead of Supported
  // and Unsupported but colour them red and green to match... Keep the
  // widget as just supported and unsupported though"). Fed into the
  // donut's own `legend` as real OS names instead of the 2 generic
  // "Supported"/"Unsupported" rows, with every supported name's colour set
  // to the same green and every unsupported name's to the same red -- so
  // the donut's RING still reads as a plain 2-colour supported/unsupported
  // split (same arcs, just drawn as several same-coloured segments instead
  // of one each), while the legend beside it now names the real versions.
  const osCounts = new Map(); // strippedName -> count
  const osSupportByName = new Map(); // strippedName -> boolean
  for (const d of devices) {
    if (!d.os || d.os === '—') continue;
    const name = stripOsBuildNumber(d.os);
    if (!name) continue;
    osCounts.set(name, (osCounts.get(name) || 0) + 1);
    osSupportByName.set(name, isOsSupported(d.os));
  }
  const osByName = [...osCounts.entries()]
    .map(([name, count]) => ({ name, count, supported: osSupportByName.get(name) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  let within12 = 0;
  let from12to24 = 0;
  let suitable24Plus = 0;
  let unknown = 0;
  for (const d of devices) {
    if (!d.warrantyDate) {
      unknown++;
      continue;
    }
    const monthsRemaining = (new Date(d.warrantyDate).getTime() - Date.now()) / MS_PER_MONTH;
    if (monthsRemaining <= 12) within12++;
    else if (monthsRemaining <= 24) from12to24++;
    else suitable24Plus++;
  }

  return {
    osSupport: { supported: osSupported, unsupported: osUnsupported, byName: osByName },
    replacementRecommendation: { within12, from12to24, suitable24Plus, unknown },
  };
}

// Monitoring, Datto's own real resolution-ratio-per-priority-tier formula,
// confirmed off its own canned report's "Total Alerts by Priority" table --
// replaces the earlier weighted-open-alert-count-penalty approximation.
// Per tier: Score = (Raised - Unresolved) / Raised * 100 (100% when nothing
// was ever raised at that tier -- nothing to resolve reads as perfect,
// matching every real example row on Datto's own report). Section score is
// the straight average across all 5 tiers, same as Datto's own report.
// Returns the full per-tier breakdown (Raised/Resolved/Unresolved/Score),
// same "give the real widget, not just the rolled-up %" reasoning as
// computeAssetManagementDetail() above. `breakdown` comes from
// getCachedSiteAlertsBreakdown() -- see datto-rmm/lib.js's own
// getSiteAlertsBreakdown() for exactly what it fetches.
const MONITORING_PRIORITIES = ['Critical', 'High', 'Moderate', 'Low', 'Information'];
function computeMonitoringDetail(breakdown) {
  if (!breakdown) return null;
  const byPriority = MONITORING_PRIORITIES.map((priority) => {
    const { raised = 0, unresolved = 0 } = breakdown[priority] || {};
    const resolved = raised - unresolved;
    const score = raised > 0 ? Math.round((resolved / raised) * 100) : 100;
    return { priority, raised, resolved, unresolved, score };
  });
  const score = Math.round(byPriority.reduce((sum, p) => sum + p.score, 0) / byPriority.length);
  return { score, byPriority };
}

// Workstation/Server split + Overall Health Score for an already
// site-filtered device list -- split out from the route below so Live
// Health Scores can reuse the exact same formula per TC Elite client
// (same "reuse the sibling's own function, don't duplicate it"
// convention this page itself followed for Meeting Prep's
// buildDattoLiveDevicesComponent()) instead of re-deriving it a second
// way. `assetManagement`/`monitoring` are OPTIONAL and OPT-IN, by design --
// Live Health Scores' own bulk per-TC-Elite-client pass calls this with
// just `devices` (unchanged from before this session), so it keeps
// getting the exact same 2-component formula it always has. Only a caller
// that's already computed these two live scores itself (Live Reports --
// both now need real async API calls of their own, see
// assetManagementScore()/monitoringScore() above, so they're resolved by
// the caller BEFORE calling this, not inside it) passes them in, and this
// function stays fully synchronous either way.
function computeOverallHealth(devices, { assetManagement = null, monitoring = null } = {}) {
  const workstations = devices.filter((d) => WORKSTATION_TYPES.has(d.deviceType));
  const servers = devices.filter((d) => SERVER_TYPES.has(d.deviceType));
  const workstation = groupSummary(workstations);
  // Antivirus-only for Servers' own Health Score (weight 1.0) -- Patch/
  // Software Management aren't done through Datto for servers at all
  // right now, by request. Workstations keep the full Patch 0.40/
  // Antivirus 0.40/Software 0.20 formula unchanged.
  const server = groupSummary(servers, { patch: 0, antivirus: 1, software: 0 });

  // Server Score broadened, by request -- Antivirus alone (the only thing
  // groupSummary() above could score it on, Patch/Software not being
  // Datto-managed for servers) was judged too narrow a signal on its own,
  // so Asset Management/Monitoring are blended in here too, ALONGSIDE
  // Antivirus (not replacing it), each only when actually available (same
  // re-normalizing weight filter as the top-level blend below, not a
  // silent 0 for a missing component).
  if (server) {
    const serverComponents = [{ score: server.healthScore, weight: 0.6 }];
    if (assetManagement !== null) serverComponents.push({ score: assetManagement, weight: 0.2 });
    if (monitoring !== null) serverComponents.push({ score: monitoring, weight: 0.2 });
    const serverWeight = serverComponents.reduce((sum, c) => sum + c.weight, 0);
    server.healthScore = serverComponents.reduce((sum, c) => sum + c.score * c.weight, 0) / serverWeight;
  }

  // Server weighted 60/Workstation 40 when both exist (servers carry more
  // business risk per device, so they're NOT just averaged in equally with
  // however many workstations a client happens to have); falls back to
  // whichever single group actually has devices. This blended figure is
  // itself just ONE component of the Overall Health Score below when
  // Asset Management/Monitoring are also in play.
  let deviceHealthScore = null;
  if (server && workstation) deviceHealthScore = server.healthScore * 0.6 + workstation.healthScore * 0.4;
  else if (server) deviceHealthScore = server.healthScore;
  else if (workstation) deviceHealthScore = workstation.healthScore;

  // Device Health 60 / Asset Management 20 / Monitoring 20, by request --
  // the existing patch/antivirus/software blend still carries the most
  // weight (it's the most data-rich of the three), with these two newer,
  // live-computed scores each contributing a meaningful but smaller share.
  // Any component with no data (e.g. a client with no devices of EITHER
  // matched type, so deviceHealthScore is null, or no assetManagement/
  // monitoring passed in at all -- the Live Health Scores caller) drops
  // out of the blend and the remaining weights re-normalize, rather than
  // silently treating a missing score as a 0.
  const components = [
    { score: deviceHealthScore, weight: 0.6 },
    { score: assetManagement, weight: 0.2 },
    { score: monitoring, weight: 0.2 },
  ].filter((c) => c.score !== null);
  const totalWeight = components.reduce((sum, c) => sum + c.weight, 0);
  const overallScore = totalWeight > 0 ? Math.round(components.reduce((sum, c) => sum + c.score * c.weight, 0) / totalWeight) : null;

  return { workstation, server, overallScore, assetManagement, monitoring };
}

// Same loose normalize-then-either-contains-the-other matching every other
// cross-vendor name lookup on this dashboard already uses (see
// @dashboard/saas-protection's own findDomainMatch() for the full
// reasoning) -- kept as an independent copy here rather than imported,
// same "small literal copy, don't reach into another module's private
// helper" convention those other vendor files already each follow for
// each other.
function normalizeVendorName(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function vendorNameMatches(candidate, siteName) {
  const n = normalizeVendorName(candidate);
  const normSite = normalizeVendorName(siteName);
  return Boolean(n && normSite && (n === normSite || n.includes(normSite) || normSite.includes(n)));
}

// --- SaaS Alerts (last 30 days) ---------------------------------------
// By request, a literal 30-day window (not the calendar-month-back window
// Client Summary's own buildSecurityAlertsSummary() uses for its "1-month"
// label). No hasSaasAlertsCredentials() exists anywhere on this dashboard
// today (every existing caller just attempts the call) -- checked directly
// here instead so a missing SAASALERTS_API_KEY reads as "not-configured",
// not a thrown error.
function hasSaasAlertsCredentials() {
  return Boolean((process.env.SAASALERTS_API_KEY || '').trim());
}
const SAAS_ALERTS_WINDOW_DAYS = 30;
const SAAS_ALERTS_SIZE_CAP = 10000; // same undocumented ~10k-row /reports/events ceiling every other SaaS Alerts page's own SIZE_CAP already guards against

// CONFIRMED live this session: /reports/events/count and /reports/events
// BOTH respect a `customerId` param server-side (narrowing the real total,
// not silently ignored the way `customer_id`/`customer`/`customerIds` all
// were when tried) -- despite every OTHER SaaS Alerts page on this
// dashboard (Security Alerts, Client Summary) fetching the whole account
// and filtering client-side, there genuinely is a per-customer query
// available. Once this page has resolved which SaaS Alerts customer
// matches (by name, same as every other vendor below -- Live Reports has
// no stored id mapping, only a Datto RMM site name), every call here is
// scoped directly to that one customerId -- small, fast, and exact, not
// an account-wide fetch-then-filter-by-name the way the first version of
// this function worked (confirmed slow AND confirmed to occasionally miss
// a real match entirely when a client's two systems spell its name just
// differently enough that normalize-and-contains doesn't line up).
async function buildSaasAlertsSummary(siteName, force) {
  if (!hasSaasAlertsCredentials()) return { status: 'not-configured' };
  const customers = await getSaasAlertsCustomers(force);
  const match = customers.find((c) => vendorNameMatches(c.name, siteName));
  if (!match) return { status: 'ok', monitored: false };

  const endISO = new Date().toISOString();
  const startISO = new Date(Date.now() - SAAS_ALERTS_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const customerId = match.id;

  // Critical/Medium/Low tiles, by request -- each its own cheap count-only
  // call (no row download), scoped to this one customerId.
  const [criticalCount, mediumCount, lowCount] = await Promise.all(
    ['critical', 'medium', 'low'].map(async (alertStatus) => {
      const { total } = await saasAlertsGet('/reports/events/count', { start: startISO, end: endISO, alertStatus, customerId });
      return total;
    })
  );

  // Top Events is still Critical+Medium only -- Low is ~99.8% of all
  // events account-wide (confirmed live elsewhere, see
  // saasalerts-alerts/server.js's own comment), so a "top events" list
  // drawn from it would just be routine-sign-in-shaped noise, not
  // genuine alerts worth naming. Each row-fetch below is now scoped to
  // this one customerId too (not account-wide), so it's small regardless
  // of how large that severity's real account-wide total is.
  // Each row tagged with the severity it was fetched under (`_severity`,
  // stripped back off below) -- by request, so the Top Events list can
  // show which of its entries are Critical and colour just those red,
  // rather than the two severities being indistinguishable once merged
  // by event name.
  const eventLists = await Promise.all(
    [
      ['critical', criticalCount],
      ['medium', mediumCount],
    ].map(async ([alertStatus, total]) => {
      if (total === 0) return [];
      const size = Math.min(total, SAAS_ALERTS_SIZE_CAP);
      const rows = await saasAlertsGet('/reports/events', { start: startISO, end: endISO, alertStatus, customerId, size, timeSort: 'desc' });
      return rows.map((e) => ({ ...e, _severity: alertStatus }));
    })
  );

  // CONFIRMED live this session (real data, Back 2 Basics): the FIRST cut
  // of this merged critical+medium occurrences of the same event name into
  // one combined `count`, coloured red whenever ANY occurrence was
  // critical -- so a name with 2 critical + 3 medium occurrences showed as
  // a single red "(5)", even though only 2 of those 5 were actually
  // critical. Summing every red-coloured number on screen then came out
  // HIGHER than the real Critical tile (9 vs. the real 6) -- a genuine
  // client-facing accuracy bug, not just a display quirk, since the
  // numbers no longer added up to anything real. Fixed by tracking
  // criticalCount/mediumCount SEPARATELY per name, so the number shown for
  // each severity is always that severity's own real count -- summing just
  // the critical figures across every row now always equals the Critical
  // tile above, by construction.
  const byEventName = new Map(); // name -> { criticalCount, mediumCount }
  for (const e of eventLists.flat()) {
    const name = e.jointDesc || e.jointType || 'Event';
    const entry = byEventName.get(name) || { criticalCount: 0, mediumCount: 0 };
    if (e._severity === 'critical') entry.criticalCount += 1;
    else entry.mediumCount += 1;
    byEventName.set(name, entry);
  }
  const topEvents = [...byEventName.entries()]
    .map(([name, v]) => ({ name, criticalCount: v.criticalCount, mediumCount: v.mediumCount }))
    .sort((a, b) => b.criticalCount + b.mediumCount - (a.criticalCount + a.mediumCount))
    .slice(0, 5);

  return { status: 'ok', monitored: true, windowDays: SAAS_ALERTS_WINDOW_DAYS, criticalCount, mediumCount, lowCount, topEvents };
}

// --- SaaS Protection (Datto backup) ------------------------------------
// findDomainMatch()/getApplicationsHistory()/getBillableSeatCount() are all
// already-exported, already-cached functions from @dashboard/saas-protection
// itself (the SAME ones Client Summary's own Installed Services section and
// per-client popup already use) -- no new Datto call added here beyond
// what that page already makes for any other client. getApplicationsHistory()
// specifically is the 30-day-history variant (HISTORY_DAYS there), matching
// Datto's own "Backup Status" chart window -- its own per-app `healthy`
// flag is what's summarized into counts below, the detail list is just
// which app types are NOT currently healthy.
// Per-app-type seat counts, by request ("a seat count or backup count for
// each of Email, OneDrive, SharePoint & Teams") -- Datto's own /seats rows
// carry a seatType (SharedMailbox/User/Site/TeamSite/Team, confirmed
// against real data), not an appType directly, so this maps each seat to
// the application type it's actually backed up under. Same mapping
// saas-protection/client.js's own SEAT_TYPE_TO_APP_TYPE already
// established for its per-client popup, copied here rather than imported
// (that one's a browser ES module, this is a Node CJS file) -- small
// literal, same "copy, don't reach into another module's private helper"
// convention this file already follows elsewhere. OneDrive gets no seat
// type of its own on the real API (confirmed -- that same comment notes
// "No OneDrive-typed seat was observed"): a Datto SaaS Protection seat is
// licensed per M365 USER, and that one licence covers both the user's
// mailbox (Exchange) AND their OneDrive, so OneDrive's own seat count is
// the same "User" count as Exchange's, not a separate, smaller number.
const SEAT_TYPE_TO_APP_TYPES = {
  SharedMailbox: ['Office365Exchange'],
  User: ['Office365Exchange', 'Office365OneDrive'],
  Site: ['Office365SharePoint'],
  TeamSite: ['Office365SharePoint'],
  Team: ['Office365Teams'],
};
const APP_TYPE_LABELS = {
  Office365Exchange: 'Email',
  Office365OneDrive: 'OneDrive',
  Office365SharePoint: 'SharePoint',
  Office365Teams: 'Teams',
};
const APP_TYPE_ORDER = ['Office365Exchange', 'Office365OneDrive', 'Office365SharePoint', 'Office365Teams'];

// Resolved ONCE here, at server start, from the central shell reference
// table -- not hardcoded as a literal string (see the import above).
const SAAS_PROTECTION_UDF_NAME = getUdfSystemMatchBySystem('Datto SaaS Protection')?.udf_name || null;

// The actual per-CLIENT data (this one company's own classification/UDFs)
// is the opposite of the reference table above -- fetched fresh, only
// when actually needed for a specific client, never preloaded for every
// company on this account. By request ("get the client ones all at once
// when needing them for a client only"): a short-lived cache keyed by
// companyId so the 3 real consumers below (Cybersecurity tier in the main
// report route, the SaaS Protection UDF here, and M365 License Counts)
// share the SAME single Autotask fetch for one client's report instead of
// each making their own -- confirmed this was happening (3 real API
// round-trips for the exact same company record on one report load).
// Short TTL (a couple of minutes, not this file's usual 20-min caches) --
// just long enough to cover one report's own couple of closely-spaced
// requests, not long enough to risk showing a stale classification/UDF
// value for any real length of time.
const COMPANY_RESULT_CACHE_TTL_MS = 2 * 60 * 1000;
const companyResultCache = new Map(); // companyId -> { data, expiresAt }
async function getCachedCompanyResult(siteName, companyId) {
  if (!companyId) return resolveSingleCompany(await getClient(), siteName, companyId);
  const cached = companyResultCache.get(companyId);
  if (cached && Date.now() < cached.expiresAt) return cached.data;
  const client = await getClient();
  const data = await resolveSingleCompany(client, siteName, companyId);
  companyResultCache.set(companyId, { data, expiresAt: Date.now() + COMPANY_RESULT_CACHE_TTL_MS });
  return data;
}

// udfValue (the resolved Autotask company's own "Name:SaaS Backups" UDF,
// if it has one -- see buildVendorSummaries() below) is tried FIRST, by
// request ("ensure a UDF match is used before a direct name match") --
// a real equals-only match against Data Matching's own confirmed SaaS
// Protection customer name, ahead of findDomainMatch()'s fuzzy contains-
// either-way guess, which only runs at all when there's no UDF to go on.
async function buildSaasProtectionSummary(siteName, force, udfValue) {
  const match = (udfValue && (await saasProtection.findDomainMatchExact(udfValue))) || (await saasProtection.findDomainMatch(siteName));
  if (!match) return { status: 'ok', installed: false };
  const [billableSeatCount, applications, seats] = await Promise.all([
    saasProtection.getBillableSeatCount(match.customerId, force),
    saasProtection.getApplicationsHistory(match.customerId, force),
    saasProtection.getSeats(match.customerId, force),
  ]);
  const unhealthy = applications.filter((a) => !a.healthy);

  const seatCountByAppType = {};
  for (const s of seats) {
    for (const appType of SEAT_TYPE_TO_APP_TYPES[s.seatType] || []) {
      seatCountByAppType[appType] = (seatCountByAppType[appType] || 0) + 1;
    }
  }
  const appBreakdown = APP_TYPE_ORDER.map((appType) => {
    const app = applications.find((a) => a.appType === appType);
    if (!app) return null; // this app type isn't present for this client at all -- not a real row, not a zero
    return { appType, label: APP_TYPE_LABELS[appType], healthy: app.healthy, status: app.status, seatCount: seatCountByAppType[appType] ?? null };
  }).filter(Boolean);

  return {
    status: 'ok',
    installed: true,
    domain: match.domain,
    backupPercentage: match.backupPercentage,
    billableSeatCount,
    appTypesHealthy: applications.length - unhealthy.length,
    appTypesTotal: applications.length,
    appBreakdown,
  };
}

// --- Datto EDR ----------------------------------------------------------
// findLocationMatches() can legitimately return SEVERAL Locations for one
// client (one per branch/site -- confirmed live elsewhere, e.g. Sleepy's 34
// real rows), so every count below is summed across every matched Location,
// not just the first. agentCount/activeAgentCount/alertCount/lastScannedOn
// are real fields on Datto EDR's own Location object (confirmed live this
// session -- see this file's own diagnostic run), not previously read by
// buildInstalledServices() (which only read locationCount) -- genuinely new
// data, not a re-derivation of something already shown elsewhere.
// alertCount comes back as a STRING on the real API ("0"), not a number.
// alertCount30d, by request ("a count of total alerts in the last 30
// days") -- Datto EDR's own /api/Alerts endpoint has NO working server-side
// filter or pagination (confirmed live this session: every `filter[...]`/
// `locationId`/`offset`/`page` param tried came back byte-identical,
// always the same flat batch, hard-capped at exactly 1000 rows regardless
// of `limit`), so this filters that one fixed batch client-side by each
// matched Location's own `data.rmmUid` (== an alert's own
// `hostInfo.rmmSiteId`) and a 30-day cutoff instead of asking the API to
// scope it. That fixed batch is NOT a true "last 1000 alerts" window in
// the way it'd need to be for this to under-count silently -- confirmed
// live the account's own alert volume is low enough that the oldest row
// already returned (unfiltered) lands right around the 30-day mark on its
// own, i.e. the 1000-row cap isn't actually binding at this tenant's real
// volume, so filtering it is a reliable 30-day count in practice, not
// merely an approximation of one. Cached tenant-wide (getAlerts()'s own
// 20-min TTL), not re-fetched per client -- same reasoning as every other
// cached list this page reads from.
async function buildDattoEdrSummary(siteName, force) {
  if (!dattoEdr.hasDattoEdrCredentials()) return { status: 'not-configured' };
  const matches = await dattoEdr.findLocationMatches(siteName, force);
  if (matches.length === 0) return { status: 'ok', installed: false };
  const agentCount = matches.reduce((sum, l) => sum + (l.agentCount || 0), 0);
  const activeAgentCount = matches.reduce((sum, l) => sum + (l.activeAgentCount || 0), 0);
  const alertCount = matches.reduce((sum, l) => sum + (Number(l.alertCount) || 0), 0);
  const lastScannedOn = matches.map((l) => l.lastScannedOn).filter(Boolean).sort().pop() || null;

  const rmmUids = new Set(matches.map((l) => l.data && l.data.rmmUid).filter(Boolean));
  const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const alerts = await dattoEdr.getAlerts(force);
  const alertCount30d = alerts.filter((a) => rmmUids.has(a.hostInfo && a.hostInfo.rmmSiteId) && new Date(a.createdOn).getTime() >= since).length;

  return { status: 'ok', installed: true, agentCount, activeAgentCount, alertCount, alertCount30d, lastScannedOn };
}

// --- AutoElevate (CyberFOX) ---------------------------------------------
// The OLD version of this comment said AutoElevate's API had "nothing else
// usable" beyond a match + deployed-since date -- that was only ever true
// of /api/v1/companies specifically. Confirmed live THIS session: there are
// separate /api/v1/elevation-requests and /api/v1/elevation-events
// resources with real per-client data (requested app, who requested it,
// approve/deny/pending outcome, timestamps), by request ("Add widgets for
// the AutoElevate section").
//
// Same 30-day window SaaS Alerts' own buildSaasAlertsSummary() already
// uses, for the same reason (a fixed, documented, dashboard-wide convention
// rather than a bespoke one just for this vendor).
const ELEVATION_WINDOW_DAYS = 30;

// Splitting "Approved" into auto-vs-manual, by request -- deliberately NOT
// labelled "approved by a technician": confirmed live against a real
// client (G & H Civil Contractors) that an elevation-event with NO rule
// attached (data.ruleThatApplied null) does not reliably produce a
// corresponding elevation-request either, meaning "no rule matched" does
// NOT cleanly mean "a technician decided it" -- there's a third, apparently
// undocumented auto-allow path (a trusted-publisher heuristic is the likely
// candidate, going by the sample data, but that's not confirmed). "Manual"
// is therefore everything approved that ISN'T a confirmed rule match, by
// request -- an honest "not an explicit rule" label, not a claim about who
// or what actually approved it.
function classifyElevationOutcomes(requests, eventById) {
  const outcomes = { autoApproved: 0, manualApproved: 0, denied: 0, pending: 0 };
  const appCounts = new Map();
  for (const r of requests) {
    if (r.approvalState === 'APPROVED') {
      const event = eventById.get(r.eventId);
      if (event && event.data && event.data.ruleThatApplied) outcomes.autoApproved++;
      else outcomes.manualApproved++;
    } else if (r.approvalState === 'DENIED') {
      outcomes.denied++;
    } else if (r.approvalState === 'PENDING') {
      outcomes.pending++;
    }
    // WITHDRAWN excluded from the outcomes breakdown, by request (the donut
    // is Approved(Auto)/Approved(Manual)/Denied/Pending, 4 slices) -- still
    // counted toward topApps below, a withdrawn request was still a real
    // request for that app.
    if (r.file) {
      const appName = r.file.productName || r.file.fileName;
      if (appName) appCounts.set(appName, (appCounts.get(appName) || 0) + 1);
    }
  }
  const topApps = [...appCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({ name, count }));
  return { outcomes, topApps };
}

async function buildAutoElevateSummary(siteName, force) {
  if (!autoElevate.hasAutoElevateCredentials()) return { status: 'not-configured' };
  const match = await autoElevate.findCompanyMatch(siteName, force);
  if (!match) return { status: 'ok', installed: false };
  const deployedSince = match.createdAt ? new Date(match.createdAt).toISOString() : null;

  const now = Date.now();
  const windowMs = ELEVATION_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  // Previous-period fetch (for a trend-vs-last-period indicator) removed --
  // by request, the Requests Handled tile that figure fed is gone from both
  // surfaces now, so there's nothing left to compute it for.
  const [currentRequests, currentEvents] = await Promise.all([
    autoElevate.getElevationRequests(match.id, now - windowMs, now),
    autoElevate.getElevationEvents(match.id, now - windowMs, now),
  ]);
  const eventById = new Map(currentEvents.map((e) => [e.id, e]));
  const { outcomes, topApps } = classifyElevationOutcomes(currentRequests, eventById);
  const handledCount = outcomes.autoApproved + outcomes.manualApproved + outcomes.denied;

  return {
    status: 'ok',
    installed: true,
    deployedSince,
    elevation: { windowDays: ELEVATION_WINDOW_DAYS, outcomes, handledCount, topApps },
  };
}

// --- Huntress -------------------------------------------------------------
// Confirmed live this session: Huntress's own /organizations row carries
// real counts beyond the agents_count buildInstalledServices() already
// reads -- incident_reports_count and microsoft_365_users_count, both
// genuinely new data here. incidentReportsCount is a LIFETIME total (no
// date-range param on this endpoint), not a 30-day figure -- labelled as
// such on the page rather than implied to be windowed like SaaS Alerts.
async function buildHuntressSummary(siteName, force) {
  if (!huntress.hasHuntressCredentials()) return { status: 'not-configured' };
  const match = await huntress.findOrganizationMatch(siteName, force);
  if (!match) return { status: 'ok', installed: false };
  return {
    status: 'ok',
    installed: true,
    agentsCount: match.agents_count ?? null,
    incidentReportsCount: match.incident_reports_count ?? null,
    microsoft365UsersCount: match.microsoft_365_users_count || null,
  };
}

// --- INKY (email security) -------------------------------------------------
// By request, "Last 30 Days" -- same window every other date-ranged vendor
// card in this section already uses (SaaS Alerts/Datto EDR's alertCount30d/
// AutoElevate). inky.getTeamStatistics()/getTeamStatisticsReasons() already
// default to exactly that window (see their own comments), so no date
// params are passed here -- just summed across the days each one returns.
// cautionCount/dangerCount are INKY's own severity buckets (a third,
// "neutral", exists too but isn't a threat -- not surfaced here, same as
// how SaaS Alerts' own Low tile is shown but never treated as a warning
// state). topReasons mirrors SaaS Alerts' own "Top Events" list, by
// request ("what other info can we get... it's not very pretty").
// protectedMailboxCount comes from inky.getUsage()'s own Stable-tier
// billable-mailbox figure -- a different, genuinely billing-relevant
// number from Datto SaaS Protection's own billableSeatCount tile
// elsewhere on this page (a wholly separate vendor/product).
const INKY_TOP_REASONS_LIMIT = 5;

// Relabel specific INKY reason codes to clearer, client-facing wording, by
// request -- keyed on INKY's own stable `reason` code (confirmed live:
// "internal_name_match"), not its display label, since a label is more
// likely to be reworded by INKY itself than the underlying code. Anything
// not listed here keeps INKY's own label as-is.
const INKY_REASON_LABEL_OVERRIDES = {
  // INKY's own label is "Internal Name Match" -- this flags an incoming
  // email whose DISPLAY NAME matches someone in the org's own directory
  // while the real sending address is external, i.e. real display-name
  // impersonation/spoofing, just not phrased that way in INKY's own UI.
  internal_name_match: 'Impersonation Attempt',
};

function topInkyReasons(reasonRows) {
  const totals = new Map(); // reason code -> { label, count }
  for (const r of reasonRows || []) {
    const existing = totals.get(r.reason);
    if (existing) existing.count += r.count || 0;
    else totals.set(r.reason, { label: INKY_REASON_LABEL_OVERRIDES[r.reason] || r.label || r.reason, count: r.count || 0 });
  }
  return [...totals.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, INKY_TOP_REASONS_LIMIT);
}

async function buildInkySummary(siteName, force) {
  if (!inky.hasInkyCredentials()) return { status: 'not-configured' };
  const match = await inky.findTeamMatch(siteName, force);
  if (!match) return { status: 'ok', installed: false };
  const [stats, reasons, usage] = await Promise.all([
    inky.getTeamStatistics(match.team_id, force),
    inky.getTeamStatisticsReasons(match.team_id, force),
    inky.getUsage(force),
  ]);
  const totals = (stats.days || []).reduce(
    (acc, d) => ({
      neutral: acc.neutral + (d.neutral || 0),
      caution: acc.caution + (d.caution || 0),
      danger: acc.danger + (d.danger || 0),
    }),
    { neutral: 0, caution: 0, danger: 0 }
  );
  const usageRow = usage.find((u) => u.team_id === match.team_id);
  return {
    status: 'ok',
    installed: true,
    teamLabel: match.team_label,
    windowDays: 30,
    messagesProcessed: totals.neutral + totals.caution + totals.danger,
    cautionCount: totals.caution,
    dangerCount: totals.danger,
    topReasons: topInkyReasons(reasons.reasons),
    protectedMailboxCount: usageRow ? usageRow.billable_mailbox_count : null,
  };
}

// Proactive Maintenance list, by request -- a standard, account-wide list
// of regularly scheduled automated activities (NOT pulled from Datto RMM
// itself: confirmed against its own real API surface this session -- its
// only job-related endpoints are GET /v2/job/{uid} and its 3 result
// sub-routes, plus PUT .../quickjob to CREATE one; there is no list/
// search endpoint, so a specific client's own scheduled jobs genuinely
// can't be enumerated via the API at all). Single source of truth for
// BOTH surfaces (the on-screen page and the PDF both read this same
// report.proactiveMaintenance field) -- neither hardcodes its own copy.
//
// Now pulled LIVE off the real "Proactive Maintenance Jobs" table on the
// Tech Handbook's own "PC Security Settings Applied" SharePoint page, by
// request ("do this now like we do for the Cybersecurity Systems
// descriptions") -- same sharepoint-client.js, same live-fetch-with-
// static-fallback shape that table already established, replacing what
// used to be a one-time hand transcription of that same table (frozen at
// whatever it said on the day someone copied it in). Each item is that
// row's own bracketed client-facing description with its Schedule column
// appended, e.g. "Backup of drive encryption recovery keys (Weekly)" --
// only rows marked "Y" in the table's own "Show**"/"Show on Client
// Executive Reports" column belong here, same Y/N convention
// buildCyberServiceItems() above already follows for its own "Show"
// column. PROACTIVE_MAINTENANCE_ITEMS (items separated by `|`, a single
// .env line can't hold real newlines) still works as a manual override --
// used only when the live fetch itself fails, same "never block the real
// report over one optional live-data call" principle as the Cybersecurity
// table; DEFAULT_PROACTIVE_MAINTENANCE_ITEMS (this file's own last-resort
// copy, frozen at an earlier read of that same table) is the final
// fallback under that, so the report never ships with an empty section
// even when BOTH the live fetch and the env var are unavailable.
const DEFAULT_PROACTIVE_MAINTENANCE_ITEMS = [
  'Backup of drive encryption recovery keys (Weekly)',
  'Check that threat detection monitoring is active (Daily)',
  'Check that least-privilege access controls are in place (Daily)',
  'Verify the dedicated remote support account (Monthly)',
  'Disable the Windows Fast Startup option (Monthly)',
  'Run Windows system image scan and repair (Monthly)',
  'Run a scan and repair of core Windows system files (Monthly)',
  'Run Disk Cleanup to free up available space (Monthly)',
  'Check System Restore is enabled (Monthly)',
  'Verify and enforce endpoint security hardening (Daily)',
];
async function getProactiveMaintenanceItems() {
  try {
    const rows = await getProactiveMaintenanceJobsTable();
    const items = rows
      .filter((r) => (r.raw['Show**'] || '').trim().toUpperCase() === 'Y')
      .map((r) => {
        const text = r.description || r.name;
        const schedule = (r.raw.Schedule || '').trim();
        return schedule ? `${text} (${schedule})` : text;
      })
      .filter(Boolean);
    if (items.length > 0) return items;
  } catch (err) {
    console.error('live-reports: Proactive Maintenance Jobs table fetch failed, falling back:', err.message);
  }
  const raw = (process.env.PROACTIVE_MAINTENANCE_ITEMS || '').trim();
  if (!raw) return DEFAULT_PROACTIVE_MAINTENANCE_ITEMS;
  const items = raw.split('|').map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : DEFAULT_PROACTIVE_MAINTENANCE_ITEMS;
}

// --- Microsoft License Counts (Autotask M365 contract) -------------------
// By request ("add a set of Microsoft license counts... Use the Product
// counts from the M365 Contract in Autotask") -- the ONE place on this page
// that resolves an actual Autotask Company (everywhere else is purely
// Datto-site-name-based, by design, see this file's own header). Resolved
// by NAME only (Live Reports has no stored id mapping) via
// resolveSingleCompany() -- same "never silently pick a company on an
// ambiguous/missing match" convention that function's own callers
// elsewhere on this dashboard already rely on; 'ambiguous'/'not-found' is
// surfaced honestly, never guessed past.
//
// CONFIRMED live this session against a real client's real M365 contract:
// Autotask has no separate "Product" entity wired into contracts here --
// the real per-seat counts live on ContractServiceUnits (`units`), one row
// per billing PERIOD per ContractService, and a client's M365 contract
// accumulates a NEW ContractService row every time a line's billing
// changes (a prorate, a plan swap, ...) -- confirmed on one real contract:
// 182 ContractServices / 565 ContractServiceUnits spanning 3+ years of
// billing history for what is, product-wise, really only ~8 distinct
// Microsoft products. So this does NOT read "the contract's product list"
// directly -- it fetches only the ContractServiceUnits whose own date
// range covers TODAY (the live/current billing period), groups them by a
// normalized product name (stripping the "(Monthly)"/"- Prorate from X to
// Y"/"- Recurring" suffixes Autotask's own invoiceDescription carries),
// and sums `units` within each group -- that sum IS the client's current
// seat count for that product, confirmed to match what a human would read
// off the real contract for "how many of this are we billing right now".
//
// A client can have SEVERAL active contracts whose name starts with
// "M365" at once (by request, "sometimes there's more than one") -- ALL
// of them are included and their counts combined, not just the first
// match (a real example: a client could have both "M365" and "M365 -
// Annual" active simultaneously, each covering a different subset of
// seats). Inactive contracts are always ignored, by request -- confirmed
// live against this account's own Contract status picklist: only two
// values exist here, 0 = Inactive and 1 = Active (no separate
// "Terminated"/etc. state is actually configured on this account) -- so
// status === 1 is the complete, correct "active" check, not an
// approximation. A contract literally named "...(Do Not Use Yet)" is
// still excluded defensively even though it would also need to be active
// to reach this filter (confirmed real on one real account, but inactive
// there -- this is just extra safety against a future active decoy).
//
// The billing TERM (Monthly/Annual) is kept as its own column, by
// request, rather than folded into the product name or merged away --
// detected from the real invoiceDescription text itself (e.g. "Microsoft
// 365 Business Standard (Monthly) - Recurring"), null when neither word
// appears (a real case too -- some lines just say "... - Recurring" with
// no term at all). A product billed BOTH monthly and annually at once
// becomes two separate rows (same product, different term), not one
// merged count, so the breakdown stays honest about what's actually being
// billed.
//
// Backup/storage line items are excluded -- by request this is "Microsoft
// license counts", and a backup add-on or a per-GB storage line isn't a
// per-seat license the way the rest of these rows are.
function parseM365Product(desc) {
  const raw = desc || '';
  const term = /\bmonthly\b/i.test(raw) ? 'Monthly' : /\bannual\b/i.test(raw) ? 'Annual' : null;
  const product = raw
    .replace(/\s*-\s*Prorate from .+$/i, '')
    .replace(/\s*-\s*Refund$/i, '')
    .replace(/\s*-\s*Recurring$/i, '')
    .replace(/\s*Recurring$/i, '')
    .replace(/\s*\((Monthly|Annual)\)/gi, '')
    .replace(/\bMonthly\b|\bAnnual\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { product, term };
}
const M365_EXCLUDE_PATTERN = /backup|storage/i;

// companyId (the Autotask company Live Reports' own Autotask Client
// lookup already resolved, if known) goes straight to resolveSingleCompany's
// own id path -- a real id lookup, stronger even than a UDF match (no name
// text involved at all), by request ("ensure a UDF match is used before a
// direct name match" -- an id is the strongest form of that). Falls back
// to the name-based match below only when it's not known (e.g. a direct
// call that only ever had a siteName to go on).
// knownCompanyResult (buildVendorSummaries() above already resolved it
// once for its own SaaS Protection UDF need) is reused as-is when given,
// so this never makes its own separate, redundant Autotask fetch for a
// client that's already been resolved this report. Still resolves it
// itself (via the same shared/cached getCachedCompanyResult, not a raw
// call) when called directly with no pre-resolved result to reuse.
async function getM365LicenseCounts(siteName, companyId, knownCompanyResult) {
  const client = await getClient();
  const companyResult = knownCompanyResult || (await getCachedCompanyResult(siteName, companyId));
  if (companyResult.status !== 'ok') return companyResult; // 'not-found' | 'ambiguous' (+ matches), surfaced as-is

  const contracts = await fetchByFieldIn(client.contracts, 'companyID', [companyResult.company.id]);
  const matchingContracts = contracts.filter(
    (c) => c.status === 1 && (c.contractName || '').trim().toLowerCase().startsWith('m365') && !/do not use/i.test(c.contractName || '')
  );
  if (matchingContracts.length === 0) return { status: 'no-contract', companyName: companyResult.company.companyName };

  const todayIso = new Date().toISOString();
  const contractIds = matchingContracts.map((c) => c.id);
  const [services, currentUnits] = await Promise.all([
    fetchByFieldIn(client.contractServices, 'contractID', contractIds),
    fetchByFieldIn(client.contractServiceUnits, 'contractID', contractIds, [
      { op: 'lte', field: 'startDate', value: todayIso },
      { op: 'gte', field: 'endDate', value: todayIso },
    ]),
  ]);
  const serviceById = new Map(services.map((s) => [s.id, s]));

  const counts = new Map(); // "product|term" -> { product, term, count }
  currentUnits.forEach((u) => {
    const service = serviceById.get(u.contractServiceID);
    const rawName = service?.invoiceDescription || service?.name;
    if (!rawName) return;
    const { product, term } = parseM365Product(rawName);
    if (!product || M365_EXCLUDE_PATTERN.test(product)) return;
    const key = `${product}|${term || ''}`;
    const existing = counts.get(key) || { product, term, count: 0 };
    existing.count += u.units || 0;
    counts.set(key, existing);
  });

  const items = [...counts.values()]
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);

  return { status: 'ok', companyName: companyResult.company.companyName, items };
}

// 20-minute cache, same TTL convention as this file's own Datto/vendor
// caches -- keyed by siteName since that's the only identifier this page
// ever has for a client.
const M365_CACHE_TTL_MS = 20 * 60 * 1000;
const m365Cache = new Map(); // siteName -> { data, expiresAt }
async function getCachedM365LicenseCounts(siteName, force, companyId, knownCompanyResult) {
  const cached = m365Cache.get(siteName);
  if (!force && cached && Date.now() < cached.expiresAt) return cached.data;
  const data = await getM365LicenseCounts(siteName, companyId, knownCompanyResult).catch((err) => {
    console.error(`Live Reports: M365 license count lookup failed for "${siteName}":`, err.message);
    return { status: 'error', error: err.message };
  });
  m365Cache.set(siteName, { data, expiresAt: Date.now() + M365_CACHE_TTL_MS });
  return data;
}

// Each of these 6 calls is caught INDIVIDUALLY, by request (confirmed a
// real bug this session: a plain Promise.all here meant a single vendor's
// transient failure -- confirmed live, SaaS Alerts' own external API
// timing out with a 408 for one real client -- silently took the WHOLE
// /vendors response down with it, including every OTHER vendor that had
// nothing wrong with it and the brand new M365 Licenses section, which
// has nothing to do with SaaS Alerts at all). getCachedM365LicenseCounts()
// above already catches its OWN errors, but the other 5 buildXSummary()
// functions don't all guard their own external calls -- caught here
// instead, once, for all 6, so this page's own "one broken card doesn't
// take down the page" convention actually holds for this route too.
function catchVendorError(promise, label) {
  return promise.catch((err) => {
    console.error(`Live Reports: ${label} summary failed:`, err.message);
    return { status: 'error', error: err.message };
  });
}

// companyId (the Autotask company the Autotask Client lookup already
// resolved, if known) is used to fetch that company's OWN UDFs once here
// -- "Name:SaaS Backups" is the only vendor-matching UDF this Autotask
// account actually has (confirmed against Data Matching's own write path
// -- TPP/Ingram Micro/Datto RMM/SaaS Backups are the complete real list;
// SaaS Alerts, Datto EDR, AutoElevate, Huntress and INKY have no UDF
// field of their own in this account at all), so SaaS Protection is the
// only one of these 6 that can actually try a UDF match before its name
// match, by request. companyId is ALSO passed straight through to M365
// Licenses below -- a real id lookup there, stronger than any UDF since
// it's not name/text matching at all.
async function buildVendorSummaries(siteName, force, companyId) {
  // ONE fetch (shared/cached, see getCachedCompanyResult above) covers
  // both this function's own SaaS Protection UDF need AND M365 License
  // Counts' own company resolution below -- neither makes its own
  // separate Autotask call any more.
  let companyResult = null;
  let saasBackupsUdf = null;
  if (companyId) {
    try {
      companyResult = await getCachedCompanyResult(siteName, companyId);
      if (companyResult.status === 'ok' && SAAS_PROTECTION_UDF_NAME) {
        const udf = (companyResult.company.userDefinedFields || []).find((u) => u.name === SAAS_PROTECTION_UDF_NAME);
        saasBackupsUdf = udf?.value?.trim() || null;
      }
    } catch (err) {
      console.error('Live Reports: could not fetch company UDFs for vendor matching:', err.message);
    }
  }
  const [saasAlerts, saasProtectionSummary, dattoEdrSummary, autoElevateSummary, huntressSummary, inkySummary, m365Licenses] = await Promise.all([
    catchVendorError(buildSaasAlertsSummary(siteName, force), 'SaaS Alerts'),
    catchVendorError(buildSaasProtectionSummary(siteName, force, saasBackupsUdf), 'SaaS Protection'),
    catchVendorError(buildDattoEdrSummary(siteName, force), 'Datto EDR'),
    catchVendorError(buildAutoElevateSummary(siteName, force), 'AutoElevate'),
    catchVendorError(buildHuntressSummary(siteName, force), 'Huntress'),
    catchVendorError(buildInkySummary(siteName, force), 'Inky'),
    getCachedM365LicenseCounts(siteName, force, companyId, companyResult),
  ]);
  return {
    saasAlerts,
    saasProtection: saasProtectionSummary,
    dattoEdr: dattoEdrSummary,
    autoElevate: autoElevateSummary,
    huntress: huntressSummary,
    inky: inkySummary,
    m365Licenses,
  };
}

router.get('/', async (req, res) => {
  if (!dattoRmm.hasDattoCredentials()) return res.json({ connected: false });
  const siteTerm = (req.query.site || '').trim();
  if (!siteTerm) return res.status(400).json({ error: 'Query param "site" is required.' });
  // The Autotask company the client already resolved, if known -- passed
  // through to resolveCyberServiceTierColumn() below, a real id lookup
  // rather than a name match, by request.
  const companyId = req.query.companyId ? Number(req.query.companyId) : null;
  // exactSite, same convention/reasoning Check Client's own Datto RMM
  // section already established -- Datto's siteName is a separate naming
  // system from Autotask's/Ingram's own client names, so a plain wildcard
  // search can collide (one client's site name being a substring of an
  // unrelated client's).
  const exactSite = req.query.exactSite === 'true';
  const matchesSite = (value) => (exactSite ? (value || '').trim().toLowerCase() === siteTerm.toLowerCase() : matchesWildcard(value, siteTerm));
  try {
    const force = req.query.force === 'true';
    const allDevices = await getCachedDevices(force);
    const devices = allDevices.filter((d) => matchesSite(d.site));
    if (devices.length === 0) {
      // No real Datto RMM match for this client -- by request, the page
      // still proceeds with whatever else is available (Cybersecurity
      // Systems/Other Systems, M365 Licenses, Mail Domain Protection),
      // rather than stopping here entirely. companyId/isTcElite are
      // still resolved (cheap -- same shared cache every other consumer
      // uses) so client.js has what it needs to carry on with those,
      // keyed by the real Autotask company rather than this Datto-site
      // search term.
      const tierColumn = await resolveCyberServiceTierColumn(siteTerm, companyId);
      return res.json({ connected: true, siteTerm, companyId, isTcElite: tierColumn === 'TC Elite', found: false });
    }

    // Device audits (disk/memory, one call per device) and the site's
    // alert breakdown are fetched here, once, and handed to both the
    // rolled-up score AND the full breakdown the on-screen/PDF widgets
    // show -- neither re-fetches what the other already has.
    // alertsByPriority/alertsTotalCount below (Open Alerts, Critical/High
    // only) now come from this SAME site-scoped breakdown too, by
    // request -- the account-wide getOpenAlerts()/getCachedAlerts() pull
    // this used to filter by site name is gone: that pull could hit its
    // own account-wide safety cap (MAX_ALERT_PAGES in datto-rmm/lib.js)
    // and had no server-side priority filter to shrink it with, where
    // this endpoint is already scoped to just this one site from the
    // start and was already being fetched here anyway.
    const siteUid = devices[0].siteUid;
    const [audits, siteAlertsBreakdown] = await Promise.all([
      mapWithConcurrency(devices, 5, (d) => getCachedDeviceAudit(d.id, force)),
      siteUid ? getCachedSiteAlertsBreakdown(siteUid, force) : Promise.resolve(null),
    ]);
    const assetManagementDetail = computeAssetManagementDetail(devices, audits);
    const monitoringDetail = computeMonitoringDetail(siteAlertsBreakdown?.byPriority ?? null);
    const hardwareLifecycle = computeHardwareLifecycle(devices);
    const assetManagement = assetManagementDetail?.score ?? null;
    const monitoring = monitoringDetail?.score ?? null;
    const { workstation, server, overallScore } = computeOverallHealth(devices, { assetManagement, monitoring });

    // Open Alerts (Critical/High), unchanged -- still what the PDF/
    // scorecard/AI commentary show, kept to this same 2-tier scope by
    // request (the widened Critical/High/Moderate view below is an
    // on-screen-only addition, not a redefinition of this existing
    // figure). Counts derived straight from `openAlerts` (now Critical/
    // High/Moderate) rather than a separate fetch -- one source of truth,
    // so these numbers can never drift from what the list below shows.
    const openAlerts = siteAlertsBreakdown?.openAlertsList ?? [];
    const alertsByPriority = ['Critical', 'High'].map((priority) => ({ priority, count: openAlerts.filter((a) => a.priority === priority).length }));
    // New on-screen widget, by request ("show that widget with Raised in
    // last 30 days and open alerts critical, high, moderate ... with
    // their counts") -- Overall Health View's own alertSummaryTableHtml()
    // in client.js (replaces the old plain Open Alerts donut).
    const alertSummaryByPriority = ['Critical', 'High', 'Moderate'].map((priority) => ({
      priority,
      raisedLast30Days: siteAlertsBreakdown?.byPriority?.[priority]?.raisedLast30Days ?? 0,
      open: siteAlertsBreakdown?.byPriority?.[priority]?.unresolved ?? 0,
    }));

    const asOf = new Date().toISOString();
    // First section on the page -- same component shape rendered via
    // dattoLiveDevicesWidgetsHtml()/deviceListTableHtml() (/report-
    // widgets.js), so client.js can reuse those functions directly rather
    // than re-rendering this data a second way. Passed the UNFILTERED
    // allDevices (not this route's own `devices` above) --
    // buildDattoLiveDevicesComponent() does its own site matching
    // (siteMatches(), &/and-normalized).
    const dattoLive = buildDattoLiveDevicesComponent(siteTerm, allDevices, asOf, exactSite);
    // Disk Used % merged onto each device row, by request (matching Datto's
    // own Storage Report, which shows a coloured bar + % used per drive) --
    // `audits` above is already fetched (one per device, for Asset
    // Management's own disk-free check), so this is free, no extra API
    // calls. Matched by device id (buildDattoLiveDevicesComponent()'s own
    // rows carry the same `id` mapDeviceSummary() set), not assumed
    // index-aligned with `audits` -- that function does its own internal
    // site filter/sort, which may not match this route's own `devices`
    // order.
    if (dattoLive) {
      const auditByDeviceId = new Map(devices.map((d, i) => [d.id, audits[i]]));
      dattoLive.devices = dattoLive.devices.map((row) => {
        const audit = auditByDeviceId.get(row.id);
        const diskUsedPercent = audit?.systemDiskFreePercent != null ? 100 - audit.systemDiskFreePercent : null;
        return { ...row, diskUsedPercent };
      });
      // Sorted here (once, server-side) rather than separately in client.js
      // and pdf-template.js, so the on-screen table and the PDF's own device
      // list always show the exact same order -- by request: the worst
      // check-in freshness first ("Not Seen 30+ days" devices, then
      // "Not Seen 7-30 days"), then by Disk Used % (highest/most-full first,
      // nulls -- no audit data -- last within their tier) once freshness is
      // tied. Hostname is a final stable tiebreak, not part of the request.
      const freshnessOrder = { stale: 0, ageing: 1, recent: 2, unknown: 3 };
      dattoLive.devices.sort((a, b) => {
        const f = (freshnessOrder[a.freshness] ?? 9) - (freshnessOrder[b.freshness] ?? 9);
        if (f !== 0) return f;
        const d = (b.diskUsedPercent ?? -1) - (a.diskUsedPercent ?? -1);
        if (d !== 0) return d;
        return (a.hostname || '').localeCompare(b.hostname || '');
      });
    }

    const siteName = devices[0].site;

    // Resolved here (not just in the /pdf route, which already uses this
    // for the Cybersecurity Systems panel's own per-tier columns) so
    // client.js can default Mail Domain Protection Monitoring's "include
    // in PDF" tick to UNTICKED for anyone who isn't TC Elite, by request --
    // never throws (see this function's own try/catch), degrading to "All
    // Clients" (-> isTcElite: false) rather than losing the report.
    const tierColumn = await resolveCyberServiceTierColumn(siteName, companyId);

    res.json({
      connected: true,
      asOf,
      siteTerm,
      siteName,
      // Passed straight through from the request -- client.js carries this
      // forward into its own /vendors and /pdf calls, so a UDF/id match
      // (where this page has one) is used ahead of a name match throughout
      // the rest of this report, by request.
      companyId,
      isTcElite: tierColumn === 'TC Elite',
      found: true,
      dattoLive,
      totalDevices: devices.length,
      onlineCount: devices.filter((d) => d.online).length,
      offlineCount: devices.filter((d) => !d.online).length,
      overallScore,
      workstation,
      server,
      assetManagement,
      monitoring,
      assetManagementDetail,
      monitoringDetail,
      hardwareLifecycle,
      proactiveMaintenance: await getProactiveMaintenanceItems(),
      alertsByPriority,
      alertsTotalCount: alertsByPriority.reduce((sum, a) => sum + a.count, 0),
      alertSummaryByPriority,
      // The actual open Critical/High/Moderate alerts themselves, by
      // request ("also list them") -- shown on-screen under Overall
      // Health View (openAlertsListHtml() in client.js) so Amber can
      // cross-check them directly against Datto RMM's own console; not
      // sent to the PDF (that stays a plain Critical/High count, same as
      // before -- a client report isn't the place for raw per-device
      // Datto alert text).
      openAlerts,
      canGenerateAi: canGenerateReportAi(req),
    });
  } catch (err) {
    console.error(err);
    const detail = err.response ? `Datto API returned HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}` : err.message;
    res.status(500).json({ error: detail });
  }
});

// The lookup itself, by request ("change to using the Autotask Client as
// the lookup... provide a list to choose from" when more than one real
// company matches). Same companyName wildcard/exactClient idiom Check
// Client's own /resolve-client already established, trimmed to just the
// one field this page actually needs -- the "Name:Datto RMM" UDF, which
// is the ONLY thing that tells this page which real Datto site a company
// corresponds to. By request, no "assume matches"/fallback-to-company-
// name guess here (unlike Check Client's own Ingram Client/Datto Site
// fields) -- dattoSite comes back null when the UDF is blank, and
// client.js reports that honestly rather than guessing a Datto site name
// that might not exist.
router.get('/resolve-client', async (req, res) => {
  const clientSearch = (req.query.client || '').trim();
  const exactClient = req.query.exactClient === 'true';
  if (!clientSearch) return res.json({ matches: [] });
  try {
    const client = await getClient();
    const clientWildcard = exactClient ? { op: 'eq', value: clientSearch } : parseWildcard(clientSearch);
    const matchFilter = clientWildcard
      ? [{ op: clientWildcard.op, field: 'companyName', value: clientWildcard.value }]
      : [{ op: 'eq', field: 'companyName', value: clientSearch }];
    const matches = await listAll(client.companies, matchFilter);
    const dattoSiteUdf = (company) => {
      const udf = (company.userDefinedFields || []).find((u) => u.name === 'Name:Datto RMM');
      return udf?.value?.trim() || null;
    };
    // Classification/Active-Status, by request ("do this list of clients
    // like the format on the other Client Name Search multiples returned")
    // -- same tiered Active-with-Classification/Active-no-Classification/
    // Inactive sort @dashboard/autotask-client's own resolveSingleCompany()
    // already established for every other ambiguous-match picker on this
    // dashboard, looked up only here (the rare ambiguous path), never on
    // the common single-match path above.
    const classificationLabels = matches.length > 1 ? await getPicklistLabels(client.companies, 'classification') : null;
    function tierOf(c) {
      if (!c.isActive) return 2;
      return c.classification ? 0 : 1;
    }
    res.json({
      matches: matches
        .map((c) => ({
          companyId: c.id,
          companyName: c.companyName,
          dattoSite: dattoSiteUdf(c),
          isActive: c.isActive,
          classification: classificationLabels ? classificationLabels.get(c.classification) || null : null,
        }))
        .sort((a, b) => tierOf(a) - tierOf(b) || a.companyName.localeCompare(b.companyName)),
    });
  } catch (err) {
    console.error('Live Reports: resolve-client failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// "Other Systems" (SaaS Alerts/SaaS Protection/Datto EDR/AutoElevate/
// Huntress) -- its OWN route, fetched separately by client.js AFTER the
// main report above has already rendered, not inline in that route.
// Confirmed live this session: folding these 5 vendor calls into the main
// route's own response made the whole page take 60-70+ seconds on a cold
// per-client cache (several of these -- SaaS Protection's own per-customer
// /applications+/seats detail in particular -- have no account-wide warm
// path the way Datto RMM's own getCachedDevices()/getCachedSiteAlertsBreakdown() do),
// which read as "the page isn't returning anything" rather than "slow".
// Splitting it out means the fast Datto RMM report (unchanged from before
// this section existed) shows immediately, with this section filling in
// underneath once it's ready -- same siteName the main route already
// resolved (the real matched Datto site, not the raw search term), so this
// route does no Datto RMM device/site matching of its own.
router.get('/vendors', async (req, res) => {
  const siteName = (req.query.siteName || '').trim();
  if (!siteName) return res.status(400).json({ error: 'Query param "siteName" is required.' });
  try {
    const force = req.query.force === 'true';
    const companyId = req.query.companyId ? Number(req.query.companyId) : null;
    const vendors = await buildVendorSummaries(siteName, force, companyId);
    res.json({ vendors });
  } catch (err) {
    console.error(err);
    const detail = err.response ? `Vendor API returned HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}` : err.message;
    res.status(500).json({ error: detail });
  }
});

// Email Domain Protection -- live DNS checks, by request, loaded
// separately from /vendors above (its own IT Glue + DNS round trips,
// same "don't slow down the fast stuff waiting on a slower one" reasoning
// already documented above buildVendorSummaries()) -- client.js fetches
// this on its own once the Cybersecurity Systems grid is up, same pattern
// loadVendorSummaries() already uses for "Other Systems" filling in
// underneath the fast Datto RMM report.
router.get('/email-domain-protection', async (req, res) => {
  const siteName = (req.query.siteName || '').trim();
  if (!siteName) return res.status(400).json({ error: 'Query param "siteName" is required.' });
  try {
    res.json(await emailDomainProtection.getStatus(siteName));
  } catch (err) {
    console.error('live-reports: Email Domain Protection status failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Reference content for the ON-SCREEN "Understanding Your Scores" and
// "Cybersecurity Module Descriptions" sections, by request -- both were
// PDF-only until now (pdf-template.js's own drawScoreExplanations()/
// drawCybersecurityExplanations()). Not siteName-scoped -- this is the
// same fixed/live reference text regardless of which client's report is
// currently on screen, so client.js fetches and caches it ONCE per page
// load rather than re-fetching on every client search. Cybersecurity
// Module Descriptions reuses the exact same live SharePoint table the PDF
// does (getCybersecurityServicesTable(), same Show!='N' filter), just
// without the PDF's own per-vendor/per-tier tick logic -- this is a plain
// reference glossary on screen, not a per-client status check, by design.
// Falls back to pdf-template.js's own CYBERSECURITY_EXPLANATIONS when the
// live table can't be reached, same as the PDF.
async function getCyberModuleExplanationItems() {
  try {
    const rows = await getCybersecurityServicesTable();
    const items = rows.filter((r) => (r.raw.Show || '').trim().toUpperCase() !== 'N').map((r) => ({ title: r.name, body: r.description }));
    if (items.length > 0) return items;
  } catch (err) {
    console.error('live-reports: Cybersecurity Services table fetch failed for /report-explanations, falling back:', err.message);
  }
  return CYBERSECURITY_EXPLANATIONS;
}

router.get('/report-explanations', async (req, res) => {
  try {
    res.json({ scoreExplanations: SCORE_EXPLANATIONS, cyberModules: await getCyberModuleExplanationItems() });
  } catch (err) {
    console.error('live-reports: /report-explanations failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Branded PDF export -- by request. Takes the EXACT report/vendors JSON
// the browser already fetched and rendered on screen (not re-fetched
// here), so the PDF always matches what's actually showing, and this
// route does no Datto RMM/vendor calls of its own -- only PDF rendering
// (+ an optional AI-commentary call) happens here. express.json() is
// scoped to just this router (not every Datto RMM GET route above needs
// it) -- Express only parses a body when a request actually sends one,
// same convention Contract Checks/Check Client/SaaS Protection's own
// single write route each already use, so this is a no-op for every GET
// route above. limit raised from Express's 100kb default -- a client
// with a long device list genuinely exceeds that.
router.use(express.json({ limit: '5mb' }));

// Runs the real DNS checks against whatever domain the admin picked/typed
// on screen for the CURRENT report, by request ("Allow the user of Live
// Reports to choose or enter a domain"). IT Glue's native Domains resource
// is still read-only via their public API (confirmed live -- see
// email-domain-protection.js's own header comment), but its "Primary
// Domain" Flexible Asset IS writable -- `setAsPrimary: true` (the
// "Set this Domain as Primary" checkbox) calls
// setPrimaryDomainForSite() to tag it there for real, by request. That's a
// deliberately SEPARATE, non-fatal step from the DNS check itself: the
// check always runs and is always returned even if tagging fails (e.g. a
// brand-new typed-in domain that isn't in IT Glue's Domain Tracker yet
// can't be tagged) -- `primarySetError` carries that failure back
// alongside a perfectly good DNS result, rather than losing the check over
// a secondary write.
router.post('/email-domain-protection/check-domain', async (req, res) => {
  const domain = (req.body?.domain || '').trim();
  const siteName = (req.body?.siteName || '').trim();
  const setAsPrimary = !!req.body?.setAsPrimary;
  if (!domain) return res.status(400).json({ error: '"domain" is required.' });
  let primarySetError = null;
  let primarySet = false;
  if (setAsPrimary) {
    if (!siteName) {
      primarySetError = "Missing this report's client name -- could not set this domain as Primary.";
    } else {
      try {
        await emailDomainProtection.setPrimaryDomainForSite(siteName, domain);
        primarySet = true;
      } catch (err) {
        primarySetError = err.message;
      }
    }
  }
  try {
    // `primarySource: 'flexible-asset'` on a successful tag, by request
    // ("once the data is collected, the extra Pick fields should no
    // longer show") -- client.js's own emailDomainProtectionCardHtml()
    // already hides the override picker for that exact value (the same
    // rule getStatus() uses for an already-tagged domain), so this just
    // reuses it rather than a second flag.
    res.json({ status: 'ok', ...(await emailDomainProtection.runDnsChecks(domain)), primarySetError, primarySource: primarySet ? 'flexible-asset' : undefined });
  } catch (err) {
    console.error('live-reports: Email Domain Protection check-domain failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Generates just the AI commentary (Executive Summary/On Track/Action
// Needed/Watch/Recommendations), separately from the PDF itself, by
// request ("a button to generate the ... sections before requesting the
// PDF ... allow us to edit the content before creating the PDF") --
// client.js's own Generate Summary button calls this, shows the result in
// an editable form, then sends whatever's in that form (edited or not)
// along as `commentary` on the /pdf call below, which uses it as-is
// instead of calling Claude a second time.
router.post('/commentary', async (req, res) => {
  if (!canGenerateReportAi(req)) return res.status(403).json({ error: 'Not permitted to generate the AI report narrative.' });
  const { report, vendors } = req.body || {};
  if (!report || !vendors) return res.status(400).json({ error: 'Both "report" and "vendors" are required in the request body.' });
  if (!hasAnthropicCredentials()) return res.status(400).json({ error: 'AI commentary is not configured on this server (missing ANTHROPIC_API_KEY).' });
  try {
    const commentary = await buildCommentary(report, vendors);
    if (!commentary) return res.status(502).json({ error: 'The AI call failed or returned something that could not be parsed -- see the server log for details.' });
    res.json({ commentary });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Mail Domain Protection Monitoring -- live EasyDMARC pull
// (mail-domain-protection.js, @dashboard/easydmarc-client), replacing the
// old fully-manual card. `domain` is whatever Email Domain Protection DNS
// Check has currently resolved on screen (same domain both cards report
// on, see client.js's own edpDomain) -- this route does nothing to resolve
// a domain itself.
router.get('/mail-domain-protection', async (req, res) => {
  try {
    res.json(await mailDomainProtection.getStatus(req.query.domain || ''));
  } catch (err) {
    console.error('live-reports: Mail Domain Protection Monitoring lookup failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Per-section/per-card "include in PDF" tick boxes, by request -- client.js's
// own checkboxes (ticked by default on every section heading and every
// Cybersecurity Systems card). Pass-through only: pdf-template.js is what
// actually decides "missing/undefined still shows, explicit false hides
// it" (same convention everywhere there), so this just strips anything
// that isn't a plain object down to an empty one -- an old client that
// never sends `sections` at all still gets every section shown.
function parseSections(input) {
  const sections = input && typeof input === 'object' ? { ...input } : {};
  sections.cyberCards = sections.cyberCards && typeof sections.cyberCards === 'object' ? sections.cyberCards : {};
  sections.deviceHealthItems = sections.deviceHealthItems && typeof sections.deviceHealthItems === 'object' ? sections.deviceHealthItems : {};
  return sections;
}

// Which of the SharePoint table's own service rows this specific client
// actually has, by request -- 2 independent signals, either one ticks it:
// (1) the client's own Autotask Classification matched against that row's
// TC Elite/TC Essentials/All Clients column (below), and (2) a real "yes,
// this client has it" signal already available elsewhere in this file
// (this list). Matched by keyword against each row's own service name
// (not a fixed column index/exact string), since the live table's
// wording is edited on the intranet page, outside this file's control. A
// row with neither signal available (Dark Web Monitoring, Security
// Awareness Training -- no vendor integration here yet, and presumably
// not Y on this client's own tier column either) is left unticked rather
// than guessed. Email Security now HAS a live signal (Inky, below) --
// moved out of that "no integration yet" group. Antivirus/Anti-Malware/Anti-
// Ransomware is covered by Datto EDR's own install flag, by request
// ("Antivirus is covered by EDR") -- this dashboard has no separate AV
// vendor integration of its own.
const CYBER_SERVICE_IMPLEMENTED_CHECKS = [
  { match: /saas.*cloud.*activity alerts|saas alerts/i, implemented: (vendors) => vendors?.saasAlerts?.status === 'ok' && !!vendors.saasAlerts.monitored },
  { match: /saas backups|saas protection/i, implemented: (vendors) => vendors?.saasProtection?.status === 'ok' && !!vendors.saasProtection.installed },
  { match: /antivirus|anti-malware|anti-ransomware/i, implemented: (vendors) => vendors?.dattoEdr?.status === 'ok' && !!vendors.dattoEdr.installed },
  { match: /endpoint detection/i, implemented: (vendors) => vendors?.dattoEdr?.status === 'ok' && !!vendors.dattoEdr.installed },
  { match: /huntress/i, implemented: (vendors) => vendors?.huntress?.status === 'ok' && !!vendors.huntress.installed },
  { match: /email security/i, implemented: (vendors) => vendors?.inky?.status === 'ok' && !!vendors.inky.installed },
  { match: /autoelevate/i, implemented: (vendors) => vendors?.autoElevate?.status === 'ok' && !!vendors.autoElevate.installed && !!vendors.autoElevate.deployedSince },
  // Mail Domain Protection Monitoring ticks specifically off the live SPF
  // DNS check finding the EasyDMARC-managed include, by request ("can be
  // now included only if SPF contains easydmarc.pro") -- not just the
  // manual-entry widget being filled in (that's its own card, no longer
  // what this panel row's tick means).
  { match: /mail domain protection/i, implemented: (vendors, mdp, edp) => !!edp?.spf?.easydmarc },
];
function isCyberServiceImplemented(name, vendors, mdp, edp) {
  const check = CYBER_SERVICE_IMPLEMENTED_CHECKS.find((c) => c.match.test(name));
  return check ? check.implemented(vendors, mdp, edp) : false;
}

// This client's own Autotask Classification, mapped to whichever of the
// SharePoint table's own 3 tier columns actually applies -- "TC Elite"/
// "TC Essentials" when the classification label matches one of those (a
// loose substring match, not an exact string, since the exact label
// wording lives in Autotask's own picklist config, outside this file's
// control, same reasoning the keyword matches above use); "All Clients"
// otherwise (no classification, an unmatched one, or the company itself
// couldn't be resolved by name -- same honest "don't guess past an
// ambiguous/missing match" resolveSingleCompany() already follows
// elsewhere in this file). Never throws -- a classification lookup
// failure degrades to "All Clients" rather than losing the whole panel.
async function resolveCyberServiceTierColumn(siteName, companyId) {
  try {
    const client = await getClient();
    const companyResult = await getCachedCompanyResult(siteName, companyId);
    if (companyResult.status !== 'ok') return 'All Clients';
    const code = companyResult.company.classification;
    if (code == null) return 'All Clients';
    const classificationLabels = await getPicklistLabels(client.companies, 'classification');
    const label = classificationLabels.get(code) || '';
    if (/elite/i.test(label)) return 'TC Elite';
    if (/essential/i.test(label)) return 'TC Essentials';
    return 'All Clients';
  } catch (err) {
    console.error('live-reports: could not resolve client Classification for Cybersecurity Services tiering, defaulting to "All Clients":', err.message);
    return 'All Clients';
  }
}

// Rows with an 'N' in the SharePoint page's own "Show" column (admin-
// added there, not part of the original 4 columns) are left out of the
// panel entirely, by request -- missing/anything-else-but-'N' still
// shows, same "only an explicit exclusion hides it" convention every
// other toggle in this file already follows.
function buildCyberServiceItems(rows, vendors, mdp, tierColumn, edp) {
  return rows
    .filter((r) => (r.raw.Show || '').trim().toUpperCase() !== 'N')
    .map((r) => {
      const tierTicked = (r.raw[tierColumn] || '').trim().toUpperCase() === 'Y';
      return { title: r.name, body: r.description, implemented: tierTicked || isCyberServiceImplemented(r.name, vendors, mdp, edp) };
    });
}

router.post('/pdf', async (req, res) => {
  const { report, vendors, commentary: suppliedCommentary, sections: suppliedSections } = req.body || {};
  if (!report || !vendors) return res.status(400).json({ error: 'Both "report" and "vendors" are required in the request body.' });
  try {
    // A commentary object from the client (the Generate Summary/edit flow
    // above) is used exactly as given, no second AI call -- and if Generate
    // Summary was never run, this route no longer calls Claude itself
    // either, by request. commentary is just null in that case;
    // pdf-template.js renders placeholder space for those sections rather
    // than omitting them, so the PDF's layout doesn't vary depending on
    // whether Generate Summary was run first.
    const commentary = suppliedCommentary || null;
    const sections = parseSections(suppliedSections);
    // Domain name itself comes from the client (whatever's currently
    // resolved on screen -- either IT Glue's own automatic match, or an
    // admin's manual pick/typed-in domain for this report, since IT
    // Glue's Domains resource turned out to be read-only via their API --
    // see email-domain-protection.js's own header), but the DNS checks
    // themselves are always re-run fresh here, never trusted from the
    // client, same "the real check happens server-side at PDF time"
    // principle. Falls back to IT Glue's own automatic resolution only
    // when the client sent no domain at all (an older client, or the card
    // never resolved) -- `null` either way it can't resolve, same "card
    // just doesn't show" handling as before. resolvedDomain is also what
    // Mail Domain Protection Monitoring's own live EasyDMARC pull below
    // reports on, by request ("get more interesting information ... from
    // the EasyDMARC api") -- both cards always report on the exact same
    // domain, never two independently-resolved ones. Computed BEFORE
    // cyberServiceItems below, by request -- the Cybersecurity Services
    // panel's own Mail Domain Protection Monitoring row ticks off this
    // same SPF result (see isCyberServiceImplemented()'s own comment), not
    // the EasyDMARC pull.
    let emailDomainProtectionData = null;
    let resolvedDomain = null;
    try {
      const suppliedDomain = (req.body.emailDomainProtectionDomain || '').trim();
      if (suppliedDomain) {
        resolvedDomain = suppliedDomain;
        emailDomainProtectionData = { status: 'ok', ...(await emailDomainProtection.runDnsChecks(suppliedDomain)) };
      } else {
        const status = await emailDomainProtection.getStatus(report.siteName);
        if (status.status === 'ok') {
          resolvedDomain = status.domain;
          emailDomainProtectionData = status;
        }
      }
    } catch (err) {
      console.error('live-reports: Email Domain Protection lookup failed for PDF, omitting the card:', err.message);
    }
    // Its own try/catch, separate from Email Domain Protection's above --
    // a EasyDMARC hiccup never takes down the DNS check card, same
    // "each vendor call caught individually" convention /vendors already
    // follows. null (no resolved domain, or EasyDMARC doesn't track it, or
    // the lookup failed) means pdf-template.js omits the card entirely,
    // never shows invented numbers -- same "null means omit" principle the
    // old manual card's own parseMailDomainProtection() used to document.
    let mailDomainProtectionData = null;
    if (resolvedDomain) {
      try {
        const status = await mailDomainProtection.getStatus(resolvedDomain);
        if (status.status === 'ok') mailDomainProtectionData = status;
      } catch (err) {
        console.error('live-reports: Mail Domain Protection Monitoring lookup failed for PDF, omitting the card:', err.message);
      }
    }
    // Live SharePoint table, by request -- never blocks the rest of the
    // (real, live) report over this one optional lookup; pdf-template.js's
    // own drawCybersecurityExplanations() falls back to its old hardcoded
    // list when cyberServiceItems is undefined/empty.
    let cyberServiceItems;
    try {
      const [rows, tierColumn] = await Promise.all([getCybersecurityServicesTable(), resolveCyberServiceTierColumn(report.siteName, report.companyId)]);
      cyberServiceItems = buildCyberServiceItems(rows, vendors, mailDomainProtectionData, tierColumn, emailDomainProtectionData);
    } catch (err) {
      console.error('live-reports: Cybersecurity Services table fetch failed, falling back to the static list:', err.message);
    }
    const pdf = await buildReportPdf({ report, vendors, commentary, mailDomainProtectionData, sections, cyberServiceItems, emailDomainProtectionData });
    // Windows-illegal filename characters stripped, same reasoning every
    // other generated-filename helper on this dashboard already follows.
    const filename = `${report.siteName} - Managed Services Report - ${new Date().toISOString().slice(0, 10)}.pdf`.replace(/[\\/:*?"<>|]/g, '');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdf);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Reused by Live Health Scores, by request -- same "reuse the sibling's
// own function, don't duplicate it" convention this page itself already
// follows for Meeting Prep's buildDattoLiveDevicesComponent(). Own
// Datto-devices cache is NOT exported/shared here, by the same
// "independent per-page cache" convention every Datto RMM page on this
// dashboard already follows (Check Client/Meeting Prep/this page's own
// getCachedDevices() are each scoped to their own module) -- Live Health
// Scores fetches and caches getAllDevices() itself.
router.computeOverallHealth = computeOverallHealth;

// Also reused by Live Health Scores, by request ("change the live health
// scores page calculations to match the overall health scores
// calculations of the Live Reports page") -- this is the async half of
// what this page's own route above does (device audits + site alert
// breakdown -> Asset Management/Monitoring scores) before it's safe to
// call the synchronous computeOverallHealth() above with real
// assetManagement/monitoring values instead of its old devices-only call.
// Shares this page's own getCachedDeviceAudit()/getCachedSiteAlertsBreakdown()
// caches (6h/20min TTLs, see their own comments above) rather than each
// page keeping a separate copy -- the same underlying Datto data either
// page would otherwise fetch and cache independently.
async function computeAssetManagementAndMonitoringScores(devices, force) {
  if (devices.length === 0) return { assetManagement: null, monitoring: null };
  const siteUid = devices[0].siteUid;
  const [audits, siteAlertsBreakdown] = await Promise.all([
    mapWithConcurrency(devices, 5, (d) => getCachedDeviceAudit(d.id, force)),
    siteUid ? getCachedSiteAlertsBreakdown(siteUid, force) : Promise.resolve(null),
  ]);
  const assetManagementDetail = computeAssetManagementDetail(devices, audits);
  const monitoringDetail = computeMonitoringDetail(siteAlertsBreakdown?.byPriority ?? null);
  return { assetManagement: assetManagementDetail?.score ?? null, monitoring: monitoringDetail?.score ?? null };
}
router.computeAssetManagementAndMonitoringScores = computeAssetManagementAndMonitoringScores;

module.exports = router;
