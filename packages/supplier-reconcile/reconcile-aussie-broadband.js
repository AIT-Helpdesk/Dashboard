// Aussie Broadband reconciliation -- pure functions, no Graph/Autotask
// calls (server.js wires live data into these). Matches entirely by the
// circuit ID (AVC/OVC) embedded in an Autotask contract service's own
// name -- by request (Nov 2026): "If we match by AVC and OVC on the
// service items within active contracts we will not need to match by
// client name and multiples will be handled automatically" (one Autotask
// Client can have several circuits -- confirmed live, Glass Outlet alone
// has 9 real NBN lines across different sites -- each one just resolves
// independently by its own circuit ID, with no separate per-client
// matching step needed at all).

// Same generic shape confirmed live against real contract service names
// -- "AVC000244219903: Business Internet NBN 100/40 Bronze SLA" (the
// canonical, preferred position -- the id FIRST, followed by a colon),
// "Internet - NBN 50/20 Unlimited Standard\nAVC000234693754" (the id at
// the END instead -- still a real match, just not yet in the preferred
// format), and (rarer) buried mid-string among several other lines. Only
// ever found in a row's own `serviceName` (the per-contract invoice
// description) -- `serviceItemName` is the shared catalog name ("Internet
// - Aussie B - NBN 50/20..."), reused across every circuit of the same
// plan type, and never carries a circuit-specific id.
function findCircuitMatch(avcOvc, autotaskRows) {
  for (const row of autotaskRows) {
    const text = row.serviceName || '';
    const idx = text.indexOf(avcOvc);
    if (idx === -1) continue;
    // Canonical position is the very start of the string (ignoring
    // incidental leading whitespace) -- by request, "the AVC is
    // sometimes on the end so add this check but highlight Orange to
    // indicate needs an update" for every OTHER position.
    const needsUpdate = text.trimStart().indexOf(avcOvc) !== 0;
    return { row, needsUpdate };
  }
  return null;
}

// Placeholder SINGLE target, same reasoning/shape as reconcile-foxit.js's
// own MIN_MARKUP_PERCENT -- "we will probably end up with a target per
// supplier" eventually, not yet.
const MIN_MARKUP_PERCENT = 15;
function marginStatus(cost, sell) {
  if (!cost) return null;
  const percent = ((sell - cost) / cost) * 100;
  return { percent, good: percent >= MIN_MARKUP_PERCENT };
}

// circuits: parseAussieBroadbandFile()'s own output, already merged
// across every file in the period (summed per avcOvc if the same circuit
// somehow appears in more than one of this period's files). autotaskRows:
// every row contractServices.buildReport() returned for the
// { namePrefix: 'Internet', activeOnly: true } scope, flattened across
// companies -- by request, this single account-wide-but-scoped query
// stands in for a per-client lookup entirely, since there is no client to
// resolve first.
function reconcileAussieBroadband(circuits, autotaskRows) {
  return circuits.map((circuit) => {
    const match = findCircuitMatch(circuit.avcOvc, autotaskRows);
    // Cost is Aussie Broadband's own real charge for this circuit
    // (circuit.amount, straight off the uploaded invoice) -- never
    // Autotask's own recorded Cost field, by request (Nov 2026): "the
    // cost... I'm interested in is the cost that the supplier is actually
    // charging us, the Autotask cost can be excluded in all cases". Known
    // regardless of whether a contract match was even found -- an
    // UNMATCHED circuit still shows its real cost (and a fully negative
    // Diff), surfacing exactly the "Aussie Broadband is billing for this
    // circuit but there's no matching active Internet contract at all"
    // case, on top of the existing "no match" flag. Sell stays
    // Autotask's own configured client billing price, defaulting to 0
    // when there's no contract line to read it from at all.
    const cost = circuit.amount;
    const sell = match ? match.row.price || 0 : 0;
    const margin = marginStatus(cost, sell);
    return {
      avcOvc: circuit.avcOvc,
      clientNameFromCsv: circuit.clientNameFromCsv,
      companyName: match ? match.row.companyName : null,
      contractName: match ? match.row.contractName : null,
      contractUrl: match ? match.row.contractUrl : null,
      // Aussie Broadband's own description of the circuit (e.g. "NBN HFC
      // 100Mbps/40Mbps with Unlimited Data"), from the CSV's own
      // ItemDescription column -- by request, shown instead of Autotask's
      // own serviceItemName, so a reader sees what the supplier itself
      // calls this circuit. Available regardless of whether a contract
      // match was found (circuit.product, from parseAussieBroadbandFile()'s
      // own anchor-row parsing) -- an unmatched circuit still shows its
      // real product alongside its real cost.
      productName: circuit.product,
      aussieBroadbandAmount: circuit.amount,
      contractCost: cost,
      contractSell: sell,
      marginPercent: margin ? margin.percent : null,
      marginGood: margin ? margin.good : null,
      needsUpdate: match ? match.needsUpdate : false,
      matched: !!match,
    };
  });
}

module.exports = { reconcileAussieBroadband, MIN_MARKUP_PERCENT };
