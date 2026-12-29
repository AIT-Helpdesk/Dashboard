const axios = require('axios');

// IT Glue's documentation/asset-management API -- a wholly separate system
// from Autotask, mirroring @dashboard/ingram-client/@dashboard/saasalerts-client's
// shape (thin get() wrapper, auth + base URL baked in once here).
//
// Region matters: IT Glue has separate regional API hosts (api.itglue.com,
// api.eu.itglue.com, api.au.itglue.com) -- confirmed against the real
// account this dashboard is for, which is api.au.itglue.com. Configurable
// via env rather than hardcoded, in case that ever needs to change.
const { ITGLUE_API_KEY: API_KEY, ITGLUE_API_BASE: BASE_URL, ITGLUE_WEB_BASE_URL: WEB_BASE_URL } = process.env;

// Auth is a plain `x-api-key` header, not Bearer/Basic -- confirmed against
// the real API.
async function get(path, params) {
  const res = await axios.get(`${BASE_URL}${path}`, {
    headers: { 'x-api-key': API_KEY },
    params,
  });
  return res.data;
}

// Write support, by request (packages/live-reports' own Email Domain
// Protection card -- adding/marking a client's primary domain in IT
// Glue's native Domains feature). Standard JSON:API body shape (same
// {data: {type, attributes}} envelope every IT Glue resource uses) --
// content-type has to be the real vnd.api+json media type, not plain
// json, or the real API rejects the write.
async function patch(path, body) {
  const res = await axios.patch(`${BASE_URL}${path}`, body, {
    headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/vnd.api+json' },
  });
  return res.data;
}
async function post(path, body) {
  const res = await axios.post(`${BASE_URL}${path}`, body, {
    headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/vnd.api+json' },
  });
  return res.data;
}

// "Primary Domain" Flexible Asset helpers -- shared here (not left living
// in just one consumer package) because BOTH @dashboard/live-reports (Mail
// Domain Protection DNS Check's own primary-domain resolution + its own
// "Set this Domain as Primary" checkbox) and @dashboard/domain-itglue-gap
// (its own "clients missing a Primary Domain" section) need to agree on
// exactly the same Flexible Asset Type/trait, by request ("no longer using
// the Notes field... Use the Flexible Asset instead"). Confirmed live
// against this account: a Flexible Asset Type named "Primary Domain"
// exists, with one Tag-type trait field, `primary-domain-tag`, pointing at
// a real record in IT Glue's native Domains feature; the write shape here
// (traits keyed by the trait's own name, value = the tagged resource's
// plain id) is confirmed live too (tested against a real client, iCar).
const PRIMARY_DOMAIN_ASSET_TYPE_NAME = 'Primary Domain';
const PRIMARY_DOMAIN_TRAIT_NAME = 'primary-domain-tag';
let primaryDomainTypeIdCache = null;

// Resolved by name once and cached, same "no hardcoded id" convention
// every other picklist/UDF lookup on this dashboard already follows --
// fetches the full type list (24 total on this account) and matches
// client-side rather than trusting an unconfirmed `filter[name]` semantics
// on this endpoint.
async function getPrimaryDomainAssetTypeId() {
  if (primaryDomainTypeIdCache) return primaryDomainTypeIdCache;
  const res = await get('/flexible_asset_types', { 'page[size]': 1000 });
  const match = (res.data || []).find((t) => (t.attributes.name || '').trim().toLowerCase() === PRIMARY_DOMAIN_ASSET_TYPE_NAME.toLowerCase());
  primaryDomainTypeIdCache = match ? match.id : null; // null -- Type genuinely doesn't exist; treated as "nothing tagged yet", not a hard error.
  return primaryDomainTypeIdCache;
}

// Reads whichever domain (if any) this one organisation's own "Primary
// Domain" Flexible Asset record currently tags. A Tag-type trait reads
// back as `{type, values: [{id, name, ...}]}` (confirmed live) even though
// it's a single-value tag on this asset type -- only `values[0]` is used.
async function getPrimaryDomainForOrganization(organizationId) {
  const typeId = await getPrimaryDomainAssetTypeId();
  if (!typeId) return null;
  const res = await get('/flexible_assets', { 'filter[flexible-asset-type-id]': typeId, 'filter[organization-id]': organizationId, 'page[size]': 1 });
  const record = res.data?.[0];
  const tagged = record?.attributes?.traits?.[PRIMARY_DOMAIN_TRAIT_NAME]?.values?.[0];
  if (!tagged?.name) return null;
  return { id: String(tagged.id), name: tagged.name };
}

// Every organisation id that ALREADY has a Primary Domain tagged -- one
// bulk paginated fetch (there are only ever a handful of these records on
// the whole account so far) rather than one call per organisation, for
// @dashboard/domain-itglue-gap's own "clients missing a Primary Domain"
// section.
async function getAllPrimaryDomainTaggedOrganizationIds() {
  const typeId = await getPrimaryDomainAssetTypeId();
  const ids = new Set();
  if (!typeId) return ids;
  let page = 1;
  for (;;) {
    const res = await get('/flexible_assets', { 'filter[flexible-asset-type-id]': typeId, 'page[size]': 1000, 'page[number]': page });
    for (const record of res.data || []) {
      const tagged = record.attributes?.traits?.[PRIMARY_DOMAIN_TRAIT_NAME]?.values?.[0];
      if (tagged) ids.add(String(record.attributes['organization-id']));
    }
    const nextPage = res.meta?.['next-page'];
    if (!nextPage) break;
    page = nextPage;
  }
  return ids;
}

// Every organisation's own tagged Primary Domain NAME (not just whether
// one exists) -- same one bulk paginated fetch as
// getAllPrimaryDomainTaggedOrganizationIds() above, just keeping the
// actual tagged domain instead of discarding it. For
// @dashboard/domain-itglue-gap's own "Email Domain Mismatch" check, by
// request ("only do this match for nominated primary domains in IT
// Glue") -- that check only ever runs against the ONE domain an
// organisation has actually nominated as primary, not every domain it
// happens to own.
async function getAllPrimaryDomainsByOrganizationId() {
  const typeId = await getPrimaryDomainAssetTypeId();
  const map = new Map();
  if (!typeId) return map;
  let page = 1;
  for (;;) {
    const res = await get('/flexible_assets', { 'filter[flexible-asset-type-id]': typeId, 'page[size]': 1000, 'page[number]': page });
    for (const record of res.data || []) {
      const tagged = record.attributes?.traits?.[PRIMARY_DOMAIN_TRAIT_NAME]?.values?.[0];
      if (tagged?.name) map.set(String(record.attributes['organization-id']), tagged.name);
    }
    const nextPage = res.meta?.['next-page'];
    if (!nextPage) break;
    page = nextPage;
  }
  return map;
}

// Creates or updates this organisation's own "Primary Domain" Flexible
// Asset record to tag `domainId` -- one record per organisation (upsert,
// never a second one).
async function setPrimaryDomain(organizationId, domainId) {
  const typeId = await getPrimaryDomainAssetTypeId();
  if (!typeId) {
    throw new Error(`No Flexible Asset Type named "${PRIMARY_DOMAIN_ASSET_TYPE_NAME}" exists in IT Glue -- cannot tag a Primary Domain.`);
  }
  const existing = await get('/flexible_assets', { 'filter[flexible-asset-type-id]': typeId, 'filter[organization-id]': organizationId, 'page[size]': 1 });
  const record = existing.data?.[0];
  const traits = { [PRIMARY_DOMAIN_TRAIT_NAME]: domainId };
  if (record) {
    await patch(`/flexible_assets/${record.id}`, { data: { type: 'flexible-assets', attributes: { traits } } });
  } else {
    await post('/flexible_assets', { data: { type: 'flexible-assets', attributes: { 'organization-id': organizationId, 'flexible-asset-type-id': typeId, traits } } });
  }
}

// Resolves ONE Autotask Client's own IT Glue organisation page URL by
// name -- promoted here (not left living in just one consumer package)
// because @dashboard/client-summary and @dashboard/client-activity both
// need the exact same single-client lookup, for their own "Open in IT
// Glue" option next to the Client Name. Same "filter[name] does a
// partial/contains match, so fall back to an exact (case-insensitive)
// match among the hits, never guess past an ambiguous one" convention
// @dashboard/live-reports/email-domain-protection.js's own
// resolveOrganization() already established for exactly this kind of
// lookup. No stored id mapping -- resolved fresh every call, same as
// every other Autotask<->IT Glue name match on this dashboard. IT Glue
// has no "resource-url" on organisations (confirmed live, same finding
// @dashboard/domain-itglue-gap/itglue-domains.js's own
// fetchOrganizationUrlsByName() already documents), so the URL is built
// from ITGLUE_WEB_BASE_URL + "/" + the org's own id.
async function resolveOrganizationUrlByName(name) {
  if (!WEB_BASE_URL || !name) return null;
  const res = await get('/organizations', { 'filter[name]': name, 'page[size]': 10 });
  const matches = res.data || [];
  if (matches.length === 0) return null;
  const org = matches.length === 1 ? matches[0] : matches.find((o) => (o.attributes.name || '').trim().toLowerCase() === name.trim().toLowerCase());
  return org ? `${WEB_BASE_URL}/${org.id}` : null;
}

// Cached, batch wrapper around resolveOrganizationUrlByName() above, for any
// page attaching an IT Glue org link to a whole list of rows at once --
// extracted here (Dec 2026) so the dashboard-wide "choice of Autotask or
// IT Glue" client-name-link rollout doesn't re-implement this same
// Map+TTL cache per page the way Contract Checks and Orders Manager each
// already had to. 60min TTL, same convention those two pages' own
// clientLinkCache/itGlueLinkCache already used.
const ORG_URL_CACHE_TTL_MS = 60 * 60 * 1000;
const orgUrlCache = new Map(); // name -> { url, expiresAt }
async function resolveOrganizationUrlByNameCached(name) {
  if (!name) return null;
  const cached = orgUrlCache.get(name);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  const url = await resolveOrganizationUrlByName(name).catch(() => null);
  orgUrlCache.set(name, { url, expiresAt: Date.now() + ORG_URL_CACHE_TTL_MS });
  return url;
}

// Small local concurrency limiter -- deliberately not imported from
// @dashboard/autotask-client's own mapWithConcurrency, to keep this package
// independent of that one.
async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Attaches `.itGlueOrgUrl` to every row, resolved (cached, concurrency-
// limited to 3 -- same ceiling @dashboard/autotask-client's own thread-
// threshold convention uses elsewhere) by each row's own client/company
// name, via `getName(row)`. Mutates and returns `rows`.
async function attachItGlueOrgUrls(rows, getName) {
  const names = [...new Set(rows.map(getName).filter(Boolean))];
  const urls = await mapWithLimit(names, 3, resolveOrganizationUrlByNameCached);
  const urlByName = new Map(names.map((name, i) => [name, urls[i]]));
  for (const row of rows) {
    const name = getName(row);
    row.itGlueOrgUrl = (name && urlByName.get(name)) || null;
  }
  return rows;
}

// Same "lower-case, trim, strip a trailing dot" normalisation
// @dashboard/domain-itglue-gap's own itglue-domains.js already established
// for comparing a domain name against IT Glue's.
function normalizeDomainName(name) {
  return (name || '').trim().toLowerCase().replace(/\.$/, '');
}

// Every domain on the account, grouped by its own organisation -- one bulk
// `GET /domains` fetch (confirmed live by @dashboard/domain-itglue-gap: it
// returns across every organisation, no per-org looping needed, and the
// whole account fits in one request at IT Glue's own max page size).
// Promoted here (not left living in just @dashboard/domain-itglue-gap) for
// @dashboard/supplier-reconcile's own EasyDMARC reconciliation, which needs
// the exact same "which organisation, if any, has this domain on file"
// lookup, by request (Nov 2026) -- "look up the domain in IT Glue".
const ITGLUE_DOMAINS_PAGE_SIZE = 1000;
async function fetchAllDomainsGroupedByOrg() {
  const rows = [];
  let page = 1;
  for (;;) {
    const res = await get('/domains', { 'page[size]': ITGLUE_DOMAINS_PAGE_SIZE, 'page[number]': page });
    for (const d of res.data || []) {
      if (d.attributes?.name && d.attributes?.['organization-id']) {
        rows.push({
          id: d.id,
          name: d.attributes.name,
          organizationId: String(d.attributes['organization-id']),
          organizationName: d.attributes['organization-name'] || null,
          expiresOn: d.attributes['expires-on'] || null,
        });
      }
    }
    const nextPage = res.meta?.['next-page'];
    if (!nextPage) break;
    page = nextPage;
  }
  return rows;
}

// Resolves ONE organisation by name, returning the FULL organisation
// object (with its real numeric id) -- same "filter[name] does a
// partial/contains match, fall back to an exact case-insensitive match
// among the hits, never guess past an ambiguous one" convention as
// resolveOrganizationUrlByName() above, which @dashboard/live-reports'
// own email-domain-protection.js independently arrived at too (its own
// resolveOrganization(), not shared from here until now). Promoted here
// for @dashboard/client-summary's own "TPP -> IT Glue domains" lookup
// (Dec 2026), which needs the real id for a follow-up per-organisation
// call (listing its domains) that a URL alone can't support.
async function resolveOrganization(name) {
  const res = await get('/organizations', { 'filter[name]': name, 'page[size]': 10 });
  const matches = res.data || [];
  if (matches.length === 0) return { status: 'not-found' };
  if (matches.length === 1) return { status: 'ok', organization: matches[0] };
  const exact = matches.find((o) => (o.attributes.name || '').toLowerCase() === name.toLowerCase());
  if (exact) return { status: 'ok', organization: exact };
  return { status: 'ambiguous', matches };
}

// This one organisation's own domains, from IT Glue's NATIVE Domains
// feature -- what this codebase's own comments colloquially call its
// "Domain Tracker" (there is no Flexible Asset Type by that name;
// confirmed live, Dec 2026, against the real account's full Flexible
// Asset Type list). Same call shape as email-domain-protection.js's own
// getDomains(), promoted here for the same reason resolveOrganization()
// above was.
async function getDomains(organizationId) {
  const res = await get(`/organizations/${organizationId}/relationships/domains`, { 'page[size]': 200 });
  return (res.data || []).map((d) => ({ id: d.id, name: d.attributes.name, notes: d.attributes.notes || '' }));
}

// The only remaining IMPLICIT primary-domain tier, once a Flexible Asset
// tag isn't set -- an org with exactly one domain on file needs no
// explicit Primary tag to be unambiguous. Anything else (0, or >1 with no
// Flexible Asset tag) is genuinely unresolved. Promoted here from
// email-domain-protection.js's own original copy, alongside
// resolveOrganization()/getDomains() above, for resolvePrimaryDomain()
// below.
function findPrimaryDomainFallback(domains) {
  return domains.length === 1 ? domains[0] : null;
}

// One client's real email/DNS domain, by COMPANY NAME (not Autotask's own
// Companies.webAddress, which is the client's WEBSITE and isn't
// necessarily the same domain their mail runs on) -- the same resolution
// order email-domain-protection.js's own getStatus() already established
// for Mail/Email Domain Protection (an explicit "Primary Domain" Flexible
// Asset tag, else the one-and-only domain on file if there's no ambiguity),
// promoted here so any OTHER vendor check needing "this client's real
// domain" (first consumer: @dashboard/client-summary's own EasyDMARC
// badge, Dec 2026 -- it was wrongly using Companies.webAddress before)
// doesn't have to re-derive it or guess from an unrelated field.
// `status`: 'ok' (domain resolved), 'not-found' (no IT Glue organisation
// matches this name at all), 'ambiguous' (name matches more than one real
// IT Glue organisation, matches: [...] -- same "can't tell which one"
// state Huntress/Dark Web ID's own name matches already surface
// elsewhere), or 'needs-domain' (organisation found, but no Primary tag
// AND more than one domain on file, so which one is primary is genuinely
// unresolved without a human picking).
async function resolvePrimaryDomain(companyName) {
  const orgResult = await resolveOrganization(companyName);
  if (orgResult.status !== 'ok') return { status: orgResult.status, matches: orgResult.matches };
  const organizationId = orgResult.organization.id;
  const domains = await getDomains(organizationId);
  const flexAssetPrimary = await getPrimaryDomainForOrganization(organizationId);
  const primary = flexAssetPrimary || findPrimaryDomainFallback(domains);
  if (!primary) return { status: 'needs-domain', organizationId, domains };
  // `domains` (the full list, not just the resolved one) rides along on
  // the 'ok' case too -- email-domain-protection.js's own getStatus() needs
  // it for client.js's override picker, and returning it here means that
  // caller doesn't need a second getDomains() call to get it.
  return { status: 'ok', domain: primary.name, organizationId, domainId: primary.id, domains, primarySource: flexAssetPrimary ? 'flexible-asset' : 'single-domain' };
}

module.exports = {
  get,
  patch,
  post,
  getPrimaryDomainAssetTypeId,
  getPrimaryDomainForOrganization,
  getAllPrimaryDomainTaggedOrganizationIds,
  getAllPrimaryDomainsByOrganizationId,
  setPrimaryDomain,
  resolveOrganizationUrlByName,
  attachItGlueOrgUrls,
  resolveOrganization,
  getDomains,
  findPrimaryDomainFallback,
  resolvePrimaryDomain,
  normalizeDomainName,
  fetchAllDomainsGroupedByOrg,
};
