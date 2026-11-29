// Exclaimer reconciliation -- one PDF invoice per client (unlike Foxit's
// one CSV covering every client at once). Matched by the "Name:Exclaimer"
// Companies UDF FIRST, keyed by the invoice's own account reference code
// (e.g. "00756-997") -- by request (Nov 2026), added once an exact
// company-name match turned out to miss several real clients whose
// invoice "End User" text doesn't match their real Autotask name (e.g.
// "Sleepys PTY LTD" vs the real "Sleepy's", "QLD Greyhounds" vs
// "Queensland Greyhound Racing Club"). Falls back to the exact
// company-name match (listAll(), never @dashboard/autotask-client's own
// resolveSingleCompany(), which defaults to a `contains` search -- see
// that file's own comment for why that's the wrong fit here) for any
// client not yet set up with the UDF, so nothing that already matched by
// name regresses while the UDF is still being populated.
//
// Cost is the invoice's own monthly-equivalent Net Amount (parse-
// exclaimer.js already divides an annual lump sum down to a comparable
// monthly figure) -- the supplier's own real charge, by request (Nov
// 2026): "the cost... I'm interested in is the cost that the supplier is
// actually charging us, the Autotask cost can be excluded in all cases".
// Sell is Autotask's own configured client billing price for its
// "Exclaimer"-named contract service line, defaulting to 0 when there's
// no contract line to read it from at all -- confirmed live this is
// genuinely mixed on this account: some clients are billed $0 (bundled
// into their Tech Cover Elite MSA, same as EasyDMARC), others have a real
// non-zero Sell price.
const { listAll, getCompanyUrl } = require('@dashboard/autotask-client');
const contractServices = require('@dashboard/contract-services');

const MIN_MARKUP_PERCENT = 15;

// `exclaimerUdfMap` is `Map<accountRef, companyName>` from
// getCompanyUdfValueToNameMap(client, 'Name:Exclaimer') -- fetched ONCE
// per request by the caller (server.js), not per invoice, same convention
// Foxit's own Name:PAX8 lookup already follows.
async function reconcileExclaimerInvoice(client, monthKey, invoice, exclaimerUdfMap) {
  const udfCompanyName = invoice.accountRef ? exclaimerUdfMap.get(invoice.accountRef) : null;
  let company = null;
  if (udfCompanyName) {
    const udfMatches = await listAll(client.companies, [{ op: 'eq', field: 'companyName', value: udfCompanyName }]);
    company = udfMatches.length === 1 ? udfMatches[0] : null;
  }
  if (!company) {
    const matches = await listAll(client.companies, [{ op: 'eq', field: 'companyName', value: invoice.clientName }]);
    company = matches.length === 1 ? matches[0] : null;
  }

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

  const cost = invoice.monthlyEquivalentCost;
  const diff = sell - cost;
  const marginPercent = cost ? (diff / cost) * 100 : null;

  return {
    clientNameFromPdf: invoice.clientName,
    companyName: company ? company.companyName : null,
    companyUrl: company ? await getCompanyUrl(company.id) : null,
    matchedToAutotask: !!company,
    edition: invoice.edition,
    invoicedUsers: invoice.users,
    contractUnits,
    cost,
    sell,
    diff,
    marginPercent,
    marginGood: marginPercent === null ? null : marginPercent >= MIN_MARKUP_PERCENT,
    months: invoice.months,
    netAmount: invoice.netAmount,
    invoiceNumber: invoice.invoiceNumber,
  };
}

module.exports = { reconcileExclaimerInvoice, MIN_MARKUP_PERCENT };
