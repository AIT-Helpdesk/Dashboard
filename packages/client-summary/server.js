const express = require('express');
const {
  getClient,
  listAll,
  fetchByFieldIn,
  parseWildcard,
  getPicklistLabels,
  getContractUrl,
  getCompanyUrl,
  getTicketUrl,
  resolveResourceName,
  todayAestKey,
  aestToUtcIso,
  excludeMonitoringAlerts,
} = require('@dashboard/autotask-client');
const { get: saasAlertsGet } = require('@dashboard/saasalerts-client');
const { attachItGlueOrgUrls, resolveOrganization, getDomains, getPrimaryDomainForOrganization } = require('@dashboard/itglue-client');
const { findSaasAlertsCustomerId, buildInstalledServices, checkInstalledService } = require('./installed-services.js');

// Company-level UDFs to surface next to Primary/Billing Contact, by request.
// Confirmed against real data (Companies/178): these live on
// Companies.userDefinedFields, NOT Contacts.userDefinedFields, despite the
// "Contact - " naming prefix -- each one holds a free-text name (or is
// blank) for who fills that role at the client, not an actual link to a
// Contact record.
const CONTACT_UDF_NAMES = ['Contact - Primary IT', 'Contact - IT Security', 'Contact - Sales Approvals'];
function getCompanyUdf(company, udfName) {
  const udf = (company.userDefinedFields || []).find((f) => f.name === udfName);
  return udf ? udf.value : null;
}

// --- Client Name Matching -------------------------------------------------
// Any Companies UDF whose name starts with "Name:" (e.g. "Name:TPP",
// "Name:Ingram Client") AND actually has a value -- these are the by-hand
// cross-system client-name matches written via @dashboard/data-matching's
// own "Update" button (see that package's README for the full backstory
// on why these UDFs exist). Not a fixed allowlist like CONTACT_UDF_NAMES
// above -- the whole point, by request, is to catch whatever "Name:*" UDFs
// exist now or get added later with no code change here. Case-insensitive
// prefix match ("NAME:" as the request spelled it) since Autotask UDF
// names are free-text and there's no guarantee every one was typed with
// the exact same casing.
function buildNameMatchingUdfs(company) {
  return (company.userDefinedFields || [])
    .filter((f) => f.name && f.name.toLowerCase().startsWith('name:') && f.value && f.value.trim())
    .map((f) => ({ name: f.name, value: f.value.trim() }));
}

// --- Active contracts ----------------------------------------------------
// Contracts.status is a 2-value picklist -- 1 "In Effect", 3 "Terminated"
// (confirmed via field info) -- "active" here means status 1, a live
// current-state snapshot, not date-range-overlap logic like Contract
// Services' month-scoped report.
//
// Warnings (orange, by request) -- checked against this SAME active-
// contracts list, not a second unfiltered query:
//   - No active contract whose name starts with "T&M" has
//     Contracts.isDefaultContract set (confirmed live, a real boolean
//     field -- Autotask's own "which contract is this company's billing
//     default" flag). Always checked, every client.
//   - Classification-specific, only when it applies: a "Tech Cover Elite"
//     client with no active contract starting "Tech Cover Elite", or a
//     "Tech Cover Essentials" client with none starting "Tech Cover
//     Essentials" (confirmed real classification label strings via
//     Companies.classification's own picklist). Both are plain
//     case-insensitive PREFIX checks on contractName, same "starting
//     with" wording the request used.
function normalizeContractName(s) {
  return (s || '').trim().toUpperCase();
}

// Next Billing Date, by request -- derived the same way Check Client's own
// Contract column annotation does (contract-services/server.js's own
// nextPeriodStartISO()): the day after the CURRENT ContractServiceUnits
// period's own endDate, for whichever service on that contract is
// currently mid-period (startDate <= today <= endDate). One BATCHED
// fetchByFieldIn() across every active contract id, not one query per
// contract. A contract can have several services on different cycles --
// the LATEST current-period endDate among them wins (same "soonest wrong,
// latest right" reasoning as picking the longest-running current period).
// Not every contract has one at all -- confirmed live, a T&M (time &
// materials) contract has no recurring per-period units to begin with, so
// it simply shows no Next Billing Date, same as any other contract with no
// current-period unit found (nothing to guess at).
async function buildNextBillingDates(client, contractIds) {
  if (contractIds.length === 0) return new Map();
  const todayKey = todayAestKey();
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayIso = aestToUtcIso(ty, tm, td);
  const units = await fetchByFieldIn(client.contractServiceUnits, 'contractID', contractIds, [
    { op: 'lte', field: 'startDate', value: todayIso },
    { op: 'gte', field: 'endDate', value: todayIso },
  ]);
  const latestEndByContract = new Map();
  for (const u of units) {
    const existing = latestEndByContract.get(u.contractID);
    if (!existing || u.endDate > existing) latestEndByContract.set(u.contractID, u.endDate);
  }
  const nextBillingByContract = new Map();
  for (const [contractId, endDate] of latestEndByContract.entries()) {
    const next = new Date(endDate);
    next.setUTCDate(next.getUTCDate() + 1);
    nextBillingByContract.set(contractId, next.toISOString());
  }
  return nextBillingByContract;
}

async function buildActiveContracts(client, company, classification) {
  const [contracts, contractTypeLabels] = await Promise.all([
    listAll(client.contracts, [
      { op: 'eq', field: 'companyID', value: company.id },
      { op: 'eq', field: 'status', value: 1 },
    ]),
    getPicklistLabels(client.contracts, 'contractType'),
  ]);
  const nextBillingByContract = await buildNextBillingDates(client, contracts.map((c) => c.id));

  const rows = [];
  for (const c of contracts) {
    rows.push({
      id: c.id,
      contractName: c.contractName,
      contractUrl: await getContractUrl(c.id),
      contractType: contractTypeLabels.get(c.contractType) || `#${c.contractType}`,
      startDate: c.startDate,
      endDate: c.endDate,
      nextBillingDate: nextBillingByContract.get(c.id) || null,
    });
  }
  rows.sort((a, b) => a.contractName.localeCompare(b.contractName));

  const warnings = [];
  const hasTmDefault = contracts.some((c) => c.isDefaultContract && normalizeContractName(c.contractName).startsWith('T&M'));
  if (!hasTmDefault) {
    warnings.push('No active contract starting with "T&M" is set as the default contract.');
  }
  if (classification === 'Tech Cover Elite' && !contracts.some((c) => normalizeContractName(c.contractName).startsWith('TECH COVER ELITE'))) {
    warnings.push('No active "Tech Cover Elite" contract was found.');
  }
  if (classification === 'Tech Cover Essentials' && !contracts.some((c) => normalizeContractName(c.contractName).startsWith('TECH COVER ESSENTIALS'))) {
    warnings.push('No active "Tech Cover Essentials" contract was found.');
  }

  // 2 blue "contract pills", by request -- which active contract (if any)
  // is this client's billing default, and which (if any) is its "Tech
  // Cover Elite*" OR "Tech Cover Essentials*" contract (same wildcard-
  // prefix matches the warnings above already use -- a client should be
  // on exactly one of the two tiers, never both). Shown here and on TC
  // Elite Services (every TC Elite client at once) -- TC Elite Services
  // builds the identical pair itself from its own batched contract fetch,
  // not via this function (that page never resolves one company's Active
  // Contracts section at all), but the two are deliberately the exact
  // same rule for the Elite side.
  const defaultContract = contracts.find((c) => c.isDefaultContract) || null;
  const eliteContract = contracts.find((c) => normalizeContractName(c.contractName).startsWith('TECH COVER ELITE')) || null;
  const essentialsContract = contracts.find((c) => normalizeContractName(c.contractName).startsWith('TECH COVER ESSENTIALS')) || null;

  return {
    rows,
    warnings,
    defaultContractName: defaultContract ? defaultContract.contractName : null,
    // Both pills click through to the matched contract in Autotask, by
    // request -- same getContractUrl()/popup-window convention every
    // other contract link on this page already uses.
    defaultContractUrl: defaultContract ? await getContractUrl(defaultContract.id) : null,
    eliteContractName: eliteContract ? eliteContract.contractName : null,
    eliteContractUrl: eliteContract ? await getContractUrl(eliteContract.id) : null,
    essentialsContractName: essentialsContract ? essentialsContract.contractName : null,
    essentialsContractUrl: essentialsContract ? await getContractUrl(essentialsContract.id) : null,
    // Both an active Elite* AND Essentials* contract at once is a real
    // billing/config anomaly (a client should only ever be on one tier),
    // by request -- flagged on its own so client.js can show a big red
    // warning rather than just one quietly-wrong pill.
    bothTechCoverTiersActive: !!(eliteContract && essentialsContract),
  };
}

// --- Installed Services --------------------------------------------------
// buildInstalledServices() itself now lives in ./installed-services.js --
// shared with TC Elite Services, which needs the exact same per-company
// check across every TC Elite client at once, by request. See that file's
// own comment for the full methodology.

// --- Recent Tickets ------------------------------------------
// "Open" here is the same definition Completed Tickets uses for "done" --
// status 5 (Complete) and 20 (Billing - Contract) -- inverted: anything
// NOT one of those two counts as open, rather than inventing a separate
// list for this page. issueType 14 (Monitoring Alert) is excluded
// dashboard-wide, same as every other ticket-listing page -- client-side via
// excludeMonitoringAlerts(), not an Autotask query filter (see that
// function's own comment for why: a `noteq` filter silently drops every
// not-yet-triaged ticket too, confirmed a real production bug).
const CLOSED_STATUS_COMPLETE = 5;
const CLOSED_STATUS_BILLING_CONTRACT = 20;
const CLOSED_STATUSES = [CLOSED_STATUS_COMPLETE, CLOSED_STATUS_BILLING_CONTRACT];
// By request: no longer capped to the 8 most recent -- shows every open
// ticket, plus anything closed in this trailing window.
const CLOSED_LOOKBACK_DAYS = 7;

async function buildRecentTickets(client, company) {
  const todayKey = todayAestKey();
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const windowStartISO = aestToUtcIso(ty, tm, td - CLOSED_LOOKBACK_DAYS);
  const windowEndISO = aestToUtcIso(ty, tm, td + 1); // exclusive, through the end of today

  const [rawOpenTickets, rawCompletedTickets, rawBillingTickets, statusLabels] = await Promise.all([
    listAll(client.tickets, [
      { op: 'eq', field: 'companyID', value: company.id },
      { op: 'notIn', field: 'status', value: CLOSED_STATUSES },
    ]),
    // Status 5 ("Complete") is filtered on completedDate -- same convention
    // Completed Tickets' own server.js uses.
    listAll(client.tickets, [
      { op: 'eq', field: 'companyID', value: company.id },
      { op: 'eq', field: 'status', value: CLOSED_STATUS_COMPLETE },
      { op: 'gte', field: 'completedDate', value: windowStartISO },
      { op: 'lt', field: 'completedDate', value: windowEndISO },
    ]),
    // Status 20 ("Billing - Contract") never gets completedDate set (Autotask
    // only populates that on the transition to status 5) -- resolvedDateTime
    // is the closest equivalent, same real-data quirk Completed Tickets'
    // own server.js already documents.
    listAll(client.tickets, [
      { op: 'eq', field: 'companyID', value: company.id },
      { op: 'eq', field: 'status', value: CLOSED_STATUS_BILLING_CONTRACT },
      { op: 'gte', field: 'resolvedDateTime', value: windowStartISO },
      { op: 'lt', field: 'resolvedDateTime', value: windowEndISO },
    ]),
    getPicklistLabels(client.tickets, 'status'),
  ]);
  const openTickets = excludeMonitoringAlerts(rawOpenTickets);
  const closedTickets = excludeMonitoringAlerts([...rawCompletedTickets, ...rawBillingTickets]);

  const recent = [...openTickets, ...closedTickets].sort(
    (a, b) => new Date(b.lastActivityDate || 0) - new Date(a.lastActivityDate || 0)
  );

  // Secondary resources live on their own child entity (TicketSecondaryResources
  // -- {ticketID, resourceID, roleID}), not a field on Tickets itself. Fetched
  // just for this page's own rows, not every open ticket, since it's only
  // ever displayed for these rows.
  const recentIds = recent.map((t) => t.id);
  const secondaryRows = recentIds.length > 0 ? await fetchByFieldIn(client.ticketSecondaryResources, 'ticketID', recentIds) : [];
  const secondaryByTicket = new Map();
  for (const row of secondaryRows) {
    if (!secondaryByTicket.has(row.ticketID)) secondaryByTicket.set(row.ticketID, []);
    secondaryByTicket.get(row.ticketID).push(row.resourceID);
  }

  const rows = [];
  for (const t of recent) {
    const secondaryResourceIds = secondaryByTicket.get(t.id) || [];
    rows.push({
      id: t.id,
      ticketNumber: t.ticketNumber,
      ticketUrl: await getTicketUrl(t.id),
      title: t.title,
      status: statusLabels.get(t.status) || `#${t.status}`,
      statusId: t.status,
      lastActivityDate: t.lastActivityDate,
      primaryResource: t.assignedResourceID ? await resolveResourceName(client, t.assignedResourceID) : null,
      secondaryResources: await Promise.all(secondaryResourceIds.map((id) => resolveResourceName(client, id))),
    });
  }

  return { openCount: openTickets.length, closedCount: closedTickets.length, recent: rows };
}

// --- Security Alerts (1-month) summary --------------------------------
// Mirrors Security Alerts' own scoping (medium+critical only -- alertStatus
// is `low` for ~99.8% of all events, confirmed against real data there, so
// this page inherits the same "genuine alerts, not a raw activity log"
// scope, no toggle). Matched by the SaaS Alerts customer's OWN id, resolved
// via its `mappedToPSA` entry for this exact Autotask company, rather than
// name-wildcard matching (which is what the standalone Security Alerts page
// has to fall back on, since it has no Autotask company to start from) --
// an id match is exact where a name match could coincidentally collide.
const SEVERITIES = ['critical', 'medium'];
const SIZE_CAP = 10000; // see Security Alerts' server.js for the undocumented ceiling this guards against

// findSaasAlertsCustomerId() itself now lives in ./installed-services.js,
// shared with Installed Services (and now TC Elite Services) -- same
// mappedToPSA id match as before, just no longer duplicated here.

// Replaces the old fixed "1 month back" -- by request, this section no
// longer auto-loads at all (it was confirmed the slowest part of the page,
// see server.js's own Promise.all comment below), shown instead behind a
// "Show Summary" button with a period picker, default 7 days.
function startDateKeyForPeriod(todayKey, period) {
  const [y, m, d] = todayKey.split('-').map(Number);
  switch (period) {
    case 'today':
      return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
    case '7days':
      return new Date(Date.UTC(y, m - 1, d - 7)).toISOString().slice(0, 10);
    case '1month':
      return new Date(Date.UTC(y, m - 2, d)).toISOString().slice(0, 10);
    case '1year':
      return new Date(Date.UTC(y - 1, m - 1, d)).toISOString().slice(0, 10);
    default:
      throw new Error(`Unknown period "${period}".`);
  }
}

async function buildSecurityAlertsSummary(company, period) {
  const saasCustomerId = await findSaasAlertsCustomerId(company.id);
  if (!saasCustomerId) return { monitored: false };

  const todayKey = todayAestKey();
  const startKey = startDateKeyForPeriod(todayKey, period);
  const [sy, sm, sd] = startKey.split('-').map(Number);
  const [ey, em, ed] = todayKey.split('-').map(Number);
  const startISO = aestToUtcIso(sy, sm, sd);
  const endISO = aestToUtcIso(ey, em, ed + 1); // exclusive, includes all of "today"

  const bySeverity = await Promise.all(
    SEVERITIES.map(async (alertStatus) => {
      const { total } = await saasAlertsGet('/reports/events/count', { start: startISO, end: endISO, alertStatus });
      if (total === 0) return [];
      const size = Math.min(total, SIZE_CAP);
      return saasAlertsGet('/reports/events', { start: startISO, end: endISO, alertStatus, size, timeSort: 'desc' });
    })
  );
  const events = bySeverity.flat().filter((e) => e.customer?.id === saasCustomerId);

  const byEventName = new Map();
  let criticalCount = 0;
  let mediumCount = 0;
  for (const e of events) {
    if (e.alertStatus === 'critical') criticalCount++;
    else if (e.alertStatus === 'medium') mediumCount++;
    const name = e.jointDesc || e.jointType || 'Event';
    byEventName.set(name, (byEventName.get(name) || 0) + 1);
  }
  const topEvents = [...byEventName.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return {
    monitored: true,
    periodStart: startKey,
    periodEnd: todayKey,
    totalCount: events.length,
    criticalCount,
    mediumCount,
    topEvents,
  };
}

// Trying this out on Client Summary only, by request -- a plain
// resolveSingleCompany() match only ever checks Companies.companyName, so
// searching a parent company's name never surfaced its child/associated
// companies, and vice versa. This also matches the search against each
// candidate's Parent Account Name, both directions:
//   - forward: a company whose parentCompanyID points at one of the direct
//     companyName matches (searching the PARENT's name surfaces its
//     children).
//   - reverse: the parent company of a direct companyName match, plus THAT
//     parent's other children -- i.e. the full sibling group (searching a
//     CHILD's name surfaces its parent and siblings too). Real example
//     confirmed live: Autotask company #1198 "AK Gas and Plumbing" is the
//     parent of "All Kind Earthmoving" and "All Kind Air & Electrical" --
//     searching "AK Gas" already found all three via the forward step
//     alone, but searching "All Kind" only found the two "All Kind..."
//     children themselves, since their parent's name doesn't contain
//     "All Kind" -- without this reverse step, "AK Gas and Plumbing" (and
//     any other sibling) never showed up.
// Kept local to this page rather than changed in @dashboard/autotask-client's
// shared resolveSingleCompany() (used by Client Financials, Client
// Activity, etc.) since this is explicitly a one-page trial, not a
// dashboard-wide behavior change yet.
async function resolveSingleCompanyWithParentMatch(client, clientSearch, companyId) {
  if (companyId) {
    const res = await client.companies.get(companyId);
    if (!res.data) return { status: 'not-found' };
    return { status: 'ok', company: res.data };
  }
  const wildcard = parseWildcard(clientSearch);
  const matchFilter = wildcard
    ? [{ op: wildcard.op, field: 'companyName', value: wildcard.value }]
    : [{ op: 'eq', field: 'companyName', value: clientSearch }];
  const nameMatches = await listAll(client.companies, matchFilter);

  // Reverse: the parent (if any) of each direct name match.
  const parentIds = [...new Set(nameMatches.map((c) => c.parentCompanyID).filter((id) => id != null))];
  const parentRecords = (
    await Promise.all(
      parentIds.map(async (id) => {
        try {
          const res = await client.companies.get(id);
          return res.data || null;
        } catch {
          return null; // a parent id that no longer resolves shouldn't fail the whole search
        }
      })
    )
  ).filter(Boolean);

  // Forward: children of every direct match AND of any parent just found
  // above, so a reverse hit's siblings come along too.
  const expandIds = [...new Set([...nameMatches.map((c) => c.id), ...parentRecords.map((c) => c.id)])];
  const childMatches = expandIds.length > 0 ? await fetchByFieldIn(client.companies, 'parentCompanyID', expandIds) : [];

  const byId = new Map();
  for (const c of [...nameMatches, ...parentRecords, ...childMatches]) byId.set(c.id, c);
  const matches = [...byId.values()];

  if (matches.length === 0) return { status: 'not-found' };
  if (matches.length > 1) {
    // Same tiering/shape as resolveSingleCompany()'s own ambiguous branch,
    // duplicated here rather than shared (see comment above).
    const classificationLabels = await getPicklistLabels(client.companies, 'classification');
    function tierOf(c) {
      if (!c.isActive) return 2;
      return c.classification ? 0 : 1;
    }
    return {
      status: 'ambiguous',
      matches: matches
        .map((c) => ({
          id: c.id,
          companyName: c.companyName,
          classification: classificationLabels.get(c.classification) || null,
          isActive: c.isActive,
        }))
        .sort((a, b) => tierOf(a) - tierOf(b) || a.companyName.localeCompare(b.companyName)),
    };
  }
  return { status: 'ok', company: matches[0] };
}

const router = express.Router();

router.get('/', async (req, res) => {
  const clientSearch = (req.query.client || '').trim();
  if (!clientSearch) {
    return res.status(400).json({ error: 'Query param "client" is required.' });
  }
  const companyId = req.query.companyId ? Number(req.query.companyId) : null;

  try {
    const client = await getClient();

    const resolved = await resolveSingleCompanyWithParentMatch(client, clientSearch, companyId);
    if (resolved.status !== 'ok') {
      return res.json({ client: clientSearch, ...resolved });
    }
    const company = resolved.company;

    const [contacts, classificationLabels] = await Promise.all([
      listAll(client.contacts, [{ op: 'eq', field: 'companyID', value: company.id }]),
      getPicklistLabels(client.companies, 'classification'),
    ]);
    const primaryContact = contacts.find((c) => c.primaryContact === true) || null;
    const billingContact = contacts.find((c) => c.billingContact === true) || null;
    const classification = classificationLabels.get(company.classification) || null;

    // Neither Installed Services (the vendor-check pill row) nor Security
    // Alerts is in this Promise.all -- by request, the rest of the page
    // shouldn't wait on either. Installed Services is fetched by the client
    // right after this response, one vendor at a time (GET /service-check
    // below). Security Alerts -- confirmed the single slowest section on
    // this page, see GET /security-alerts's own comment -- no longer loads
    // automatically at all; it's behind its own "Show Summary" button.
    const [activeContracts, recentTickets, [{ itGlueOrgUrl }]] = await Promise.all([
      buildActiveContracts(client, company, classification),
      buildRecentTickets(client, company),
      // Powers the Client Name's own "Open in Autotask / Open in IT
      // Glue" choice, by request. Best-effort (attachItGlueOrgUrls()
      // itself swallows a lookup failure) -- a miss just means the name
      // stays a plain Autotask link. Cached (60min, shared with every
      // other page using this same dashboard-wide helper) via
      // @dashboard/itglue-client's own attachItGlueOrgUrls(), rather than
      // this page's own one-off lookup.
      attachItGlueOrgUrls([{ companyName: company.companyName }], (row) => row.companyName),
    ]);

    res.json({
      client: clientSearch,
      status: 'ok',
      companyId: company.id,
      companyName: company.companyName,
      companyUrl: await getCompanyUrl(company.id),
      itGlueOrgUrl,
      isActive: company.isActive,
      classification,
      address: {
        line1: company.address1 || null,
        line2: company.address2 || null,
        city: company.city || null,
        state: company.state || null,
        postalCode: company.postalCode || null,
      },
      phone: company.phone || null,
      primaryContact: primaryContact
        ? { id: primaryContact.id, name: [primaryContact.firstName, primaryContact.lastName].filter(Boolean).join(' '), email: primaryContact.emailAddress || null, phone: primaryContact.phone || primaryContact.mobilePhone || null }
        : null,
      billingContact: billingContact
        ? { id: billingContact.id, name: [billingContact.firstName, billingContact.lastName].filter(Boolean).join(' '), email: billingContact.emailAddress || null, phone: billingContact.phone || billingContact.mobilePhone || null }
        : null,
      contactUdfs: CONTACT_UDF_NAMES.map((name) => ({ name, value: getCompanyUdf(company, name) })),
      nameMatchingUdfs: buildNameMatchingUdfs(company),
      activeContracts,
      recentTickets,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

const SERVICE_CHECK_KEYS = new Set(['saasAlerts', 'saasProtection', 'inky', 'dattoEdr', 'autoElevate', 'huntress', 'rewst', 'easyDmarc', 'darkWeb', 'bullphish']);

// One vendor's own "is this client using it" check, called independently by
// client.js for each vendor pill -- see this route's own comment
// above the GET / handler's Promise.all, and checkInstalledService()'s own
// comment in installed-services.js. `{ timedOut: true }` (a vendor that
// didn't answer in time, or any other failure) is a normal 200 response, by
// request ("deem the result as unknown and colour the pill grey") -- never
// a 500, since one slow vendor shouldn't look like this page is broken.
router.get('/service-check', async (req, res) => {
  const companyId = Number(req.query.companyId);
  const service = req.query.service;
  if (!companyId) return res.status(400).json({ error: 'Query param "companyId" is required.' });
  if (!SERVICE_CHECK_KEYS.has(service)) {
    return res.status(400).json({ error: `service must be one of: ${[...SERVICE_CHECK_KEYS].join(', ')}.` });
  }
  try {
    const client = await getClient();
    const companyRes = await client.companies.get(companyId);
    if (!companyRes.data) return res.status(404).json({ error: 'Company not found.' });
    res.json(await checkInstalledService(service, companyRes.data));
  } catch (err) {
    console.error(`client-summary: service check "${service}" failed:`, err.message);
    res.json({ timedOut: true, error: err.message });
  }
});

const SECURITY_ALERTS_PERIODS = new Set(['today', '7days', '1month', '1year']);

// Confirmed the single slowest section on this page -- SaaS Alerts' own API
// has a documented real case of taking 60-70+ seconds, and this section made
// several FRESH, uncached calls to it on every single page load (unlike
// Installed Services' own SaaS Alerts customer-list check, which is 5-min
// cached). By request, this no longer auto-loads at all -- it's a "Show
// Summary" button with a period picker (today/7 days/1 month/1 year,
// default 7 days), and this is only ever called when that button is
// clicked. A failure here is a plain error response, not a best-effort
// fallback -- unlike the old auto-loading version, a failure can no longer
// take the rest of the page down with it, so there's no need to hide it.
router.get('/security-alerts', async (req, res) => {
  const companyId = Number(req.query.companyId);
  const period = req.query.period || '7days';
  if (!companyId) return res.status(400).json({ error: 'Query param "companyId" is required.' });
  if (!SECURITY_ALERTS_PERIODS.has(period)) {
    return res.status(400).json({ error: `period must be one of: ${[...SECURITY_ALERTS_PERIODS].join(', ')}.` });
  }
  try {
    const client = await getClient();
    const companyRes = await client.companies.get(companyId);
    if (!companyRes.data) return res.status(404).json({ error: 'Company not found.' });
    res.json(await buildSecurityAlertsSummary(companyRes.data, period));
  } catch (err) {
    console.error('client-summary: security alerts summary failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// This company's IT Glue domains, with whichever one (if any) is tagged
// Primary -- by request (Dec 2026), reached by clicking "TPP" in this
// page's own Client Name Matching table. The "Name:TPP" UDF's own VALUE
// (a TPP Wholesale account-reference code, e.g. "YOU-1439") is unrelated
// to this lookup -- it's keyed on the company's NAME instead, same as
// this page's existing "Open in IT Glue" resolution above. "IT Glue's
// Domain Tracker" (the feature this was originally asked for) is this
// codebase's own name for IT Glue's native Domains feature -- there is
// no Flexible Asset Type by that name (confirmed live, Dec 2026); Primary
// status is tracked separately via a real "Primary Domain" Flexible
// Asset, which getPrimaryDomainForOrganization() already reads.
// A small, deliberately INCOMPLETE list of the two-label public suffixes
// this MSP's own (Australian) clients actually use -- not a real Public
// Suffix List implementation (no such library/dependency exists here,
// and guessing at the full real list is worse than a short, honest,
// documented one). Anything not on this list falls back to "last label
// is the whole suffix" (e.g. "example.com" needs 2 labels to be apex),
// which is correct for the large majority of real domains anyway. By
// request (Dec 2026): "don't show subdomains" in the IT Glue domains
// popup -- e.g. "mail.example.com.au" is hidden, "example.com.au" is kept.
const TWO_LABEL_SUFFIXES = new Set([
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.uk', 'org.uk', 'me.uk', 'ltd.uk',
  'co.nz', 'org.nz', 'net.nz',
]);
function isApexDomain(name) {
  const labels = (name || '').toLowerCase().split('.').filter(Boolean);
  if (labels.length <= 1) return true; // malformed/single-label -- nothing to compare, don't hide it
  const lastTwo = labels.slice(-2).join('.');
  const requiredLabels = TWO_LABEL_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.length <= requiredLabels;
}

router.get('/itglue-domains', async (req, res) => {
  const companyId = Number(req.query.companyId);
  if (!companyId) return res.status(400).json({ error: 'Query param "companyId" is required.' });
  try {
    const client = await getClient();
    const companyRes = await client.companies.get(companyId);
    if (!companyRes.data) return res.status(404).json({ error: 'Company not found.' });
    const resolved = await resolveOrganization(companyRes.data.companyName);
    if (resolved.status === 'not-found') return res.json({ status: 'not-found', domains: [] });
    if (resolved.status === 'ambiguous') return res.json({ status: 'ambiguous', domains: [] });
    const org = resolved.organization;
    const [rawDomains, primary] = await Promise.all([getDomains(org.id), getPrimaryDomainForOrganization(org.id)]);
    const domains = rawDomains.filter((d) => isApexDomain(d.name));
    res.json({
      status: 'ok',
      domains: domains.map((d) => ({ id: d.id, name: d.name, isPrimary: primary ? String(primary.id) === String(d.id) : false })),
    });
  } catch (err) {
    console.error('client-summary: IT Glue domains lookup failed:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.errors?.[0]?.detail || err.message });
  }
});

module.exports = router;
