// EasyDMARC reconciliation -- unlike Foxit/Aussie Broadband, there is no
// per-domain dollar amount to compare against a contract: clients aren't
// billed directly for this yet (by request, Nov 2026) -- "the cost of this
// service is $10 per domain... this reconciliation is just about
// recognising cost and may provide service info later in other areas".
// So this is purely a coverage check: does every domain EasyDMARC is
// charging for actually exist in IT Glue, and which Autotask Client does
// it belong to. Matching is "look up the domain in IT Glue" (by request)
// -- IT Glue's own per-domain organisation-name is trusted as the Autotask
// Client name directly (same "no separate mapping, IT Glue org name ==
// Autotask company name in the normal case" assumption
// @dashboard/domain-itglue-gap already relies on), resolved to a real
// Autotask Company so the row can link straight to it; when that exact
// name doesn't resolve to a real Company, the raw IT Glue organisation
// name is shown instead of a broken link, same "fall back to the plain
// name" convention the rest of this dashboard's own Name:<System> UDF
// fields already use.
//
// An EXACT (not wildcard) company-name match, done directly via listAll()
// rather than @dashboard/autotask-client's own resolveSingleCompany() --
// confirmed live that helper is the wrong fit here: its parseWildcard()
// defaults to a `contains` filter for any plain string with no `*`
// (by design, for a human typing a partial name into a search box), which
// turned "Sleepy's" into a false "ambiguous" match against every
// "Sleepy's <Store> (HO)" company too.
const { listAll, getCompanyUrl } = require('@dashboard/autotask-client');

const COST_PER_DOMAIN = 10;

async function reconcileEasyDmarc(client, domains, itGlueDomainsByName) {
  const companyCache = new Map(); // IT Glue organisation name -> resolved Autotask company, or null
  const rows = [];

  for (const { domain, groupName } of domains) {
    const itGlueMatch = itGlueDomainsByName.get(domain);
    if (!itGlueMatch) {
      rows.push({ domain, groupName, status: 'missing', autotaskClientName: null, autotaskClientUrl: null, cost: COST_PER_DOMAIN });
      continue;
    }

    const orgName = itGlueMatch.organizationName;
    let company;
    if (companyCache.has(orgName)) {
      company = companyCache.get(orgName);
    } else {
      const matches = orgName ? await listAll(client.companies, [{ op: 'eq', field: 'companyName', value: orgName }]) : [];
      company = matches.length === 1 ? matches[0] : null;
      companyCache.set(orgName, company);
    }

    rows.push({
      domain,
      groupName,
      status: 'found',
      autotaskClientName: company ? company.companyName : orgName,
      autotaskClientUrl: company ? await getCompanyUrl(company.id) : null,
      cost: COST_PER_DOMAIN,
    });
  }

  return rows;
}

// Groups the flat per-domain rows above by Autotask Client, by request
// (Nov 2026) -- "Group these by client with list of domains and COST as a
// Sum of all". A domain with no IT Glue match at all has no client to
// group under, so those are kept separate rather than invented into a
// group of their own.
function groupEasyDmarcByClient(rows) {
  const clients = new Map(); // autotaskClientName -> { clientName, clientUrl, domains, totalCost }
  const missing = [];

  for (const r of rows) {
    if (r.status === 'missing') {
      missing.push({ domain: r.domain, groupName: r.groupName, cost: r.cost });
      continue;
    }
    if (!clients.has(r.autotaskClientName)) {
      clients.set(r.autotaskClientName, { clientName: r.autotaskClientName, clientUrl: r.autotaskClientUrl, domains: [], totalCost: 0 });
    }
    const entry = clients.get(r.autotaskClientName);
    entry.domains.push(r.domain);
    entry.totalCost += r.cost;
  }

  return {
    clients: [...clients.values()].sort((a, b) => a.clientName.localeCompare(b.clientName)),
    missing: missing.sort((a, b) => a.domain.localeCompare(b.domain)),
  };
}

module.exports = { reconcileEasyDmarc, groupEasyDmarcByClient, COST_PER_DOMAIN };
