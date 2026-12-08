const express = require('express');
const {
  getClient,
  mapWithConcurrency,
  resolveResourceName,
  resolveCompanyName,
  listAll,
  getTicketUrl,
  getTicketUdf,
  aestDayBoundsIso,
  weekDatesFrom,
  isoDateAest,
  excludeMonitoringAlerts,
} = require('@dashboard/autotask-client');

// Same "completed" definition as Completed Tickets: status 5 (Complete) by
// `completedDate`, plus status 20 (Billing - Contract) by `resolvedDateTime`
// since that status never gets a `completedDate` set. Both queries scoped to
// the whole From/To range in one shot rather than per-day, since a single
// ticket only needs classifying by day once the results are back. Same
// shape/reasoning as Completed Tickets' own fetchTicketsCompletedInRange().
// issueType 14 (Monitoring Alert) excluded client-side via
// excludeMonitoringAlerts(), not an Autotask query filter -- see that
// function's own comment for why (confirmed a real production bug: a
// `noteq` query filter silently drops every not-yet-triaged ticket too).
async function fetchTicketsCompletedInRange(client, fromKey, toKey) {
  const { startISO } = aestDayBoundsIso(fromKey);
  const { endISO } = aestDayBoundsIso(toKey);

  const completed = await listAll(client.tickets, [
    { op: 'eq', field: 'status', value: 5 },
    { op: 'gte', field: 'completedDate', value: startISO },
    { op: 'lt', field: 'completedDate', value: endISO },
  ]);

  const billing = await listAll(client.tickets, [
    { op: 'eq', field: 'status', value: 20 },
    { op: 'gte', field: 'resolvedDateTime', value: startISO },
    { op: 'lt', field: 'resolvedDateTime', value: endISO },
  ]);

  return excludeMonitoringAlerts([...completed, ...billing]);
}

// The calendar dates ("YYYY-MM-DD") from fromKey to toKey inclusive --
// unlike weekDatesFrom()'s own usual 7-day Monday..Sunday call, the day
// count here is however many days the picked range actually spans, and the
// start doesn't have to be a Monday (by request, Dec 2026 -- "allow date
// range From & to entry", replacing the old single-date "snap to its own
// week" behaviour).
function datesBetween(fromKey, toKey) {
  const [fy, fm, fd] = fromKey.split('-').map(Number);
  const [ty, tm, td] = toKey.split('-').map(Number);
  const dayCount = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000) + 1;
  return weekDatesFrom({ year: fy, month: fm, day: fd }, dayCount);
}

// Real weekday name for an arbitrary date -- WEEKDAY_LABELS (@dashboard/
// autotask-client) is Monday-first and only meaningful for a week that's
// known to start on a Monday, which a free-form From/To range no longer
// is.
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function weekdayLabelFor(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return WEEKDAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const router = express.Router();

router.get('/', async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if (!from || !DATE_RE.test(from)) return res.status(400).json({ error: 'Query param "from" is required in YYYY-MM-DD format.' });
  if (!to || !DATE_RE.test(to)) return res.status(400).json({ error: 'Query param "to" is required in YYYY-MM-DD format.' });
  if (to < from) return res.status(400).json({ error: '"to" must not be before "from".' });

  try {
    const client = await getClient();

    // The calendar dates this range covers -- drives both the day buckets
    // below and the day headings the client renders.
    const rangeDates = datesBetween(from, to);

    const tickets = await fetchTicketsCompletedInRange(client, from, to);

    // "Asked for Review" -- by request, only tickets where the "Ask For
    // Review" UDF is ASK, not every ticket completed this week.
    const asked = tickets.filter((t) => getTicketUdf(t, 'Ask For Review') === 'ASK');

    const uniqueResourceIDs = [...new Set(asked.map((t) => t.completedByResourceID).filter(Boolean))];
    const uniqueCompanyIDs = [...new Set(asked.map((t) => t.companyID).filter((id) => id !== null && id !== undefined))];
    await mapWithConcurrency(uniqueResourceIDs, 3, (id) => resolveResourceName(client, id));
    await mapWithConcurrency(uniqueCompanyIDs, 3, (id) => resolveCompanyName(client, id));

    const enriched = [];
    for (const t of asked) {
      const effectiveDate = t.completedDate || t.resolvedDateTime;
      enriched.push({
        id: t.id,
        ticketNumber: t.ticketNumber,
        ticketUrl: await getTicketUrl(t.id),
        title: t.title,
        // Status 20 = "Billing - Contract" (see fetchTicketsCompletedInRange
        // above) -- flagged per-ticket, by request, so the client can call
        // it out visually against the more common status-5 "Complete" rows.
        billingContract: t.status === 20,
        company: await resolveCompanyName(client, t.companyID),
        completedBy: t.completedByResourceID ? await resolveResourceName(client, t.completedByResourceID) : 'Unassigned',
        completedDate: effectiveDate,
        dayKey: isoDateAest(effectiveDate),
      });
    }

    const days = rangeDates.map((dayDate) => {
      const dayTickets = enriched
        .filter((t) => t.dayKey === dayDate)
        .sort((a, b) => a.company.localeCompare(b.company));
      return {
        date: dayDate,
        label: weekdayLabelFor(dayDate),
        tickets: dayTickets,
        count: dayTickets.length,
      };
    });

    res.json({
      from,
      to,
      totalCount: enriched.length,
      days,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
