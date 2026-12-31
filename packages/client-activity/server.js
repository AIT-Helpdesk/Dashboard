const express = require('express');
const {
  getClient,
  listAll,
  fetchByFieldIn,
  getTicketUrl,
  getCompanyUrl,
  getPicklistLabels,
  matchesWildcard,
  parseWildcard,
  expandCompanyMatchesByParent,
  shapeCompanyMatches,
  last12MonthKeys,
  monthKeyOf,
  monthLabel,
  monthKeysWindow,
  excludeMonitoringAlerts,
} = require('@dashboard/autotask-client');
const { attachItGlueOrgUrls } = require('@dashboard/itglue-client');

// Statuses treated as "done" (closed for Currently Open / Completed purposes).
// Autotask's actual per-status "SLA Event" mapping (None/First Response/
// Resolution Plan/Resolved) isn't exposed anywhere in the REST API's field or
// picklist metadata -- confirmed by grepping the full Tickets
// entityInformation/fields response for "sla" and finding nothing -- so this
// is matched against status LABEL instead, by request, using the dashboard's
// standard wildcard convention (matchesWildcard()). A pattern with no `*`
// matches by substring, same as everywhere else this convention is used, so
// e.g. 'complete' would also catch a hypothetical future "Complete - Merged"
// status, not just the literal "Complete".
const DONE_STATUS_PATTERNS = [
  'complete',
  'fix*',
  'maybe done*',
  'needs*',
  'close if no reply',
  'shipping confirmation',
  'ready*',
  'billing - *',
  'rewst - stage done',
];
// Narrower than DONE_STATUS_PATTERNS above, by request -- "Shipping
// Confirmation"/"Needs Internal Update" (etc, everything else
// DONE_STATUS_PATTERNS treats as done) were showing up in the Recent
// Tickets list's own "Completed" bucket, which is wrong -- neither is an
// actually-finished ticket. Scoped to JUST that one list's own done/open
// split (recentTickets[].done below) -- Currently Open and the monthly
// Created/Completed chart keep using the broader DONE_STATUS_PATTERNS
// above, unchanged, by request, pending a decision on whether to widen
// this scope later.
const RECENT_TICKETS_DONE_STATUS_PATTERNS = ['complete', 'billing - *'];
function computeStatusIdsMatching(statusLabels, patterns) {
  const ids = new Set();
  for (const [code, label] of statusLabels) {
    if (patterns.some((pattern) => matchesWildcard(label, pattern))) ids.add(code);
  }
  return ids;
}

// Also matches the search against each candidate's Parent Account Name,
// both directions -- see @dashboard/autotask-client's own
// expandCompanyMatchesByParent() for the forward/reverse mechanics and the
// real "AK Gas and Plumbing" example (rolled out from Client Summary, by
// request). A thin wrapper rather than a change to
// @dashboard/autotask-client's own resolveSingleCompany(), which is also
// used by pages this was never requested for (Helpdesk Mailbox, Live
// Reports, Contract Checks, Data Matching, SAAS Protection).
async function resolveSingleCompanyWithParentMatch(client, clientSearch, companyId) {
  if (companyId) {
    const res = await client.companies.get(companyId);
    if (!res.data) return { status: 'not-found' };
    return { status: 'ok', company: res.data };
  }
  const wildcard = parseWildcard(clientSearch);
  const matchFilter = wildcard
    ? [{ op: wildcard.op, field: 'companyName', value: wildcard.value }]
    : [{ op: 'eq', field: 'companyName', value: clientSearch }];
  const nameMatches = await listAll(client.companies, matchFilter);
  const matches = await expandCompanyMatchesByParent(client, nameMatches);
  return shapeCompanyMatches(client, matches);
}

const router = express.Router();

router.get('/', async (req, res) => {
  const clientSearch = (req.query.client || '').trim();
  if (!clientSearch) {
    return res.status(400).json({ error: 'Query param "client" is required.' });
  }
  const companyId = req.query.companyId ? Number(req.query.companyId) : null;

  try {
    const client = await getClient();

    const resolved = await resolveSingleCompanyWithParentMatch(client, clientSearch, companyId);
    if (resolved.status !== 'ok') {
      return res.json({ client: clientSearch, ...resolved });
    }
    const company = resolved.company;

    const monthKeys = last12MonthKeys();
    const { windowStart, windowEnd } = monthKeysWindow(monthKeys);

    // Every ticket ever raised for this company, not just ones in the 12-month
    // window -- needed for two reasons besides the "created" count: (1) a
    // ticket opened long ago can still be sitting open today (the snapshot
    // below), and (2) it can have fresh TimeEntries logged against it this
    // month even though the ticket itself is old, so the full ticket-ID set is
    // what scopes the time-entry lookup. Excludes "Monitoring Alert"
    // (issueType 14), same convention as Completed Tickets / Tickets
    // Created -- client-side via excludeMonitoringAlerts(), not an Autotask
    // query filter (see that function's own comment for why: a `noteq`
    // filter silently drops every not-yet-triaged ticket too, confirmed a
    // real production bug).
    const [rawAllTickets, statusLabels, priorityLabels] = await Promise.all([
      listAll(client.tickets, [{ op: 'eq', field: 'companyID', value: company.id }]),
      getPicklistLabels(client.tickets, 'status'),
      getPicklistLabels(client.tickets, 'priority'),
    ]);
    const allTickets = excludeMonitoringAlerts(rawAllTickets);
    const doneStatusIds = computeStatusIdsMatching(statusLabels, DONE_STATUS_PATTERNS);
    const recentTicketsDoneStatusIds = computeStatusIdsMatching(statusLabels, RECENT_TICKETS_DONE_STATUS_PATTERNS);

    // Created / Completed per month. "Completed" date: status 5 ("Complete")
    // uses completedDate, since that's the one status Autotask actually
    // populates it for; every other done status falls back to resolvedDateTime
    // (same fallback Completed Tickets already uses for status 20, generalized
    // to the full done-status set).
    const createdByMonth = new Map(monthKeys.map((k) => [k, 0]));
    const completedByMonth = new Map(monthKeys.map((k) => [k, 0]));
    for (const t of allTickets) {
      if (t.createDate >= windowStart && t.createDate < windowEnd) {
        createdByMonth.set(monthKeyOf(t.createDate), createdByMonth.get(monthKeyOf(t.createDate)) + 1);
      }
      const completedDate = t.status === 5 ? t.completedDate : doneStatusIds.has(t.status) ? t.resolvedDateTime : null;
      if (completedDate && completedDate >= windowStart && completedDate < windowEnd) {
        const key = monthKeyOf(completedDate);
        if (completedByMonth.has(key)) completedByMonth.set(key, completedByMonth.get(key) + 1);
      }
    }
    const ticketMonths = monthKeys.map((key) => ({
      key,
      label: monthLabel(key),
      created: createdByMonth.get(key),
      completed: completedByMonth.get(key),
    }));

    // Currently-open snapshot (not date-scoped -- a ticket opened well outside
    // the 12-month window is still open today and belongs in this count).
    const openTickets = allTickets.filter((t) => !doneStatusIds.has(t.status));
    function countBy(items, labels, field, groupLabel) {
      const counts = new Map();
      for (const item of items) {
        let label = labels.get(item[field]) || `#${item[field]}`;
        if (groupLabel) label = groupLabel(label);
        counts.set(label, (counts.get(label) || 0) + 1);
      }
      return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
    }
    // All "TO DO*" statuses (TO DO, TO DO - Configure, TO DO - Investigate, ...)
    // collapse into one "TO DO" row in the status breakdown -- by request, this
    // grouping is status-only, not applied to the priority breakdown.
    function groupToDoStatuses(label) {
      return matchesWildcard(label, 'to do*') ? 'TO DO' : label;
    }
    const openByStatus = countBy(openTickets, statusLabels, 'status', groupToDoStatuses);
    const openByPriority = countBy(openTickets, priorityLabels, 'priority');

    // Tickets currently sitting at status "Billing - Contract". Pulled from
    // allTickets, not openTickets -- this status already matches
    // DONE_STATUS_PATTERNS' 'billing - *' wildcard above, so it's excluded
    // from openTickets entirely; this box needs it regardless of that
    // done/open classification. Not scoped to the 12-month recentTickets
    // window either, since a ticket can sit in this status for a long time
    // regardless of when it was created.
    const billingContractStatusIds = computeStatusIdsMatching(statusLabels, ['billing - contract']);
    const billingContractTickets = [];
    for (const t of allTickets) {
      if (!billingContractStatusIds.has(t.status)) continue;
      billingContractTickets.push({
        id: t.id,
        ticketNumber: t.ticketNumber,
        ticketUrl: await getTicketUrl(t.id),
        title: t.title,
        createDate: t.createDate,
        dueDateTime: t.dueDateTime || null,
      });
    }
    billingContractTickets.sort((a, b) => new Date(b.createDate) - new Date(a.createDate));

    // Recent tickets: created within the window, newest first.
    const recentTickets = [];
    for (const t of allTickets) {
      if (!(t.createDate >= windowStart && t.createDate < windowEnd)) continue;
      recentTickets.push({
        id: t.id,
        ticketNumber: t.ticketNumber,
        ticketUrl: await getTicketUrl(t.id),
        title: t.title,
        status: statusLabels.get(t.status) || `#${t.status}`,
        done: recentTicketsDoneStatusIds.has(t.status),
        priority: priorityLabels.get(t.priority) || `#${t.priority}`,
        createDate: t.createDate,
        // Time to close: from the (latest) Resolution Plan SLA event to the
        // Resolved SLA event -- both are direct Ticket fields holding the
        // actual timestamp each event fired, not a running history, so this is
        // already "the last one" by construction. Only set when both fired.
        resolutionPlanDateTime: t.resolutionPlanDateTime || null,
        resolvedDateTime: t.resolvedDateTime || null,
      });
    }
    recentTickets.sort((a, b) => new Date(b.createDate) - new Date(a.createDate));

    // Hours logged per month, billable vs non-billable, scoped to this
    // company's tickets (project/task time entries aren't covered -- see
    // README). TimeEntries has no companyID of its own, only ticketID/taskID,
    // so it's joined via the full ticket-ID set above.
    const ticketIds = allTickets.map((t) => t.id);
    const timeEntries = ticketIds.length > 0
      ? await fetchByFieldIn(client.timeEntries, 'ticketID', ticketIds, [
          { op: 'gte', field: 'dateWorked', value: windowStart },
          { op: 'lt', field: 'dateWorked', value: windowEnd },
        ])
      : [];
    const hoursByMonth = new Map(monthKeys.map((k) => [k, { billable: 0, nonBillable: 0 }]));
    for (const te of timeEntries) {
      const bucket = hoursByMonth.get(monthKeyOf(te.dateWorked));
      if (!bucket) continue; // shouldn't happen given the dateWorked filter, but safe
      if (te.isNonBillable) bucket.nonBillable += te.hoursWorked || 0;
      else bucket.billable += te.hoursWorked || 0;
    }
    const hourMonths = monthKeys.map((key) => {
      const h = hoursByMonth.get(key);
      return { key, label: monthLabel(key), billable: h.billable, nonBillable: h.nonBillable, total: h.billable + h.nonBillable };
    });
    const hourTotals = hourMonths.reduce(
      (acc, m) => ({ billable: acc.billable + m.billable, nonBillable: acc.nonBillable + m.nonBillable, total: acc.total + m.total }),
      { billable: 0, nonBillable: 0, total: 0 }
    );

    // Powers the Client Name's own "Open in Autotask / Open in IT Glue"
    // choice, by request. Best-effort (attachItGlueOrgUrls() itself
    // swallows a lookup failure) -- a miss just means the name stays a
    // plain Autotask link. Cached (60min, shared with every other page
    // using this same dashboard-wide helper) via @dashboard/itglue-
    // client's own attachItGlueOrgUrls(), rather than this page's own
    // one-off lookup.
    const [{ itGlueOrgUrl }] = await attachItGlueOrgUrls([{ companyName: company.companyName }], (row) => row.companyName);

    res.json({
      client: clientSearch,
      status: 'ok',
      companyId: company.id,
      companyName: company.companyName,
      companyUrl: await getCompanyUrl(company.id),
      itGlueOrgUrl,
      ticketMonths,
      hourMonths,
      hourTotals,
      openByStatus,
      openByPriority,
      openTotal: openTickets.length,
      recentTickets,
      billingContractTickets,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
