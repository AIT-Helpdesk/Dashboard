// Huntress reconciliation -- cost recognition at a real $/endpoint rate,
// plus an informational comparison against the Tech Cover Elite contract's
// own "Managed Support Plan" seat count (by request, Jan 2027 -- see
// server.js's own getLatestHuntressRate() and the "Managed Services"
// column added below). This is NOT a Cost/Sell margin comparison like
// Foxit's own -- confirmed live (Dec 2026) there is no Huntress/EDR
// contract service line in Autotask at all, so there's nothing billed
// per-endpoint to compare the invoiced quantity against; the Managed
// Support Plan comparison is a looser sanity check (its own units cover
// more than just EDR-protected devices for some clients -- e.g. a real
// Lenard's Chicken breakdown includes "Websites and Systems" and
// "Microsoft 365 Tenancy" units alongside actual device counts), shown so
// Amber can judge a mismatch herself rather than this code silently
// flagging or hiding anything.
//
// $/endpoint rate: by request (Jan 2027) read from the real latest
// Huntress invoice when one is available (server.js's own
// getLatestHuntressRate(), which reads the EDR line off a real PDF in
// Invoice Intake's own Supplier Docs/Invoices/FILED/Huntress Labs
// Incorporated/ tree), walking back to the latest PRIOR invoice that
// parses if the newest one can't be read. FALLBACK_COST_PER_ENDPOINT
// below (confirmed live from that same real Nov 2026 invoice's own unit
// price, $3.64) is the last resort, used only when nothing in the whole
// filed invoice history can be read. EDR is the only product this
// costs; any other product named in a future export (MDR, SAT, ...) is
// counted but left uncosted rather than guessed at, same "don't invent a
// rate the file/request never gave" discipline COST_PER_DOMAIN follows in
// reconcile-easydmarc.js.
//
// Matching is by company NAME, not a Name:<System> UDF (none exists for
// Huntress). Confirmed live against the real Dec 2026 sample (47 real
// organizations): an exact normalized match resolves 45 of them with zero
// ambiguity; the other 2 ("Lenard's Chicken - All Sites", "Sleepy's Pty
// Ltd") are real organizations with no 1:1 Autotask company at all --
// reported `unmatched`, same "show as no match... I will fix" policy
// Aussie Broadband/Foxit already follow, never guessed at. The one real
// wrinkle on this account is its own franchise "(HO)" naming convention
// (e.g. Huntress' "Sleepy's Alexandria" vs Autotask's "Sleepy's Alexandria
// (HO)") -- normalize() is copied verbatim from
// packages/client-summary/huntress.js's own (same &/and-normalize,
// already proven live there against this account's real company names),
// with one added fallback step (stripHoSuffix) for exactly this
// account-specific suffix. A full bulk company fetch (once per reconcile
// call, not per row) is used rather than a per-row Autotask `eq` query --
// `eq` is exact-string and wouldn't survive the "(HO)" suffix or the real
// case difference ("Ambient iT" vs Autotask's "Ambient IT") at all.
const { getCompanyUrl } = require('@dashboard/autotask-client');

const FALLBACK_COST_PER_ENDPOINT = 3.64;
const COSTED_PRODUCT = 'EDR';

function normalize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/\s*&\s*/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function stripHoSuffix(normalized) {
  return normalized.replace(/\s+ho$/, '');
}

function matchCompany(byNorm, companies, orgName) {
  const n = normalize(orgName);
  let candidates = byNorm.get(n) || [];
  if (candidates.length === 0) {
    candidates = companies.filter((c) => stripHoSuffix(normalize(c.companyName)) === n);
  }
  if (candidates.length === 0) return { status: 'unmatched', company: null, candidateCount: null };
  if (candidates.length > 1) return { status: 'ambiguous', company: null, candidateCount: candidates.length };
  return { status: 'matched', company: candidates[0], candidateCount: null };
}

// `companies` -- every real Autotask company (listAll(client.companies,
// [{ op: 'gte', field: 'id', value: 0 }]), same "all companies" filter
// @dashboard/autotask-client's own getCompanyUdfValueToNameMap() uses),
// fetched once by the caller and passed in rather than refetched here.
// `managedServicesCountByCompanyId` -- companyId -> summed "Tech Cover
// Elite - Managed Support Plan" units for the same period, built by
// server.js's own bulk contractServices.buildReport() call (Map, since
// not every matched client is even ON a Tech Cover Elite contract --
// `undefined`/missing is kept as `null` below, not 0, so "no Tech Cover
// Elite contract at all" never reads as "0 seats, mismatch").
async function reconcileHuntress(companies, rows, costPerEndpoint = FALLBACK_COST_PER_ENDPOINT, managedServicesCountByCompanyId = new Map()) {
  const byNorm = new Map(); // normalized company name -> companies[]
  for (const c of companies) {
    const n = normalize(c.companyName);
    if (!byNorm.has(n)) byNorm.set(n, []);
    byNorm.get(n).push(c);
  }

  const costedRows = [];
  const uncostedProducts = new Set();
  let uncostedCount = 0;

  for (const row of rows) {
    if (row.product !== COSTED_PRODUCT) {
      uncostedProducts.add(row.product || '(blank)');
      uncostedCount += 1;
      continue;
    }
    const match = matchCompany(byNorm, companies, row.orgName);
    const managedServicesCount = match.company ? managedServicesCountByCompanyId.get(match.company.id) ?? null : null;
    costedRows.push({
      orgName: row.orgName,
      orgKey: row.orgKey,
      quantity: row.quantity,
      cost: row.quantity * costPerEndpoint,
      status: match.status,
      companyId: match.company ? match.company.id : null,
      companyName: match.company ? match.company.companyName : null,
      companyUrl: match.company ? await getCompanyUrl(match.company.id) : null,
      companyActive: match.company ? match.company.isActive : null,
      candidateCount: match.candidateCount,
      managedServicesCount,
    });
  }

  return { rows: costedRows, uncostedCount, uncostedProducts: [...uncostedProducts] };
}

// Groups matched rows by Autotask client, by request -- same shape as
// groupEasyDmarcByClient(). Unmatched/ambiguous rows have no client to
// group under, so kept in their own list instead of invented into one.
function groupHuntressByClient(rows) {
  const clients = new Map(); // companyId -> { companyId, companyName, companyUrl, companyActive, managedServicesCount, orgs, totalQuantity, totalCost }
  const unresolved = [];

  for (const r of rows) {
    if (r.status !== 'matched') {
      unresolved.push(r);
      continue;
    }
    if (!clients.has(r.companyId)) {
      clients.set(r.companyId, {
        companyId: r.companyId,
        companyName: r.companyName,
        companyUrl: r.companyUrl,
        companyActive: r.companyActive,
        managedServicesCount: r.managedServicesCount,
        orgs: [],
        totalQuantity: 0,
        totalCost: 0,
      });
    }
    const entry = clients.get(r.companyId);
    entry.orgs.push({ orgName: r.orgName, quantity: r.quantity, cost: r.cost });
    entry.totalQuantity += r.quantity;
    entry.totalCost += r.cost;
  }

  return {
    clients: [...clients.values()].sort((a, b) => a.companyName.localeCompare(b.companyName)),
    unresolved: unresolved.sort((a, b) => a.orgName.localeCompare(b.orgName)),
  };
}

module.exports = { reconcileHuntress, groupHuntressByClient, FALLBACK_COST_PER_ENDPOINT };
