// Exclaimer reconciliation -- usually one PDF invoice per client per
// period (unlike Foxit's one CSV covering every client at once), but
// confirmed live this isn't always true: a client's billing date doesn't
// always land neatly inside one calendar month, so the same client can
// get TWO genuinely separate real invoices filed in the same month
// (different invoice numbers, different amounts -- e.g. Macemark
// Technology: $109.51 on one invoice, $1,421.28 on another, same month).
// grouped by company below (groupExclaimerInvoicesByCompany()) and summed
// into one row, rather than shown twice -- by request, "Macemark and SES
// appear twice". Distinct from a genuine duplicate FILE (the exact same
// invoice saved twice under a slightly different name -- confirmed live,
// Blake Sign Co #2296028, Uniq You #2382172) -- deduplicated by invoice
// number before grouping, in server.js's own /exclaimer-reconcile route,
// so a true duplicate is never double-counted.
//
// Matched by the "Name:Exclaimer" Companies UDF FIRST, keyed by the
// invoice's own account reference code (e.g. "00756-997") -- by request
// (Nov 2026), added once an exact company-name match turned out to miss
// several real clients whose invoice "End User" text doesn't match their
// real Autotask name (e.g. "Sleepys PTY LTD" vs the real "Sleepy's",
// "QLD Greyhounds" vs "Queensland Greyhound Racing Club"). Falls back to
// the exact company-name match (listAll(), never
// @dashboard/autotask-client's own resolveSingleCompany(), which defaults
// to a `contains` search -- see that file's own comment for why that's
// the wrong fit here) for any client not yet set up with the UDF, so
// nothing that already matched by name regresses while the UDF is still
// being populated.
//
// Cost is the sum of each contributing invoice's own monthly-equivalent
// Net Amount (parse-exclaimer.js already divides an annual lump sum down
// to a comparable monthly figure) -- the supplier's own real charge, by
// request (Nov 2026): "the cost... I'm interested in is the cost that the
// supplier is actually charging us, the Autotask cost can be excluded in
// all cases". Sell is Autotask's own configured client billing price for
// its "Exclaimer"-named contract service line, defaulting to 0 when
// there's no contract line to read it from at all -- confirmed live this
// is genuinely mixed on this account: some clients are billed $0 (bundled
// into their Tech Cover Elite MSA, same as EasyDMARC), others have a real
// non-zero Sell price.
const { listAll, getCompanyUrl } = require('@dashboard/autotask-client');
const contractServices = require('@dashboard/contract-services');

const MIN_MARKUP_PERCENT = 15;

// `exclaimerUdfMap` is `Map<accountRef, companyName>` from
// getCompanyUdfValueToNameMap(client, 'Name:Exclaimer') -- fetched ONCE
// per request by the caller (server.js), not per invoice, same convention
// Foxit's own Name:PAX8 lookup already follows.
async function resolveExclaimerCompany(client, invoice, exclaimerUdfMap) {
  const udfCompanyName = invoice.accountRef ? exclaimerUdfMap.get(invoice.accountRef) : null;
  if (udfCompanyName) {
    const udfMatches = await listAll(client.companies, [{ op: 'eq', field: 'companyName', value: udfCompanyName }]);
    if (udfMatches.length === 1) return udfMatches[0];
  }
  const matches = await listAll(client.companies, [{ op: 'eq', field: 'companyName', value: invoice.clientName }]);
  return matches.length === 1 ? matches[0] : null;
}

// Groups a period's own invoice+file items (each `{ invoice, fileName,
// fileUrl }`, already deduplicated by invoice number) by resolved
// company -- an unmatched client groups by its own clientName instead, so
// two DIFFERENT unmatched clients are never merged into one row just for
// both being "no match".
async function groupExclaimerInvoicesByCompany(client, items, exclaimerUdfMap) {
  const groups = new Map(); // groupKey -> { company, items: [] }
  for (const item of items) {
    const company = await resolveExclaimerCompany(client, item.invoice, exclaimerUdfMap);
    const groupKey = company ? `company:${company.id}` : `unmatched:${item.invoice.clientName}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { company, items: [] });
    groups.get(groupKey).items.push(item);
  }
  return [...groups.values()];
}

async function reconcileExclaimerGroup(client, monthKey, company, items) {
  let contractUnits = null; // null -- genuinely unknown (no Autotask match at all), not "0 known"
  let sell = 0;
  if (company) {
    const report = await contractServices.buildReport(monthKey, 'Exclaimer', company.companyName, true);
    const companyReport = (report.byCompany || [])[0];
    contractUnits = 0;
    if (companyReport) {
      // Same dedupe-by-line-keep-latest-then-sum shape
      // currentFoxitContractSnapshot() already uses, in case more than
      // one Exclaimer line/sub-period exists for this company this month.
      const latestByLine = new Map();
      for (const r of companyReport.rows) {
        const lineKey = r.isBundle ? `bundle:${r.contractServiceBundleID}` : `service:${r.contractServiceID}`;
        const existing = latestByLine.get(lineKey);
        if (!existing || r.startDate > existing.startDate) latestByLine.set(lineKey, r);
      }
      const lines = [...latestByLine.values()];
      contractUnits = lines.reduce((sum, r) => sum + (r.units || 0), 0);
      sell = lines.reduce((sum, r) => sum + (r.price || 0), 0);
    }
  }

  // Cost is a straight sum of every contributing invoice's own already-
  // normalised monthly-equivalent cost -- correct whether this client has
  // one invoice this month or several genuinely separate real ones.
  // Edition/invoiced-users describe a SNAPSHOT, not something to sum, so
  // those come from the most recent contributing invoice (by its own
  // Invoice Date) instead.
  const cost = items.reduce((sum, x) => sum + x.invoice.monthlyEquivalentCost, 0);
  const netAmount = items.reduce((sum, x) => sum + x.invoice.netAmount, 0);
  const diff = sell - cost;
  const marginPercent = cost ? (diff / cost) * 100 : null;
  const latest = [...items].sort((a, b) => (b.invoice.invoiceDate || '').localeCompare(a.invoice.invoiceDate || ''))[0].invoice;

  return {
    clientNameFromPdf: latest.clientName,
    companyName: company ? company.companyName : null,
    companyUrl: company ? await getCompanyUrl(company.id) : null,
    matchedToAutotask: !!company,
    edition: latest.edition,
    invoicedUsers: latest.users,
    contractUnits,
    cost,
    sell,
    diff,
    marginPercent,
    marginGood: marginPercent === null ? null : marginPercent >= MIN_MARKUP_PERCENT,
    netAmount,
    invoiceCount: items.length,
    files: items.map((x) => ({ fileName: x.fileName, fileUrl: x.fileUrl, invoiceNumber: x.invoice.invoiceNumber })),
  };
}

module.exports = { resolveExclaimerCompany, groupExclaimerInvoicesByCompany, reconcileExclaimerGroup, MIN_MARKUP_PERCENT };
