// EasyDMARC's official public API (developers.easydmarc.com) -- confirmed
// live, directly against the real account, before this file existed. This
// is a SEPARATE product surface from the account-console/touchpoint APIs
// EasyDMARC's own web app uses, which only accept a user's own browser
// OAuth session -- those were tried first (via an interactive MCP
// connection) and confirmed to 401 a client_credentials token outright.
// This public API is the one actually meant for unattended server use.
//
// EASYDMARC_API_CLIENT_ID/EASYDMARC_API_SECRET already sit in .env (added
// by hand previously, surfaced to this feature by "I have this in .env ...
// Have you tried this?") -- confirmed live this session to be a real,
// correctly-scoped client_credentials app for exactly this API.
const axios = require('axios');

const { EASYDMARC_API_CLIENT_ID: CLIENT_ID, EASYDMARC_API_SECRET: CLIENT_SECRET } = process.env;
const BASE_URL = 'https://api2.easydmarc.com';

// Same "quietly not there" convention every other vendor credential check on
// this dashboard uses (hasHuntressCredentials(), hasRewstCredentials(), etc)
// -- lets a caller show "not-configured" instead of a false "No" when these
// two env vars simply aren't set yet.
function hasCredentials() {
  return !!(CLIENT_ID && CLIENT_SECRET);
}

let tokenCache = null; // { token, organizationId, expiresAt }

// Token lifetime is short (expires_in: 300s / 5 minutes, confirmed live --
// EasyDMARC's own docs say refresh isn't supported, always request a fresh
// one) -- same early-refresh convention as this dashboard's other OAuth-
// backed clients (packages/datto-rmm/lib.js), just a much smaller margin
// to match the much shorter lifetime.
async function fetchOAuthToken() {
  const res = await axios.post(
    `${BASE_URL}/auth/token`,
    new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'client_credentials' }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  const expiresIn = Number(res.data.expires_in ?? 300);
  // The token's own JWT payload carries this credential's organizationId
  // claim directly (confirmed live by decoding one) -- reading it from
  // there means this client never has to hardcode, or separately resolve,
  // which EasyDMARC organization this credential belongs to.
  const payload = JSON.parse(Buffer.from(res.data.access_token.split('.')[1], 'base64').toString('utf8'));
  tokenCache = {
    token: res.data.access_token,
    organizationId: payload.organization_id,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  };
  return tokenCache;
}

async function getToken() {
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache;
  return fetchOAuthToken();
}

async function request(method, path, { params, data } = {}, retried = false) {
  const { token } = await getToken();
  try {
    const res = await axios.request({ method, url: `${BASE_URL}${path}`, params, data, headers: { Authorization: `Bearer ${token}` } });
    return res.data;
  } catch (err) {
    if (err.response?.status === 401 && !retried) {
      tokenCache = null;
      return request(method, path, { params, data }, true);
    }
    throw err;
  }
}

// This account's organization is "migrated" (confirmed live -- workspaces
// exist, and /v1/domains/overview 422s with "workspaceId is required... for
// migrated organizations" when it's left out), so every domain lives inside
// one of a handful of workspaces, not directly under the organization.
// There's no "which workspace is this domain in" lookup (/v1/domains/search
// is still marked as under construction in the public OpenAPI spec), so
// listing every workspace's own domains and matching by name (below) is the
// only way -- same as EasyDMARC's own account switcher does it.
async function listWorkspaces() {
  const { organizationId } = await getToken();
  const items = [];
  let page = 1;
  const pageSize = 100;
  for (;;) {
    const data = await request('GET', '/v1/workspaces', { params: { organizationId, page, pageSize } });
    items.push(...(data.items || []));
    if (items.length >= (data.totalCount ?? items.length)) break;
    page += 1;
  }
  return items;
}

function formatDate(d) {
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

// A trailing 30-day window, same "recent activity" reasoning as every
// other vendor card on this page. endDate is yesterday (UTC), not today --
// the API 422s on an endDate past ITS OWN notion of "today", which
// (confirmed live) can read a day behind this server's local clock
// depending on timezone, so backing off by a day avoids a flaky boundary
// rather than guessing the gateway's exact cutover.
function defaultDateRange() {
  const end = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  return { startDate: formatDate(start), endDate: formatDate(end) };
}

async function listDomainsOverviewForWorkspace(workspaceId, dateRange) {
  const { organizationId } = await getToken();
  const results = [];
  let page = 1;
  for (;;) {
    const data = await request('POST', '/v1/domains/overview', {
      data: { organizationId, workspaceId, ...dateRange, page, pageSize: 100 },
    });
    results.push(...(data.data || []));
    if (!data.meta?.hasNextPage) break;
    page += 1;
  }
  return results;
}

// Every domain across every workspace, cached a short while -- same TTL-
// cache convention other pages' own warm caches already use. There are
// only a handful of workspaces/~30 domains total on this account, so
// refetching all of them is cheap ONCE it's running, but the fetch itself
// is genuinely slow (confirmed live, 18-22 seconds -- token + every
// workspace + every workspace's own paginated domain-overview list) --
// means one cache serves every client's own Mail Domain Protection
// Monitoring/EasyDMARC badge lookup instead of a live call per client per
// report. `inFlight` de-dupes concurrent callers onto the SAME promise
// (same pattern darkweb.js/huntress.js's own getOrganizations() already
// use) -- confirmed live this was a real bug, not hypothetical: without
// it, every call that lands before the first slow fetch finishes kicks
// off its OWN redundant 18-22s fetch, each independently racing (and
// often losing) Client Summary's own 20s per-vendor-check timeout, even
// though they'd all resolve to the exact same data once cached.
const ALL_DOMAINS_TTL_MS = 10 * 60 * 1000;
let allDomainsCache = null; // { data: Map<domainNameLower, overview>, expiresAt }
let inFlight = null;

async function getAllDomainsOverview(force) {
  if (!force && allDomainsCache && Date.now() < allDomainsCache.expiresAt) return allDomainsCache.data;
  if (!inFlight) {
    inFlight = (async () => {
      const dateRange = defaultDateRange();
      const workspaces = await listWorkspaces();
      const perWorkspace = await Promise.all(workspaces.map((w) => listDomainsOverviewForWorkspace(w.id, dateRange)));
      const map = new Map();
      perWorkspace.flat().forEach((d) => map.set((d.domainName || '').toLowerCase(), d));
      allDomainsCache = { data: map, expiresAt: Date.now() + ALL_DOMAINS_TTL_MS };
      return map;
    })().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

function buildDayRange(start, end) {
  const days = [];
  const cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  while (cur <= last) {
    days.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return days;
}

// DMARC aggregate (RUA) reports -- a SEPARATE EasyDMARC endpoint from
// getDomainOverview() above (confirmed live against the real account,
// under this same client_credentials token -- unlike the account-console/
// touchpoint APIs this file's own top comment already ruled out, this one
// didn't 401 it). Gives a day-by-day volume trend (dmarc-capable/non-
// compliant/threat-unknown/forwarded) and the real mail providers
// ("reporters") that sent DMARC aggregate reports back for this domain --
// neither available from the overview endpoint. By request ("Volume trend
// over time" / "Top reporters", chosen over a subdomain breakdown and over
// leaving the page as it was).
const AGGREGATE_TTL_MS = 10 * 60 * 1000;
const aggregateCache = new Map(); // domainNameLower -> { data, expiresAt }

async function getDmarcAggregateOverview(domainName) {
  const needle = (domainName || '').trim().toLowerCase();
  if (!needle) return null;
  const cached = aggregateCache.get(needle);
  if (cached && Date.now() < cached.expiresAt) return cached.data;

  const { organizationId } = await getToken();
  const end = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  const res = await request('POST', '/pf/v1/tools/dmarc/aggregate-reports/overview', {
    data: { organizationId, from: formatDate(start), to: formatDate(end), groupBy: 'day', domainNames: [needle] },
  });
  const d = res.data || {};

  // Each series (dmarcCapable/noneCompliant/threatUnknown/forwarded) is its
  // own sparse array -- only days with a non-zero count appear at all, and
  // different series cover different days. Normalized here into one dense
  // day-by-day array (zero-filled) so the chart never has to special-case
  // a missing day.
  const toMap = (arr) => new Map((arr || []).map((r) => [r.start_date, r.qty]));
  const dmarcCapableMap = toMap(d.dmarcCapable);
  const nonCompliantMap = toMap(d.noneCompliant);
  const threatUnknownMap = toMap(d.threatUnknown);
  const forwardedMap = toMap(d.forwarded);
  const volumeByDay = buildDayRange(start, end).map((date) => ({
    date,
    dmarcCapable: dmarcCapableMap.get(date) || 0,
    nonCompliant: nonCompliantMap.get(date) || 0,
    threatUnknown: threatUnknownMap.get(date) || 0,
    forwarded: forwardedMap.get(date) || 0,
  }));

  const reporters = (d.reporters || []).map((r) => ({ name: r.org_name, count: r.count })).sort((a, b) => b.count - a.count);

  const result = { volumeByDay, reporters };
  aggregateCache.set(needle, { data: result, expiresAt: Date.now() + AGGREGATE_TTL_MS });
  return result;
}

// The one function callers actually need -- everything above is plumbing.
// Returns the real DomainOverview for `domainName` (already camelCased by
// the API itself -- dmarc/spf/dkim/bimi each 'valid'|'warning'|'no-record',
// policy 'none'|'quarantine'|'reject', dmarcCompliance.overallCompliance a
// real 0-100 score), or null if this domain isn't tracked in EasyDMARC at
// all -- a genuinely different state from an error, callers should tell
// the two apart rather than treat "not found" as a failure.
async function getDomainOverview(domainName) {
  const needle = (domainName || '').trim().toLowerCase();
  if (!needle) return null;
  const map = await getAllDomainsOverview();
  return map.get(needle) || null;
}

module.exports = { getDomainOverview, getAllDomainsOverview, listWorkspaces, getDmarcAggregateOverview, hasCredentials };
