const express = require('express');
const {
  getClient,
  listAll,
  fetchByFieldIn,
  mapWithConcurrency,
  resolveCompanyName,
  resolveResourceName,
  getTicketUrl,
  getPicklistLabels,
  aestToUtcIso,
  isoDateAest,
  todayAestKey,
} = require('@dashboard/autotask-client');
const { buildAllSections: buildComingSoonSections } = require('@dashboard/coming-soon/server.js');

// A real, generally-available TV Boards page -- the first section is
// Service Calls, by request ("Let's put Service calls on this page
// first"), more to follow later. Read-only itself (no write routes of its
// own) -- every mutation (Open ticket/Change Date/Time/Mark Complete/
// Onsite TBA/Onsite Arranged) is a cross-page call straight to Service
// Calls' own already-live routes (packages/service-calls/server.js),
// exactly the same way What's On's Service Calls section already does it
// -- there's nothing about ServiceCalls.isComplete/status/dates that's
// specific to THIS page, so there's no reason to duplicate those writes
// here.

// Ticket status IDs that count as "closed" -- same [5, 20] convention as
// What's On's own identical constant (packages/whats-on/server.js: 5 =
// "Complete", 20 = "Billing - Contract"). Used by the Overdue group below
// to drop a stale, still-incomplete call whose linked ticket has since
// closed -- the call record itself was simply never marked complete,
// noise rather than something this board still needs to surface.
const CLOSED_TICKET_STATUSES = [5, 20];

// Same join/resolution logic as What's On's own buildServiceCallRows()
// (packages/whats-on/server.js) -- see that function's own comment for
// the full "why" (ServiceCalls has no resource field of its own,
// ServiceCallTickets/ServiceCallTicketResources have to be joined to find
// who's allocated). Trimmed down from that copy: no currentUserResourceId
// -- this page has no "Just Mine" filter (not asked for). requireOpenTicket
// IS carried over (by request, once the Overdue group was added below) --
// same meaning as What's On's own: additionally drops any call with no
// linked ticket at all, or whose linked ticket has since closed.
async function buildServiceCallRows(client, serviceCalls, { requireOpenTicket } = {}) {
  if (serviceCalls.length === 0) return [];

  const scTickets = await fetchByFieldIn(client.serviceCallTickets, 'serviceCallID', serviceCalls.map((sc) => sc.id));
  const scTicketIdsByServiceCallId = new Map();
  // The linked ticket is "the first one" -- same convention Service
  // Calls' own README documents for this exact join.
  const ticketIdByServiceCallId = new Map();
  for (const t of scTickets) {
    if (!scTicketIdsByServiceCallId.has(t.serviceCallID)) scTicketIdsByServiceCallId.set(t.serviceCallID, []);
    scTicketIdsByServiceCallId.get(t.serviceCallID).push(t.id);
    if (!ticketIdByServiceCallId.has(t.serviceCallID)) ticketIdByServiceCallId.set(t.serviceCallID, t.ticketID);
  }

  const ticketIds = [...new Set([...ticketIdByServiceCallId.values()].filter((id) => id !== null && id !== undefined))];
  const [ticketRows, ticketStatusLabels, serviceCallStatusLabels] = await Promise.all([
    ticketIds.length > 0 ? fetchByFieldIn(client.tickets, 'id', ticketIds) : [],
    getPicklistLabels(client.tickets, 'status'),
    getPicklistLabels(client.serviceCalls, 'status'),
  ]);
  const ticketsById = new Map(ticketRows.map((t) => [t.id, t]));

  let eligibleServiceCalls = serviceCalls;
  if (requireOpenTicket) {
    eligibleServiceCalls = serviceCalls.filter((sc) => {
      const ticketId = ticketIdByServiceCallId.get(sc.id);
      if (ticketId === undefined || ticketId === null) return false;
      const ticket = ticketsById.get(ticketId);
      return ticket !== undefined && !CLOSED_TICKET_STATUSES.includes(ticket.status);
    });
  }
  if (eligibleServiceCalls.length === 0) return [];

  const allScTicketIds = scTickets.map((t) => t.id);
  const resources = allScTicketIds.length > 0 ? await fetchByFieldIn(client.serviceCallTicketResources, 'serviceCallTicketID', allScTicketIds) : [];
  const resourceIdsByScTicketId = new Map();
  for (const r of resources) {
    if (!resourceIdsByScTicketId.has(r.serviceCallTicketID)) resourceIdsByScTicketId.set(r.serviceCallTicketID, new Set());
    resourceIdsByScTicketId.get(r.serviceCallTicketID).add(r.resourceID);
  }
  function resourceIdsFor(serviceCallId) {
    const scTicketIds = scTicketIdsByServiceCallId.get(serviceCallId) || [];
    const ids = new Set();
    for (const scTicketId of scTicketIds) {
      for (const rid of resourceIdsByScTicketId.get(scTicketId) || []) ids.add(rid);
    }
    return [...ids];
  }

  const uniqueCompanyIds = [...new Set(eligibleServiceCalls.map((sc) => sc.companyID).filter((id) => id !== null && id !== undefined))];
  const uniqueResourceIds = [...new Set(resources.map((r) => r.resourceID))];
  await Promise.all([
    mapWithConcurrency(uniqueCompanyIds, 3, (id) => resolveCompanyName(client, id)),
    mapWithConcurrency(uniqueResourceIds, 3, (id) => resolveResourceName(client, id)),
  ]);

  const rows = [];
  for (const sc of eligibleServiceCalls) {
    const resourceIds = resourceIdsFor(sc.id);
    const resourceNames = [];
    for (const rid of resourceIds) resourceNames.push(await resolveResourceName(client, rid));
    resourceNames.sort((a, b) => a.localeCompare(b));
    const ticketId = ticketIdByServiceCallId.get(sc.id) || null;
    const ticket = ticketId ? ticketsById.get(ticketId) : null;
    rows.push({
      id: sc.id,
      companyName: await resolveCompanyName(client, sc.companyID),
      description: sc.description || null,
      startDateTime: sc.startDateTime,
      // Not shown directly -- carried through only for the Change Date/Time
      // action's own pre-fill, same as What's On's identical row shape.
      endDateTime: sc.endDateTime,
      dayKey: isoDateAest(sc.startDateTime),
      allocated: resourceNames.length > 0,
      resourceNames,
      isComplete: !!sc.isComplete,
      ticketUrl: ticketId ? await getTicketUrl(ticketId) : null,
      ticketNumber: ticket ? ticket.ticketNumber : null,
      ticketTitle: ticket ? ticket.title : null,
      ticketStatus: ticket ? ticketStatusLabels.get(ticket.status) || `#${ticket.status}` : null,
      serviceCallStatus: serviceCallStatusLabels.get(sc.status) || `#${sc.status}`,
    });
  }
  return rows;
}

// Today's, tomorrow's, and Overdue's calls, fetched and shaped
// separately (not merged into one list the way What's On's identical
// today/tomorrow fetch does) -- this page renders them as genuinely
// separate tables, not one mixed list with a day tag telling them apart,
// so there's no reason to combine them here just to split them again
// client-side. Today, then Tomorrow, then Overdue, then This Week (see
// buildThisWeek() below) -- four stacked groups, by request (This Week
// originally went right after Today/Tomorrow, moved to last per a
// follow-up correction). Each day-scoped group used to additionally carry
// its own "grouped by Allocated Resource" view alongside the
// chronological one -- removed by request ("remove the by Resource
// views"), so each is just the one chronological list now.
//
// isComplete=false in every query, by request-equivalent reasoning to
// What's On's own identical filter -- an already-finished call isn't
// useful on a "what's on" board the way it still is on Service Calls' own
// full calendar. Today and Tomorrow both show every incomplete call
// regardless of ticket linkage/status (same as What's On's own today/
// tomorrow group). Overdue -- calls from before today, still not marked
// complete -- uses the SAME `requireOpenTicket: true` restriction What's
// On's own past-incomplete group uses, over the same 2-week window:
// confirmed against real data (see that page's own comment) that dropping
// this filter pulls in over a thousand ancient rows on tickets that
// closed ages ago, pure noise rather than anything actionable on a wall
// display.
//
// On a Friday, "Tomorrow" widens to cover Saturday, Sunday, AND Monday,
// by request -- literal tomorrow (Saturday) alone would be a near-empty,
// not-very-useful table on the one day of the week this board's actual
// next business day is 3 days out, not 1. `new Date(Date.UTC(ty, tm - 1,
// td)).getUTCDay()` reads the weekday for the AEST calendar date
// todayAestKey() already resolved -- Date.UTC's own weekday follows the
// plain Gregorian calendar regardless of timezone, so this is safe even
// though every other date boundary here goes through aestToUtcIso's real
// AEST-offset conversion instead.
async function fetchTodayTomorrowOverdue() {
  const client = await getClient();
  const today = todayAestKey();
  const [ty, tm, td] = today.split('-').map(Number);
  const todayStartISO = aestToUtcIso(ty, tm, td);
  const tomorrowStartISO = aestToUtcIso(ty, tm, td + 1);
  const todayDow = new Date(Date.UTC(ty, tm - 1, td)).getUTCDay(); // 0=Sun .. 5=Fri .. 6=Sat
  const isFriday = todayDow === 5;
  const tomorrowWindowDays = isFriday ? 3 : 1; // Fri -> Sat+Sun+Mon; every other day -> just the 1 day after today
  const tomorrowEndISO = aestToUtcIso(ty, tm, td + 1 + tomorrowWindowDays);
  const overduePastStartISO = aestToUtcIso(ty, tm, td - 14);
  // Next 7 Days' own Service Calls group, by request ("Include next 7
  // days Service calls in the Next 7 Days section") -- everything from
  // right where the Tomorrow window above ends through 7 days from today
  // inclusive (today+8 exclusive), the same day-2-through-7 (or 4-through-7
  // on a widened Friday) span client.js's own splitThisWeekRows() already
  // carves the Domain Expiry/Subscription rows into for this exact box.
  const upcomingStartISO = tomorrowEndISO;
  const upcomingEndISO = aestToUtcIso(ty, tm, td + 8);

  // ONE query across the whole overdue-through-upcoming span, not 4
  // concurrent ones -- confirmed live (Dec 2026) that firing 4 at once
  // here was the exact cause of a real Autotask "API Threshold exceeded"
  // email (Entity: ServiceCall, Method: query, thread threshold of 3
  // exceeded), since this ran unconditionally every 8 minutes, 24/7, via
  // warmCache() below. The 4 old windows are contiguous and
  // non-overlapping (overdue ends where today begins, today ends where
  // tomorrow begins, tomorrow ends where upcoming begins), so one query
  // over the full span plus a client-side split by startDateTime returns
  // the exact same rows for the exact same 4 buckets. Comparing via
  // Date.getTime() rather than the raw ISO strings -- Autotask's own
  // returned startDateTime format isn't guaranteed to match
  // aestToUtcIso()'s exact string shape byte for byte, even though both
  // are valid ISO 8601.
  const allCalls = await listAll(client.serviceCalls, [
    { op: 'gte', field: 'startDateTime', value: overduePastStartISO },
    { op: 'lt', field: 'startDateTime', value: upcomingEndISO },
    { op: 'eq', field: 'isComplete', value: false },
  ]);
  const todayStartMs = new Date(todayStartISO).getTime();
  const tomorrowStartMs = new Date(tomorrowStartISO).getTime();
  const tomorrowEndMs = new Date(tomorrowEndISO).getTime();
  const upcomingStartMs = new Date(upcomingStartISO).getTime();
  const upcomingEndMs = new Date(upcomingEndISO).getTime();
  const todayCalls = allCalls.filter((c) => {
    const t = new Date(c.startDateTime).getTime();
    return t >= todayStartMs && t < tomorrowStartMs;
  });
  const tomorrowCalls = allCalls.filter((c) => {
    const t = new Date(c.startDateTime).getTime();
    return t >= tomorrowStartMs && t < tomorrowEndMs;
  });
  const overdueCalls = allCalls.filter((c) => new Date(c.startDateTime).getTime() < todayStartMs);
  const upcomingCalls = allCalls.filter((c) => {
    const t = new Date(c.startDateTime).getTime();
    return t >= upcomingStartMs && t < upcomingEndMs;
  });

  const [todayRows, tomorrowRows, overdueRows, upcomingRows, thisWeek, deadlineTickets] = await Promise.all([
    buildServiceCallRows(client, todayCalls),
    buildServiceCallRows(client, tomorrowCalls),
    buildServiceCallRows(client, overdueCalls, { requireOpenTicket: true }),
    // No requireOpenTicket -- same reasoning as Today/Tomorrow (both
    // forward-looking, not past), see that option's own comment above.
    buildServiceCallRows(client, upcomingCalls),
    buildThisWeek(),
    buildDeadlineTickets(client, { todayStartISO, tomorrowStartISO, tomorrowEndISO, upcomingEndISO }),
  ]);

  // Today/Tomorrow/Next-7-Days-upcoming: chronological (by start time),
  // same default order Service Calls' own page and What's On both already
  // use. Overdue: latest first (reversed), by request-equivalent reasoning
  // to What's On's own identical ordering for its past-incomplete group --
  // the most recently missed call surfaces at the top of its own table
  // rather than the bottom.
  todayRows.sort((a, b) => new Date(a.startDateTime) - new Date(b.startDateTime));
  tomorrowRows.sort((a, b) => new Date(a.startDateTime) - new Date(b.startDateTime));
  overdueRows.sort((a, b) => new Date(b.startDateTime) - new Date(a.startDateTime));
  upcomingRows.sort((a, b) => new Date(a.startDateTime) - new Date(b.startDateTime));

  // Told to the client explicitly (rather than left to infer from how
  // many distinct dayKeys tomorrowRows happens to contain) -- a sparse
  // Friday with only one Monday call would otherwise look
  // indistinguishable from an ordinary single-day Tomorrow table, and
  // client.js needs to know whether to show each row's own Sat/Sun/Mon
  // weekday label at all.
  return {
    today: todayRows,
    tomorrow: tomorrowRows,
    tomorrowMultiDay: isFriday,
    overdue: overdueRows,
    upcoming: upcomingRows,
    thisWeek,
    deadlineTickets,
  };
}

// "This Week" -- Domain Expiries + Ingram Micro Subscriptions, by request
// ("Include into this list Domain Expiries coming up and Ingram Micro
// Subscriptions... Renewing Annuals, Terminating Annuals, and
// Terminating Monthlys. You can use the concepts and queries for the
// 'Show All' 7 days on the Coming Soon page for this"). Reuses THAT
// page's own SECTIONS registry (@dashboard/coming-soon/server.js's
// buildAllSections()) instead of hardcoding a domains+licensing pair
// here -- by request, "When new items are added to that Coming Soon page
// dropdown in the future, these should automatically get included in
// that view" (see SECTIONS' own comment on that page for the real
// mechanism/limits of "automatically"). The window is fixed at 7 days --
// a wall display's "This Week" has one fixed meaning, unlike Coming
// Soon's own reader-adjustable dropdown. Each section result is already
// cached there for 20 minutes on its own (REPORT_CACHE_TTL_MS), so this
// doesn't get its own separate cache layer here beyond the 10-minute one
// fetchTodayTomorrowOverdue() as a whole already sits behind.
// Failure here is caught and reported inline (thisWeek.error) rather than
// rejecting the whole page -- a TPP or Ingram outage has nothing to do
// with the Service Calls sections above it, and shouldn't blank out a
// wall display over it.
async function buildThisWeek() {
  try {
    return await buildComingSoonSections('7');
  } catch (err) {
    console.error('today-things: This Week (Coming Soon sections) failed:', err.message);
    return { error: err.message, sections: {}, totalCount: 0 };
  }
}

// Tickets whose priority is "P1 - DEADLINE" (picklist ID 8, confirmed
// live the same way @dashboard/strety-autotask-sync/metrics.js's own
// P1_DEADLINE_ID already is) -- by request ("Do you think we can get
// Deadline tickets and include them like Service calls?" / confirmed
// "P1 Deadline only please", NOT bundled with "P1 - CRITICAL" the way
// that Strety metric treats the two as one combined "Urgent/Deadlines"
// group). Bucketed by dueDateTime into the SAME four day-scoped groups
// Service Calls already use, over the SAME boundaries that function
// already computed (passed in rather than recomputed). Confirmed live:
// 52 open P1-DEADLINE tickets account-wide, every one with a real
// dueDateTime, currently none overdue -- a narrow, well-maintained list,
// nothing like Service Calls' own "well over a thousand ancient rows"
// problem, so Overdue here has NO lookback bound at all (unlike Service
// Calls' own 2-week one) -- same as Strety's "EOD - Urgent/Deadlines"/
// "EOD - Tickets Overdue" metrics, which don't bound by age either. A
// due date beyond 7 days out (several real ones run into January) is
// simply not shown anywhere on this page, same as a Domain Expiry or
// Subscription beyond Next 7 Days' own window isn't.
const P1_DEADLINE_PRIORITY_ID = 8; // "P1 - DEADLINE"

// By request -- "do not show tickets with Status = 'Renewal - Make
// Contact'". Excluded from every bucket (Today/Tomorrow/Overdue/Next 7
// Days alike), not just Next 7 Days -- the request named a status, not a
// day-window. Matched against the resolved LABEL (Tickets.status' own
// picklist, same `statusLabels` map resolved below), not a raw numeric
// code -- the request itself named the real on-screen label.
const DEADLINE_STATUS_EXCLUDED = 'Renewal - Make Contact';

async function buildDeadlineTickets(client, { todayStartISO, tomorrowStartISO, tomorrowEndISO, upcomingEndISO }) {
  const tickets = await listAll(client.tickets, [
    { op: 'notIn', field: 'status', value: CLOSED_TICKET_STATUSES },
    { op: 'eq', field: 'priority', value: P1_DEADLINE_PRIORITY_ID },
  ]);
  // Confirmed live every real one carries a dueDateTime (52 of 52) -- the
  // rare one that doesn't has nothing to bucket it by, so it's dropped
  // rather than guessed at.
  const withDue = tickets.filter((t) => t.dueDateTime);
  const empty = { today: [], tomorrow: [], overdue: [], upcoming: [] };
  if (withDue.length === 0) return empty;

  const uniqueCompanyIds = [...new Set(withDue.map((t) => t.companyID).filter((id) => id !== null && id !== undefined))];
  const [statusLabels] = await Promise.all([
    getPicklistLabels(client.tickets, 'status'),
    mapWithConcurrency(uniqueCompanyIds, 3, (id) => resolveCompanyName(client, id)),
  ]);

  const rows = [];
  for (const t of withDue) {
    const status = statusLabels.get(t.status) || `#${t.status}`;
    if (status === DEADLINE_STATUS_EXCLUDED) continue;
    rows.push({
      id: t.id,
      ticketNumber: t.ticketNumber,
      title: t.title,
      companyName: await resolveCompanyName(client, t.companyID),
      dueDateTime: t.dueDateTime,
      dueDayKey: isoDateAest(t.dueDateTime),
      status,
      ticketUrl: await getTicketUrl(t.id),
    });
  }

  // Date objects, not raw ISO-string comparison -- same discipline every
  // other date boundary check on this page already follows (see
  // buildServiceCallRows()' own sort calls), since a string compare would
  // only be safe if every value involved shared the exact same format.
  const todayStartMs = new Date(todayStartISO).getTime();
  const tomorrowStartMs = new Date(tomorrowStartISO).getTime();
  const tomorrowEndMs = new Date(tomorrowEndISO).getTime();
  const upcomingEndMs = new Date(upcomingEndISO).getTime();
  const dueMs = (r) => new Date(r.dueDateTime).getTime();

  const today = rows.filter((r) => dueMs(r) >= todayStartMs && dueMs(r) < tomorrowStartMs);
  const tomorrow = rows.filter((r) => dueMs(r) >= tomorrowStartMs && dueMs(r) < tomorrowEndMs);
  const overdue = rows.filter((r) => dueMs(r) < todayStartMs);
  const upcoming = rows.filter((r) => dueMs(r) >= tomorrowEndMs && dueMs(r) < upcomingEndMs);

  today.sort((a, b) => dueMs(a) - dueMs(b));
  tomorrow.sort((a, b) => dueMs(a) - dueMs(b));
  overdue.sort((a, b) => dueMs(b) - dueMs(a)); // latest first, same as Overdue service calls
  upcoming.sort((a, b) => dueMs(a) - dueMs(b));

  return { today, tomorrow, overdue, upcoming };
}

// Short-lived cache, same reasoning Service Calls' own REPORT_CACHE_TTL_MS
// gives for its own 10-minute window -- a staffing gap fixed within the
// hour is exactly the kind of thing that should stop showing as
// unallocated promptly on a board meant to be glanced at through the day,
// not left stale for the default 20-minute window most other pages here
// use.
const CACHE_TTL_MS = 10 * 60 * 1000;
let cached = null; // { data, expiresAt }
let inFlight = null;

async function getTodayTomorrowOverdue(force) {
  if (!force && cached && Date.now() < cached.expiresAt) return cached.data;
  if (!inFlight) {
    inFlight = fetchTodayTomorrowOverdue()
      .then((data) => {
        cached = { data, expiresAt: Date.now() + CACHE_TTL_MS };
        return data;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

// Proactively keeps the cache warm in the background, confirmed necessary
// against real use -- Rotate's off-screen preload only gives every page a
// fixed 1.5s window to fetch/render before it's shown regardless (see
// app.js's own ROTATE_PRELOAD_BUFFER_MS), and this page's real Autotask
// round trip (3 separate service-call windows -- Today/Tomorrow/Overdue --
// each independently joined against ServiceCallTickets/
// ServiceCallTicketResources/Tickets and resolved) can genuinely take
// longer than that on a cold cache: a real, visible loading flash right
// when Rotate switched to it, not a preload-mechanism bug (that mechanism
// itself is generic across every page -- see preloadPage() in app.js).
// Refreshed well before CACHE_TTL_MS actually expires, not right at it --
// otherwise a request could still land in the gap right after expiry and
// pay the full cold-fetch cost anyway, defeating the point.
// `force: true` -- always a genuine re-fetch, same as the Refresh button's
// own `?force=true`. Errors are swallowed (logged, not thrown) -- a failed
// background warm just leaves the existing cache to expire normally and
// the next real request pays for its own fetch, same as if this warming
// didn't exist at all; it should never crash the server.
// `.unref()` -- doesn't hold the process open on its own (the real HTTP
// server's own listening socket already does that); lets a short-lived
// script that merely requires this module (e.g. this package's own tests)
// still exit naturally once its own work is done, rather than hanging on
// a timer that runs forever.
const CACHE_WARM_INTERVAL_MS = 8 * 60 * 1000; // comfortably inside the 10-minute CACHE_TTL_MS
// Only actually warms 5am-10pm AEST, by request -- this ran around the
// clock before, which is what turned one over-threshold query (see the
// single-query fix above) into a real Autotask "API Threshold exceeded"
// email every single cycle, 24 hours a day. Same fixed +10h AEST-offset
// technique saas-protection's own checkScheduledRefresh() already uses
// (not the host's own TZ, and not DST-aware -- this dashboard's AEST
// convention never observes daylight saving). Gating inside warmCache()
// itself (not the setInterval call) so the immediate warmCache() call
// right below, on every server start/restart, respects the window too --
// no reason to make an exception just because it's the first call.
const WARM_START_HOUR_AEST = 5;
const WARM_END_HOUR_AEST = 22; // exclusive -- last active hour is 9pm-9:59pm, stops at 10pm
function isWithinWarmWindowAest() {
  const aestHour = new Date(Date.now() + 10 * 60 * 60 * 1000).getUTCHours();
  return aestHour >= WARM_START_HOUR_AEST && aestHour < WARM_END_HOUR_AEST;
}
function warmCache() {
  if (!isWithinWarmWindowAest()) return;
  getTodayTomorrowOverdue(true).catch((err) => {
    console.error('today-things: background cache warm failed:', err.message);
  });
}
warmCache();
setInterval(warmCache, CACHE_WARM_INTERVAL_MS).unref();

const router = express.Router();

router.get('/', async (req, res) => {
  try {
    const { today, tomorrow, tomorrowMultiDay, overdue, upcoming, thisWeek, deadlineTickets } = await getTodayTomorrowOverdue(req.query.force === 'true');
    res.json({ asOf: new Date().toISOString(), today, tomorrow, tomorrowMultiDay, overdue, upcoming, thisWeek, deadlineTickets });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
