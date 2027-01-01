// Pure, credential-free parser for a Huntress billing export -- CSV
// confirmed live (Dec 2026, "billing breakdown.csv"), one row per
// organization (= Autotask client, usually), no dollar amounts at all --
// same "flat per-unit cost, not invoiced per-line" shape as EasyDMARC (see
// reconcile-huntress.js). Real header: "Product,Organization Name,
// Organization Key,Quantity" -- every row in the one real sample seen so
// far is Product "EDR" (endpoint count), but `product` is kept per-row
// rather than assumed, so a future export naming a second Huntress
// product (MDR, SAT, ...) is still parsed correctly, just not yet costed
// by reconcile-huntress.js (see that file's own comment).
const XLSX = require('xlsx');

function parseHuntressFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw
    .map((r) => {
      const orgName = r['Organization Name'] || r.organization_name || null;
      if (!orgName) return null;
      const quantity = Number(r.Quantity ?? r.quantity ?? 0);
      return {
        product: (r.Product || r.product || '').trim() || null,
        orgName: orgName.trim(),
        orgKey: (r['Organization Key'] || r.organization_key || '').trim() || null,
        quantity: Number.isFinite(quantity) ? quantity : 0,
      };
    })
    .filter(Boolean);

  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real Huntress billing export (expects an Organization Name/Quantity column)?');
  }
  return rows;
}

module.exports = { parseHuntressFile };
