// Foxit (from Pax8) reconciliation -- pure functions, no Graph/Autotask
// calls (server.js wires live data into these). The first real
// supplier-specific comparison in this package; see README's own "slowly
// expand, one supplier at a time" framing for why this isn't a generic
// plugin framework yet -- there's only one supplier implemented so far,
// nothing to generalise from.

// Sums every 'subscription' row's quantity AND cost per company_id --
// quantity is this company's current total Foxit seat count, cost is what
// Pax8 is actually charging for it (see parse-foxit.js's own comment for
// why 'prorate' rows are excluded from both totals, and why summing every
// 'subscription' row rather than taking just one is correct even when a
// company has more than one active SKU). `prorate` rows are kept
// separately, for display as context only -- never summed.
function foxitQuantityByCompanyId(csvRows) {
  const totals = new Map(); // companyId -> quantity
  const costs = new Map(); // companyId -> Pax8's own total cost
  const changes = new Map(); // companyId -> recent prorate change rows
  for (const r of csvRows) {
    if (r.type === 'subscription') {
      totals.set(r.companyId, (totals.get(r.companyId) || 0) + r.quantity);
      costs.set(r.companyId, (costs.get(r.companyId) || 0) + r.costTotal);
    } else if (r.type === 'prorate') {
      if (!changes.has(r.companyId)) changes.set(r.companyId, []);
      changes.get(r.companyId).push({
        description: r.description,
        ticketNumber: r.purchaseOrderNumber,
        quantity: r.quantity,
        period: r.startPeriod && r.endPeriod ? `${r.startPeriod} - ${r.endPeriod}` : null,
      });
    }
  }
  return { totals, costs, changes };
}

// A contract's own Foxit line(s) for the month, reduced to one current
// snapshot -- same dedupe-by-line-keep-latest-then-sum-across-lines shape
// check-client/client.js's own contractMatchesForSku() already uses for
// the identical "several ContractServiceUnits sub-periods within one
// month for what's really one logical line" shape (confirmed live: G & H
// Civil Contractors' own Foxit line showed as two consecutive
// sub-periods -- one a partial-period artifact, the other the real
// current rate -- summing both would have wrongly doubled every figure,
// units AND price/cost alike, so price/cost get the exact same "latest
// row per line, then sum across lines" treatment as units always has).
// `price`/`cost` on a ContractServiceUnit are already EXTENDED totals for
// that row's own date range (confirmed live: Core Resources' 24 units at
// cost=456 is exactly $19.00/unit), not a per-unit rate -- so summing the
// kept rows' own price/cost needs no further multiplication.
function currentFoxitContractSnapshot(contractRows) {
  const latestByLine = new Map(); // lineKey -> latest-dated row
  for (const r of contractRows) {
    const lineKey = r.isBundle ? `bundle:${r.contractServiceBundleID}` : `service:${r.contractServiceID}`;
    const existing = latestByLine.get(lineKey);
    if (!existing || r.startDate > existing.startDate) latestByLine.set(lineKey, r);
  }
  const lines = [...latestByLine.values()];
  return {
    units: lines.reduce((sum, r) => sum + (r.units || 0), 0),
    cost: lines.reduce((sum, r) => sum + (r.cost || 0), 0),
    sell: lines.reduce((sum, r) => sum + (r.price || 0), 0),
  };
}

// A placeholder SINGLE target for every client, by request (Nov 2026) --
// "we will probably end up with a target per supplier" eventually, not
// yet. Kept as one named constant so that later change is a one-line
// (or one-lookup) edit, not a hunt through the comparison logic.
const MIN_MARKUP_PERCENT = 15;

// null when there's no real cost to measure a markup against (no
// contract line at all) -- never divide by zero. `percent` is how much
// HIGHER the sell price is than cost, as a percentage of cost -- matches
// the brief's own framing ("Sell is < 15% higher than cost") exactly.
function foxitMarginStatus(cost, sell) {
  if (!cost) return null;
  const percent = ((sell - cost) / cost) * 100;
  return { percent, good: percent >= MIN_MARKUP_PERCENT };
}

module.exports = { foxitQuantityByCompanyId, currentFoxitContractSnapshot, foxitMarginStatus, MIN_MARKUP_PERCENT };
