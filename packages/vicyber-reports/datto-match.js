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
    online: device.online,
    rebootRequired: device.rebootRequired,
    patchStatus: device.patchStatus,
  };
}

module.exports = { extractHostname, buildRmmStatusByHostname, rmmStatusForFinding };
