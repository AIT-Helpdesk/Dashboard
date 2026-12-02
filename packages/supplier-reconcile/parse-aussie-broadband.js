// Pure, credential-free parser for a real Aussie Broadband (Carbon
// billing platform) wholesale export -- CSV confirmed live against two
// real files (Nov 2026 sample, 342 + 76 rows). Columns: LineNumber,
// AVC/OVC, ServiceDescription, ServiceAddress, ItemDescription,
// ItemAmount, from_date, to_date, time, Static IP, Basic Support
// Package, Category, Customer Billing Description, Purchase Order
// Number, Customer Cost Centre Reference. The last two are confirmed
// always blank in real data -- never usable as a matching key.
const XLSX = require('xlsx');

// Every row under one AVC/OVC (a physical wholesale circuit -- NBN
// fixed-line or similar) belongs to ONE end client, but only some rows
// carry that client's name: an "anchor" row's own ItemDescription ends
// " - <Client Name>" (e.g. "NBN Fibre 500Mbps/200Mbps with Unlimited
// Data - Amber Worth (Ambient iT)"). Sibling rows for the same circuit
// (add-ons, support packages, wholesale rate adjustments) have no such
// suffix. Confirmed live: every circuit across both real sample files had
// at least one anchor row -- 0 gaps -- except the one real mobile
// broadband row (no AVC/OVC at all), which this pattern also correctly
// fails to match (nothing to carry forward there; see parseAussieBroadbandFile()
// below for how that's surfaced instead of silently dropped).
//
// Group 1 is also the circuit's own "Product" text, by request -- e.g.
// "NBN HFC 100Mbps/40Mbps with Unlimited Data" -- Aussie Broadband's own
// description of what this circuit actually is, shown instead of the
// Autotask side's own serviceItemName. Confirmed live against two real
// sample files that this reads as the access technology + speed, same
// for every row of a given circuit, distinct from the shorter
// ServiceDescription column (plan/pricing TIER, e.g. "Wholesale NBN
// 100Mbps/40Mbps" or "Enterprise NBN 100Mbps/40Mbps Unlimited ($109)") --
// ServiceDescription was shown to the user alongside this one and
// ItemDescription (this field) was the one asked for.
const ANCHOR_PATTERN = /^((?:NBN|Mobile|Broadband|Ethernet|ADSL|Fibre).*?) - (.+)$/i;

// A blank ItemAmount is never a bug -- confirmed live, every single
// "Wholesale Rate Adjustment" row reads this way, with the real dollar
// figure always on the very next row instead (a
// "(discount period: ... billing period: ...)" line). No special pairing
// logic is needed to handle this correctly: summing every row's own
// ItemAmount per circuit (treating blank as 0) already gives the right
// total regardless of which specific row within the circuit carries the
// non-zero figure.
function parseAmount(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  const n = Number(String(raw).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function parseAussieBroadbandFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw
    .filter((r) => r.ItemDescription || r['AVC/OVC'])
    .map((r) => ({
      avcOvc: (r['AVC/OVC'] || '').trim() || null,
      itemDescription: (r.ItemDescription || '').trim(),
      itemAmount: parseAmount(r.ItemAmount),
      fromDate: r.from_date || null,
      toDate: r.to_date || null,
    }));

  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real Aussie Broadband/Carbon export (expects columns like "AVC/OVC", ItemDescription, ItemAmount)?');
  }

  // First pass: every circuit's own client name and product text, from
  // whichever of its rows (in any order) is the anchor.
  const clientNameByCircuit = new Map();
  const productByCircuit = new Map();
  for (const r of rows) {
    if (!r.avcOvc) continue;
    const m = ANCHOR_PATTERN.exec(r.itemDescription);
    if (m) {
      productByCircuit.set(r.avcOvc, m[1].trim());
      clientNameByCircuit.set(r.avcOvc, m[2].trim());
    }
  }

  // Second pass: tag every row (anchor or not) with its circuit's name,
  // and total each circuit's own ItemAmount -- this IS "what Aussie
  // Broadband is charging Ambient for this one circuit this period".
  const totalsByCircuit = new Map(); // avcOvc -> amount
  const noCircuitRows = []; // rows with no AVC/OVC at all -- can't be matched by circuit, see note above
  for (const r of rows) {
    if (!r.avcOvc) {
      noCircuitRows.push(r);
      continue;
    }
    totalsByCircuit.set(r.avcOvc, (totalsByCircuit.get(r.avcOvc) || 0) + r.itemAmount);
  }

  const circuits = [...totalsByCircuit.entries()].map(([avcOvc, amount]) => ({
    avcOvc,
    clientNameFromCsv: clientNameByCircuit.get(avcOvc) || null,
    product: productByCircuit.get(avcOvc) || null,
    amount,
  }));

  return { circuits, noCircuitRows };
}

module.exports = { parseAussieBroadbandFile };
