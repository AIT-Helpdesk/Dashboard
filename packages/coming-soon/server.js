const express = require('express');
const { fetchAllDomains } = require('@dashboard/tpp-client');
const {
  getClient,
  listAll,
  fetchByFieldIn,
  mapWithConcurrency,
  matchesWildcard,
  todayAestKey,
  getCompanyUdfValueToNameMap,
  getInvoiceUrl,
} = require('@dashboard/autotask-client');
const { getToken, fetchAllPages } = require('@dashboard/ingram-client');

// Renewals early-warning page -- Phase 1 (by request: "let's start by
// getting the info on a page and then work from there"). Read-only. No
// notifications, ticket creation, invoicing, or auto-renew toggling yet --
// see this package's own README for the full phase breakdown.

// Shared day-window config across both sections, same convention as
// @dashboard/subscriptions-expiring's own WINDOWS -- 30/14/7 days are the
// three notification points actually named for this feature; 60 and
// "Expired Recently" included for the same reasons Subscriptions Expiring
// has them (a wider look-ahead, and catching something that already
// lapsed). Default is 30 -- the longest of the three named points, so
// nothing relevant is hidden on first load.
const WINDOWS = {
  '7': { label: 'Next 7 days', minDays: 0, maxDays: 7 },
  '14': { label: 'Next 14 days', minDays: 0, maxDays: 14 },
  '30': { label: 'Next 30 days', minDays: 0, maxDays: 30 },
  '60': { label: 'Next 60 days', minDays: 0, maxDays: 60 },
  'expired-recently': { label: 'Expired in the last 7 days', minDays: -7, maxDays: -1 },
};
const DEFAULT_WINDOW = '30';

// Plain calendar-day arithmetic on YYYY-MM-DD strings -- identical to
// @dashboard/subscriptions-expiring's own daysBetween(), copied rather than
// imported since that package has no shared export for it (same "small
// enough to just copy" call subscriptions-expiring itself already made for
// EXCLUDED_NAME_PATTERNS vs. Ingram Subscriptions).
function daysBetween(fromDateStr, toDateStr) {
  const [fy, fm, fd] = fromDateStr.split('-').map(Number);
  const [ty, tm, td] = toDateStr.split('-').map(Number);
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / msPerDay);
}

// Case/whitespace-insensitive company-name comparison -- identical to
// @dashboard/data-matching's own normalizeForExactCompare(), copied rather
// than imported (same "small enough to just copy" convention as
// daysBetween() above) since that package has no shared export for it.
function normalizeForExactCompare(s) {
  return (s || '').trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// TPP account reference -> Autotask company name, via the "Name:TPP" UDF on
// Companies -- populated by hand, via a one-off fuzzy-match-then-review pass
// against TPP's own customer export (see this package's README). Now a
// shared helper (@dashboard/autotask-client's getCompanyUdfValueToNameMap) --
// @dashboard/data-matching needs this exact same map for its own "TPP
// Domains Without an Autotask Match" check, so it was pulled up rather than
// kept as a second local copy.
// ---------------------------------------------------------------------------
// Domains -- every domain in our own TPP Wholesale reseller account
// (@dashboard/tpp-client's fetchAllDomains(), confirmed live against the
// real account: 564 domains across the whole reseller account as of this
// writing), filtered to the selected expiry window.
// ---------------------------------------------------------------------------

async function buildDomainsReport(windowKey) {
  const win = WINDOWS[windowKey];
  const client = await getClient();
  const [domains, tppNameMap] = await Promise.all([fetchAllDomains(), getCompanyUdfValueToNameMap(client, 'Name:TPP')]);
  const today = todayAestKey();

  const rows = [];
  for (const d of domains) {
    if (!d.expiryDate) continue; // not expected in real data, but no date to compare against if it happens
    const daysUntilExpiry = daysBetween(today, d.expiryDate);
    if (daysUntilExpiry < win.minDays || daysUntilExpiry > win.maxDays) continue;
    const accountReference = d.accountReference || null;
    rows.push({
      domainId: d.domainId,
      domainName: d.domainName,
      // TPP's own `accountReference` (e.g. "SHE-696") groups every domain
      // belonging to the same client -- confirmed live it repeats across a
      // client's domains. Resolved to a real Autotask company name where
      // the "Name:TPP" UDF has been matched (see getTppAccountRefToCompanyMap
      // above); null for anything not matched yet.
      accountReference,
      autotaskClientName: accountReference ? tppNameMap.get(accountReference) || null : null,
      // TPP's own `category` field -- present on some domains, absent on
      // others in real data (e.g. "Not Required" on one, no key at all on
      // another), by request.
      category: d.category || null,
      expiryDate: d.expiryDate,
      daysUntilExpiry,
      autoRenew: !!d.autoRenew,
    });
  }
  rows.sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || (a.accountReference || '').localeCompare(b.accountReference || ''));

  return {
    asOf: new Date().toISOString(),
    section: 'domains',
    window: windowKey,
    windowLabel: win.label,
    today,
    totalCount: rows.length,
    rows,
  };
}

// ---------------------------------------------------------------------------
// Microsoft Licensing -- two systems joined per client, for now:
//   - renewal DATE + auto-renew flag + term (annual/monthly): Ingram Micro
//     subscriptions (same pattern @dashboard/subscriptions-expiring already
//     proved out)
//   - current CONTRACTED quantity: Autotask Contracts/ContractServices
//
// The actual M365-tenancy "licenses in use" join (via
// @dashboard/m365-environment's IT-Glue-backed snapshot) is deliberately
// NOT wired in yet, by request -- "Don't look up the M365 licenses at the
// moment, we will bring that in when we've worked it all out so we aren't
// making so many calls." A real next step, not forgotten.
//
// Confirmed live against real data (this account's Ingram catalog is almost
// entirely Microsoft CSP licensing -- 1456 of 1659 total subscriptions
// match the name filter below): an exact (case/whitespace-insensitive)
// name match against a real Autotask company resolves several real clients
// outright (e.g. "EBP Rehab", "All Safe Financial", "Atho Group"), but not
// every one (e.g. "Cranny Blue Pty Ltd" didn't resolve this way -- a real
// name-formatting mismatch against whatever's actually on the Autotask
// Company record). Those fall back to the "Name:Ingram Micro" UDF (see
// buildLicensingReport() below) -- "our normal rules" (by request), same
// exact-match-then-UDF-fallback convention @dashboard/data-matching's own
// "Ingram Client Names" concept already established, rather than a second,
// different matching strategy just for this page. Rows whose company
// didn't resolve EITHER way still show up with the Ingram-side data; they
// just don't get the Autotask contracted-quantity column.
// ---------------------------------------------------------------------------

// Deliberately broad -- by request this covers "Microsoft annual licenses"
// generally, not just the core M365 seat SKUs, so Teams/Exchange/Intune/etc.
// add-on licensing isn't silently excluded. Confirmed against real
// subscription names to catch genuine Microsoft products without obvious
// false positives in a 5-row sample; not exhaustively audited across all
// 1456 matches.
const MS_LICENSE_NAME_PATTERN = /microsoft|m365|office ?365|exchange online|sharepoint|teams|intune|azure ?ad|entra|defender|power ?bi/i;

// Same one-off-SKU exclusion as Ingram Subscriptions / Subscriptions
// Expiring (not shared as a constant between packages, by the same
// convention those two already follow for this exact list).
const EXCLUDED_NAME_PATTERNS = ['Windows 11 Home to Pro Upgrade *'];

// `subscriptionPeriod.type` is Ingram's own term field ('year'/'month'),
// same one @dashboard/subscriptions-expiring already reads for its own
// Annual/Monthly split.
function isAnnualTerm(subscription) {
  return subscription.subscriptionPeriod?.type === 'year';
}

// Which rows show by default, by request: Annual licenses regardless of
// renewing-or-expiring (both are worth seeing for an annual commitment --
// there's a real yearly decision point either way), but Monthly licenses
// ONLY when they're actually EXPIRING (not auto-renewing). A monthly NCE
// subscription that auto-renews has no real decision point attached to it
// every single month, and confirmed live this drowns out the genuinely
// actionable rows otherwise (283 rows in just a 60-day window with no
// term/renewal filtering at all, almost all routine monthly auto-billing).
// Monthly-AND-renewing rows are excluded here by default but still
// available on request -- see `includeRenewingMonthly` on the route below.
function showsByDefault(annual, autoRenews) {
  return annual || !autoRenews;
}

// Strips Ingram's own trailing commercial-term qualifier -- e.g.
// "(NCE COM MTH)", "(NCE COM ANN)", "(NCE NFP MTH)" -- confirmed against
// real subscription names this is ALWAYS the last parenthetical group, so
// stripping only the trailing one leaves an earlier, meaningful
// parenthetical alone (e.g. "Exchange Online (Plan 1) (NCE COM MTH)" ->
// "Exchange Online (Plan 1)", not just "Exchange Online").
function stripIngramTermSuffix(name) {
  return name.replace(/\s*\(NCE[^)]*\)\s*$/i, '').trim();
}

// Strips Autotask's own trailing billing-frequency qualifier on a
// Microsoft-licensing service/invoice-description name -- e.g.
// "Microsoft 365 Business Premium (Monthly)" -> "Microsoft 365 Business
// Premium" -- confirmed against real contract service names.
function stripAutotaskTermSuffix(name) {
  return name.replace(/\s*\((Monthly|Annual)\)\s*$/i, '').trim();
}

// Matches one Ingram subscription to the SPECIFIC Autotask-contracted line
// it corresponds to (out of a company's several Microsoft-ish lines), for
// the page's own "#" column -- both sides' term-qualifier suffix stripped
// first since Ingram and Autotask spell theirs completely differently
// ("(NCE COM MTH)" vs "(Monthly)"), then compared for equality or
// containment either direction. The longest/closest match wins when more
// than one line could plausibly match.
function findMatchingContractedLine(contractedLines, subscriptionName) {
  const base = stripIngramTermSuffix(subscriptionName).toLowerCase();
  let best = null;
  for (const line of contractedLines) {
    const lineBase = stripAutotaskTermSuffix(line.serviceName).toLowerCase();
    if (lineBase === base || base.includes(lineBase) || lineBase.includes(base)) {
      if (!best || lineBase.length > stripAutotaskTermSuffix(best.serviceName).length) best = line;
    }
  }
  return best;
}

// A company's CURRENTLY active contracted quantity for whatever Autotask
// Services look like Microsoft licensing, by MS_LICENSE_NAME_PATTERN above.
// Deliberately simpler than @dashboard/contract-services' own buildReport()
// -- this just wants "what's contracted right now", not a specific billing
// month's full next-period/bundle machinery, so it queries ContractServiceUnits
// directly for the period covering today rather than reusing that heavier report.
async function fetchCompanyContractedQty(client, companyId) {
  const contracts = await listAll(client.contracts, [
    { op: 'eq', field: 'companyID', value: companyId },
    { op: 'eq', field: 'status', value: 1 }, // 1 = "In Effect" (confirmed via field info, same convention contract-services/server.js documents)
  ]);
  if (contracts.length === 0) return [];
  const contractIds = contracts.map((c) => c.id);

  const nowIso = new Date().toISOString();
  const units = await fetchByFieldIn(client.contractServiceUnits, 'contractID', contractIds, [
    { op: 'lte', field: 'startDate', value: nowIso },
    { op: 'gte', field: 'endDate', value: nowIso },
  ]);
  const activeUnits = units.filter((u) => u.units > 0);
  if (activeUnits.length === 0) return [];

  const serviceIds = [...new Set(activeUnits.map((u) => u.serviceID))];
  const services = await fetchByFieldIn(client.services, 'id', serviceIds);
  const serviceById = new Map(services.map((s) => [s.id, s]));

  const matched = [];
  for (const u of activeUnits) {
    const service = serviceById.get(u.serviceID);
    if (service && MS_LICENSE_NAME_PATTERN.test(service.name)) {
      // contractServiceID carried through for fetchInvoiceByContractServiceId()
      // below -- the real, non-guessed link to whichever invoice this
      // specific contract line was actually billed on.
      matched.push({ serviceName: service.name, units: u.units, contractServiceID: u.contractServiceID });
    }
  }
  return matched;
}

// Reliably links a Microsoft-licensing subscription row to the SPECIFIC
// invoice it was actually billed on, via BillingItems -- NOT the
// date-proximity guess this replaced (findMatchingInvoice(), removed).
// That guess picked the nearest-dated invoice for the whole COMPANY,
// with no way to tell whether it had anything to do with Microsoft
// licensing at all -- confirmed live (Dec 2026) it can pick a
// completely unrelated recurring charge (a client's own Tech
// Cover/Kaseya 365 bundle invoice) for TWO different Microsoft
// subscription rows at once, both showing the SAME wrong invoice/amount.
// Autotask's plain Invoice entity itself has no contract/service link at
// all (confirmed live: no client.financial.invoiceItems entity exists
// either) -- but BillingItems (the generated charge a contract service
// produces each billing period) carries BOTH contractServiceID (the
// exact id ContractServiceUnits.contractServiceID above already resolves
// per matched line) and invoiceID (which real invoice it ended up on),
// confirmed live these two match exactly for a real contract service.
async function fetchInvoiceByContractServiceId(client, contractServiceIds) {
  if (contractServiceIds.length === 0) return new Map();
  const items = await fetchByFieldIn(client.financial.billingItems, 'contractServiceID', contractServiceIds);

  // Most recent billing item per contractServiceID -- a service normally
  // gets one of these per billing period, and the latest is the closest
  // thing to "this renewal's own invoice". itemDate is the period the
  // charge covers (not postedDate/webServiceDate, when it happened to be
  // processed), same "content over processing metadata" preference
  // derivePeriodFromRows()-style logic elsewhere on this dashboard favors.
  const latestByContractServiceId = new Map();
  for (const item of items) {
    if (!item.invoiceID) continue;
    const existing = latestByContractServiceId.get(item.contractServiceID);
    if (!existing || new Date(item.itemDate) > new Date(existing.itemDate)) {
      latestByContractServiceId.set(item.contractServiceID, item);
    }
  }

  const uniqueInvoiceIds = [...new Set([...latestByContractServiceId.values()].map((i) => i.invoiceID))];
  const invoices = uniqueInvoiceIds.length > 0 ? await fetchByFieldIn(client.financial.invoices, 'id', uniqueInvoiceIds) : [];
  const invoiceById = new Map(invoices.map((inv) => [inv.id, inv]));

  const result = new Map();
  for (const [contractServiceId, item] of latestByContractServiceId) {
    const invoice = invoiceById.get(item.invoiceID);
    // A voided invoice is never shown as if it were real -- same
    // isVoided check findMatchingInvoice() used to make. No fallback to
    // an older billing item's own invoice here -- a voided invoice this
    // recent almost always means a corrected one was reissued as its own
    // separate billing item/invoice pair, which this same query already
    // picked up as the latest one if it exists.
    if (invoice && !invoice.isVoided) result.set(contractServiceId, invoice);
  }
  return result;
}

async function buildLicensingReport(windowKey, includeRenewingMonthly) {
  const win = WINDOWS[windowKey];
  const token = await getToken();
  const [subscriptions, customers] = await Promise.all([fetchAllPages('/subscriptions', token, {}), fetchAllPages('/customers', token)]);
  const customerNameById = new Map(customers.map((c) => [c.id, c.name]));
  const today = todayAestKey();

  const rows = [];
  for (const s of subscriptions) {
    if (!s.expirationDate) continue;
    if (EXCLUDED_NAME_PATTERNS.some((pattern) => matchesWildcard(s.name, pattern))) continue;
    if (!MS_LICENSE_NAME_PATTERN.test(s.name)) continue;
    const daysUntilExpiry = daysBetween(today, s.expirationDate);
    if (daysUntilExpiry < win.minDays || daysUntilExpiry > win.maxDays) continue;
    const annual = isAnnualTerm(s);
    const autoRenews = !!s.renewalStatus;
    if (!includeRenewingMonthly && !showsByDefault(annual, autoRenews)) continue;
    rows.push({
      customerId: s.customerId,
      clientName: customerNameById.get(s.customerId) || `Customer #${s.customerId}`,
      id: s.id,
      name: s.name,
      term: annual ? 'annual' : 'monthly',
      autoRenews,
      expirationDate: s.expirationDate,
      daysUntilExpiry,
    });
  }

  // Resolve each distinct Ingram client name to a real Autotask company --
  // "our normal rules" (by request), same two-step convention
  // @dashboard/data-matching's own "Ingram Client Names" concept already
  // established: an exact (case/whitespace-insensitive) match against a
  // real Autotask company name first, then the "Name:Ingram Micro" UDF
  // (hand-populated via Data Matching's own write path for exactly the
  // names that don't match outright) as the fallback. One bulk fetch of
  // every company + the UDF map, not a per-name API query -- matching is
  // then done locally against both maps, so a client name only needs the
  // UDF fallback when its own exact-name match genuinely fails.
  const client = await getClient();
  const [allCompanies, ingramUdfMap] = await Promise.all([
    listAll(client.companies, [{ op: 'gte', field: 'id', value: 0 }]),
    getCompanyUdfValueToNameMap(client, 'Name:Ingram Micro'),
  ]);
  const companyByNormalizedName = new Map(allCompanies.map((c) => [normalizeForExactCompare(c.companyName), c]));
  const companyByNormalizedUdfValue = new Map();
  for (const [udfValue, companyName] of ingramUdfMap.entries()) {
    const company = companyByNormalizedName.get(normalizeForExactCompare(companyName));
    if (company) companyByNormalizedUdfValue.set(normalizeForExactCompare(udfValue), company);
  }
  const uniqueClientNames = [...new Set(rows.map((r) => r.clientName))];
  const companyByClientName = new Map();
  for (const name of uniqueClientNames) {
    const normalized = normalizeForExactCompare(name);
    companyByClientName.set(name, companyByNormalizedName.get(normalized) || companyByNormalizedUdfValue.get(normalized) || null);
  }

  // Then, per distinct RESOLVED company (not per row -- several matching
  // subscriptions can belong to the same client), fetch its Autotask
  // contracted Microsoft-licensing lines.
  const uniqueCompanyIds = [...new Set([...companyByClientName.values()].filter(Boolean).map((c) => c.id))];
  const contractedByCompanyId = new Map();
  await mapWithConcurrency(uniqueCompanyIds, 3, async (companyId) => {
    contractedByCompanyId.set(companyId, await fetchCompanyContractedQty(client, companyId).catch(() => []));
  });

  for (const row of rows) {
    const company = companyByClientName.get(row.clientName);
    row.companyId = company ? company.id : null;
    row.companyName = company ? company.companyName : null;
    const contractedLines = company ? contractedByCompanyId.get(company.id) || [] : [];
    const matchedLine = findMatchingContractedLine(contractedLines, row.name);
    row.contractedUnits = matchedLine ? matchedLine.units : null;
    row.contractedServiceName = matchedLine ? matchedLine.serviceName : null;
    // Internal only, deleted below once the invoice lookup is done with
    // it -- the real link to whichever invoice THIS SPECIFIC contract
    // line was billed on (see fetchInvoiceByContractServiceId()'s own
    // comment). A row with no matched contract line (contractedUnits ===
    // null, "None contracted") has nothing to look an invoice up BY, so
    // it correctly falls through to "No invoice found" below rather than
    // guessing at the company's nearest invoice the old code used to.
    row._contractServiceId = matchedLine ? matchedLine.contractServiceID : null;
  }

  // Invoices too, but only for rows that are ANNUAL, auto-renewing, and
  // actually matched a real contract line -- no reason to look one up for
  // a monthly row (no single "has THIS renewal been invoiced" question to
  // ask), a row with nothing to join against, or a non-auto-renewing one
  // (by request, "anything that is Auto-Renew = No will never have an
  // invoice so don't look" -- a real business fact Amber confirmed, not a
  // guess on this page's part: a subscription that isn't renewing was
  // never going to generate a renewal invoice in the first place, so
  // there's nothing to look up and no reason to spend a query finding
  // that out).
  const uniqueContractServiceIds = [
    ...new Set(rows.filter((r) => r.term === 'annual' && r.autoRenews && r._contractServiceId != null).map((r) => r._contractServiceId)),
  ];
  const invoiceByContractServiceId = await fetchInvoiceByContractServiceId(client, uniqueContractServiceIds).catch(() => new Map());

  for (const row of rows) {
    const invoice = row.term === 'annual' && row.autoRenews ? invoiceByContractServiceId.get(row._contractServiceId) || null : null;
    row.invoiceNumber = invoice ? invoice.invoiceNumber : null;
    row.invoicePaid = invoice ? !!invoice.paidDate : false;
    // invoiceTotal -- by request, shown alongside the number/paid status
    // in the same Invoice cell. Confirmed real field name on this same
    // Invoice entity via client-financials/server.js's own identical
    // usage (`inv.invoiceTotal`).
    row.invoiceAmount = invoice ? invoice.invoiceTotal : null;
    // By request ("Allow click on Invoice number to open the invoice")
    // -- same getInvoiceUrl() helper/Autotask InvoiceViewer URL shape
    // client-financials' own invoice list link already uses. Cheap even
    // called once per row: getWebUrl() underneath it memoizes the one
    // real zoneInformation call for the life of the process.
    row.invoiceUrl = invoice ? await getInvoiceUrl(invoice.id) : null;
    delete row._contractServiceId;
  }

  rows.sort((a, b) => a.expirationDate.localeCompare(b.expirationDate) || a.clientName.localeCompare(b.clientName));

  return {
    asOf: new Date().toISOString(),
    section: 'licensing',
    window: windowKey,
    windowLabel: win.label,
    today,
    includeRenewingMonthly,
    totalCount: rows.length,
    rows,
  };
}

// ---------------------------------------------------------------------------
// Caching -- one cache per section, same 20-min TTL + per-key in-flight
// sharing convention as @dashboard/subscriptions-expiring, since both
// sections hit real external APIs (TPP / Ingram+Autotask+IT Glue) that are
// no cheaper to re-run on every Load click.
// ---------------------------------------------------------------------------
const REPORT_CACHE_TTL_MS = 20 * 60 * 1000;
const domainsCache = new Map(); // windowKey -> { data, expiresAt }
const domainsInFlight = new Map();
const licensingCache = new Map();
const licensingInFlight = new Map();

async function getCached(cache, inFlight, key, force, build) {
  const cached = cache.get(key);
  if (!force && cached && Date.now() < cached.expiresAt) return cached.data;
  if (!inFlight.has(key)) {
    const promise = build()
      .then((data) => {
        cache.set(key, { data, expiresAt: Date.now() + REPORT_CACHE_TTL_MS });
        return data;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
  }
  return inFlight.get(key);
}

// ---------------------------------------------------------------------------
// Every section this page's own "Show All" dropdown choice covers -- by
// request, @dashboard/today-things's own "This Week" group (server.js
// there) reuses this exact registry via buildAllSections() below, rather
// than hardcoding its own domains+licensing pair: "When new items are
// added to that Coming Soon page dropdown in the future, these should
// automatically get included in that view." A future section added here
// (a new SECTIONS entry alongside its own real route below) is picked up
// by that page the next time it fetches -- no change needed on that page
// at all. This is "automatic" only in that specific sense: a new section
// still needs its own entry here (and its own route/SECTION_OPTIONS
// dropdown choice, same as domains/licensing already have) -- it's the
// one list both "Show All" (conceptually) and Today Things' "This Week"
// draw from, not a fully independent discovery mechanism.
// Licensing's build always passes includeRenewingMonthly: false -- the
// same default this page's own Licensing route and "Show All" use before
// the reader opts into the "Show Monthly Renewing Licenses" button (see
// showsByDefault()'s own comment for why that's the sane default, not an
// arbitrary one).
const SECTIONS = [
  {
    key: 'domains',
    label: 'Domains',
    build: (windowKey) => getCached(domainsCache, domainsInFlight, windowKey, false, () => buildDomainsReport(windowKey)),
  },
  {
    key: 'licensing',
    label: 'Microsoft Licensing',
    build: (windowKey) => getCached(licensingCache, licensingInFlight, `${windowKey}|false`, false, () => buildLicensingReport(windowKey, false)),
  },
];

// Server-side equivalent of the client's own "Show All" (client.js's
// load('all', ...)) -- that one fetches both real routes in parallel
// itself since it already has to hit the network either way; this one
// exists so another PAGE (Today Things) can get the exact same combined
// result without an HTTP round trip to itself, by iterating SECTIONS
// above instead of duplicating the domains+licensing pair.
async function buildAllSections(windowKey) {
  const win = WINDOWS[windowKey];
  const results = await Promise.all(SECTIONS.map((s) => s.build(windowKey)));
  const sections = {};
  SECTIONS.forEach((s, i) => {
    sections[s.key] = results[i];
  });
  return {
    asOf: new Date().toISOString(),
    window: windowKey,
    windowLabel: win.label,
    sections,
    totalCount: results.reduce((sum, r) => sum + r.totalCount, 0),
  };
}

const router = express.Router();

function requireValidWindow(req, res) {
  const windowKey = req.query.window || DEFAULT_WINDOW;
  if (!WINDOWS[windowKey]) {
    res.status(400).json({ error: `Query param "window" must be one of: ${Object.keys(WINDOWS).join(', ')}.` });
    return null;
  }
  return windowKey;
}

router.get('/domains', async (req, res) => {
  const windowKey = requireValidWindow(req, res);
  if (!windowKey) return;
  try {
    res.json(await getCached(domainsCache, domainsInFlight, windowKey, req.query.force === 'true', () => buildDomainsReport(windowKey)));
  } catch (err) {
    console.error('Coming Soon: Domains report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/licensing', async (req, res) => {
  const windowKey = requireValidWindow(req, res);
  if (!windowKey) return;
  // Off by default -- see showsByDefault()'s own comment. The client's own
  // "Show Monthly Renewing" button sends this as 'true' to pull them in.
  const includeRenewingMonthly = req.query.includeRenewingMonthly === 'true';
  const cacheKey = `${windowKey}|${includeRenewingMonthly}`;
  try {
    res.json(
      await getCached(licensingCache, licensingInFlight, cacheKey, req.query.force === 'true', () =>
        buildLicensingReport(windowKey, includeRenewingMonthly)
      )
    );
  } catch (err) {
    console.error('Coming Soon: Microsoft Licensing report failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
// Named exports attached to the router function itself, same convention
// @dashboard/rmm-filters/server.js already uses for its own
// getRmmFilters() -- lets another page's server.js require this exact
// file (e.g. @dashboard/coming-soon/server.js) for buildAllSections()
// without that require also needing to be mounted as a second router.
module.exports.WINDOWS = WINDOWS;
module.exports.SECTIONS = SECTIONS;
module.exports.buildAllSections = buildAllSections;
