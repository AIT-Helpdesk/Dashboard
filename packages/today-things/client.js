export const id = "today-things";
export const label = "Today Things";

// A TV Boards page, by request -- meant to be glanced at on a wall
// display, not clicked through like a normal work page. Service Calls is
// the first section ("Let's put Service calls on this page first").
// Today, Tomorrow, and Overdue (calls before today, still incomplete,
// whose ticket is still open -- see server.js) each show their own
// chronological list -- same default order Service Calls' own page and
// What's On both already use (Overdue is latest-first instead, see
// server.js). These three used to each additionally show a second
// "grouped by Allocated Resource" view alongside the chronological one --
// removed by request ("remove the by Resource views"). This left
// chronological list's own allocated-resource text is now bolded by
// request too (see .today-things-list's own rule in styles.css). Every
// row's own click-to-open popup (Open ticket/Change Date/Time/Mark
// Complete/Mark as Onsite TBA/Mark as Onsite Arranged) is a straight port
// of What's On's own Service Calls section (ttDayTag()/
// serviceCallRowHtml()/openServiceCallMenu() there) -- same cross-page
// calls to Service Calls' own already-live routes
// (packages/service-calls/server.js), not a duplicated write; this page
// has no writes of its own at all.
//
// A fourth group, Next 7 Days (blue pill -- originally labelled "This
// Week", renamed by request), covers its own Service Calls (days 2-7,
// the Autotask query right after Tomorrow's own window ends -- by
// request, "Include next 7 days Service calls in the Next 7 Days
// section") plus Domain Expiries + Ingram Micro Subscriptions over the
// same fixed 7-day window, reusing Coming Soon's own queries for the
// latter (see thisWeekColumnHtml() below and server.js's
// buildThisWeek()) rather than a new data source of its own. Laid out as
// its own column on the RIGHT, with Today/Tomorrow/Overdue stacked down
// the LEFT (by request, ".today-things-left-column"/"-right-column" in
// styles.css, an even 50/50 split) -- not a return of the old
// chronological/by-Resource 2-up pairing those three groups used to
// have, which was removed entirely (see above).

let lastData = null; // module-scope, survives the shell's teardown/re-mount, same convention every other page here uses
// The real ServiceCalls.status picklist (see GET /api/service-calls/statuses
// in that page's own server.js for the full "why"/live-vs-stale story),
// fetched ONCE per page load (see fetchServiceCallStatusOptions() below)
// and reused for every later "Change Status" submenu open within the same
// session -- module-scope, same "survives a remount, never refetched
// needlessly" convention as lastData above, and exactly what "definitely
// don't [fetch] every time a user clicks" requires. null until the first
// fetch resolves.
let cachedServiceCallStatusOptions = null;

// Module scope, not declared inside mount() -- same fix What's On's own
// MONTH_SHORT/TEAM_ICON_HTML needed (see that file's own comment for the
// full story): mount()'s own `if (lastData) render(lastData)` early-
// restore call sits BEFORE either of these would be declared as a local
// const inside mount(), and render() reaches straight into both on that
// same synchronous call -- a real `ReferenceError: Cannot access before
// initialization` on every SECOND-OR-LATER mount within one browser
// session (not the first, since lastData is still null then). A const's
// temporal dead zone covers its whole enclosing scope, not just "before
// this line textually", and mount() re-runs top-to-bottom on every
// revisit -- module scope sidesteps it entirely, fully initialized once
// before mount() is ever called the first time.
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Same module-scope-not-inside-mount() reasoning as MONTH_SHORT above --
// used by Tomorrow's own Sat/Sun/Mon weekday label (see
// formatWeekdayShort()/tomorrowMultiDay below).
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Column heading pill -- same green/amber/red 3-color
// .tt-tag--today/--tomorrow/--overdue palette What's On's own day tags
// already use, reused here as the column TITLE itself rather than a
// per-row tag, by request.
const DAY_SCOPE_PILLS = {
  today: { cls: 'tt-tag--today', label: 'Today' },
  tomorrow: { cls: 'tt-tag--tomorrow', label: 'Tomorrow' },
  overdue: { cls: 'tt-tag--overdue', label: 'Overdue' },
};

export function mount(container) {
  // No <h1> page heading, by request -- a wall-display TV board doesn't
  // need its own title the way a normal work page does. The Refresh
  // button stays, just without the heading it used to sit beside.
  //
  // Wrapped in .today-things-page so styles.css can scale the WHOLE page
  // up via `zoom` (by request, "make all the text twice as big") -- same
  // convention Workshop's own Rotation View uses for this identical need
  // (see .wsp-page.wsp-rotation-view's own comment): most of this page's
  // font-sizes are in rem, which is always relative to the document ROOT
  // font-size, not any ancestor's, so a plain font-size bump here would
  // only hit text that happens to inherit it directly and leave
  // everything else (pills, gaps, padding) untouched. zoom scales the
  // whole rendered subtree as one multiplier, which is what "everything"
  // actually needs.
  container.innerHTML = `
    <div class="today-things-page">
      <header class="page-header today-things-header">
        <div class="date-form">
          <button type="button" id="refresh-button" class="button-link button-link--small refresh-button--emphasis">Refresh</button>
        </div>
      </header>
      <p id="status" class="status">Loading...</p>
      <div id="results"></div>
    </div>
  `;

  const refreshButton = container.querySelector('#refresh-button');
  const statusEl = container.querySelector('#status');
  const resultsEl = container.querySelector('#results');

  refreshButton.addEventListener('click', () => load(true));

  // Delegated once on the stable #results container, not re-wired per
  // render -- render() replaces its innerHTML on every load, but a
  // listener on the ancestor itself keeps working regardless (event
  // delegation), same convention What's On's own #tt-columns listener
  // uses for this identical row-click-opens-a-popup behaviour.
  resultsEl.addEventListener('click', (e) => {
    const deadlineRow = e.target.closest('[data-deadline-ticket-url]');
    if (deadlineRow) {
      // No popup menu, unlike Service Calls -- a Deadline Ticket row has
      // no cross-page action route behind it (these are plain Tickets,
      // not ServiceCalls), so a click just opens the ticket directly,
      // same window.open(...) convention Service Calls' own "Open ticket"
      // menu item already uses.
      e.preventDefault();
      window.open(deadlineRow.dataset.deadlineTicketUrl, '_blank', 'noopener,noreferrer,width=1200,height=900');
      return;
    }
    const row = e.target.closest('[data-sc-id]');
    if (!row) return;
    e.preventDefault();
    openServiceCallMenu(row, {
      id: row.dataset.scId,
      isComplete: row.dataset.scComplete === 'true',
      ticketUrl: row.dataset.scTicketUrl || null,
      startDateTime: row.dataset.scStart || null,
      endDateTime: row.dataset.scEnd || null,
    });
  });

  if (lastData) render(lastData);
  else load(false);
  // Fire-and-forget, not awaited -- primes cachedServiceCallStatusOptions
  // (see its own module-scope comment) well before anyone actually opens
  // a row's own "Change Status" submenu, without blocking this page's own
  // main load. A no-op once already cached from an earlier mount this
  // session.
  fetchServiceCallStatusOptions();

  async function load(force) {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Loading...';
    resultsEl.innerHTML = '';

    try {
      const res = await fetch(`/api/today-things${force ? '?force=true' : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastData = data;
      render(data);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  function render(data) {
    statusEl.hidden = true;
    // A Domain Expiry/Subscription actually due TODAY or TOMORROW moves
    // into the matching Today/Tomorrow box instead of sitting in Next 7
    // Days, by request ("Why are there renewals for TODAY and TOMORROW in
    // the list on the right ... PUT THE TODAY things in today, and the
    // TOMORROW things in tomorrow") -- splitThisWeekRows() below buckets
    // each row by its own `daysUntilExpiry`, the same Friday-widens-to-
    // Sat/Sun/Mon window `data.tomorrowMultiDay` already describes for
    // Tomorrow's own service calls, so a domain expiring Saturday when
    // today is Friday lands under Tomorrow here too, consistently. Only
    // what's left over (days 2+, or 4+ on a widened Friday) stays in Next
    // 7 Days on the right. Today, Tomorrow, Overdue stacked down the LEFT,
    // Next 7 Days as its own box on the RIGHT, by request ("I want all of
    // today, then all of tomorrow, then Overdues on the left. Then Next 7
    // days on the right."). Each of Today/Tomorrow/Overdue used to ALSO
    // render a second "grouped by Allocated Resource" column side by side
    // -- that was removed by request ("remove the by Resource views");
    // this left/right split is a different, page-level 2-up layout, not a
    // return of that one (see .today-things-columns' own comment in
    // styles.css).
    const thisWeekOk = data.thisWeek && !data.thisWeek.error;
    const domainsAll = thisWeekOk && data.thisWeek.sections.domains ? data.thisWeek.sections.domains.rows : [];
    const licensingAll = thisWeekOk && data.thisWeek.sections.licensing ? data.thisWeek.sections.licensing.rows : [];
    const domainsSplit = splitThisWeekRows(domainsAll, data.tomorrowMultiDay);
    const licensingSplit = splitThisWeekRows(licensingAll, data.tomorrowMultiDay);
    // Deadline Tickets ("P1 - DEADLINE" priority, by request -- "Do you
    // think we can get Deadline tickets and include them like Service
    // calls?" / "P1 Deadline only please") -- already bucketed server-side
    // (server.js's own buildDeadlineTickets()) into the exact same four
    // day-scoped groups Service Calls use, so no client-side splitting
    // needed here the way Domains/Subscriptions' single 7-day batch needs
    // splitThisWeekRows() above.
    const deadline = data.deadlineTickets || { today: [], tomorrow: [], overdue: [], upcoming: [] };

    resultsEl.innerHTML = `
      <div class="today-things-columns">
        <div class="today-things-left-column">
          ${serviceCallColumnHtml('today', data.today, {
            extraBodyHtml: extraThisWeekHtml(domainsSplit.today, licensingSplit.today) + deadlineTicketsHtml(deadline.today, null),
          })}
          ${serviceCallColumnHtml('tomorrow', data.tomorrow, {
            showWeekday: data.tomorrowMultiDay,
            extraBodyHtml: extraThisWeekHtml(domainsSplit.tomorrow, licensingSplit.tomorrow) + deadlineTicketsHtml(deadline.tomorrow, null),
          })}
          ${serviceCallColumnHtml('overdue', data.overdue, { extraBodyHtml: deadlineTicketsHtml(deadline.overdue, 'overdue') })}
        </div>
        <div class="today-things-right-column">
          ${thisWeekColumnHtml(data.thisWeek, data.upcoming, deadline.upcoming, domainsSplit.rest, licensingSplit.rest)}
        </div>
      </div>
    `;
  }

  // daysUntilExpiry === 0 -> today; 1 (or 1-3 on a widened Friday, same
  // window Tomorrow's own service calls use) -> tomorrow; everything else
  // -> rest (shown in Next 7 Days). Coming Soon's own 7-day window never
  // returns a negative daysUntilExpiry (its `minDays: 0`), so there's
  // nothing here for Overdue to ever pick up.
  function splitThisWeekRows(rows, tomorrowMultiDay) {
    const tomorrowMaxDays = tomorrowMultiDay ? 3 : 1;
    return {
      today: rows.filter((r) => r.daysUntilExpiry === 0),
      tomorrow: rows.filter((r) => r.daysUntilExpiry >= 1 && r.daysUntilExpiry <= tomorrowMaxDays),
      rest: rows.filter((r) => r.daysUntilExpiry > tomorrowMaxDays),
    };
  }

  // Appended below Today's/Tomorrow's own service-call list (see
  // serviceCallColumnHtml()'s own extraBodyHtml) -- omitted entirely when
  // empty (by request, "no need for the 'No {thing}...' messages ...
  // just leave it out if there are none" -- the same rule now applies
  // everywhere on this page, Next 7 Days' own cards included).
  function extraThisWeekHtml(domainsRows, licensingRows) {
    return `${domainsRows.length > 0 ? domainsTableHtml(domainsRows) : ''}${licensingRows.length > 0 ? subscriptionsTableHtml(licensingRows) : ''}`;
  }

  // Deadline Tickets ("P1 - DEADLINE" priority), by request ("Do you think
  // we can get Deadline tickets and include them like Service calls?" /
  // "P1 Deadline only please") -- already bucketed server-side
  // (server.js's own buildDeadlineTickets()), so this just renders
  // whichever bucket's rows it's handed. Appended below Today's/
  // Tomorrow's/Overdue's own service-call list, same "omitted entirely
  // when empty" reasoning extraThisWeekHtml() above already follows --
  // wrapped in the same fit-content thisWeekCardHtml() card Domains/
  // Subscriptions use under Today/Tomorrow, for the same "a visually
  // distinct card for a visually distinct kind of content" reason, even
  // though a Deadline Ticket row is list-shaped (serviceCallRowHtml()'s
  // own shape), not tabular.
  function deadlineTicketsHtml(rows, dateStyle) {
    if (!rows || rows.length === 0) return '';
    return thisWeekCardHtml(`<ul class="today-things-list">${rows.map((t) => deadlineTicketRowHtml(t, dateStyle)).join('')}</ul>`);
  }

  // Next 7 Days' own Deadline Tickets group -- date-grouped the same way
  // as Service Calls now are (upcomingDeadlineTicketRowHtml() above), by
  // request ("Regarding Deadline tickets and service calls in the Next 7
  // Days... Group all of them as per my request about Service Calls").
  // Omitted entirely when empty (by request, "no need for the
  // 'No {thing}...' messages ... just leave it out if there are none"),
  // same as every other empty group on this page.
  function upcomingDeadlineTicketsHtml(rows) {
    if (!rows || rows.length === 0) return '';
    const groupsHtml = groupByDayKey(rows, 'dueDayKey')
      .map(({ dayKey, rows: dayRows }) => upcomingDateGroupHtml(dayKey, dayRows, upcomingDeadlineTicketRowHtml))
      .join('');
    return thisWeekCardHtml(groupsHtml);
  }

  // Same row shape as serviceCallRowHtml() (time/pill, bold company name,
  // cell-subtext description line, cell-subtext detail line) -- but no
  // allocation text (a Ticket has no resource allocation the way a
  // ServiceCall does) and no click-to-open POPUP (just a direct open --
  // see mount()'s own data-deadline-ticket-url click handler) since there's
  // no cross-page action route for a plain Ticket the way Service Calls'
  // own routes give service calls one. `dateStyle` -- same meaning as
  // serviceCallRowHtml()'s own option: null for Today/Tomorrow (single-day,
  // plain time), 'overdue'/'upcoming' for Overdue/Next 7 Days (colored
  // date+time pill, since either can span several different dates).
  function deadlineTicketRowHtml(t, dateStyle) {
    const timeHtml = dateStyle
      ? `<span class="tt-tag ${dateStyle === 'overdue' ? 'tt-tag--overdue' : 'tt-tag--upcoming'}">${escapeHtml(formatShortDate(t.dueDayKey))}, ${escapeHtml(formatTime(t.dueDateTime))}</span>`
      : `<span class="tt-time">${formatTime(t.dueDateTime)}</span>`;
    return `
      <li class="tt-deadline-ticket-row" data-deadline-ticket-url="${escapeHtml(t.ticketUrl || '')}">
        ${timeHtml}
        <strong>${escapeHtml(t.companyName)}</strong>
        <span class="cell-subtext">${escapeHtml(t.ticketNumber)} -- ${escapeHtml(t.title)}</span>
        <span class="cell-subtext today-things-detail-line">Status: ${escapeHtml(t.status)}</span>
      </li>`;
  }

  // One Service Calls column's card -- Overdue's rows additionally fold
  // their own date into the time text (dateStyle, derived from dayScope)
  // -- Today's and Tomorrow's own tables are each USUALLY single-day (the
  // header pill already says which), but Overdue spans up to 2 weeks of
  // different dates, so its rows need their own date shown to tell them
  // apart. Tomorrow is the one exception to "usually" -- on a Friday it
  // widens to Saturday through Monday (see server.js's own comment), so
  // its rows get their own short weekday label instead (showWeekday, from
  // the caller's own `data.tomorrowMultiDay` -- server-told, not inferred
  // from how many distinct dates happen to show up, so a sparse Friday
  // with only one Monday call still gets labelled correctly).
  // `extraBodyHtml` -- Today's/Tomorrow's own matching Domain Expiry/
  // Subscription cards (see render()'s own comment), appended below the
  // service-call list but still inside this same box/count.
  function serviceCallColumnHtml(dayScope, rows, { showWeekday = false, extraBodyHtml = '' } = {}) {
    const dateStyle = dayScope === 'overdue' ? 'overdue' : null;
    // Empty box, no "Nothing scheduled." message, by request -- a wall
    // display reads an empty box as "nothing here" on its own; the text
    // was just extra noise across all three day-scopes.
    const body =
      !rows || rows.length === 0
        ? ''
        : `<ul class="today-things-list">${rows.map((row) => serviceCallRowHtml(row, { dateStyle, showWeekday, showDetails: true })).join('')}</ul>`;
    const pill = DAY_SCOPE_PILLS[dayScope];
    const titleHtml = `<span class="today-things-column-title"><span class="tt-tag ${pill.cls}">${escapeHtml(pill.label)}</span></span>`;
    return `
      <div class="resource-group today-things-column">
        <div class="resource-group-header">${titleHtml}<span class="count"> (${rows ? rows.length : 0})</span></div>
        <div class="today-things-column-body">${body}${extraBodyHtml}</div>
      </div>`;
  }

  // Same row shape as What's On's own serviceCallRowHtml() -- blue
  // <resource names> / red "Unallocated" allocation text, the ticket
  // number/title/status + service call status hover tooltip, the whole
  // row as the click target for the popup menu below. NO day tag on
  // Today/Tomorrow normally (unlike What's On's copy) -- those two
  // tables are each usually already split by day, so a tag would just
  // repeat what the column heading already says. Overdue (and Next 7
  // Days' own Service Calls group) are the exception -- `dateStyle` shows
  // the row's date+time together in a colored pill (instead of the plain
  // `.tt-time` every other row uses), by request, since both can span
  // several different dates. Tomorrow-on-a-Friday is the other
  // -- `showWeekday` prefixes the plain time with a short weekday label
  // (e.g. "Sat, 11:30 am"), by request, no pill -- that table only ever
  // spans the 3 days of one long weekend, not weeks of unrelated dates,
  // so a plain text prefix reads as "this row's own day" rather than
  // needing the same visual weight as Overdue's colored badge.
  //
  // The resource name itself is bolded (by request, "bold the Resource
  // Name") via a page-scoped CSS override on .text-highlight-blue
  // (.today-things-list's own rule in styles.css) rather than touching
  // that shared class -- it's explicitly NOT bold everywhere else it's
  // used on this dashboard (see that class's own comment). `showDetails`
  // adds two visible lines -- Ticket Number/Title, then Service Call/
  // Ticket Status -- previously only available on hover via the tooltip
  // below, which stays in place regardless.
  //
  // `dateStyle` ('overdue' | 'upcoming' | null) picks the colored pill a
  // multi-day table's rows need to tell their own date apart -- red
  // .tt-tag--overdue for Overdue, blue .tt-tag--upcoming (by request, for
  // Next 7 Days' own Service Calls group -- same "plain informational
  // blue, not the alarming overdue red, for a future call" reasoning
  // What's On's own ttDayTag() already documents for this identical
  // distinction).
  function serviceCallRowHtml(row, { dateStyle = null, showWeekday = false, showDetails = false } = {}) {
    const allocation = row.allocated
      ? `<span class="text-highlight-blue">&lt;${escapeHtml(row.resourceNames.join(', '))}&gt;</span>`
      : '<span class="text-highlight-red">Unallocated</span>';
    const tooltipLines = [];
    if (row.ticketNumber) {
      tooltipLines.push(`${row.ticketNumber}: ${row.ticketTitle || ''}`.trim());
      tooltipLines.push(`Ticket Status: ${row.ticketStatus}`);
    }
    tooltipLines.push(`Service call status: ${row.serviceCallStatus}`);
    const tooltip = tooltipLines.join('\n');

    let timeHtml;
    if (dateStyle) {
      const dateTagCls = dateStyle === 'overdue' ? 'tt-tag--overdue' : 'tt-tag--upcoming';
      timeHtml = `<span class="tt-tag ${dateTagCls}">${escapeHtml(formatShortDate(row.dayKey))}, ${escapeHtml(formatTime(row.startDateTime))}</span>`;
    } else if (showWeekday) {
      timeHtml = `<span class="tt-time">${escapeHtml(formatWeekdayShort(row.dayKey))}, ${formatTime(row.startDateTime)}</span>`;
    } else {
      timeHtml = `<span class="tt-time">${formatTime(row.startDateTime)}</span>`;
    }

    const descriptionLine = `<span class="cell-subtext">${allocation}${row.description ? ` -- ${escapeHtml(row.description)}` : ''}</span>`;

    // Two separate labeled lines, by request -- 1. Ticket Number: Ticket
    // Title, 2. Service Call / Ticket Status, bold labels on both. When
    // there's no linked ticket at all, line 1 says so and line 2 drops
    // its "/ Ticket Status" half (there's no ticket status to show).
    let detailLines = '';
    if (showDetails) {
      const ticketLine = row.ticketNumber
        ? `<strong>Ticket Number:</strong> ${escapeHtml(row.ticketNumber)} -- ${escapeHtml(row.ticketTitle || '')}`
        : `<strong>Ticket Number:</strong> No ticket linked`;
      const statusValue = row.ticketStatus ? `${escapeHtml(row.serviceCallStatus)} / ${escapeHtml(row.ticketStatus)}` : escapeHtml(row.serviceCallStatus);
      const statusLine = `<strong>Service Call / Ticket Status:</strong> ${statusValue}`;
      detailLines = `
        <span class="cell-subtext today-things-detail-line">${ticketLine}</span>
        <span class="cell-subtext today-things-detail-line">${statusLine}</span>`;
    }

    return `
      <li class="tt-service-call-row" data-sc-id="${row.id}" data-sc-complete="${row.isComplete ? 'true' : 'false'}" data-sc-ticket-url="${escapeHtml(row.ticketUrl || '')}" data-sc-start="${escapeHtml(row.startDateTime || '')}" data-sc-end="${escapeHtml(row.endDateTime || '')}" title="${escapeHtml(tooltip)}">
        ${timeHtml}
        <strong>${escapeHtml(row.companyName)}</strong>
        ${descriptionLine}
        ${detailLines}
      </li>`;
  }

  // ---- "This Week" -- Domain Expiries coming up + Ingram Micro
  // Subscriptions renewing/terminating, by request ("Include into this
  // list Domain Expiries coming up and Ingram Micro Subscriptions...
  // Renewing Annuals, Terminating Annuals, and Terminating Monthlys. You
  // can use the concepts and queries for the 'Show All' 7 days on the
  // Coming Soon page for this"). data.thisWeek is server.js's own
  // buildThisWeek() result -- the exact same combined shape Coming Soon's
  // own "Show All" produces at a fixed 7-day window, reusing that page's
  // SECTIONS registry so a future section added there flows through here
  // too (see that registry's own comment for the real mechanism). The
  // table markup below is a direct port of that page's own domainsTable()/
  // licensingTable() (packages/coming-soon/client.js) -- not shared code,
  // same convention this file's own serviceCallRowHtml() already follows
  // for its own port from What's On. No "Show Monthly Renewing Licenses"
  // button here (unlike that page) -- this is a glance-only wall display,
  // not a page meant to be clicked through, and the default view (Annual
  // either way, Monthly only when terminating) is exactly what was asked
  // for. ----
  // domainsRows/licensingRows are already the LEFTOVER rows -- render()'s
  // own splitThisWeekRows() has already pulled anything due today/tomorrow
  // out into those boxes, by request (see render()'s own comment). The
  // Service Calls group (upcomingRows, server.js's own `upcoming`, by
  // request "Include next 7 days Service calls in the Next 7 Days
  // section") is rendered regardless of whether thisWeek itself failed --
  // it comes straight from Autotask via the exact same reliable query as
  // Today/Tomorrow/Overdue, nothing to do with the TPP/Ingram-backed
  // Domains/Subscriptions data, so one failing shouldn't hide the other.
  // The count badge is this box's own real total across both sources, not
  // thisWeek.totalCount (which would otherwise double-count Domain
  // Expiry/Subscription rows shown twice, once here and once under
  // Today/Tomorrow).
  function thisWeekColumnHtml(thisWeek, upcomingRows, deadlineUpcomingRows, domainsRows, licensingRows) {
    // Labelled "Next 7 Days" on screen (by request, renamed from "This
    // Week") -- internal names (thisWeek, buildThisWeek(), etc.) are left
    // alone, since they just mirror the server's own data.thisWeek field.
    const pill = '<span class="today-things-column-title"><span class="tt-tag tt-tag--upcoming">Next 7 Days</span></span>';
    const serviceCallsHtml = upcomingServiceCallsHtml(upcomingRows);
    const deadlineHtml = upcomingDeadlineTicketsHtml(deadlineUpcomingRows);

    let comingSoonHtml;
    let comingSoonCount;
    if (!thisWeek || thisWeek.error) {
      // A TPP/Ingram outage shouldn't blank out this whole page -- see
      // server.js's own buildThisWeek() comment -- so this box just shows
      // its own error for THIS portion, alongside the Service Calls/
      // Deadline Tickets groups above (both plain Autotask queries,
      // nothing to do with TPP/Ingram), rather than taking the whole box
      // (or the rest of the page) down with it.
      comingSoonHtml = `<p class="status error">Could not load Domain Expiries/Subscriptions: ${escapeHtml(thisWeek ? thisWeek.error : 'unknown error')}</p>`;
      comingSoonCount = 0;
    } else {
      // Omitted entirely when empty (by request, "no need for the
      // 'No {thing}...' messages ... just leave it out if there are
      // none"), same as every other empty group on this page.
      comingSoonHtml = `${domainsRows.length > 0 ? domainsTableHtml(domainsRows) : ''}${licensingRows.length > 0 ? subscriptionsTableHtml(licensingRows) : ''}`;
      comingSoonCount = domainsRows.length + licensingRows.length;
    }
    const deadlineCount = deadlineUpcomingRows ? deadlineUpcomingRows.length : 0;
    return `
      <div class="resource-group today-things-column">
        <div class="resource-group-header">${pill}<span class="count"> (${(upcomingRows ? upcomingRows.length : 0) + deadlineCount + comingSoonCount})</span></div>
        <div class="today-things-column-body">${serviceCallsHtml}${deadlineHtml}${comingSoonHtml}</div>
      </div>`;
  }

  // Next 7 Days' own Service Calls group -- originally the same row shape
  // as Today/Tomorrow/Overdue (serviceCallRowHtml(), click-to-open popup
  // and all); restructured by request into date-grouped mini-cards
  // instead: "Show Service Calls grouped by Date with a count next to the
  // date pill. Under the date pill a list showing Client name and Ticket
  // Description. Allow click on ticket description to open the ticket in
  // Autotask. No underlining on the link." A deliberately lighter-weight
  // row than Today/Tomorrow/Overdue's own (no time, no allocation, no
  // status lines) -- Next 7 Days is a glance-ahead list, not a
  // day-of/tomorrow action board, and grouping by date already tells the
  // reader when, so each row only needs who and what. Not
  // serviceCallRowHtml()'s own `dateStyle: 'upcoming'` branch any more --
  // that branch is left in place for Overdue's still-active 'overdue' one
  // (shared function), just no longer called with 'upcoming' from here.
  // No heading on the card itself (same "we know what they are" reasoning
  // Domains/Subscriptions' own headings were dropped for) -- wrapped in
  // the same headerless thisWeekCardHtml() card when there are rows,
  // omitted entirely when empty (by request, "no need for the
  // 'No {thing}...' messages ... just leave it out if there are none").
  function upcomingServiceCallsHtml(rows) {
    if (!rows || rows.length === 0) return '';
    const groupsHtml = groupByDayKey(rows)
      .map(({ dayKey, rows: dayRows }) => upcomingDateGroupHtml(dayKey, dayRows, upcomingServiceCallRowHtml))
      .join('');
    return thisWeekCardHtml(groupsHtml);
  }

  // Preserves the server's own chronological order (ascending) within and
  // across groups -- just splits the already-sorted flat list wherever the
  // value at `keyField` changes, rather than re-sorting. Shared by Next 7
  // Days' own Service Calls (`dayKey`) and Deadline Tickets (`dueDayKey`)
  // groups below -- by request, "Regarding Deadline tickets and service
  // calls in the Next 7 Days... Group all of them as per my request about
  // Service Calls".
  function groupByDayKey(rows, keyField = 'dayKey') {
    const groups = [];
    for (const row of rows) {
      const key = row[keyField];
      const last = groups[groups.length - 1];
      if (last && last.dayKey === key) last.rows.push(row);
      else groups.push({ dayKey: key, rows: [row] });
    }
    return groups;
  }

  // The date pill + count, then a plain <ul> of whatever `rowRenderer`
  // produces per row -- shared by Service Calls and Deadline Tickets
  // below, since both now use the exact same "one date pill with a count,
  // simplified rows underneath" shape, just over different row data.
  function upcomingDateGroupHtml(dayKey, rows, rowRenderer) {
    const dateHtml = `<div class="today-things-upcoming-sc-date"><span class="tt-tag tt-tag--upcoming">${escapeHtml(formatShortDate(dayKey))}</span><span class="count">(${rows.length})</span></div>`;
    const listHtml = `<ul class="today-things-upcoming-sc-list">${rows.map(rowRenderer).join('')}</ul>`;
    return `${dateHtml}${listHtml}`;
  }

  // Client name (plain) -- Ticket Description (the clickable part, by
  // request: "Allow click on ticket description to open the ticket in
  // Autotask"). Falls back to the service call's own description, then a
  // plain "No description", when there's no linked ticket title to show --
  // same "something always shown, never a blank" reasoning every other
  // row on this page follows; plain (unlinked) text whenever there's no
  // real ticketUrl to send a click to. `.today-things-upcoming-sc-link`'s
  // own `text-decoration: none` (styles.css) is by request ("No
  // underlining on the link") -- a real <a>, not a data-attribute+
  // delegated-click row like Deadline Tickets' own Today/Tomorrow/Overdue
  // rows use, since only this one piece of the row is meant to be
  // clickable, not the whole row. Ticket status in brackets between the
  // client name and description, by request -- `row.ticketStatus` (the
  // linked ticket's own status) when there's a ticket, else
  // `row.serviceCallStatus` (there's always at least that one, even with
  // no ticket linked at all) -- same "ticket status if there's a ticket,
  // else the service call's own" fallback showDetails' own Status line
  // above already uses.
  function upcomingServiceCallRowHtml(row) {
    const descriptionLabel = row.ticketTitle || row.description || 'No description';
    const descriptionHtml = row.ticketUrl
      ? `<a class="today-things-upcoming-sc-link" href="${escapeHtml(row.ticketUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(descriptionLabel)}</a>`
      : escapeHtml(descriptionLabel);
    const status = row.ticketStatus || row.serviceCallStatus;
    return `<li><strong>${escapeHtml(row.companyName)}</strong> (${escapeHtml(status)}) -- ${descriptionHtml}</li>`;
  }

  // Deadline Tickets' own Next 7 Days row -- same shape as
  // upcomingServiceCallRowHtml() above (client name, then the clickable
  // ticket title, same link class/no-underline treatment), by request.
  // Drops the Status line Today/Tomorrow/Overdue's own deadlineTicketRowHtml()
  // still shows -- this simplified shape never had one to begin with (the
  // request was "Client name and Ticket Description" only), and a Deadline
  // Ticket's own `title` needs no "No description" fallback the way a
  // Service Call's optional ticketTitle/description does -- every real one
  // always has a title. Ticket status in brackets between the client name
  // and description, by request, same as Service Calls' own row above --
  // `t.status` is already the ticket's own resolved status label (see
  // buildDeadlineTickets() in server.js), no fallback needed.
  function upcomingDeadlineTicketRowHtml(t) {
    const descriptionHtml = t.ticketUrl
      ? `<a class="today-things-upcoming-sc-link" href="${escapeHtml(t.ticketUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(t.title)}</a>`
      : escapeHtml(t.title);
    return `<li><strong>${escapeHtml(t.companyName)}</strong> (${escapeHtml(t.status)}) -- ${descriptionHtml}</li>`;
  }

  // Every real group of rows here is its OWN shaded-border card
  // (.resource-group), exactly the same card look as the
  // Today/Tomorrow/Overdue columns above it -- by request, the first
  // version of this section used a plain unshaded heading instead, which
  // rendered as oversized bare black text next to this page's otherwise
  // consistently-shaded cards ("That is absolutely horrible"). It used to
  // ALSO carry its own "Domains"/"Subscriptions" .resource-group-header
  // bar (name + count) -- dropped entirely, by request ("Remove the
  // Subscriptions and Domains Headings, we know what they are"): the
  // table/placeholder text alone already says what it is. today-things-
  // week-card (styles.css) shrinks the card + its table to fit their real
  // content width (by request, "don't make the tables 100% width... fit
  // the content" -- same standing dashboard-wide convention several other
  // pages' own tables already follow, not a one-off here) and shrinks the
  // text down to match .cell-subtext's own size (by request, "like the
  // Service Call description text"). Callers all now omit an empty group
  // entirely rather than passing an empty-state placeholder through it
  // (by request, "no need for the 'No {thing}...' messages ... just
  // leave it out if there are none") -- this function itself still just
  // renders whatever bodyHtml it's handed, so it has no empty-state logic
  // of its own to remove.
  function thisWeekCardHtml(bodyHtml) {
    return `
      <div class="resource-group today-things-week-card">
        ${bodyHtml}
      </div>`;
  }

  // Autotask Client, Domain, Days only -- by request ("Domains: Display as
  // Autotask Client, Domain, Days"), trimmed down from Coming Soon's own
  // domainsTable() (TPP Client/Category/Expiry Date/Auto-Renews dropped).
  // No header row at all (by request, "No column Headers") -- a
  // glance-only wall display reading 1-13 rows doesn't need column labels
  // repeated. Bold everywhere it appears (by request, "The domains
  // section... everywhere that it appears... Bold please") -- scoped to
  // this table's own class (`tt-week-domains-table`), not the shared
  // `.today-things-week-card td` rule Subscriptions also uses. This is
  // the SAME markup/function wherever it's called (Today/Tomorrow's own
  // appended card as well as Next 7 Days' copy), so one class covers both
  // without needing to know which box it's rendering into.
  function domainsTableHtml(rows) {
    const table = `
      <table class="tt-week-domains-table">
        <tbody>
          ${rows
            .map(
              (r) => `
          <tr>
            <td>${r.autotaskClientName ? escapeHtml(r.autotaskClientName) : '<span class="inline-subtext">Not matched</span>'}</td>
            <td>${escapeHtml(r.domainName)}</td>
            <td class="ticket-number">${formatComingSoonDays(r.daysUntilExpiry)}</td>
          </tr>`
            )
            .join('')}
        </tbody>
      </table>`;
    return thisWeekCardHtml(table);
  }

  // Client, Annual or Monthly, Days, Auto-Renews, Invoice -- all in ONE
  // row per subscription, by request. Subscription itself is NOT a column
  // any more -- by request ("reduce the width of the Subscriptions tables
  // by having all the data in one row except the Subscription name and
  // put that underneath"), it's a second `<tr>` of its own, a single
  // `<td colspan="5">` spanning the whole width right under that
  // subscription's own data row, indented (by request, "indent the
  // Product names on the second row") -- `.tt-week-subrow` in styles.css
  // drops its border/top-padding so it still reads as part of the row
  // above, not a new record. The data row's own grey text is bold (by
  // request, "Bold the top line Grey text in subscriptions") -- scoped to
  // this table's own class (`tt-week-subs-table`), not the shared
  // `.today-things-week-card td` rule Domains also uses, and excluding
  // `.tt-week-subrow` so the Product name underneath stays regular weight.
  // Client name never wraps (by request, "Don't wrap client name") --
  // long names like "Pettener Business Services Pty Ltd (Baker Pettener)"
  // were wrapping across 2 lines and making the row taller than it needed
  // to be. One flat table (not split into separate Annual/Monthly cards
  // like Coming Soon's own licensingTable() does) -- the term itself is
  // just another column, same rows already filtered server-side (Annual
  // either way, Monthly only when terminating -- see Coming Soon's own
  // showsByDefault()). No header row (by request, "No column Headers").
  function subscriptionsTableHtml(rows) {
    const table = `
      <table class="tt-week-subs-table">
        <tbody>
          ${rows
            .map(
              (r) => `
          <tr>
            <td class="tt-week-nowrap">${escapeHtml(r.companyName || r.clientName)}</td>
            <td>${r.term === 'annual' ? 'Annual' : 'Monthly'}</td>
            <td class="ticket-number">${formatComingSoonDays(r.daysUntilExpiry)}</td>
            <td class="${r.autoRenews ? 'cell-flag-green' : 'cell-flag-red'}">${r.autoRenews ? 'Yes' : 'No'}</td>
            <td class="cs-invoice-cell">${r.term === 'annual' && r.autoRenews ? thisWeekInvoiceCellHtml(r) : ''}</td>
          </tr>
          <tr class="tt-week-subrow">
            <td colspan="5">${escapeHtml(r.name)}</td>
          </tr>`
            )
            .join('')}
        </tbody>
      </table>`;
    return thisWeekCardHtml(table);
  }

  // Same plain "$" + 2dp toLocaleString convention Coming Soon's own
  // formatMoney() already uses for this identical invoiceAmount field --
  // not a shared helper (separate page packages), same established-shape-
  // not-shared-code convention this dashboard already follows elsewhere.
  function formatMoney(value) {
    if (value === null || value === undefined) return '';
    return '$' + Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Invoice EXISTENCE near the renewal date (Coming Soon's own
  // findMatchingInvoice() on the server side), not genuine send/delivery
  // confirmation -- Autotask has no field for that. Annual-only, same as
  // that page -- a monthly subscription auto-bills every month with no
  // single "has THIS renewal been invoiced" question to ask, which is why
  // subscriptionsTableHtml() above never calls this for a monthly row.
  // Kept in sync with Coming Soon's own identical invoiceCellHtml() --
  // same underlying row fields (server.js's own buildLicensingReport(),
  // shared via buildAllSections()), same "same established shape,
  // different page, copied not shared" convention this file's own Service
  // Calls row already follows elsewhere. Amount after the number, by
  // request ("put the Invoice amount after the Invoice Number"); number
  // itself clickable, by request ("Allow click on Invoice number to open
  // the invoice") -- both by request on the Coming Soon page specifically,
  // applied here too so Next 7 Days' own copy of this exact cell doesn't
  // silently fall behind.
  function thisWeekInvoiceCellHtml(r) {
    if (!r.invoiceNumber) return '<span class="inline-subtext">No invoice found</span>';
    const numberHtml = r.invoiceUrl
      ? `<a href="${escapeHtml(r.invoiceUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1000,height=800'); return false;">${escapeHtml(r.invoiceNumber)}</a>`
      : escapeHtml(r.invoiceNumber);
    const amount = r.invoiceAmount != null ? ` -- ${formatMoney(r.invoiceAmount)}` : '';
    if (!r.invoicePaid) return `<span class="cell-flag-red">${numberHtml}${amount}</span>`;
    return `${numberHtml}${amount} <span class="cell-flag-green">[PAID]</span>`;
  }

  // Same "in N days"/"Today"/"N days ago" formatting as Coming Soon's own
  // formatDays() -- named with a ThisWeek/ComingSoon prefix here to avoid
  // colliding with this file's own formatTime()/formatShortDate(), which
  // format full datetimes for the Service Calls rows above, not these
  // plain expiry dates. No equivalent formatComingSoonDate() -- by
  // request, neither table shows the raw expiry date any more, just this
  // relative Days figure.
  function formatComingSoonDays(days) {
    if (days === 0) return 'Today';
    if (days > 0) return `in ${days} day${days === 1 ? '' : 's'}`;
    return `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`;
  }

  // ---- Open ticket / Change Date/Time / Mark Complete / Onsite status
  // popup -- a direct port of What's On's own identical component
  // (openServiceCallMenu() there), including the SAME cross-page calls to
  // Service Calls' own routes. Only one open at a time. ----
  let openEntryMenuEl = null;
  function closeServiceCallMenu() {
    if (!openEntryMenuEl) return;
    openEntryMenuEl.remove();
    openEntryMenuEl = null;
    document.removeEventListener('click', onServiceCallMenuOutsideClick, true);
    document.removeEventListener('keydown', onServiceCallMenuKeydown);
  }
  function onServiceCallMenuOutsideClick(e) {
    if (openEntryMenuEl && !openEntryMenuEl.contains(e.target)) closeServiceCallMenu();
  }
  function onServiceCallMenuKeydown(e) {
    if (e.key === 'Escape') closeServiceCallMenu();
  }
  // GET /api/service-calls/statuses -- fetched once (see
  // cachedServiceCallStatusOptions' own module-scope comment), not
  // refetched on every "Change Status" click. `force` (used only by the
  // submenu's own retry-on-failure below) bypasses that cache for one
  // real attempt when the eager mount-time prefetch itself failed. A
  // cross-page call to Service Calls' own route, same as
  // setServiceCallStatus() below already is.
  async function fetchServiceCallStatusOptions(force) {
    if (cachedServiceCallStatusOptions && !force) return cachedServiceCallStatusOptions;
    try {
      const res = await fetch('/api/service-calls/statuses');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      cachedServiceCallStatusOptions = data.statuses;
      return cachedServiceCallStatusOptions;
    } catch {
      // Best-effort -- the submenu below shows its own "Could not load"
      // state and offers Back; cachedServiceCallStatusOptions stays null
      // so the NEXT attempt (another menu open, or this same submenu's
      // own retry) tries again rather than caching a permanent failure.
      return null;
    }
  }

  function openServiceCallMenu(anchorEl, entry) {
    closeServiceCallMenu();
    const menu = document.createElement('div');
    menu.className = 'entry-popup-menu';
    document.body.appendChild(menu);
    openEntryMenuEl = menu;

    // Re-run after every render (the menu's own size changes between the
    // main view and the status submenu) -- keeps it anchored under
    // anchorEl and on-screen either way.
    function positionMenu() {
      const rect = anchorEl.getBoundingClientRect();
      menu.style.top = `${rect.bottom + window.scrollY + 4}px`;
      menu.style.left = `${rect.left + window.scrollX}px`;
      const menuRect = menu.getBoundingClientRect();
      if (menuRect.right > window.innerWidth) {
        menu.style.left = `${Math.max(4, window.innerWidth - menuRect.width - 4)}px`;
      }
    }

    function renderMainMenu() {
      menu.innerHTML = `
        ${entry.ticketUrl ? `<button type="button" class="entry-popup-menu-item" data-action="open-ticket">Open ticket</button>` : ''}
        <button type="button" class="entry-popup-menu-item" data-action="change-datetime">Change Date/Time</button>
        ${entry.isComplete ? '' : `<button type="button" class="entry-popup-menu-item" data-action="mark-complete">Mark As Complete</button>`}
        <button type="button" class="entry-popup-menu-item" data-action="change-status">Change Status</button>
      `;
      positionMenu();
      if (entry.ticketUrl) {
        menu.querySelector('[data-action="open-ticket"]').addEventListener('click', () => {
          window.open(entry.ticketUrl, '_blank', 'noopener,noreferrer,width=1200,height=900');
          closeServiceCallMenu();
        });
      }
      menu.querySelector('[data-action="change-datetime"]').addEventListener('click', () => openChangeDateTimeModal(entry));
      // No "Mark Incomplete" any more, by request -- never offered at all,
      // in either direction. "Mark As Complete" itself only shows when
      // the call isn't already complete (see the conditional button
      // above) -- undoing a completed call is Change Status' own job now
      // (the user picks a real status, not a blunt isComplete flip back
      // to an undifferentiated "not complete" with no status context).
      if (!entry.isComplete) {
        menu.querySelector('[data-action="mark-complete"]').addEventListener('click', () => toggleServiceCallComplete(entry.id, true));
      }
      menu.querySelector('[data-action="change-status"]').addEventListener('click', () => renderStatusSubmenu());
    }

    // "Change Status" -> one option per real ServiceCalls.status picklist
    // value (minus "New"), by request -- replaces the old fixed "Mark as
    // Onsite TBA"/"Mark as Onsite Arranged" pair. A drill-down within the
    // SAME menu element (swap its content, plus a "‹ Back" item), not a
    // separate flyout submenu -- avoids a second round of viewport-edge
    // positioning math for what's still just one small popup.
    async function renderStatusSubmenu() {
      if (!cachedServiceCallStatusOptions) {
        menu.innerHTML = `<button type="button" class="entry-popup-menu-item" data-action="back">‹ Back</button><p class="entry-popup-menu-loading">Loading...</p>`;
        positionMenu();
        menu.querySelector('[data-action="back"]').addEventListener('click', renderMainMenu);
        const statuses = await fetchServiceCallStatusOptions(true);
        // The menu may have been closed, or Back already clicked, by the
        // time this resolves -- bail rather than clobbering whatever's
        // showing now (or nothing at all).
        if (openEntryMenuEl !== menu || !menu.querySelector('[data-action="back"]')) return;
        if (!statuses) {
          menu.innerHTML = `<button type="button" class="entry-popup-menu-item" data-action="back">‹ Back</button><p class="entry-popup-menu-loading">Could not load statuses.</p>`;
          positionMenu();
          menu.querySelector('[data-action="back"]').addEventListener('click', renderMainMenu);
          return;
        }
      }
      const optionsHtml = cachedServiceCallStatusOptions.map((s) => `<button type="button" class="entry-popup-menu-item" data-status-value="${s.value}">${escapeHtml(s.label)}</button>`).join('');
      menu.innerHTML = `<button type="button" class="entry-popup-menu-item" data-action="back">‹ Back</button>${optionsHtml}`;
      positionMenu();
      menu.querySelector('[data-action="back"]').addEventListener('click', renderMainMenu);
      menu.querySelectorAll('[data-status-value]').forEach((btn) => {
        btn.addEventListener('click', () => setServiceCallStatus(entry.id, Number(btn.dataset.statusValue)));
      });
    }

    renderMainMenu();
    setTimeout(() => document.addEventListener('click', onServiceCallMenuOutsideClick, true), 0);
    document.addEventListener('keydown', onServiceCallMenuKeydown);
  }

  // Calls the SAME /api/service-calls/:id/complete route Service Calls'
  // own page (and What's On) use -- a cross-page call, not a duplicated
  // write. Forces a fresh fetch afterward (bypassing this page's own
  // 10-minute cache) so the change is visible immediately.
  async function toggleServiceCallComplete(id, nextIsComplete) {
    closeServiceCallMenu();
    try {
      await fetchJson(`/api/service-calls/${id}/complete`, 'PATCH', { isComplete: nextIsComplete });
      await load(true);
    } catch (err) {
      alert(`Error: ${err.message}`);
    }
  }

  async function setServiceCallStatus(id, status) {
    closeServiceCallMenu();
    try {
      await fetchJson(`/api/service-calls/${id}/status`, 'PATCH', { status });
      await load(true);
    } catch (err) {
      alert(`Error: ${err.message}`);
    }
  }

  // Same .history-modal-* overlay/panel shell and cross-page call to
  // Service Calls' own PATCH .../:id/datetime route as What's On's
  // identical copy of this modal -- not shared code, just the same
  // established shape, since these are separate page packages.
  function openChangeDateTimeModal(entry) {
    closeServiceCallMenu();
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel">
        <div class="history-modal-panel-header">
          <span>Change Date/Time</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="wsp-qa-modal-label wsp-qa-modal-label--top">Start
            <input type="datetime-local" class="wsp-field sc-datetime-start-input" value="${escapeHtml(toDatetimeLocalValue(entry.startDateTime))}" />
          </label>
          <label class="wsp-qa-modal-label wsp-qa-modal-label--top">End
            <input type="datetime-local" class="wsp-field sc-datetime-end-input" value="${escapeHtml(toDatetimeLocalValue(entry.endDateTime))}" />
          </label>
          <p class="status error sc-datetime-modal-error" hidden></p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link sc-datetime-save-button">Save</button>
            <button type="button" class="sc-datetime-cancel-button">Cancel</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const close = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKeydown);
    };
    function onKeydown(e) {
      if (e.key === 'Escape') close();
    }
    document.addEventListener('keydown', onKeydown);
    overlay.querySelector('.history-modal-close').addEventListener('click', close);
    overlay.querySelector('.sc-datetime-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const startInput = overlay.querySelector('.sc-datetime-start-input');
    const endInput = overlay.querySelector('.sc-datetime-end-input');
    const errorEl = overlay.querySelector('.sc-datetime-modal-error');
    const saveButton = overlay.querySelector('.sc-datetime-save-button');

    // Shifting Start also shifts End by the same amount, by request --
    // preserves the call's own duration instead of leaving End behind (or
    // ahead of) a moved Start. Deliberately one-directional -- changing
    // End never touches Start. `change`, not `input` -- fires once a new
    // value is actually committed (picker selection or losing focus), not
    // on every sub-field keystroke a native datetime-local control's own
    // year/month/day/hour/minute segments would otherwise each trigger
    // their own `input` event for. Same duplicated-per-page-package copy
    // as this whole modal already is (see this function's own comment).
    let previousStartValue = startInput.value;
    startInput.addEventListener('change', () => {
      const newStart = fromDatetimeLocalValue(startInput.value);
      const oldStart = fromDatetimeLocalValue(previousStartValue);
      const currentEnd = fromDatetimeLocalValue(endInput.value);
      if (newStart && oldStart && currentEnd) {
        const deltaMs = new Date(newStart).getTime() - new Date(oldStart).getTime();
        if (deltaMs !== 0) {
          endInput.value = toDatetimeLocalValue(new Date(new Date(currentEnd).getTime() + deltaMs).toISOString());
        }
      }
      previousStartValue = startInput.value;
    });

    saveButton.addEventListener('click', async () => {
      errorEl.hidden = true;
      const startDateTime = fromDatetimeLocalValue(startInput.value);
      const endDateTime = fromDatetimeLocalValue(endInput.value);
      if (!startDateTime || !endDateTime) {
        errorEl.hidden = false;
        errorEl.textContent = 'Both a start and end date/time are required.';
        return;
      }
      if (new Date(endDateTime) <= new Date(startDateTime)) {
        errorEl.hidden = false;
        errorEl.textContent = 'End time must be after start time.';
        return;
      }
      saveButton.disabled = true;
      saveButton.textContent = 'Saving...';
      try {
        await fetchJson(`/api/service-calls/${entry.id}/datetime`, 'PATCH', { startDateTime, endDateTime });
        close();
        await load(true);
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
        saveButton.disabled = false;
        saveButton.textContent = 'Save';
      }
    });
    startInput.focus();
  }

  // <input type="datetime-local"> needs "YYYY-MM-DDTHH:mm" in LOCAL time
  // (no timezone suffix) -- built from the Date object's own local
  // getters, not a slice of its ISO string (always UTC, would silently
  // shift the displayed time). Same helper Service Calls'/What's On's own
  // client.js already carry, duplicated here since these are separate
  // page packages.
  function toDatetimeLocalValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  // Reverse of the above -- relies on the browser parsing a bare (no
  // timezone suffix) datetime-local string as LOCAL time. Only actually
  // correct when the browser's own local timezone is AEST, same
  // assumption every other AEST-anchored piece of this dashboard already
  // makes (this is an Australian company's internal tool).
  function fromDatetimeLocalValue(value) {
    if (!value) return null;
    return new Date(value).toISOString();
  }

  function formatTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  // Overdue rows' own date badge -- same "day+month" shape as What's On's
  // own formatShortDate(), duplicated here since these are separate page
  // packages. Built from a bare "T00:00:00" local-time parse, not the
  // dayKey string sliced directly -- avoids a UTC/local off-by-one on the
  // displayed day, same reasoning as that copy.
  function formatShortDate(dateKey) {
    if (!dateKey) return '';
    const d = new Date(`${dateKey}T00:00:00`);
    return `${d.getDate()} ${MONTH_SHORT[d.getMonth()]}`;
  }

  // Tomorrow-on-a-Friday's own weekday label (Sat/Sun/Mon), by request --
  // same bare "T00:00:00" local-time parse as formatShortDate() above,
  // for the same UTC/local off-by-one reason.
  function formatWeekdayShort(dateKey) {
    if (!dateKey) return '';
    const d = new Date(`${dateKey}T00:00:00`);
    return WEEKDAY_SHORT[d.getDay()];
  }

  async function fetchJson(url, method, body) {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    if (res.status !== 204) data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}
