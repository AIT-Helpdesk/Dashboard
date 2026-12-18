const axios = require('axios');

// Kaseya Dark Web ID's own partner API -- confirmed live this session
// against the real account's own in-product Swagger docs (Help -> API
// Documentation, only visible once "Permit access to web services" is
// enabled for the partner admin account) -- base host
// https://secure.darkwebid.com, HTTP Basic Auth (DARKWEBID_API_USERNAME/
// PASSWORD, already in .env), plus IP whitelisting on Kaseya's side
// (confirmed the dev server's own egress IP is already whitelisted).
// GET /services/v2/organization is the organization (= client) list --
// response shape confirmed from the real docs: { data: [OrganizationModel],
// meta: Pagination }, OrganizationModel carrying id/uuid/title/status/
// industry/employee_count/subscriptions (subscriptions.bullphish_simulation/
// bullphish_training -- Bullphish's own subscription flags live right on
// this SAME record, so Bullphish needs no separate vendor file/API call at
// all, see ./bullphish.js... actually no separate file exists; see
// installed-services.js's own comment on reusing findDarkWebOrganizationMatch()
// for both badges).
//
// A failed-login 429 ("Too many failed login attempts... try again in 5
// hours 45 minutes or reset your password") was hit live while probing
// wrong (pre-doc) URLs this session -- confirmed this IS a real per-
// credential throttle on Kaseya's side, not a generic rate limit, so a
// wrong password here can lock the account out for hours. Never add a
// retry-on-401/429 loop to this file the way request() helpers elsewhere
// on this dashboard sometimes do (e.g. @dashboard/easydmarc-client's own
// token-refresh retry) -- a single failed auth attempt should surface as
// an error immediately, not retry and risk tripping the lockout further.
const { DARKWEBID_API_USERNAME: USERNAME, DARKWEBID_API_PASSWORD: PASSWORD } = process.env;
const BASE_URL = 'https://secure.darkwebid.com';

function hasDarkWebCredentials() {
  return Boolean((USERNAME || '').trim() && (PASSWORD || '').trim());
}

async function darkWebGet(path, params) {
  const res = await axios.get(`${BASE_URL}${path}`, {
    auth: { username: USERNAME, password: PASSWORD },
    headers: { Accept: 'application/json' },
    params,
  });
  return res.data;
}

// Walks `page`/`limit` (confirmed real query params, limit max 200) until
// every organization is collected, guarded by the response's own
// `meta.total`/`meta.last_page` -- same "small enough to just fetch whole"
// shape as every other vendor integration here (Huntress/AutoElevate/Rewst).
// Cached (20-min TTL, same convention as the rest of them).
const PAGE_SIZE = 200;
const CACHE_TTL_MS = 20 * 60 * 1000;
let cache = null; // { organizations, expiresAt }
let inFlight = null;

async function fetchAllOrganizations() {
  const items = [];
  let page = 1;
  for (;;) {
    const data = await darkWebGet('/services/v2/organization', { page, limit: PAGE_SIZE });
    const pageItems = data.data || [];
    items.push(...pageItems);
    const lastPage = data.meta?.last_page ?? page;
    if (page >= lastPage || pageItems.length === 0) break;
    page += 1;
  }
  return items;
}

async function getOrganizations(force) {
  if (!force && cache && Date.now() < cache.expiresAt) return cache.organizations;
  if (!inFlight) {
    inFlight = fetchAllOrganizations()
      .then((organizations) => {
        cache = { organizations, expiresAt: Date.now() + CACHE_TTL_MS };
        return organizations;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

// Same &/and-normalize + bidirectional-contains matching every other
// cross-vendor name lookup on this dashboard uses (see
// @dashboard/saas-protection's own findDomainMatch() for the full
// reasoning, or ./huntress.js's own normalize() -- duplicated here rather
// than shared, same "small pure helper, independent copy per file"
// convention this dashboard already follows for these).
function normalize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/\s*&\s*/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Returns { status: 'matched', organization } | { status: 'none' } |
// { status: 'ambiguous', candidateCount } -- same distinct "ambiguous"
// state Huntress's own findOrganizationMatch() uses, for the same reason
// (a multi-location franchise can genuinely have several real Dark Web ID
// organizations, not zero coverage).
async function findOrganizationMatch(companyName, force) {
  const organizations = await getOrganizations(force);
  const normCompany = normalize(companyName);
  if (!normCompany) return { status: 'none' };
  const pool = organizations.filter((o) => {
    const n = normalize(o.title);
    if (!n) return false;
    return n === normCompany || n.includes(normCompany) || normCompany.includes(n);
  });
  if (pool.length === 0) return { status: 'none' };
  if (pool.length > 1) return { status: 'ambiguous', candidateCount: pool.length };
  return { status: 'matched', organization: pool[0] };
}

// GET /services/v2/monitor/{organization_id}/domain -- confirmed real path
// from the in-product docs (List domain monitors). "Installed" for Dark Web
// ID itself means this organization has at least one domain actually under
// watch, not just an organization record existing -- same reasoning
// ./datto-edr.js's own findLocationMatches() uses (an org/site record alone
// doesn't confirm monitoring is actually configured). Response shape for
// this one operation wasn't confirmed from the docs (only the endpoint path
// and its "List domain monitors" summary were available) -- read
// defensively (data.data array if present, else data itself if it's
// already an array) rather than assuming an exact field shape, and treat
// anything else as "couldn't tell" (null) rather than guessing a count.
async function findDomainMonitorCount(organizationId) {
  const data = await darkWebGet(`/services/v2/monitor/${organizationId}/domain`);
  if (Array.isArray(data)) return data.length;
  if (Array.isArray(data?.data)) return data.data.length;
  return null;
}

module.exports = { hasDarkWebCredentials, getOrganizations, findOrganizationMatch, findDomainMonitorCount };
