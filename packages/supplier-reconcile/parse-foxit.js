// Pure, credential-free parser for a Pax8 Foxit billing export -- CSV
// confirmed live against a real file (Nov 2026 sample), columns:
// record_id, purchase_order_number, type, company_id, company_name,
// start_period, end_period, quantity, unit_of_measure, sku, description,
// invoice_date, ... (plus several price/tax columns this reconciliation
// never needs). Uses the `xlsx` library (already a dependency elsewhere
// on this dashboard, see @dashboard/vicyber-reports) rather than a
// hand-rolled comma-split -- confirmed live it correctly handles a quoted
// field containing a comma, which a plain split(',') would not.
const XLSX = require('xlsx');

// Two kinds of row matter here:
//   'subscription' -- the CURRENT ongoing charge for one license line.
//     Summing every 'subscription' row for a company_id gives that
//     company's current total seat count -- confirmed live against a
//     real multi-SKU case (G & H Civil Contractors: 19 seats on one SKU
//     + 1 on a newer SKU = 2 separate 'subscription' rows, correctly
//     totalling 20, matching the real Autotask contract's own total).
//   'prorate' -- a mid-cycle event: either a quantity CHANGE on an
//     existing line (can be negative), or the partial first period of a
//     brand-new line (paired with its own very next 'subscription' row
//     by a shared record_id). Never summed into the total -- it's a
//     delta/context note, not a snapshot -- but kept for display since
//     it often carries the real Autotask ticket number
//     (purchase_order_number) that caused the change.
function parseFoxitFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw
    .filter((r) => r.company_id && r.type)
    .map((r) => ({
      companyId: String(r.company_id).trim(),
      companyName: (r.company_name || '').trim(),
      type: (r.type || '').trim().toLowerCase(),
      quantity: Number(r.quantity) || 0,
      // Pax8's own EXTENDED cost for this line (cost_total = cost/unit x
      // quantity, confirmed live) -- what Pax8 is actually charging us for
      // it, by request (Nov 2026): "the cost... I'm interested in is the
      // cost that the supplier is actually charging us, the Autotask cost
      // can be excluded in all cases". Summed per company in
      // reconcile-foxit.js's own foxitQuantityByCompanyId(), same
      // subscription-rows-only rule as quantity.
      costTotal: Number(r.cost_total) || 0,
      sku: r.sku || null,
      description: r.description || null,
      startPeriod: r.start_period || null,
      endPeriod: r.end_period || null,
      // Pax8's own "N/A" placeholder when a row has no real ticket --
      // normalised to null here so callers never have to check for both.
      purchaseOrderNumber: r.purchase_order_number && r.purchase_order_number !== 'N/A' ? r.purchase_order_number : null,
      invoiceDate: r.invoice_date || null,
    }));

  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real Pax8 Foxit export (expects columns like company_id, type, quantity, start_period, end_period)?');
  }
  return rows;
}

// "15/11/2026" -> "2026-11" (DD/MM/YYYY, Australian convention, confirmed
// live against the real export).
function dmyToMonthKey(dmy) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(dmy || '');
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}`;
}

// The file's own TRUE period, by request (Nov 2026) -- "use the column
// end_period as the Year & Month". Each client's own end_period lands a
// few days either side of the real target month (rolling anniversary
// billing, confirmed live: a real file's end_periods ranged from the
// 13th to the 30th), so this takes the MOST COMMON end_period month
// across every 'subscription' row -- never 'prorate' rows, which are
// often a partial PRIOR month's tail-end and would skew it (confirmed
// live: G & H Civil Contractors' own prorate row ends 31/10 while its
// real November charge is the very next row). Returns null when no
// 'subscription' row has a readable end_period at all.
function derivePeriodFromRows(rows) {
  const counts = new Map();
  for (const r of rows) {
    if (r.type !== 'subscription') continue;
    const key = dmyToMonthKey(r.endPeriod);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (counts.size === 0) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

module.exports = { parseFoxitFile, derivePeriodFromRows };
