// Pure, credential-free parser for an EasyDMARC domain export -- CSV
// confirmed live, semicolon-delimited, one domain per row, no dollar
// amounts at all -- EasyDMARC doesn't invoice per-domain line items, it's
// a flat $10/billable-domain/month cost (see reconcile-easydmarc.js).
// Real header: "Group Name;Domain;Domain Type;Type Change;Previous Type;
// Type Change Date;Status;Removed Date;Billable Domain" (Nov 2026 sample,
// "paid_domain_list.csv" -- superseding an earlier, thinner 2-column
// export this file used to also accept; by request, that older export is
// being retired). Matched by header name, not position.
// "Group Name" is EasyDMARC's own service-tier label (e.g. "Tech Cover
// Elite", "Parked (No emails)"), not a client identifier, kept only for
// display. "Billable Domain" ("yes"/"no") is the authoritative signal for
// whether a domain is actually being charged for -- a domain can exist on
// the account (e.g. removed, or never billable) without costing anything;
// reconcile-easydmarc.js only costs/reconciles billable ones. Missing
// entirely on an older-style export -- defaults to billable in that case,
// same "don't invent a negative the file never claimed" reasoning as any
// other optional field on this dashboard.
const XLSX = require('xlsx');

function parseEasyDmarcFile(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });

  const rows = raw
    .map((r) => {
      const domain = r.Domain || r.domain_name || r.domain || null;
      if (!domain) return null;
      const groupName = r['Group Name'] || r.group_name || r.groupName || null;
      const status = (r.Status || '').trim().toLowerCase() || null;
      const billableRaw = r['Billable Domain'];
      return {
        domain: domain.trim().toLowerCase(),
        groupName: groupName ? groupName.trim() : null,
        status,
        billable: billableRaw === null || billableRaw === undefined ? true : String(billableRaw).trim().toLowerCase() === 'yes',
      };
    })
    .filter(Boolean);

  if (rows.length === 0) {
    throw new Error('No recognizable rows -- is this a real EasyDMARC domain export (expects a Domain/domain_name column)?');
  }
  return rows;
}

module.exports = { parseEasyDmarcFile };
