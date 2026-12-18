const { get: saasAlertsGet } = require('@dashboard/saasalerts-client');
const saasProtectionRouter = require('@dashboard/saas-protection/server.js');
const { getUdfSystemMatchBySystem } = require('@dashboard/shell/udf-system-matches-db.js');
const { hasDattoEdrCredentials, findLocationMatches } = require('./datto-edr.js');
const { hasAutoElevateCredentials, findCompanyMatch: findAutoElevateMatch } = require('./autoelevate.js');
const { hasHuntressCredentials, findOrganizationMatch: findHuntressMatch } = require('./huntress.js');
const { hasRewstCredentials, findCustomerMatch: findRewstMatch } = require('./rewst.js');
const { hasInkyCredentials, findTeamMatch: findInkyMatch } = require('./inky.js');
const easydmarc = require('@dashboard/easydmarc-client');
const itglueClient = require('@dashboard/itglue-client');
const { hasDarkWebCredentials, findOrganizationMatch: findDarkWebMatch, findDomainMonitorCount } = require('./darkweb.js');

// Resolved once at server start, from the central shell reference table --
// not hardcoded as a literal string, same convention live-reports/server.js
// already established for this exact UDF.
const SAAS_PROTECTION_UDF_NAME = getUdfSystemMatchBySystem('Datto SaaS Protection')?.udf_name || null;

// Pulled out of Client Summary's own server.js (where this originally
// lived) so TC Elite Services -- which needs the SAME "which services are
// active" check for every TC Elite client at once, not just one -- doesn't
// have to duplicate six vendor-matching calls per company. See each
// vendor's own file (./datto-edr.js etc.) for the full confirmed-live
// methodology behind its own findX() match.

// SaaS Alerts' own /reports/customers list has no cache of its own
// (@dashboard/saasalerts-client is a thin pass-through) -- fine for
// Client Summary's original one-company-at-a-time usage, but now that
// TC Elite Services calls findSaasAlertsCustomerId() once per TC Elite
// client in a single page load, that would otherwise refetch the same
// whole-account customer list once per row. Short cache (5 min, same
// convention every other vendor-list cache on this dashboard uses) fixes
// that without risking a genuinely stale mapping for long.
const SAAS_ALERTS_CUSTOMERS_CACHE_TTL_MS = 5 * 60 * 1000;
let saasAlertsCustomersCache = null; // { customers, expiresAt }
let saasAlertsCustomersInFlight = null;

async function getSaasAlertsCustomers(force) {
  if (!force && saasAlertsCustomersCache && Date.now() < saasAlertsCustomersCache.expiresAt) return saasAlertsCustomersCache.customers;
  if (!saasAlertsCustomersInFlight) {
    saasAlertsCustomersInFlight = saasAlertsGet('/reports/customers')
      .then((customers) => {
        saasAlertsCustomersCache = { customers, expiresAt: Date.now() + SAAS_ALERTS_CUSTOMERS_CACHE_TTL_MS };
        return customers;
      })
      .finally(() => {
        saasAlertsCustomersInFlight = null;
      });
  }
  return saasAlertsCustomersInFlight;
}

// Matched by the SaaS Alerts customer's OWN id, resolved via its
// `mappedToPSA` entry for this exact Autotask company, rather than
// name-wildcard matching (which is what the standalone Security Alerts
// page has to fall back on, since it has no Autotask company to start
// from) -- an id match is exact where a name match could coincidentally
// collide. Also used by Client Summary's own Security Alerts section.
async function findSaasAlertsCustomerId(companyId, force) {
  const customers = await getSaasAlertsCustomers(force);
  const match = customers.find((c) => (c.mappedToPSA || []).some((m) => m.product === 'autotaskpsa' && m.mappedTo === String(companyId)));
  return match ? match.id : null;
}

// --- Installed Services --------------------------------------------------
// "Do we have X installed for this client" across a handful of other
// systems, by request -- shown right after Active Contracts on Client
// Summary, and across every row of TC Elite Services. Two sources today:
//   - SaaS Alerts: findSaasAlertsCustomerId() above -- an EXACT id match
//     via SaaS Alerts' own mappedToPSA entry, not a name guess.
//   - Datto SaaS Protection: @dashboard/saas-protection's own
//     findDomainMatch(), a NAME match (no PSA-style id mapping exists on
//     that side) -- "installed: false" below can mean either genuinely not
//     a SaaS Protection client, or a name that didn't line up well enough to
//     match confidently; this can't currently tell those two apart.
// Bullphish ID / Dark Web ID (both ID Agent/Kaseya products, confirmed live
// against the real account's own in-product API docs -- see ./darkweb.js's
// own header comment) share ONE organization match below
// (findDarkWebOrganizationMatch()) -- Bullphish's own subscription flags
// live right on that same OrganizationModel record (subscriptions.
// bullphish_simulation/bullphish_training), so there's no separate
// Bullphish vendor file or API call at all, just a second badge derived
// from the one Dark Web ID match. NOT sourced from @dashboard/tc-elite-
// rollout's own staff-maintained tracker, same "would be circular" reasoning
// the AutoElevate/Huntress comment below already gives. INKY (Email
// Security) DOES now have a live API (confirmed working this session) --
// see ./inky.js's own findTeamMatch(), a NAME match against INKY's own
// Teams list, same reasoning/convention as every other vendor below.
//   - Datto EDR: ./datto-edr.js's own findLocationMatches() -- a NAME match
//     against Datto EDR's own Locations (its per-site/branch unit, synced
//     from Datto RMM), same reasoning as SaaS Protection's match. Shows
//     "not-configured" (not a false "No") until DATTO_EDR_API_KEY/
//     DATTO_EDR_URL are both set, same "quietly not there" convention
//     hasDattoCredentials() already uses for live Datto RMM elsewhere.
// AutoElevate / Huntress: ./autoelevate.js's own findCompanyMatch() and
// ./huntress.js's own findOrganizationMatch() -- real live APIs (CyberFOX's
// Partner API and Huntress's own REST API, both confirmed live against the
// real account), NOT sourced from @dashboard/tc-elite-rollout's own
// staff-maintained rollout data (that tracker is itself what's being
// verified against a real source, by explicit request -- reusing it here
// would be circular).
// UDF-first-then-fallback, by request (same real bug "Sleepy's" surfaced:
// the Autotask company name doesn't equal the real SaaS Protection customer
// name "Sleepys", so the fuzzy findDomainMatch() below missed it entirely
// even though Data Matching's own "Name:SaaS Backups" UDF already had the
// confirmed match on file) -- same "ensure a UDF match is used before a
// direct name match" convention live-reports/server.js's own
// buildSaasProtectionSummary() already established for this exact UDF, just
// not previously wired into this shared helper (so Client Summary AND TC
// Elite Services, which both call buildInstalledServices(), were both
// affected the same way).
async function findSaasProtectionMatch(company) {
  const udfValue = SAAS_PROTECTION_UDF_NAME ? (company.userDefinedFields || []).find((u) => u.name === SAAS_PROTECTION_UDF_NAME)?.value?.trim() || null : null;
  return (udfValue && (await saasProtectionRouter.findDomainMatchExact(udfValue))) || saasProtectionRouter.findDomainMatch(company.companyName);
}

// EasyDMARC: ./packages/easydmarc-client's own getDomainOverview() -- a
// DOMAIN match, not a company-name match like every other vendor above,
// since EasyDMARC has no concept of a customer name at all, only domains
// it tracks. The domain itself comes from @dashboard/itglue-client's own
// resolvePrimaryDomain(company.companyName) -- IT Glue's native Domain
// Tracker + its "Primary Domain" Flexible Asset tag, the SAME resolution
// packages/live-reports/email-domain-protection.js's own Mail/Email Domain
// Protection cards already use. NOT Companies.webAddress (an EARLIER,
// WRONG version of this match used that -- a client's website domain
// isn't necessarily the same domain their mail runs on; corrected by
// request, Dec 2026, after a real case (QSAN) where this surfaced a grey
// "no domain" pill when the real question was "what's actually in IT
// Glue", not "is there a website on file"). "not-configured" until
// EASYDMARC_API_CLIENT_ID/EASYDMARC_API_SECRET are both set, same
// convention as every other vendor; "ambiguous" (company name matches
// more than one real IT Glue organisation) and "no-domain" (no IT Glue
// organisation match at all, or one with no resolvable primary domain)
// are both their own distinct non-green/red states, same reasoning
// Huntress/Dark Web ID's own name-match ambiguity already gets.
async function findEasyDmarcMatch(company) {
  const domainResult = await itglueClient.resolvePrimaryDomain(company.companyName);
  if (domainResult.status === 'ambiguous') return { status: 'ambiguous', candidateCount: (domainResult.matches || []).length };
  if (domainResult.status !== 'ok') return { status: 'no-domain' };
  const overview = await easydmarc.getDomainOverview(domainResult.domain);
  return { status: 'ok', domain: domainResult.domain, installed: overview !== null };
}

// Dark Web ID: ./darkweb.js's own findOrganizationMatch() -- a NAME match
// against Dark Web ID's own Organizations (same reasoning/shape as
// Huntress's own findOrganizationMatch(), including the same distinct
// "ambiguous" state for a multi-location franchise). Called ONCE and shared
// by both the darkWeb and bullphish result keys below -- see this section's
// own header comment for why Bullphish needs no separate match of its own.
async function findDarkWebOrganizationMatch(company) {
  return findDarkWebMatch(company.companyName);
}

// Shapes one findDarkWebOrganizationMatch() result into the darkWeb badge's
// own {status, installed, domainCount} shape -- "installed" means this
// organization has at least one domain actually under watch (see
// darkweb.js's own findDomainMonitorCount() comment), not just an
// organization record existing. The domain-monitor count is a SECOND, live,
// per-organization call (only made for a real match) -- same "fine for
// Client Summary, worth skipping for TC Services' bulk fan-out" reasoning
// SaaS Protection's own billable-seat count uses below, via the same
// `includeDomainMonitorCount` flag.
async function buildDarkWebResult(matchResult, includeDomainMonitorCount) {
  if (matchResult.status === 'none') return { status: 'ok', installed: false };
  if (matchResult.status === 'ambiguous') return { status: 'ambiguous', candidateCount: matchResult.candidateCount };
  const domainCount = includeDomainMonitorCount ? await findDomainMonitorCount(matchResult.organization.id) : null;
  return { status: 'ok', installed: domainCount === null ? true : domainCount > 0, domainCount };
}

// Shapes the SAME findDarkWebOrganizationMatch() result into the bullphish
// badge's own shape -- "installed" here means either subscription flag
// (simulation or training) is true on the matched organization's own
// record; no live Dark Web ID coverage to speak of (status 'none') reads as
// a plain "not installed" the same way every other vendor badge does.
function buildBullphishResult(matchResult) {
  if (matchResult.status === 'none') return { status: 'ok', installed: false };
  if (matchResult.status === 'ambiguous') return { status: 'ambiguous', candidateCount: matchResult.candidateCount };
  const subs = matchResult.organization.subscriptions || {};
  return { status: 'ok', installed: !!(subs.bullphish_simulation || subs.bullphish_training), simulation: !!subs.bullphish_simulation, training: !!subs.bullphish_training };
}

// `includeBillableSeatCount` defaults to true (Client Summary's own
// single-client page, unaffected either way) -- TC Elite Services/TC
// Services passes false, by request ("we aren't showing the billable
// seat count on the TC Services page -- why are we getting this?").
// Confirmed live this was the real cost behind that page's own slowness:
// unlike every other vendor here (one bulk list fetched/cached once, then
// matched in-memory per company), getBillableSeatCount() is a SECOND,
// genuinely live, per-customer API call (not bulk) -- fine for Client
// Summary's one-client-at-a-time page, but a real per-client network call
// multiplied across TC Services' own concurrency-5 fan-out of dozens of
// companies, for a number that page only ever surfaced in a hover
// tooltip, never as visible text.
async function buildInstalledServices(company, { includeBillableSeatCount = true, includeDomainMonitorCount = true } = {}) {
  const [saasAlertsCustomerId, saasProtectionMatch, inkyMatch, dattoEdrMatches, autoElevateMatch, huntressMatch, rewstMatch, easyDmarcResult, darkWebMatch] = await Promise.all([
    findSaasAlertsCustomerId(company.id),
    findSaasProtectionMatch(company),
    hasInkyCredentials() ? findInkyMatch(company.companyName) : Promise.resolve(undefined),
    hasDattoEdrCredentials() ? findLocationMatches(company.companyName) : Promise.resolve(null),
    hasAutoElevateCredentials() ? findAutoElevateMatch(company.companyName) : Promise.resolve(undefined),
    hasHuntressCredentials() ? findHuntressMatch(company.companyName) : Promise.resolve(undefined),
    hasRewstCredentials() ? findRewstMatch(company.companyName) : Promise.resolve(undefined),
    easydmarc.hasCredentials() ? findEasyDmarcMatch(company) : Promise.resolve(undefined),
    hasDarkWebCredentials() ? findDarkWebOrganizationMatch(company) : Promise.resolve(undefined),
  ]);
  // SaaS Protection's own billable-seat count needs a SECOND live call
  // (per-customer /seats, not the bulk /domains list findDomainMatch()
  // already used) -- only made when there's actually a match AND the
  // caller actually wants it, by request ("show the user count or
  // billable seats rather than total seats" -- /domains' own seatsUsed
  // lumps in SharePoint sites/Teams/shared mailboxes alongside real
  // licensed users; confirmed live on a real account, 173 total seat rows
  // there, only 52 actually billable).
  const billableSeatCount =
    saasProtectionMatch && includeBillableSeatCount ? await saasProtectionRouter.getBillableSeatCount(saasProtectionMatch.customerId) : null;
  // darkWeb and bullphish both derive from the SAME findDarkWebOrganizationMatch()
  // call above -- see that function's own comment for why Bullphish needs no
  // match of its own. includeDomainMonitorCount mirrors includeBillableSeatCount's
  // own "skip the second live per-company call on TC Services' bulk fan-out"
  // reasoning -- Dark Web ID's own domain-monitor count is a second, genuinely
  // live, per-organization call, same cost shape as SaaS Protection's seat count.
  const darkWebResult = darkWebMatch === undefined ? { status: 'not-configured' } : await buildDarkWebResult(darkWebMatch, includeDomainMonitorCount);
  const bullphishResult = darkWebMatch === undefined ? { status: 'not-configured' } : buildBullphishResult(darkWebMatch);
  return {
    saasAlerts: { installed: saasAlertsCustomerId !== null },
    saasProtection: saasProtectionMatch
      ? { installed: true, billableSeatCount, backupPercentage: saasProtectionMatch.backupPercentage }
      : { installed: false },
    // "installed" here only means "has a matching INKY Team" -- inkyMatch's
    // own team_label is the best available detail, same reasoning Rewst's
    // own rewstCompanyName detail uses below.
    inky: inkyMatch === undefined ? { status: 'not-configured' } : { status: 'ok', installed: inkyMatch !== null, inkyTeamLabel: inkyMatch ? inkyMatch.team_label : null },
    dattoEdr:
      dattoEdrMatches === null
        ? { status: 'not-configured' }
        : { status: 'ok', installed: dattoEdrMatches.length > 0, locationCount: dattoEdrMatches.length },
    autoElevate: autoElevateMatch === undefined ? { status: 'not-configured' } : { status: 'ok', installed: autoElevateMatch !== null },
    // "ambiguous" is its own status, distinct from "ok"/installed:false --
    // by request ("show these as our Orangy-Yellow colour"), a client
    // whose name matches MORE THAN ONE real Huntress organization
    // (confirmed live for multi-location franchises -- Sleepy's/Lenard's)
    // isn't genuinely unprotected, it's just unresolvable from a name
    // match alone; shown as a distinct warning state rather than a plain
    // red "not installed", see huntress.js's own findOrganizationMatch().
    huntress:
      huntressMatch === undefined
        ? { status: 'not-configured' }
        : huntressMatch.status === 'ambiguous'
          ? { status: 'ambiguous', candidateCount: huntressMatch.candidateCount }
          : {
              status: 'ok',
              installed: huntressMatch.status === 'matched',
              agentsCount: huntressMatch.status === 'matched' ? huntressMatch.organization.agents_count : null,
            },
    // "installed" here only means "has a matching Rewst CSP customer
    // record" -- there's no per-organization connected-integrations list
    // available from the one Rewst workflow this reuses, see
    // ./rewst.js's own comment for why. rewstCompanyName (the matched
    // record's own company_name) is the best available detail for now.
    rewst:
      rewstMatch === undefined
        ? { status: 'not-configured' }
        : { status: 'ok', installed: rewstMatch !== null, rewstCompanyName: rewstMatch ? rewstMatch.company_name : null },
    easyDmarc: easyDmarcResult === undefined ? { status: 'not-configured' } : easyDmarcResult,
    darkWeb: darkWebResult,
    bullphish: bullphishResult,
  };
}

// --- One service at a time, for Client Summary's own progressive pill row -
// Split out of buildInstalledServices() above (which is untouched -- TC
// Elite Services still gets one bulk Promise.all call per company, which is
// what IT needs for its dozens-of-companies-at-once page) so Client
// Summary's own page can fetch each vendor independently and show that
// pill as soon as it answers, rather than the whole row waiting on the
// slowest vendor -- by request, after a real case where SaaS Alerts alone
// could take 60-70+ seconds. See client-summary/client.js's own
// renderInstalledServiceBadges() for the client-side half of this.
//
// Most of these vendor files (autoelevate.js/huntress.js/rewst.js/inky.js/
// datto-edr.js) set no axios timeout of their own at all (only
// @dashboard/saasalerts-client does) -- left that way deliberately there,
// since buildInstalledServices()'s own Promise.all already has no overall
// timeout either and nothing broke it until the SaaS Alerts case above.
// Here, each individual check genuinely needs its own bound, since a hung
// vendor would otherwise leave that ONE pill "loading" forever -- same 20s
// window @dashboard/saasalerts-client's own comment already settled on.
// Bumped to 30s, Dec 2026 -- confirmed live that EasyDMARC's own COLD
// (uncached) getDomainOverview() call genuinely takes 18-22s by itself
// (see @dashboard/easydmarc-client's own getAllDomainsOverview() comment),
// which the plain 20s bound here was clipping on every first check after
// its 10-min cache expires, even with that fetch itself working correctly.
const SERVICE_CHECK_TIMEOUT_MS = 30000;

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Returns `{ result }` on success (same per-key shape buildInstalledServices()
// bundles into its own return object) or `{ timedOut: true, error }` on a
// timeout or any other failure -- by request, a failed check is "unknown",
// never a 500, so the client renders the same grey pill "not configured"
// already uses, not a red "not installed" (which would be actively wrong)
// or a broken page.
async function checkInstalledService(key, company) {
  const run = async () => {
    switch (key) {
      case 'saasAlerts':
        return { installed: (await findSaasAlertsCustomerId(company.id)) !== null };
      case 'saasProtection': {
        const match = await findSaasProtectionMatch(company);
        if (!match) return { installed: false };
        const billableSeatCount = await saasProtectionRouter.getBillableSeatCount(match.customerId);
        return { installed: true, billableSeatCount, backupPercentage: match.backupPercentage };
      }
      case 'inky': {
        if (!hasInkyCredentials()) return { status: 'not-configured' };
        const inkyMatch = await findInkyMatch(company.companyName);
        return { status: 'ok', installed: inkyMatch !== null, inkyTeamLabel: inkyMatch ? inkyMatch.team_label : null };
      }
      case 'dattoEdr': {
        if (!hasDattoEdrCredentials()) return { status: 'not-configured' };
        const matches = await findLocationMatches(company.companyName);
        return { status: 'ok', installed: matches.length > 0, locationCount: matches.length };
      }
      case 'autoElevate': {
        if (!hasAutoElevateCredentials()) return { status: 'not-configured' };
        const match = await findAutoElevateMatch(company.companyName);
        return { status: 'ok', installed: match !== null };
      }
      case 'huntress': {
        if (!hasHuntressCredentials()) return { status: 'not-configured' };
        const match = await findHuntressMatch(company.companyName);
        if (match.status === 'ambiguous') return { status: 'ambiguous', candidateCount: match.candidateCount };
        return { status: 'ok', installed: match.status === 'matched', agentsCount: match.status === 'matched' ? match.organization.agents_count : null };
      }
      case 'rewst': {
        if (!hasRewstCredentials()) return { status: 'not-configured' };
        const match = await findRewstMatch(company.companyName);
        return { status: 'ok', installed: match !== null, rewstCompanyName: match ? match.company_name : null };
      }
      case 'easyDmarc': {
        if (!easydmarc.hasCredentials()) return { status: 'not-configured' };
        return findEasyDmarcMatch(company);
      }
      case 'darkWeb': {
        if (!hasDarkWebCredentials()) return { status: 'not-configured' };
        const match = await findDarkWebOrganizationMatch(company);
        return buildDarkWebResult(match, true);
      }
      case 'bullphish': {
        if (!hasDarkWebCredentials()) return { status: 'not-configured' };
        const match = await findDarkWebOrganizationMatch(company);
        return buildBullphishResult(match);
      }
      default:
        throw new Error(`Unknown service check "${key}".`);
    }
  };
  try {
    return { result: await withTimeout(run(), SERVICE_CHECK_TIMEOUT_MS) };
  } catch (err) {
    return { timedOut: true, error: err.message };
  }
}

// getSaasAlertsCustomers() is also exported (not just the two functions
// above) -- Live Reports reuses it directly for a NAME match against this
// same 5-min-cached list (it has no Autotask company/id to resolve from,
// only a Datto RMM site name -- see live-reports/server.js's own
// buildSaasAlertsSummary() comment), rather than re-fetching the same
// whole-account customer list a third way.
module.exports = { findSaasAlertsCustomerId, buildInstalledServices, checkInstalledService, getSaasAlertsCustomers };
