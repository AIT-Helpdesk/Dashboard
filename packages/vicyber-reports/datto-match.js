// Cross-references a ViCyber endpoint finding against live Datto RMM data,
// for the simplified Client Report (by request, Dec 2026: "check Datto RMM
// for whether a patch has been applied and is awaiting reboot"). Deliberately
// NO fuzzy matching -- a wrong device match would misreport another
// machine's patch status as this one's, which is worse than honestly saying
// "couldn't confirm". Only a direct Autotask-company-id site link (Datto's
// own native PSA link, same field @dashboard/rmm-filters/server.js's own
// resolveCompanyForSite() treats as its highest-priority, most trustworthy
// source) and an exact hostname match are used.
const dattoRmm = require('@dashboard/datto-rmm/lib.js');

// ViCyber's own endpoint "device" column is consistently "<ip> - <hostname>"
// (confirmed against the real local scan data this session) -- returns null
// for any shape that doesn't match that pattern, rather than guessing at one.
function extractHostname(deviceField) {
  if (!deviceField) return null;
  const parts = String(deviceField).split(' - ');
  if (parts.length < 2) return null;
  const hostname = parts[parts.length - 1].trim();
  return hostname || null;
}

// One Datto RMM pull per client-summary generation -- resolves this
// client's own Datto RMM site(s) (by their native autotaskCompanyId link)
// and indexes their devices by hostname. `available: false` (no
// credentials configured, or no Datto RMM site is linked to this Autotask
// Client) means every finding's status is reported as unconfirmed -- never
// silently skipped without saying so.
async function buildRmmStatusByHostname(autotaskClientId) {
  if (!dattoRmm.hasDattoCredentials()) return { available: false, byHostname: new Map() };
  const [sites, devices] = await Promise.all([dattoRmm.getAllSites(), dattoRmm.getAllDevices()]);
  const siteUids = new Set(sites.filter((s) => s.autotaskCompanyId === autotaskClientId).map((s) => s.uid));
  if (siteUids.size === 0) return { available: false, byHostname: new Map() };
  const byHostname = new Map();
  for (const device of devices) {
    if (!device.siteUid || !siteUids.has(device.siteUid) || !device.hostname) continue;
    byHostname.set(device.hostname.trim().toLowerCase(), device);
  }
  return { available: true, byHostname };
}

// `checked: false` -- no RMM data available at all for this client, or the
// finding has no extractable hostname (e.g. not an endpoint finding).
// `checked: true, matched: false` -- RMM data was available but no device on
// this client's site(s) matched this hostname.
// `checked: true, matched: true, ...` -- the real, current patch/reboot
// status for that exact device, straight from Datto RMM.
function rmmStatusForFinding(finding, rmmResult) {
  if (!rmmResult.available) return { checked: false };
  const hostname = extractHostname(finding.device);
  if (!hostname) return { checked: false };
  const device = rmmResult.byHostname.get(hostname.toLowerCase());
  if (!device) return { checked: true, matched: false };
  return {
    checked: true,
    matched: true,
    hostname: device.hostname,
    deviceId: device.id,
    online: device.online,
    rebootRequired: device.rebootRequired,
    patchStatus: device.patchStatus,
  };
}

// Pulls any Microsoft KB article number(s) out of free text -- "KB5031354",
// "KB-5031354", "(KB 5031354)" all match. Microsoft's own KB numbering
// convention (6-7 digits) is a well-established external format, not a
// business-specific guess -- unlike everything else cross-referenced on
// this dashboard, there's nothing here that needs confirming against real
// ViCyber data first (the Datto RMM side, below, IS confirmed live).
const KB_NUMBER_RE = /\bKB[\s-]?(\d{6,7})\b/gi;
function extractKbNumbers(text) {
  if (!text) return [];
  return [...String(text).matchAll(KB_NUMBER_RE)].map((m) => m[1]);
}

// Every distinct KB number mentioned anywhere in one finding -- title,
// Recommendation, and every category-specific `details` value (CVE
// ID/Threat/Ref/Impact/Description/Found Location, whichever this
// finding's own sheet carries -- see parse.js/README's own `details` JSON
// column comment). Deduplicated; order of first mention preserved.
function extractKbNumbersFromFinding(finding) {
  const seen = new Set();
  for (const kb of extractKbNumbers(finding.title)) seen.add(kb);
  for (const kb of extractKbNumbers(finding.recommendation)) seen.add(kb);
  for (const value of Object.values(finding.details || {})) {
    for (const kb of extractKbNumbers(value)) seen.add(kb);
  }
  return [...seen];
}

// One device can carry the same KB number more than once (confirmed live --
// e.g. the same Windows security-platform update listed once per release
// channel), each with its own installStatus. Reports the single most
// "advanced" status found for that KB on this device, rather than an
// arbitrary one -- INSTALLED beats APPROVED_PENDING beats NOT_APPROVED, so
// a KB already applied via any channel is never reported as merely pending.
const INSTALL_STATUS_RANK = { INSTALLED: 3, APPROVED_PENDING: 2, NOT_APPROVED: 1 };
function bestPatchMatch(patches) {
  let best = null;
  for (const p of patches) {
    if (!best || (INSTALL_STATUS_RANK[p.installStatus] || 0) > (INSTALL_STATUS_RANK[best.installStatus] || 0)) best = p;
  }
  return best;
}

// `found: false` -- Datto RMM has no record of this KB at all for this
// device. This does NOT mean "not applicable" -- it may just not be in
// Datto's own patch catalogue for this device's OS/software mix -- so
// callers (the narrative prompt) must report it as unconfirmed, never as
// "doesn't apply" or "already handled".
function kbArticleStatusesForDevice(kbNumbers, devicePatches) {
  return kbNumbers.map((kb) => {
    const matches = devicePatches.filter((p) => p.kbArticleId === kb);
    if (matches.length === 0) return { kb, found: false };
    const best = bestPatchMatch(matches);
    return { kb, found: true, title: best.title, installStatus: best.installStatus, rebootRequired: best.rebootRequired, releaseDate: best.releaseDate };
  });
}

// The async, per-report entry point -- wraps rmmStatusForFinding() above
// with a per-device Microsoft KB article cross-check (by request, Dec
// 2026: "whether they are relevant to the device... and whether they are
// now applied... via Datto RMM"). Only fetches a device's own patch list
// (one real Datto RMM call each) for devices that actually have a finding
// mentioning a KB number -- most Endpoint findings don't cite one at all
// (a missing antivirus agent, say), so this never fetches patches for a
// device needlessly. One fetch per distinct device, shared across however
// many of that device's own findings cite a KB number, via patchesByDevice.
async function buildRmmStatusMap(findings, autotaskClientId) {
  const rmmResult = await buildRmmStatusByHostname(autotaskClientId);
  const baseByFinding = new Map(findings.map((f) => [f, rmmStatusForFinding(f, rmmResult)]));
  if (!rmmResult.available) return baseByFinding;

  const kbByFinding = new Map(findings.map((f) => [f, extractKbNumbersFromFinding(f)]));
  const deviceIdsNeeded = new Set();
  for (const f of findings) {
    const status = baseByFinding.get(f);
    if (status.matched && kbByFinding.get(f).length > 0) deviceIdsNeeded.add(status.deviceId);
  }

  const patchesByDevice = new Map();
  await Promise.all(
    [...deviceIdsNeeded].map(async (deviceId) => {
      try {
        patchesByDevice.set(deviceId, await dattoRmm.getDevicePatches(deviceId));
      } catch (err) {
        console.error(`ViCyber Reports: failed to read Datto RMM patches for device ${deviceId}:`, err.message);
        patchesByDevice.set(deviceId, []);
      }
    })
  );

  const result = new Map();
  for (const f of findings) {
    const status = baseByFinding.get(f);
    const kbNumbers = kbByFinding.get(f);
    if (status.matched && kbNumbers.length > 0 && patchesByDevice.has(status.deviceId)) {
      result.set(f, { ...status, kbArticles: kbArticleStatusesForDevice(kbNumbers, patchesByDevice.get(status.deviceId)) });
    } else {
      result.set(f, status);
    }
  }
  return result;
}

module.exports = {
  extractHostname,
  buildRmmStatusByHostname,
  rmmStatusForFinding,
  extractKbNumbers,
  extractKbNumbersFromFinding,
  kbArticleStatusesForDevice,
  buildRmmStatusMap,
};
