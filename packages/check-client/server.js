// Check Client -- a read-only, single-client rollup of three other pages'
// own data: Contract Checks (Ingram order review), Ingram Subscriptions
// (live Ingram license list), and Contract Services (Autotask billed
// contract lines). No new data of its own, no database -- every route here
// is a thin wrapper calling straight into the source page's own already-
// extracted report-building function (see each sibling package's server.js
// for the `router.<fn> = <fn>` lines this depends on), so results and
// caching behavior are always identical to visiting that page directly.
const express = require('express');
const axios = require('axios');
const { aestDayBoundsIso, matchesWildcard, getClient, listAll, parseWildcard, expandCompanyMatchesByParent } = require('@dashboard/autotask-client');
const { getToken: getIngramToken, getSubscriptionDetail } = require('@dashboard/ingram-client');
const dattoRmm = require('@dashboard/datto-rmm/lib.js');

const contractChecks = require('@dashboard/contract-checks/server.js');
const ingramSubscriptions = require('@dashboard/ingram-subscriptions/server.js');
const contractServices = require('@dashboard/contract-services/server.js');
const { isContractManager } = require('@dashboard/shell/contract-manager-permissions.js');

// The only Contract Process Type that exists today -- same constant value
// Contract Checks' own sync.js exports as PROCESS_TYPE, kept as a plain
// literal here rather than requiring sync.js (which loads its own .env and
// has sync-job side effects this page has no reason to pull in).
const PROCESS_TYPE = 'ingram_subscription';

// Same .env-driven Rewst webhook convention Rewst Webhook Test/Match IDs
// both use (REWST_WEBHOOK_<Name>_URL) -- Get CSP Customers takes no input
// fields. Cached briefly (this page can trigger it on every search, unlike
// Match IDs' own hour-long report cache) so searching a few clients in a
// row within a few minutes doesn't re-hit Rewst for the full ~370-customer
// list every single time.
const REWST_CUSTOMERS_CACHE_TTL_MS = 5 * 60 * 1000;
let rewstCustomersCache = null; // { data, expiresAt }
async function fetchRewstCustomers() {
  if (rewstCustomersCache && Date.now() < rewstCustomersCache.expiresAt) return rewstCustomersCache.data;
  const url = process.env.REWST_WEBHOOK_Get_CSP_Customers_URL;
  if (!url) throw new Error('REWST_WEBHOOK_Get_CSP_Customers_URL is not configured in .env.');
  const res = await axios.post(url, {}, { headers: { 'Content-Type': 'application/json' } });
  const data = res.data.Customers || res.data.customers || [];
  rewstCustomersCache = { data, expiresAt: Date.now() + REWST_CUSTOMERS_CACHE_TTL_MS };
  return data;
}

const router = express.Router();
// Needed for POST /services/adjust-units below -- every other route on this
// router is a read-only GET, so this was never wired up until that write
// route existed (see this file's own top-of-file "read-only" comment).
// Same router.use(express.json()) convention every other package's server.js
// with a POST route already uses (contract-checks, rollout-tracker-builder,
// service-calls, ...), applied here too rather than scoping it to the one
// route -- Express only parses a body when the request actually sends one,
// so this is a no-op for every GET route above and below it.
router.use(express.json());

// Section 1 -- Orders, via Contract Checks' own loadEnrichedItems +
// buildResponse. "Show everything for this client" (by request -- this is
// a full-picture lookup, not a working checklist) is expressed entirely
// through the includeAllRenewals/includeCancelled/showAllDone options
// below, same functions Contract Checks itself uses for its own "Show ALL
// Renewals" + "Show Cancelled" + "Show All Done" checkboxes all ticked at
// once, plus hideRenewalOrProcessingOnly left off.
router.get('/orders', async (req, res) => {
  const sinceDate = req.query.since;
  if (!sinceDate || !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate)) {
    return res.status(400).json({ error: 'Query param "since" is required in YYYY-MM-DD format.' });
  }
  try {
    const startISO = aestDayBoundsIso(sinceDate).startISO;
    const filterTerm = (req.query.client || '').trim();
    const items = await contractChecks.loadEnrichedItems(PROCESS_TYPE, startISO);
    const { totalCount, statusCounts, byClient } = contractChecks.buildResponse(items, {
      filterTerm,
      includeAllRenewals: true,
      includeCancelled: true,
      showAllDone: true,
      hideRenewalOrProcessingOnly: false,
    });
    // Same Rewst - Stage Done icon flag and ticket-details enrichment
    // (createDate -- drives the "?" date-mismatch icon) Contract Checks'
    // own page shows, by request -- this route bypasses that page's own
    // GET / route (where they normally run), so both have to be called
    // here too. Run together, not sequentially -- same reasoning as that
    // route's own Promise.all.
    const visibleOrders = byClient.flatMap((g) => g.orders);
    await Promise.all([contractChecks.attachRewstStageDoneFlags(visibleOrders), contractChecks.attachTicketDetails(visibleOrders)]);
    res.json({ sinceDate, filterTerm: filterTerm || null, totalCount, statusCounts, byClient });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Section 2 -- Subscriptions, via Ingram Subscriptions' own getReport().
// No subscription-name filter, "All Statuses" hardcoded off (active +
// pending only) -- both by request ("No other search criteria" /
// "'All Statuses' off").
router.get('/subscriptions', async (req, res) => {
  try {
    const filterTerm = (req.query.client || '').trim();
    const data = await ingramSubscriptions.getReport(filterTerm, '', '', '', false, false);
    res.json(data);
  } catch (err) {
    console.error(err);
    const detail = err.response ? `Ingram API returned HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}` : err.message;
    res.status(500).json({ error: detail });
  }
});

// Section 3 (between Subscriptions and Contracts on the page, by request) --
// Microsoft 365 Tenancy. PRIMARY path: the client's real Microsoft tenant
// ID (Ingram's own subscription DETAIL endpoint carries it under
// fulfillmentParameters as ms_customer_id -- confirmed elsewhere this
// session, live, to be the actual MS tenant id, not a Rewst-internal one)
// joined against Rewst's OWN tenant_id field for an EXACT match, by request
// ("use the Tenant ID from Ingram Micro... is that a better choice?") --
// an exact GUID join can't misfire the way name matching sometimes does
// (e.g. "Sleepys" vs "Sleepy's Pty Ltd", worked around on Match IDs with an
// apostrophe-stripping fix; simply doesn't come up here). FALLBACK, by
// request ("if not found in Ingram Micro, only then try Rewst"): when
// there's no Microsoft-named Ingram subscription to read a tenant id off
// at all, or that tenant id doesn't match any real Rewst customer, fall
// back to the same name-matching cascade Match IDs' own cross-reference
// uses (matchRewstCustomerByName() below) -- lets this section still work
// for a client whose M365 licensing isn't tracked through Ingram at all.
// Either way, once the right Rewst customer is found, its OWN
// linked_organizations[0].id (Organisation ID -- a different, Rewst-
// internal identifier, not a Microsoft one) is what the Customer M365
// Licenses webhook itself needs.
function normalizeClientName(s) {
  return (s || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/\b(pty ltd|pty|ltd|inc|llc|co)\b/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
// Single best match only -- an ambiguous result (more than one candidate at
// a given stage) returns null rather than guessing, unlike Match IDs' own
// cascade (which surfaces ambiguous candidates for a human to pick from in
// its own list view -- there's no equivalent picker here, so showing the
// WRONG client's licenses by a bad guess would be worse than showing none).
function matchRewstCustomerByName(clientName, rewstCustomers) {
  const norm = normalizeClientName(clientName);
  if (!norm) return null;
  const stages = [
    (r) => normalizeClientName(r.company_name) === norm,
    (r) => (r.linked_organizations || []).some((o) => normalizeClientName(o.name) === norm),
    (r) => {
      const cn = normalizeClientName(r.company_name);
      return cn && (cn.includes(norm) || norm.includes(cn));
    },
    (r) => (r.linked_organizations || []).some((o) => {
      const on = normalizeClientName(o.name);
      return on && (on.includes(norm) || norm.includes(on));
    }),
  ];
  for (const stage of stages) {
    const candidates = rewstCustomers.filter(stage);
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) return null; // ambiguous -- don't guess
  }
  return null;
}

// The shared leading text across a set of strings, cut back to the last
// full word so it never ends mid-word (e.g. two names sharing everything
// up to "...Business Stan" reports "...Business", not "...Business Stan").
// Used by /m365-tenancy below for an ambiguous multi-row SKU match --
// returns the FULL string unchanged when every value is identical (the
// common real-world case: same product, two Ingram listings), null when
// nothing at all is shared (falls back to the raw SKU at the call site).
function commonWordPrefix(strings) {
  const values = [...new Set(strings.filter(Boolean))];
  if (values.length === 0) return null;
  let prefix = values[0];
  for (const v of values.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < v.length && prefix[i] === v[i]) i++;
    prefix = prefix.slice(0, i);
  }
  const atWordBoundary = values.every((v) => v.length === prefix.length || v[prefix.length] === ' ');
  if (!atWordBoundary) {
    const lastSpace = prefix.lastIndexOf(' ');
    prefix = lastSpace >= 0 ? prefix.slice(0, lastSpace) : '';
  }
  prefix = prefix.trim();
  return prefix || null;
}

router.get('/m365-tenancy', async (req, res) => {
  const subscriptionId = (req.query.subscriptionId || '').trim();
  const clientName = (req.query.clientName || '').trim();
  if (!subscriptionId && !clientName) {
    return res.status(400).json({ error: 'subscriptionId and/or clientName is required.' });
  }
  try {
    let tenantId = null;
    if (subscriptionId) {
      const token = await getIngramToken();
      const detail = await getSubscriptionDetail(subscriptionId, token);
      const tenantParam = (detail.fulfillmentParameters || []).find((p) => p.name === 'ms_customer_id');
      tenantId = tenantParam && tenantParam.value ? tenantParam.value : null;
    }

    const rewstCustomers = await fetchRewstCustomers();
    let rewstCustomer = tenantId ? rewstCustomers.find((c) => c.tenant_id === tenantId) : null;
    let tenantSource = rewstCustomer ? 'ingram' : null;

    if (!rewstCustomer && clientName) {
      const nameMatch = matchRewstCustomerByName(clientName, rewstCustomers);
      if (nameMatch) {
        rewstCustomer = nameMatch;
        tenantId = nameMatch.tenant_id || tenantId;
        tenantSource = 'rewst-name-match';
      }
    }

    if (!rewstCustomer) {
      return res.json({ matched: false, tenantId, reason: 'no-rewst-customer' });
    }
    const org = (rewstCustomer.linked_organizations || [])[0];
    if (!org || !org.id) {
      return res.json({ matched: false, tenantId, rewstClientName: rewstCustomer.company_name, reason: 'no-organisation-id' });
    }

    const webhookUrl = process.env.REWST_WEBHOOK_Customer_M365_Licenses_URL;
    if (!webhookUrl) throw new Error('REWST_WEBHOOK_Customer_M365_Licenses_URL is not configured in .env.');
    const licensesRes = await axios.post(webhookUrl, { org_id: org.id }, { headers: { 'Content-Type': 'application/json' } });
    // Real confirmed shape (live-checked this session): the Rewst workflow
    // wraps Microsoft Graph's own GET /subscribedSkus response as
    // { subscribed_skus: { status_code, response, request, data: { value: [...] } } }.
    const skuRows = licensesRes.data?.subscribed_skus?.data?.value || [];
    // Matched against Contract Checks' own product_mappings reference table
    // on its "Microsoft SKU" column (ms_sku_part_number), by request --
    // returns that SKU's Microsoft Friendly Name (productName) plus its
    // Ingram Micro Product Name(s) (ingramProductName, kept OUT of the
    // rendered table client-side -- by request, "keep that column
    // hidden" -- client.js uses it as this row's hover title instead of a
    // dropped field). Case-insensitive (Graph's own skuPartNumber casing is
    // consistent in practice, but the reference table was hand-typed from a
    // spreadsheet, so don't assume it matches case-for-case) and read fresh
    // every request -- it's a local SQLite read, not an external call.
    //
    // The same Microsoft SKU can legitimately sit on more than one
    // product_mappings row -- grouped by SKU rather than a last-one-wins
    // Map, so an ambiguous match is never silently dropped down to one
    // arbitrary row. Rows with no SKU at all are excluded from the index
    // -- grouping them under a blank key would falsely "match" every one
    // of them together if a real SKU were ever blank too.
    const mappingsBySku = new Map();
    for (const m of contractChecks.listProductMappings()) {
      const key = (m.ms_sku_part_number || '').trim().toUpperCase();
      if (!key) continue;
      if (!mappingsBySku.has(key)) mappingsBySku.set(key, []);
      mappingsBySku.get(key).push(m);
    }
    const skus = skuRows
      .map((s) => {
        // Real data carries a trailing zero-width space on some SKU names
        // (a genuine Graph/Rewst quirk, not a parsing bug) -- stripped here
        // so it doesn't render as an invisible stray character.
        const sku = (s.skuPartNumber || '').replace(new RegExp('[\\u200B\\u200C\\u200D\\uFEFF]', 'g'), '').trim();
        const matches = mappingsBySku.get(sku.toUpperCase()) || [];
        let productName = null;
        let ingramProductName = null;
        // Kept as its own field (rather than baked into productName as
        // text) so client.js can style the "[N]" count on its own -- by
        // request, in red -- without having to parse it back out of a
        // string. null on a clean single match/no match; the real count on
        // an ambiguous one.
        let matchCount = null;
        // Per-row breakdown for the ambiguous-match "[N]" tooltip -- by
        // request, "Ingram Product Name [MS SKU]" per line. Every matched
        // row shares the identical ms_sku_part_number (that's the grouping
        // key ambiguity comes from in the first place), so the bracket
        // repeats the same SKU each line -- still shown per-row rather than
        // once, since that's the exact format asked for and it's cheap to
        // build. null except on an ambiguous match.
        let ambiguousMatches = null;
        // product_mappings' own `free` column (1/0/NULL), by request: split
        // the rendered table into "real" products vs Free ones, so a client
        // with several free SKUs (Pacgold was the test case) doesn't bury
        // the products actually worth checking. An unmapped SKU (no matches
        // at all) always stays in the main table -- there's no `free` value
        // to go on, and the whole point of that table is surfacing things
        // that still need a mapping. An ambiguous multi-match only counts as
        // free when EVERY matched row agrees it's free -- a mixed result is
        // treated as not-free (kept in the main table) rather than guessing.
        let isFree = false;
        // Every real Autotask name product_mappings knows for this SKU
        // (both its "server name" and "invoice name" columns -- a real
        // Autotask Service/contract line can legitimately use either one
        // as its own name), by request ("Contract (AT)" column -- the
        // set client.js matches Contract Services' own rows against).
        // Deduped, since an ambiguous multi-match can easily repeat the
        // same Autotask name across more than one product_mappings row.
        const autotaskNames = [
          ...new Set(matches.flatMap((m) => [m.autotask_contract_server_name, m.autotask_contract_invoice_name]).filter(Boolean)),
        ];
        if (matches.length === 1) {
          productName = matches[0].friendly_ms_product_name;
          ingramProductName = matches[0].ingram_product_name;
          isFree = matches[0].free === 1;
        } else if (matches.length > 1) {
          // By request: "show any Matching portion of the result followed
          // by [Number of Matches]" -- the shared leading text across every
          // matched row's Friendly Name (their full name, unchanged, when
          // they all happen to agree, same as O365_BUSINESS_ESSENTIALS'S
          // two rows above), so an ambiguous match is visibly different
          // from a clean single one instead of picking a winner.
          productName = commonWordPrefix(matches.map((m) => m.friendly_ms_product_name)) || sku;
          ingramProductName = [...new Set(matches.map((m) => m.ingram_product_name).filter(Boolean))].join('\n');
          matchCount = matches.length;
          isFree = matches.every((m) => m.free === 1);
          ambiguousMatches = matches.map((m) => ({ ingramProductName: m.ingram_product_name, msSku: m.ms_sku_part_number }));
        }
        return {
          sku,
          status: s.capabilityStatus || '',
          enabled: s.prepaidUnits?.enabled ?? null,
          consumed: s.consumedUnits ?? null,
          suspended: s.prepaidUnits?.suspended ?? null,
          productName,
          ingramProductName,
          autotaskNames,
          matchCount,
          ambiguousMatches,
          isFree,
        };
      })
      .sort((a, b) => a.sku.localeCompare(b.sku));

    res.json({ matched: true, tenantId, tenantSource, rewstClientName: rewstCustomer.company_name, organisationId: org.id, skus });
  } catch (err) {
    console.error(err);
    const detail = err.response ? `Request failed: HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}` : err.message;
    res.status(500).json({ error: detail });
  }
});

// M365 Tenancy's own "Show Users" button, by request -- only called on
// click (a second, separate Rewst call from /m365-tenancy's own, not
// folded into that route, since most searches never need the user list
// at all). Takes the SAME real Rewst Organisation ID /m365-tenancy's own
// response already resolved (data.organisationId) -- client.js passes it
// straight through rather than this route re-resolving the Rewst customer
// a second time.
router.get('/m365-users', async (req, res) => {
  const organisationId = (req.query.organisationId || '').trim();
  if (!organisationId) return res.status(400).json({ error: 'organisationId is required.' });
  try {
    const webhookUrl = process.env.REWST_WEBHOOK_M365_Users_URL;
    if (!webhookUrl) throw new Error('REWST_WEBHOOK_M365_Users_URL is not configured in .env.');
    const usersRes = await axios.post(webhookUrl, { org_id: organisationId }, { headers: { 'Content-Type': 'application/json' } });
    // Real confirmed shape (live-checked this session) -- same Rewst raw-
    // HTTP-action envelope Customer_M365_Licenses above uses, just under
    // its own "get_users" key: { get_users: { status_code, response,
    // request, data: { value: [...] } } }.
    //
    // CONFIRMED LIVE: the underlying Graph query this Rewst workflow runs
    // does NOT currently $select officeLocation (only displayName, mail,
    // userPrincipalName, assignedLicenses, department, accountEnabled) --
    // every row's Office comes back blank here until that field is added
    // to the Rewst workflow itself (a Rewst Engine change, outside this
    // codebase). Still returned as its own field/column rather than
    // dropped, so it starts working with no code change here the moment
    // that's added Rewst-side.
    // Enabled accounts, plus disabled accounts that STILL hold a license
    // (worth seeing -- a disabled account whose license was never cleaned
    // up), by request -- drops the bulk of real noise this tenant actually
    // has (dozens of disabled, unlicensed guest/ex-staff accounts, see
    // this route's own live test this session: 73 total users, 11
    // licensed). accountEnabled briefly vanished from this Rewst workflow's
    // own output (confirmed live, a separate session finding) -- this
    // filter quietly degraded to "has a license" only for a while; back to
    // its original intended behaviour now that the field has returned.
    const userRows = (usersRes.data?.get_users?.data?.value || []).filter((u) => u.accountEnabled || (u.assignedLicenses || []).length > 0);

    // Licenses shown as friendly names, not raw GUIDs, by request -- same
    // product_mappings reference table /m365-tenancy matches against
    // above, just keyed on its own ms_sku_id column (the real Microsoft
    // SKU GUID Graph's own assignedLicenses[].skuId already is) instead of
    // ms_sku_part_number. Falls back to the raw skuId (still better than
    // dropping it silently) for anything product_mappings has no
    // ms_sku_id filled in for yet.
    // Free-ness travels alongside the name now, by request ("put any free
    // licenses after the others ... in grey text and italics") -- same
    // product_mappings.free column /m365-tenancy's own Free Products
    // split already reads, just keyed on ms_sku_id here instead of
    // ms_sku_part_number.
    // user_level travels alongside the name/free-ness too, by request --
    // Tech Cover Elite's own "Licensed Users" table reads this to bucket
    // each license into U1-U4.
    const nameBySkuId = new Map();
    const freeBySkuId = new Map();
    const userLevelBySkuId = new Map();
    for (const m of contractChecks.listProductMappings()) {
      const key = (m.ms_sku_id || '').trim().toLowerCase();
      if (key) {
        nameBySkuId.set(key, m.friendly_ms_product_name || m.ms_sku_part_number || m.ms_sku_id);
        freeBySkuId.set(key, m.free === 1);
        userLevelBySkuId.set(key, m.user_level ?? null);
      }
    }

    const users = userRows
      .map((u) => ({
        displayName: u.displayName || '',
        // mail is null for some real accounts (shared mailboxes/rooms,
        // confirmed live) -- userPrincipalName is always present and is
        // still a real sign-in address, so it's the fallback rather than
        // leaving the cell blank.
        email: u.mail || u.userPrincipalName || '',
        // Graph's own "Member"/"Guest" distinction, by request.
        userType: u.userType || '',
        // Shown as a "Status" column (Enabled/Disabled) client-side, and
        // also drives the red/orange row-highlight there -- by request.
        accountEnabled: Boolean(u.accountEnabled),
        department: u.department || '',
        office: u.officeLocation || '',
        licenses: (u.assignedLicenses || [])
          .map((l) => {
            const key = (l.skuId || '').trim().toLowerCase();
            const name = nameBySkuId.get(key) || l.skuId;
            return name ? { name, free: freeBySkuId.get(key) === true, userLevel: userLevelBySkuId.get(key) ?? null } : null;
          })
          .filter(Boolean),
      }))
      // All Members before any Guest (or other/blank userType), by
      // request ("Show all Members first, then guest users") -- same
      // table, just grouped; alphabetical by displayName within each
      // group, same as before.
      .sort((a, b) => {
        const aMember = a.userType === 'Member' ? 0 : 1;
        const bMember = b.userType === 'Member' ? 0 : 1;
        if (aMember !== bMember) return aMember - bMember;
        return a.displayName.localeCompare(b.displayName);
      });

    res.json({ users });
  } catch (err) {
    console.error(err);
    const detail = err.response ? `Request failed: HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}` : err.message;
    res.status(500).json({ error: detail });
  }
});

// Resolves the Autotask Client search term to its matching company/
// companies and, for each one, its "Name:Ingram Micro"/"Name:Datto RMM" UDF
// values -- by request, so the Ingram Client/Datto Site fields can default
// to a company's own recorded match (see Data Matching's own write path for
// how those UDFs get set) instead of just mirroring whatever's typed into
// Autotask Client, while still falling back to that same mirror when a
// company has no UDF value of its own ("assume matches"). Same
// wildcard/exactClient convention as Contract Services' own buildReport()
// (`exactClient && clientSearch ? eq : parseWildcard`), so this always
// agrees with whichever companies that section's own search would resolve
// to. Deliberately NOT reusing @dashboard/autotask-client's own
// resolveSingleCompany() -- its own trimmed 'ambiguous' shape doesn't carry
// userDefinedFields through, and every match (not just a single resolved
// one) is needed here, not just the ambiguous-list case.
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
    const nameMatches = await listAll(client.companies, matchFilter);
    // Also matches against each candidate's Parent Account Name, both
    // directions -- see @dashboard/autotask-client's own
    // expandCompanyMatchesByParent() for the mechanics (rolled out from
    // Client Summary, by request).
    const matches = await expandCompanyMatchesByParent(client, nameMatches);

    const udfValue = (company, udfName) => {
      const udf = (company.userDefinedFields || []).find((u) => u.name === udfName);
      return udf?.value?.trim() || null;
    };

    res.json({
      matches: matches
        .map((c) => ({
          id: c.id,
          companyName: c.companyName,
          ingramClient: udfValue(c, 'Name:Ingram Micro'),
          dattoSite: udfValue(c, 'Name:Datto RMM'),
        }))
        .sort((a, b) => a.companyName.localeCompare(b.companyName)),
    });
  } catch (err) {
    console.error('Check Client: resolve-client failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Section 4 -- Contract Services, via Contract Services' own buildReport().
// No service-name search -- just the client + month, by request. exactClient
// (by request -- the blank-label checkbox right after Autotask Client)
// forces an exact companyName match instead of the dashboard-wide wildcard/
// contains convention -- useful when the Autotask Client search itself
// resolves ambiguously (a name that's a substring of another real client).
router.get('/services', async (req, res) => {
  const month = req.query.month;
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ error: 'Query param "month" is required in YYYY-MM format.' });
  }
  try {
    const filterTerm = (req.query.client || '').trim();
    const exactClient = req.query.exactClient === 'true';
    const data = await contractServices.buildReport(month, '', filterTerm, exactClient);
    // Lets client.js show/hide the "click a Units cell to adjust it"
    // affordance without a separate round trip -- same convention
    // packages/shell/rollout-tracker-server.js's own GET / already uses for
    // its own isManager flag. The write route below double-checks this
    // same gate server-side regardless -- this flag only controls the UI.
    res.json({ ...data, isManager: isContractManager(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// "Adjust contract units" -- Check Client's own thin delegate to Contract
// Services' real write (see that package's own adjustUnits() for the full
// "why", including the Autotask entity involved and its irreversibility),
// same in-process-delegation shape GET /services above already uses for
// its own read. Gated here too, not just client-side -- never trust a
// hidden button alone for a write this consequential.
router.post('/services/adjust-units', async (req, res) => {
  if (!isContractManager(req)) {
    return res.status(403).json({ error: 'Only a Contract Manager can adjust contract units.' });
  }
  try {
    const actor = { email: req.session.user.email, name: req.session.user.name };
    const result = await contractServices.adjustUnits(req.body || {}, actor);
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// "Other Contracts" box on the Client Check Summary, by request -- every
// real contract on the already-resolved company/companies (GET /services'
// own byCompany[].companyId, one per real Autotask company this search
// matched) EXCEPT Tech Cover ones, which the Summary's own Tech Cover
// sections already cover. Same in-process-delegation shape GET /services
// above already uses -- no new Autotask query logic here, just Contract
// Services' own buildOtherContracts(). Which statuses to actually show
// (the "only an Inactive one if it ended recently" rule) is a display
// decision made client-side, same as every other Tech Cover display rule
// -- this just returns every non-Tech-Cover contract, unfiltered by status.
router.get('/other-contracts', async (req, res) => {
  try {
    const companyIds = (req.query.companyIds || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n));
    if (companyIds.length === 0) return res.json({ contracts: [] });
    const contracts = await contractServices.buildOtherContracts(companyIds, ['tech cover elite', 'tech cover essentials']);
    res.json({ contracts });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Section 5 -- Datto RMM, via @dashboard/datto-rmm's own lib.js (NOT its
// server.js -- that package's own router/cache is for its account-wide
// overview page, a different shape; this calls the underlying client
// functions directly, in-process, same "reuse the sibling's own function,
// don't duplicate it" spirit as Sections 1-4 above, just one layer lower
// since datto-rmm/server.js has nothing this page's own per-client shape
// could reuse as-is). Own independent 20-minute cache here (same TTL
// convention as every other external-API snapshot on this dashboard) --
// getAllDevices()/getOpenAlerts() are both real multi-request pulls (the
// alerts one in particular, ~14-20s cold -- see datto-rmm/README.md), so
// this must not re-fetch either on every client search.
//
// Datto's own siteName is a THIRD naming system alongside Autotask's and
// Ingram's own client names (see the Autotask Client/Ingram Client split
// above) -- so this gets its own "Datto Site" search field client-side
// (defaulted from Autotask Client, editable, same one-way-mirror pattern
// Ingram Client already uses) rather than assuming Datto's site names
// line up with either. Matched with matchesWildcard() (@dashboard/
// autotask-client), the same wildcard/contains convention every other
// search on this dashboard uses -- no bespoke fuzzy-matching cascade
// (unlike the Rewst tenant match above) since there's no real Datto site
// name data available to calibrate one against; a plain wildcard search
// the user can adjust themselves is the honest default here.
const DATTO_CACHE_TTL_MS = 20 * 60 * 1000; // 20 min -- same convention as Datto RMM's own overview cache
let dattoDevicesCache = null; // { data, expiresAt }
let dattoDevicesInFlight = null;
async function getCachedDattoDevices(force) {
  if (!force && dattoDevicesCache && Date.now() < dattoDevicesCache.expiresAt) return dattoDevicesCache.data;
  if (!dattoDevicesInFlight) {
    dattoDevicesInFlight = dattoRmm
      .getAllDevices()
      .then((data) => {
        dattoDevicesCache = { data, expiresAt: Date.now() + DATTO_CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        dattoDevicesInFlight = null;
      });
  }
  return dattoDevicesInFlight;
}

let dattoAlertsCache = null; // { data, expiresAt }
let dattoAlertsInFlight = null;
async function getCachedDattoAlerts(force) {
  if (!force && dattoAlertsCache && Date.now() < dattoAlertsCache.expiresAt) return dattoAlertsCache.data;
  if (!dattoAlertsInFlight) {
    dattoAlertsInFlight = dattoRmm
      .getOpenAlerts()
      .then((data) => {
        dattoAlertsCache = { data, expiresAt: Date.now() + DATTO_CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        dattoAlertsInFlight = null;
      });
  }
  return dattoAlertsInFlight;
}

router.get('/datto-rmm', async (req, res) => {
  if (!dattoRmm.hasDattoCredentials()) return res.json({ connected: false });
  const siteTerm = (req.query.site || '').trim();
  if (!siteTerm) return res.status(400).json({ error: 'Query param "site" is required.' });
  // exactSite, by request -- same "force exact match" convention as
  // exactClient on the Autotask Client search above, since Datto's own
  // site names are a third naming system (see this route's own comment
  // above) that can collide on a plain contains/wildcard search (e.g. one
  // client's site name being a substring of an unrelated client's).
  // matchesWildcard() itself has no exact-match op, so this is a plain
  // case-insensitive equality check done here instead, bypassing it
  // entirely when exactSite is set.
  const exactSite = req.query.exactSite === 'true';
  const matchesSite = (value) => (exactSite ? (value || '').trim().toLowerCase() === siteTerm.toLowerCase() : matchesWildcard(value, siteTerm));
  try {
    const force = req.query.force === 'true';
    const [allDevices, alertsResult] = await Promise.all([getCachedDattoDevices(force), getCachedDattoAlerts(force)]);

    const devices = allDevices.filter((d) => matchesSite(d.site));
    const alerts = alertsResult.alerts.filter((a) => matchesSite(a.siteName));

    const bySite = new Map();
    for (const d of devices) {
      if (!bySite.has(d.site)) bySite.set(d.site, []);
      bySite.get(d.site).push(d);
    }
    const sites = [...bySite.keys()].sort((a, b) => a.localeCompare(b));

    res.json({
      connected: true,
      asOf: new Date().toISOString(),
      siteTerm,
      totalDevices: devices.length,
      onlineCount: devices.filter((d) => d.online).length,
      offlineCount: devices.filter((d) => !d.online).length,
      rebootRequiredCount: devices.filter((d) => d.rebootRequired).length,
      bySite: sites.map((site) => ({ site, devices: bySite.get(site) })),
      alertsTotalCount: alerts.length,
      // Real alerts total (alertsResult.totalCount) can be bigger than this
      // client-matched list even when NOT truncated overall -- that's just
      // every High/Critical alert account-wide, most of which belong to
      // other clients. truncated only means "the underlying account-wide
      // fetch itself hit its own safety cap" (see datto-rmm/lib.js), which
      // would make even THIS client's own count potentially incomplete --
      // worth flagging here rather than silently inheriting.
      alertsTruncated: alertsResult.truncated,
      alerts,
    });
  } catch (err) {
    console.error(err);
    const detail = err.response ? `Datto API returned HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}` : err.message;
    res.status(500).json({ error: detail });
  }
});

module.exports = router;
