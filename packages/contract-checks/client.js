export const id = "contract-checks";
export const label = "Contract Checks";

// Module-scope, not inside mount() -- the shell fully tears down and re-mounts
// a page's DOM on every navigation away and back, but the dynamically-imported
// module itself is cached by the browser and stays alive for the session, so a
// module-level variable survives across re-mounts and lets the last result
// restore instantly instead of coming back blank. Same convention Ingram
// Orders/Subscriptions already use.
let lastData = null;

// Whichever mount() is CURRENTLY on screen registers its own render()
// function here, overwriting whatever the previous mount left behind.
// Fixes a real bug (see check-client/client.js's own activeRenderers for
// the fuller writeup): load() below is a closure over ITS OWN mount()'s
// local DOM elements, so if you navigate away before a load finishes and
// come back before it actually resolves, the in-flight fetch's own render
// call was writing into the OLD, torn-down mount's detached elements --
// invisible, so nothing ever seemed to happen. Routing load()'s render
// call through this instead of calling its own closed-over render()
// directly means whichever mount is actually visible always receives the
// update, even when the fetch that produced it was kicked off by a mount
// that no longer exists.
let activeRender = null;

let lastSince = null;
let lastFilter = '';
let lastStatusFilter = '';
let lastProductFilter = '';
let lastIncludeRenewals = false;
let lastIncludeAllRenewals = false;
let lastIncludeCancelled = true; // on by default, per request
let lastShowAllDone = false; // off by default, per request -- ALL DONE items start hidden
let lastHideRenewalOrProcessingOnly = true; // on by default, per request
let lastAllDates = false; // off by default -- the "All" checkbox that removes the Since restriction entirely

// Same pattern TC Elite Rollout's client.js uses for its own Amber-only
// gate (COLUMN_ADMIN_EMAIL there) -- populated via /api/me in mount()
// below, checked on click rather than used to hide the button, so a slow
// /api/me response never silently hides a control that would otherwise
// work; server.js's own PATCH /templates/:key checks this again, since a
// client-side-only check is trivially bypassed by anyone hitting the API
// directly.
let currentUserIsAdmin = false;

// The six checkbox-style fields every item row carries -- see this
// package's db.js/README for the schema. Duplicated here (not imported --
// this is a browser module, db.js is server-side) same way other pages
// duplicate small shared enums between client and server.
const TOGGLE_COLUMNS = [
  { field: 'checked_contract', atKey: 'checkedContractAt', label: 'Contract' },
  { field: 'm365_ok', atKey: 'm365OkAt', label: 'M365 OK' },
  { field: 'tc_elite', atKey: 'tcEliteAt', label: 'TC ELITE' },
  { field: 'tc_ess', atKey: 'tcEssAt', label: 'TC ESS' },
  { field: 'others', atKey: 'othersAt', label: 'OTHERS' },
  { field: 'all_done', atKey: 'allDoneAt', label: 'DONE' },
];
const TOGGLE_FIELD_SET = new Set(TOGGLE_COLUMNS.map((c) => c.field));

const FIELD_LABELS = {
  checked_contract: 'Checked Contract',
  m365_ok: 'M365 OK',
  tc_elite: 'TC ELITE',
  tc_ess: 'TC ESS',
  others: 'OTHERS',
  all_done: 'ALL DONE',
  info_question: 'Info Question',
  info_answer: 'Info Answer',
  ticket_note: 'Ticket Note',
};

// The confirmReopenTicket() choices' own labels -- server-side status ids
// mirrored here (server.js's TICKET_STATUS_BILLING_CONTRACT/FIX_BILLING/
// NEEDS_INTERNAL_UPDATE), used to name the status in a failure alert.
const TICKET_STATUS_LABELS = {
  20: 'Billing - Contract',
  50: 'FIX Billing',
  15: 'Needs Internal Update',
};

// Shown only when this page is reached directly via localhost (a dev/test
// session), never in production -- matches server.js's own
// isLocalDevRequest(req) exactly (both read the request's real host, one
// server-side via req.hostname, one here client-side via
// window.location.hostname), same pattern Workshop Board's own client.js
// already established for this exact wording. server.js silently skips
// every real Autotask write (ticket notes, status changes) from a session
// reached this way, so this banner is what tells whoever's actually
// looking at the page that's happening, rather than a change silently not
// reaching the ticket with no visible explanation at all.
export function mount(container) {
  // The REAL scrolling box is always .page-content -- app.js's own
  // overflow-y: auto region -- but `container` itself is only ever THAT
  // element when this page is standalone. Wrapped inside a tabbed page
  // (createTabbedPageMount(), tab-page-client.js), `container` is instead
  // an inner div (#tab-page-content) nested inside the real .page-content,
  // which itself never scrolls -- confirmed live (a real bug report:
  // container.scrollTop read 0 both before AND after a checkbox toggle's
  // own reload, every time, because that inner div genuinely never
  // scrolls; the actual page position was being lost on the ancestor this
  // code had no reference to at all). closest('.page-content') resolves
  // correctly either way: standalone, `container` already IS .page-content
  // so this just returns itself; tabbed, it walks up to the real one.
  const scrollContainer = container.closest('.page-content') || container;

  fetch('/api/me')
    .then((res) => res.json())
    .then((data) => {
      currentUserIsAdmin = !!data.isAdmin;
    })
    .catch(() => {
      // Non-essential for anything except the Edit Template gate below --
      // fails open to "not admin" (the button just tells the user to see
      // Amber) rather than blocking the page.
    });

  container.innerHTML = `
    <div class="contract-checks-page">
    <header class="page-header">
      <div class="cc-subs-expiring-buttons">
        <div class="cc-subs-expiring-group">
          <button type="button" class="button-link button-link--small cc-subs-expiring-btn cc-subs-expiring-btn--pending" data-category="terminating-annual">Terminating Annual (?)</button>
          <button type="button" class="cc-recently-completed-link" data-order-type="termination">Recently Terminated</button>
        </div>
        <div class="cc-subs-expiring-group">
          <button type="button" class="button-link button-link--small cc-subs-expiring-btn cc-subs-expiring-btn--pending" data-category="terminating-monthly">Terminating Monthly (?)</button>
          <button type="button" class="cc-recently-completed-link" data-order-type="termination">Recently Terminated</button>
        </div>
        <div class="cc-subs-expiring-group">
          <button type="button" class="button-link button-link--small cc-subs-expiring-btn cc-subs-expiring-btn--pending" data-category="renewing-annual">Renewing Annual (?)</button>
          <button type="button" class="cc-recently-completed-link" data-order-type="renewal">Recently Renewed</button>
        </div>
      </div>
      <form id="filter-form" class="date-form date-form--stacked">
        <div class="date-form-row">
          <label for="all-dates-input" class="inline-checkbox-label">
            <input type="checkbox" id="all-dates-input" /> All
          </label>
          <label for="since-input">Since</label>
          <input type="date" id="since-input" name="since" required />
          <label for="client-input">Client</label>
          <input type="text" id="client-input" name="client" placeholder="optional, e.g. Acme* (wildcards with *)" />
          <label for="order-number-input">Order #</label>
          <input type="text" id="order-number-input" name="orderNumber" placeholder="search by order number -- ignores every other filter below" />
        </div>
        <div class="date-form-row">
          <label for="status-input">Status</label>
          <input type="text" id="status-input" name="status" placeholder="optional, e.g. complet* (wildcards with *)" />
          <label for="product-input">Product</label>
          <input type="text" id="product-input" name="product" placeholder="optional, e.g. *Business Basic* (wildcards with *)" />
          <button type="submit" id="refresh-button" class="button-link button-link--small refresh-button--emphasis">Refresh</button>
          <button type="button" id="sync-button" class="button-link button-link--small">Check IM for More</button>
          <button type="button" id="change-report-button" class="button-link button-link--small">Change Report</button>
          <button type="button" id="mark-renewals-button" class="button-link button-link--small cc-mark-renewals-btn">Mark Renewals as Done</button>
        </div>
        <div class="date-form-row">
          <label for="include-renewals-input" class="inline-checkbox-label">
            <input type="checkbox" id="include-renewals-input" /> Show Renewals
          </label>
          <label for="include-cancelled-input" class="inline-checkbox-label">
            <input type="checkbox" id="include-cancelled-input" /> Show Cancelled
          </label>
          <label for="include-all-renewals-input" class="inline-checkbox-label">
            <input type="checkbox" id="include-all-renewals-input" /> Show ALL Renewals
          </label>
          <label for="show-all-done-input" class="inline-checkbox-label">
            <input type="checkbox" id="show-all-done-input" /> Show All Done
          </label>
          <label for="hide-renewal-or-processing-only-input" class="inline-checkbox-label">
            <input type="checkbox" id="hide-renewal-or-processing-only-input" /> Hide Clients w/only Renewal & Pending
          </label>
          <span id="im-last-sync" class="inline-subtext"></span>
        </div>
      </form>
    </header>
    ${window.location.hostname === 'localhost' ? '<p class="wsp-localhost-warning">TICKETS NOT UPDATED FROM localhost DEV ENVIRONMENTS</p>' : ''}
    <p id="status" class="status">Pick a date, optionally filter by client/status/product (wildcards with *), then click Refresh. A row still "processing" always shows regardless of the Since date -- that's exactly the kind of outstanding item this page exists to surface. "Check IM for More" pulls anything new (or changed) from Ingram Micro into this page's own database -- every other control here reads from that database, not Ingram live. A terminated subscription is flagged once, the first time it's seen, and shows up in this same list -- Type "Termination", Status "Terminated".</p>
    <div id="summary" class="summary" hidden></div>
    <div id="results" class="results"></div>
    </div>
  `;

  const form = container.querySelector('#filter-form');
  const allDatesInput = container.querySelector('#all-dates-input');
  const sinceInput = container.querySelector('#since-input');
  const clientInput = container.querySelector('#client-input');
  const orderNumberInput = container.querySelector('#order-number-input');
  const statusInput = container.querySelector('#status-input');
  const productInput = container.querySelector('#product-input');
  const includeRenewalsInput = container.querySelector('#include-renewals-input');
  const includeCancelledInput = container.querySelector('#include-cancelled-input');
  const includeAllRenewalsInput = container.querySelector('#include-all-renewals-input');
  const showAllDoneInput = container.querySelector('#show-all-done-input');
  const hideRenewalOrProcessingOnlyInput = container.querySelector('#hide-renewal-or-processing-only-input');
  const imLastSyncEl = container.querySelector('#im-last-sync');
  const refreshButton = container.querySelector('#refresh-button');
  const syncButton = container.querySelector('#sync-button');
  const changeReportButton = container.querySelector('#change-report-button');
  const markRenewalsButton = container.querySelector('#mark-renewals-button');
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');
  // In the page title's own old spot, by request -- see loadSubsExpiringCounts()/
  // openSubsExpiringModal() further down for what these actually show.
  const subsExpiringButtonEls = new Map([...container.querySelectorAll('.cc-subs-expiring-btn')].map((el) => [el.dataset.category, el]));
  // Declared here (not down next to the functions that use them) and
  // BEFORE loadSubsExpiringCounts() is called below -- confirmed the hard
  // way this ordering matters: loadSubsExpiringCounts() used to be called
  // right after this map was built, but these were `const`s declared much
  // later in this same mount() function body. A `const` is hoisted but
  // stays in the temporal dead zone until its own declaration line
  // actually runs, so that early, un-awaited call hit a silent
  // ReferenceError the instant it tried to build the fetch URL -- caught
  // by its own try/catch, but then renderSubsExpiringButtons() (outside
  // that catch) threw the SAME kind of error reading SUBS_EXPIRING_CATEGORIES,
  // which nothing was there to catch at all, so the buttons never updated
  // from their "(0)" HTML placeholders and never got a title either --
  // exactly the symptom reported ("all zero, nothing on hover").
  const SUBS_EXPIRING_WINDOW = '7';
  const SUBS_EXPIRING_CATEGORIES = [
    { key: 'terminating-annual', label: 'Terminating Annual', match: (r) => !r.autoRenews && termType(r.term) === 'Annual' },
    { key: 'terminating-monthly', label: 'Terminating Monthly', match: (r) => !r.autoRenews && termType(r.term) === 'Monthly' },
    // Green above 0, by request -- unlike the two Terminating categories
    // above (red, bad news), a renewal is good news.
    { key: 'renewing-annual', label: 'Renewing Annual', match: (r) => r.autoRenews && termType(r.term) === 'Annual', alertGreen: true },
  ];
  let subsExpiringRows = [];
  let subsExpiringLoadError = null;

  // Bulk-close row selection, by request -- mount-scope (not module-scope
  // like lastData etc.), so it resets on a fresh page visit but survives
  // render() rebuilding the DOM within this same visit (an unrelated
  // toggle elsewhere on the page shouldn't silently lose an in-progress
  // selection). itemIds are restored onto fresh checkboxes by
  // updateRowSelectionUI() after every render().
  let bulkSelection = { customerId: null, itemIds: new Set() };
  // Which of the currently-selected rows have had ALL DONE ticked LOCALLY
  // (not yet saved) -- a subset of bulkSelection.itemIds. Cleared whenever
  // bulkSelection itself clears (a successful bulk close, or the selection
  // being emptied out).
  let bulkAllDoneTicked = new Set();

  // AEST (UTC+10, no DST in Queensland) "today", not the browser's own local
  // timezone -- same convention as every other date-scoped page. Defaults
  // to the 1st of the current month -- EXCEPT when today is still early in
  // the month (before the 7th), where "this month" barely exists yet and
  // the 1st of LAST month is the more useful starting point instead, by
  // request.
  function defaultSinceISO() {
    const aestNow = new Date(Date.now() + 10 * 60 * 60 * 1000);
    const year = aestNow.getUTCFullYear();
    const month = aestNow.getUTCMonth(); // 0-indexed -- Date.UTC below rolls the year back correctly for month -1
    const day = aestNow.getUTCDate();
    const targetMonth = day < 7 ? month - 1 : month;
    return new Date(Date.UTC(year, targetMonth, 1)).toISOString().slice(0, 10);
  }
  sinceInput.value = lastSince || defaultSinceISO();
  clientInput.value = lastFilter;
  statusInput.value = lastStatusFilter;
  productInput.value = lastProductFilter;
  includeRenewalsInput.checked = lastIncludeRenewals;
  includeCancelledInput.checked = lastIncludeCancelled;
  includeAllRenewalsInput.checked = lastIncludeAllRenewals;
  showAllDoneInput.checked = lastShowAllDone;
  hideRenewalOrProcessingOnlyInput.checked = lastHideRenewalOrProcessingOnly;
  allDatesInput.checked = lastAllDates;
  sinceInput.disabled = lastAllDates;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    load();
  });

  // "All" removes the Since restriction entirely (server.js treats
  // since as optional when all=true), by request -- disabling the Since
  // input greys it out and also exempts it from its own `required`
  // constraint, so submitting the form with All checked doesn't get
  // blocked by an empty/stale Since value.
  allDatesInput.addEventListener('change', () => {
    sinceInput.disabled = allDatesInput.checked;
  });

  syncButton.addEventListener('click', async () => {
    syncButton.disabled = true;
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status loading';
    statusEl.textContent = 'Checking Ingram Micro for new or changed orders, and for new terminations -- this can take a little while...';
    try {
      const result = await fetchJson('/api/contract-checks/sync', 'POST');
      statusEl.textContent = result.message || 'Sync complete.';
      await load();
      fetchImLastSync();
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      syncButton.disabled = false;
      refreshButton.disabled = false;
    }
  });

  changeReportButton.addEventListener('click', () => openChangeReportModal());
  markRenewalsButton.addEventListener('click', () => openMarkRenewalsModal());
  subsExpiringButtonEls.forEach((el, key) => el.addEventListener('click', () => openSubsExpiringModal(key)));
  loadSubsExpiringCounts();
  container.querySelectorAll('.cc-recently-completed-link').forEach((el) => {
    el.addEventListener('click', () => openRecentlyCompletedModal(el.dataset.orderType, el.textContent));
  });

  async function load() {
    const allDates = allDatesInput.checked;
    const since = sinceInput.value;
    const orderNumber = orderNumberInput.value.trim();
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = orderNumber
      ? `Searching for order # "${orderNumber}"...`
      : allDates
        ? 'Loading all contract checks...'
        : `Loading contract checks since ${since}...`;
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';

    try {
      // Order # search ignores every other filter/choice/checkbox below,
      // by request -- not just client-side convenience, server.js's own
      // route genuinely skips its whole other filter pipeline when this
      // param is present, so this is the ONLY param sent in that case.
      const params = orderNumber
        ? new URLSearchParams({ orderNumber })
        : new URLSearchParams();
      if (!orderNumber) {
        if (allDates) {
          params.set('all', 'true');
        } else {
          params.set('since', since);
        }
        if (clientInput.value) params.set('client', clientInput.value);
        if (statusInput.value) params.set('status', statusInput.value);
        if (productInput.value) params.set('product', productInput.value);
        if (includeRenewalsInput.checked) params.set('includeRenewals', 'true');
        if (includeAllRenewalsInput.checked) params.set('includeAllRenewals', 'true');
        if (includeCancelledInput.checked) params.set('includeCancelled', 'true');
        if (showAllDoneInput.checked) params.set('showAllDone', 'true');
        if (hideRenewalOrProcessingOnlyInput.checked) params.set('hideRenewalOrProcessingOnly', 'true');
      }

      const data = await fetchJson(`/api/contract-checks?${params.toString()}`, 'GET');
      lastData = data;
      lastAllDates = allDates;
      lastSince = since;
      lastFilter = clientInput.value;
      lastStatusFilter = statusInput.value;
      lastProductFilter = productInput.value;
      lastIncludeRenewals = includeRenewalsInput.checked;
      lastIncludeAllRenewals = includeAllRenewalsInput.checked;
      lastIncludeCancelled = includeCancelledInput.checked;
      lastShowAllDone = showAllDoneInput.checked;
      lastHideRenewalOrProcessingOnly = hideRenewalOrProcessingOnlyInput.checked;
      activeRender(data);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  // Client Name's own "Open in Autotask / Open in IT Glue" choice, by
  // request -- same window.showNavContextMenu()-based pattern Client
  // Summary/Client Activity already use for their own single-client
  // header (see client-summary/client.js's own companyLink()/
  // wireNameMenu() for the fuller writeup), just for every client
  // group's own header here instead of one page-wide header. Only ever
  // becomes a real choice when BOTH urls resolved (server.js's own
  // attachClientLinks() -- neither is guaranteed here, since unlike
  // those two pages there's no already-known Autotask company to start
  // from, just Ingram's own clientName); a single resolved url renders
  // as a plain direct link instead, and plain text when neither
  // resolved -- same "only a choice when there's a real second option"
  // rule those two pages already follow.
  function clientNameLinkHtml(client) {
    const label = escapeHtml(client.clientName || '(unknown)');
    if (!client.companyUrl && !client.itGlueOrgUrl) return label;
    if (client.companyUrl && client.itGlueOrgUrl) {
      return `<a class="cc-client-name-link" href="${escapeHtml(client.companyUrl)}" data-name-menu="1">${label}</a>`;
    }
    const url = client.companyUrl || client.itGlueOrgUrl;
    return `<a class="cc-client-name-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>`;
  }

  // Wires the Client Name's own menu, when clientNameLinkHtml() above
  // actually rendered the data-name-menu variant -- a no-op otherwise
  // (plain link, or plain text, needs no extra click handling beyond
  // the anchor's own default/none).
  function wireClientNameMenu(header, client) {
    const nameLink = header.querySelector('a[data-name-menu]');
    if (!nameLink) return;
    nameLink.addEventListener('click', (e) => {
      e.preventDefault();
      window.showNavContextMenu(e.clientX, e.clientY, [
        { label: 'Open in Autotask', onClick: () => window.open(client.companyUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
        { label: 'Open in IT Glue', onClick: () => window.open(client.itGlueOrgUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
      ]);
    });
  }

  function render(data) {
    statusEl.hidden = true;

    const filterClauses = [];
    if (data.orderNumberTerm) filterClauses.push(`order # "${escapeHtml(data.orderNumberTerm)}"`);
    if (data.filterTerm) filterClauses.push(`client "${escapeHtml(data.filterTerm)}"`);
    if (data.statusTerm) filterClauses.push(`status "${escapeHtml(data.statusTerm)}"`);
    if (data.productTerm) filterClauses.push(`product "${escapeHtml(data.productTerm)}"`);
    const filterSuffix = filterClauses.length ? ` matching ${filterClauses.join(', ')}` : '';

    const statusBreakdown = Object.entries(data.statusCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${count} ${capitalize(status)}`)
      .join(', ');

    // Same three-way renewals note as Ingram Orders, plus ALL DONE.
    const noteParts = [];
    if (!data.includeAllRenewals) {
      noteParts.push(data.includeRenewals ? 'renewals limited to clients with other orders' : 'renewals excluded');
    }
    if (!data.includeCancelled) noteParts.push('cancelled excluded');
    if (!data.showAllDone) noteParts.push('ALL DONE excluded');
    if (data.hideRenewalOrProcessingOnly) noteParts.push('clients with only Renewal/Processing orders hidden');
    const exclusionSuffix = noteParts.length ? ` (${noteParts.join(', ')})` : '';

    const sincePhrase = data.allDates ? '' : ` since ${data.sinceDate}`;

    summaryEl.hidden = false;
    summaryEl.innerHTML = `<strong>${data.totalCount}</strong> order${data.totalCount === 1 ? '' : 's'} (${statusBreakdown}) across ${data.byClient.length} client${data.byClient.length === 1 ? '' : 's'}${sincePhrase}${filterSuffix}${exclusionSuffix}<span class="inline-subtext"> -- as of ${formatDateTime(data.asOf)}</span>`;

    resultsEl.innerHTML = '';
    if (data.byClient.length === 0) {
      resultsEl.innerHTML = `<p class="status">No orders${filterSuffix}${sincePhrase}${exclusionSuffix}.</p>`;
      return;
    }

    for (const client of data.byClient) {
      const groupEl = document.createElement('div');
      groupEl.className = 'resource-group';

      const header = document.createElement('div');
      header.className = 'resource-group-header';
      header.innerHTML = `<span>${clientNameLinkHtml(client)}</span>`;
      wireClientNameMenu(header, client);
      groupEl.appendChild(header);

      const table = document.createElement('table');
      table.className = 'contract-checks-table';
      table.innerHTML = `
        <thead>
          <tr>
            <th><input type="checkbox" class="cc-select-all-checkbox" title="Select/deselect all rows for this client (bulk)" /></th>
            <th>Order #</th><th>Type</th><th>Status</th><th>Created</th><th>Provisioned</th>
            <th>PO #</th><th>Product</th><th>Licenses</th>
            ${TOGGLE_COLUMNS.filter((c) => c.field !== 'all_done')
              .map(
                (c) =>
                  `<th class="cc-toggle-col"><input type="checkbox" class="cc-toggle-select-all" data-field="${c.field}" hidden title="Tick this for every selected (bulk-close-checked) row in ${escapeHtml(c.label)}" /> ${escapeHtml(c.label)}</th>`
              )
              .join('')}
            <th>Info</th><th>DONE</th>
          </tr>
        </thead>
        <tbody>${orderRowsHtml(client.orders)}</tbody>
      `;
      groupEl.appendChild(table);
      resultsEl.appendChild(groupEl);
      wireRowActions(groupEl);
    }

    // Prune any selected id that's dropped out of view (a filter change,
    // or it just got closed) -- otherwise a stale id could linger in
    // bulkSelection with no checkbox left to represent it.
    const visibleIds = new Set(data.byClient.flatMap((g) => g.orders.map((o) => o.id)));
    for (const id of bulkSelection.itemIds) {
      if (!visibleIds.has(id)) {
        bulkSelection.itemIds.delete(id);
        bulkAllDoneTicked.delete(id);
      }
    }
    if (bulkSelection.itemIds.size === 0) {
      bulkSelection.customerId = null;
      bulkAllDoneTicked = new Set();
    }
    updateRowSelectionUI();
  }

  function orderRowsHtml(orders) {
    return orders
      .map(
        (o) => `
      <tr>
        <td><input type="checkbox" class="cc-row-select" data-id="${o.id}" data-customer-id="${escapeHtml(o.customerId ?? '')}" title="Select for bulk close (same client only)" /></td>
        <td class="ticket-number"><button type="button" class="wsp-icon-btn cc-history-btn" data-id="${o.id}" title="${historyIconTitle(o)}">\u{1F553}</button> ${orderNumberCellHtml(o)}</td>
        <td>${escapeHtml(capitalize(o.orderType))}</td>
        <td${o.status !== 'completed' ? ' class="cell-flag-blue"' : ''}>${escapeHtml(capitalize(o.status))}</td>
        <td class="ticket-number">${formatDateTime(o.creationDate)}</td>
        <td class="ticket-number">${provisionedCellHtml(o)}</td>
        <td class="ticket-number">${poNumberCellHtml(o)}</td>
        <td class="cc-product-cell">${escapeHtml((o.products || []).map((p) => p.name).join(', '))}</td>
        <td class="ticket-number">${licensesCellHtml(o)}</td>
        ${TOGGLE_COLUMNS.filter((c) => c.field !== 'all_done')
          .map((c) => `<td class="cc-toggle-col">${toggleCellHtml(o, c)}</td>`)
          .join('')}
        <td>${infoIconsHtml(o)}</td>
        <td>${toggleCellHtml(o, TOGGLE_COLUMNS.find((c) => c.field === 'all_done'))}</td>
      </tr>`
      )
      .join('');
  }

  // Order # text itself. Hover still previews a ticket-ready text summary
  // (same "Ingram Order ... / Client: ... / Subscription: ..." shape Ingram
  // Orders' own Copy feature builds) as the native `title` tooltip,
  // unchanged. Click now instead searches Autotask for tickets mentioning
  // this order number, by request -- replacing the old "copy to clipboard"
  // click action entirely (see openOrderSearchModal()/searchOrderNumber()
  // further down). A 'termination' row has no real backing Ingram order
  // (sourceOrderId is a SUBSCRIPTION id there instead -- see server.js's
  // shapeItem() comment), so it stays plain text, same as a row with no
  // sourceOrderId at all.
  function orderNumberCellHtml(o) {
    if (o.orderType === 'termination' || !o.sourceOrderId) return escapeHtml(o.orderNumber);
    return `<span class="order-copy-btn" data-id="${o.id}" title="Click to search for tickets mentioning this order number">${escapeHtml(o.orderNumber)}</span>`;
  }

  // Ingram order/subscription detail isn't stored in this page's own
  // database (only poNumber/products/currentTotal are -- see db.js's items
  // table) -- fetched lazily, on first hover or click, from Ingram Orders'
  // own already-built /detail route (same cached, retry-on-429 logic that
  // page's "Load All Products & Licenses" uses), rather than duplicating
  // that fetch here. `o.ticket` stays `undefined` until a fetch is tried,
  // then is the real ticket object or `null` (tried, nothing came back) --
  // same convention server.js's own getSubOnce() uses, so a second call
  // never re-fetches. Cached directly on the order object, which is the
  // same object instance findOrder() returns, so this persists for the rest
  // of the page's life once resolved.
  async function ensureOrderTicket(o) {
    if (o.ticket !== undefined) return o.ticket;
    if (!o._ticketPromise) {
      o._ticketPromise = (async () => {
        try {
          const res = await fetch(`/api/ingram-orders/detail?ids=${encodeURIComponent(o.sourceOrderId)}`);
          const data = await res.json();
          o.ticket = (res.ok && data.details && data.details[o.sourceOrderId] && data.details[o.sourceOrderId].ticket) || null;
        } catch {
          o.ticket = null;
        }
        return o.ticket;
      })();
    }
    return o._ticketPromise;
  }

  // Same field shape Ingram Orders' own buildTicketText() produces, adapted
  // to this page's order objects (orderType instead of type, clientName
  // already sitting on the order itself rather than a separate param).
  // Every line is conditional on the underlying field having a value, by
  // the same "never show a blank field" rule that page's version follows.
  function buildOrderTicketText(o, ticket) {
    const t = ticket || {};
    const sub = t.subscription;
    const lines = [];
    lines.push(`Ingram Order ${o.orderNumber} (${capitalize(o.orderType)}) -- ${capitalize(o.status)}`);
    lines.push(`Client: ${o.clientName}`);
    lines.push(`Created: ${formatDateTime(o.creationDate)}`);
    if (o.provisioningDate) lines.push(`Provisioned: ${formatDateTime(o.provisioningDate)}`);
    if (t.poNumber) lines.push(`PO #: ${t.poNumber}`);
    if (t.lineDescription) {
      lines.push('');
      lines.push(t.lineDescription);
    }
    if (t.unitPrice != null) {
      lines.push(`Unit price: ${moneyText(t.unitPrice, t.currency)} | Extended: ${moneyText(t.extendedPrice, t.currency)} | Tax: ${moneyText(t.taxAmount, t.currency)}`);
    }
    if (sub) {
      lines.push('');
      lines.push(`Subscription: ${sub.name} (ID ${sub.id})`);
      lines.push(`Status: ${capitalize(sub.status)} | Auto-renew: ${sub.renewalStatus ? 'Yes' : 'No'}`);
      lines.push(`Created: ${formatDate(sub.creationDate)}`);
      lines.push(sub.renewalStatus ? `Renews: ${formatDate(sub.renewalDate)}` : `Expires: ${formatDate(sub.expirationDate)}`);
      if (sub.seats != null) lines.push(`Seats: ${sub.seats}`);
      if (sub.totalPrice != null) {
        lines.push(
          `Current period total: ${moneyText(sub.totalPrice, t.currency)} | Full term: ${moneyText(sub.totalSubscriptionPrice, t.currency)} (cost ${moneyText(sub.totalSubscriptionCost, t.currency)})`
        );
      }
      if (sub.microsoftDomain) lines.push(`Microsoft tenant domain: ${sub.microsoftDomain}`);
      if (sub.microsoftCustomerId) lines.push(`Microsoft customer ID: ${sub.microsoftCustomerId}`);
      if (sub.microsoftSubscriptionId) lines.push(`Microsoft subscription ID: ${sub.microsoftSubscriptionId}`);
      if (sub.cspOrderId) lines.push(`CSP order ID: ${sub.cspOrderId}`);
    }
    return lines.join('\n');
  }

  function moneyText(amount, currency) {
    if (amount === null || amount === undefined) return '';
    return currency ? `$${amount} ${currency}` : `$${amount}`;
  }

  // First hover warms the tooltip (so it previews real content rather than
  // the placeholder) without blocking anything; a click awaits the same
  // (de-duped, see ensureOrderTicket()) fetch before copying, so it works
  // correctly even on the very first interaction with no prior hover.
  async function warmOrderTicketTooltip(el, o) {
    const ticket = await ensureOrderTicket(o);
    el.title = ticket ? buildOrderTicketText(o, ticket) : "No ticket details available for this order.";
  }

  // Click action for the Order # cell, by request -- replaces the old
  // "copy this order's ticket details to clipboard" behaviour entirely.
  // Searches Autotask ticket notes for any real ticket mentioning this
  // order's own Ingram order number (server.js's own searchOrderNumber():
  // TicketNotes.description, dated since the 1st of last calendar month --
  // deliberately NOT the ticket's own title, by request: "the order number
  // will never appear in the title or the description. It will be in a
  // tech note") and shows the results in the same shared .history-modal-*
  // overlay/panel every other popup on this page already uses (e.g.
  // openHistoryModal() further down) -- no new modal mechanism invented.
  async function openOrderSearchModal(o) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>Tickets mentioning "${escapeHtml(o.orderNumber)}"</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body"><p class="status">Searching tickets since last month...</p></div>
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
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    try {
      const data = await fetchJson(`/api/contract-checks/search-order-number?orderNumber=${encodeURIComponent(o.orderNumber)}`, 'GET');
      const body = overlay.querySelector('.history-modal-body');
      if (!data.tickets || data.tickets.length === 0) {
        body.innerHTML = '<p class="status">No matching tickets found since last month.</p>';
        return;
      }
      body.innerHTML = `<ul class="history-modal-list">${data.tickets.map(orderSearchResultHtml).join('')}</ul>`;
    } catch (err) {
      overlay.querySelector('.history-modal-body').innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  // Same real popup-window convention every other Autotask link on this
  // dashboard already uses. Same Rewst Rooster icon (rewstIconHtml(),
  // further down) the main table shows, by request -- these results were
  // showing none at all before (server.js's searchOrderNumber() now
  // resolves hasRewstStageDone for them too).
  function orderSearchResultHtml(t) {
    return `<li class="history-modal-entry"><a href="${escapeHtml(t.url)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(t.ticketNumber)}</a> -- ${escapeHtml(t.title)} ${rewstIconHtml(t)}</li>`;
  }

  // Single Provisioned column, by request -- shows the real provisioningDate
  // whenever Ingram has actually set it (unchanged real data), otherwise,
  // for a still-"processing" order, shows the Pending Date computed at sync
  // time instead, in red -- same merged-column convention (and red styling)
  // Ingram Orders' own provisionedCellHtml() uses. pending_date is still
  // stored as its OWN field in the database (per request -- never written
  // into provisioning_date), this is purely a display-time merge.
  function provisionedCellHtml(o) {
    if (o.status === 'cancelled') return `<span class="text-highlight-blue">Order Cancelled</span>`;
    if (o.provisioningDate) return formatDateTime(o.provisioningDate);
    if (o.status === 'processing' && o.pendingDate) {
      return `<span class="cell-flag-red">${formatDate(o.pendingDate)}</span>`;
    }
    return '';
  }

  // historyCount arrives already-attached to each row (db.js's
  // getHistoryCounts(), one batched COUNT query for the whole page), so the
  // icon's own tooltip needs no extra fetch to show a real number.
  function historyIconTitle(o) {
    const count = o.historyCount || 0;
    return `View history (${count} record${count === 1 ? '' : 's'})`;
  }

  function poNumberCellHtml(o) {
    // The edit icon is ALWAYS shown, by request -- even with no PO # yet,
    // there needs to be a way to add one, not just correct an existing one.
    // An inline SVG (fill="currentColor"), not the ✏️ emoji it replaced --
    // by request, a muted beige/yellow instead of the emoji's own fixed
    // bright colors, which CSS can't recolor at all (a colored emoji glyph
    // ignores `color`, unlike a currentColor SVG). Styled in styles.css.
    const editIcon = `<button type="button" class="wsp-icon-btn cc-po-edit-btn" data-id="${o.id}" title="Edit ticket number"><svg class="cc-po-edit-icon" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>`;
    if (!o.poNumber) return editIcon;
    // PO # can now hold more than one ticket number, by request --
    // separated by any mix of "&"/"-"/whitespace, same split sync.js's
    // own parsePoTicketNumbers() uses server-side. A CAPTURING split (not
    // a plain one) keeps the separator runs themselves in the output, so
    // the text still reads exactly as typed; only the real ticket-number
    // pieces (anything that ISN'T entirely "&"/"-"/whitespace/empty --
    // real bug, confirmed: "&".trim() is still the truthy string "&",
    // .trim() only strips whitespace, so a plain truthiness check here
    // wrongly treated the separator itself as a piece, consuming a slot
    // meant for the NEXT real ticket number and shifting every link after
    // it one position out of alignment, exactly why a second ticket number
    // always showed "not found" regardless of whether it actually
    // resolved) line up by position with o.ticketLinks (one entry per
    // typed number, in that same order, carrying its own resolved
    // url/status/title/clientName -- null/missing for one that didn't
    // resolve).
    const parts = o.poNumber.split(/([&\-\s]+)/);
    const links = o.ticketLinks || [];
    let linkIndex = 0;
    const piecesHtml = parts.map((part) => (/^[&\-\s]*$/.test(part) ? escapeHtml(part) : ticketPieceHtml(part, links[linkIndex++]))).join('');
    return `${piecesHtml}${poFlagIconHtml(o)} ${editIcon}${rewstIconHtml(o)}${autotaskFoundIconHtml(o)}`;
  }

  // One typed ticket-number piece's own link (or not-found span), by
  // request -- blue link + its own hover tooltip for a resolved one,
  // yellowy-orange "not found" text for one that isn't, each independent
  // of the others in the same PO # field. `link` is this piece's own
  // entry in o.ticketLinks (undefined if there's ever a count mismatch --
  // treated the same as "not found" rather than throwing). target="_blank"
  // stays as a real fallback (middle-click/ctrl-click/"open in new tab"
  // all still work normally) -- the plain-click case is intercepted in
  // wireRowActions() below to open a real separate WINDOW instead of a
  // tab, positioned on the same monitor as this one, by request.
  // rel="noopener" either way -- the opened ticket page never gets a
  // handle back to this one.
  //
  // Hover tooltip, by request -- client/status/title straight from the
  // real Autotask ticket (server.js's attachTicketDetails(), not this
  // order's own Ingram-sourced clientName, which can legitimately name a
  // different client than the ticket's own company). Ticket # and status
  // share one line, by request; client and title each get their own. Any
  // piece that failed to fetch (or the ticket has none, e.g. no title) is
  // just left out of its line rather than showing "undefined".
  function ticketPieceHtml(text, link) {
    if (!link || !link.url) {
      return `<span class="cc-po-not-found" title="Ticket not found in Autotask">${escapeHtml(text)}</span>`;
    }
    const tooltipLines = [];
    if (link.clientName) tooltipLines.push(`Client: ${link.clientName}`);
    tooltipLines.push(`Ticket #${text}${link.status ? ` -- ${link.status}` : ''}`);
    if (link.title) tooltipLines.push(`Title: ${link.title}`);
    const tooltip = tooltipLines.join('\n');
    return `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener" class="cc-ticket-link" title="${escapeHtml(tooltip)}">${escapeHtml(text)}</a>`;
  }

  // After the PO #, before the edit pencil, by request -- two mutually
  // exclusive icons over the same underlying signal (o.poNumberManual, set
  // by db.js's updateItemFields()):
  //   - green check, when this PO #/ticket was manually entered -- a human
  //     already confirmed it, nothing further to flag.
  //   - "?" (server.js's attachTicketDetails() -- o.ticketDateMismatch),
  //     when it wasn't manually entered AND the ticket's own creation date
  //     is more than a day from the order's, worth a second look. Deliberately
  //     never both at once -- server.js doesn't even compute the mismatch
  //     when poNumberManual is set, per request ("don't check the dates...
  //     if a new ticket number has been manually provided").
  function poFlagIconHtml(o) {
    if (o.poNumberManual) {
      return `<span class="cc-po-manual-icon" title="PO # / Ticket manually entered">✓</span>`;
    }
    if (o.ticketDateMismatch) {
      return `<span class="cc-po-mismatch-icon" title="This ticket was created more than a day away from the order's own creation date -- worth double-checking this is the right ticket">?</span>`;
    }
    return '';
  }

  // Small icon after the edit pencil, by request, when this ticket has a
  // real "Rewst Automation" ticket note on it (server.js's
  // attachRewstStageDoneFlags()/ticketIdsWithRewstNote() -- a real
  // TicketNotes.creatorResourceID check against Rewst's own Autotask API
  // user, not a status-history check, by request: a ticket's STATUS can
  // move on from "Rewst - Stage Done" long after Rewst actually touched
  // it, but the note it left behind never goes away).
  function rewstIconHtml(o) {
    // Rewst's own real logo (packages/shell/public/rewst-icon.png), by
    // request -- served as a plain static asset, same convention as
    // logo.png/favicon.png already sitting in that same folder.
    return o.hasRewstStageDone
      ? `<img src="/rewst-icon.png" class="cc-rewst-icon" alt="Rewst" title="This ticket has a Rewst Automation note on it" />`
      : '';
  }

  // Small icon right next to the Rewst icon above, by request -- NOT a
  // separate line/column of its own ("The Autotask icon will go next to
  // the Rewst icon"), when the ticket number currently shown in THIS SAME
  // PO # cell was found by sync.js's own autoDiscoverTicketNumbers()
  // (searching ticket notes for this order's own Ingram order number)
  // rather than typed in manually or taken from Ingram's own raw PO #
  // (server.js's o.ticketAutoFound, db.js's ticket_auto_found). Confirms
  // something true about the one real ticket already shown here -- by
  // design it can never appear next to a different, unrelated ticket,
  // since ticketAutoFound is reset to 0 the moment a human edits the PO #
  // (db.js's updateItemFields()).
  function autotaskFoundIconHtml(o) {
    return o.ticketAutoFound
      ? `<img src="/autotask-icon.png" class="cc-po-auto-found-icon" alt="Autotask" title="This ticket number was found by Autotask (searched ticket notes for this order's own Ingram order number), not typed in manually" />`
      : '';
  }

  // Opens `url` as a genuine separate WINDOW (not just a new tab -- a
  // window.open() call with explicit size/position features is what
  // actually forces most browsers into "new window" rather than "new tab"),
  // sized/positioned relative to THIS window's own on-screen position
  // (window.screenX/screenY, window.outerWidth/outerHeight) rather than
  // fixed absolute coordinates -- on a multi-monitor setup, anchoring to the
  // current window's real position is what keeps the new window on the SAME
  // monitor, by request, instead of it possibly landing on a different one.
  function openInNewWindow(url) {
    const width = Math.round(window.outerWidth * 0.9);
    const height = Math.round(window.outerHeight * 0.9);
    const left = window.screenX + Math.round((window.outerWidth - width) / 2);
    const top = window.screenY + Math.round((window.outerHeight - height) / 2);
    window.open(url, '_blank', `noopener,width=${width},height=${height},left=${left},top=${top}`);
  }

  // Same delta/total rendering Ingram Orders' licensesCellHtml() uses --
  // see that file's own extensive comment for the full reasoning (signed
  // deltas on change orders, the pending-blue/processing-red cases, etc).
  // Reproduced here rather than shared since products/currentTotal/status
  // are always already on hand on this page (no on-demand detail fetch).
  function licensesCellHtml(o) {
    const products = o.products || [];
    if (o.orderType === 'change' && products.length === 1 && typeof products[0].quantity === 'number') {
      const qty = products[0].quantity;
      const total = o.currentTotal;
      const isPendingAdd = qty > 0 && o.status === 'processing';

      if (isPendingAdd && typeof total === 'number' && qty < total) {
        const effectiveDelta = qty - total;
        return `<span class="cell-flag-red">${effectiveDelta}</span> (${total})`;
      }

      const colorClass = qty > 0 ? (isPendingAdd ? 'cell-flag-blue' : 'cell-flag-green') : qty < 0 ? 'cell-flag-red' : '';
      const sign = qty > 0 && !isPendingAdd ? '+' : '';
      const deltaHtml = colorClass ? `<span class="${colorClass}">${sign}${qty}</span>` : `${sign}${qty}`;
      return total === null || total === undefined ? deltaHtml : `${deltaHtml} (${total})`;
    }
    return escapeHtml(products.map((p) => formatLicenseEntry(p, o.orderType)).join(', '));
  }

  function formatLicenseEntry(p, orderType) {
    if (p.quantity === null || p.quantity === undefined) return '';
    if (orderType === 'change') return `${p.quantity > 0 ? '+' : ''}${p.quantity}`;
    return `${p.quantity}`;
  }

  // ON/OFF, newest first, one line per toggle event -- the hover tooltip.
  // toggleHistory arrives already-attached to each row (db.js's
  // getToggleHistories(), one batched query for the whole page), so this
  // needs no extra fetch per checkbox.
  function toggleHistoryTitle(historyArr) {
    if (!historyArr || historyArr.length === 0) return 'No history yet';
    return historyArr.map((e) => `${e.action === 'on' ? 'ON' : 'OFF'} - ${formatDateTime(e.at)} by ${e.byName}`).join('\n');
  }

  // Locked once ALL DONE is ticked, by request -- every OTHER checkbox
  // stops being editable until ALL DONE itself is unticked first (ALL DONE
  // is exempt from its own lock, obviously, or a row could never be
  // reopened). Server-side enforces the same rule (PATCH /items/:id/toggle
  // in server.js) -- this is the UI reflecting that, not the only guard.
  function toggleCellHtml(o, col) {
    const checked = !!o[col.atKey];
    const history = o.toggleHistory && o.toggleHistory[col.field];
    const locked = col.field !== 'all_done' && !!o.allDoneAt;
    const historyTitle = toggleHistoryTitle(history);
    const title = locked ? `${historyTitle}\n\n(Untick ALL DONE to change)` : historyTitle;
    return `<input type="checkbox" class="cc-toggle" data-id="${o.id}" data-field="${col.field}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''} title="${escapeHtml(title)}" />`;
  }

  // The Info Q&A stamp -- same icon shapes/behaviour as Workshop's own
  // qaIconsHtml()/openQaModal() (packages/workshop/client.js), field names
  // swapped to infoQuestion/infoAnswer.
  function infoIconsHtml(o) {
    const hasQuestion = !!o.infoQuestion;
    const hasAnswer = !!o.infoAnswer;
    const hasNote = !!o.ticketNote;
    const dataAttrs = `data-id="${o.id}"`;

    let qaHtml;
    if (!hasQuestion && !hasAnswer) {
      qaHtml = `<span class="wsp-qa-icon wsp-qa-icon--q wsp-qa-icon--empty cc-info-icon" ${dataAttrs} title="Click to leave a question/answer">?</span>`;
    } else if (!hasQuestion && hasAnswer) {
      qaHtml = `<span class="wsp-qa-icon wsp-qa-icon--a wsp-qa-icon--set cc-info-icon" ${dataAttrs} title="${escapeHtml(o.infoAnswer)}">A</span>`;
    } else {
      const qIcon = `<span class="wsp-qa-icon wsp-qa-icon--q wsp-qa-icon--set cc-info-icon" ${dataAttrs} title="${escapeHtml(o.infoQuestion)}">?</span>`;
      qaHtml = hasAnswer ? `${qIcon}<span class="wsp-qa-icon wsp-qa-icon--a wsp-qa-icon--set cc-info-icon" ${dataAttrs} title="${escapeHtml(o.infoAnswer)}">A</span>` : qIcon;
    }

    // Ticket Note's own icon, by request -- always shown (unlike Q, which
    // only appears as the lone entry point when nothing's set yet) so
    // there's always a click target for it independent of whether Q/A
    // have anything. Hover shows the note text itself; click opens its OWN
    // separate form (openTicketNoteModal), not the Q&A one -- a different
    // click class (cc-ticket-note-icon) from the Q/A icons above, by
    // request, since these two are separate editors on purpose now.
    const tIcon = `<span class="wsp-qa-icon wsp-qa-icon--t ${hasNote ? 'wsp-qa-icon--set' : 'wsp-qa-icon--empty'} cc-ticket-note-icon" ${dataAttrs} title="${hasNote ? escapeHtml(o.ticketNote) : 'Click to leave a ticket note'}">T</span>`;

    return `${qaHtml}${tIcon}`;
  }

  function findOrder(id) {
    if (!lastData) return null;
    for (const client of lastData.byClient) {
      const found = client.orders.find((o) => String(o.id) === String(id));
      if (found) return found;
    }
    return null;
  }

  // load() fully rebuilds #results (resultsEl.innerHTML = '' then
  // re-populated) -- reloading after a toggle/Info save further down the
  // page destroys the checkbox/icon the user just interacted with, and
  // losing focus that way was jumping back to the top. scrollContainer
  // (resolved once at the top of mount(), see its own comment there) is
  // the ACTUAL scrolling element -- .page-content's own overflow-y: auto
  // in styles.css -- not window/document, which never scroll on this
  // dashboard at all (.layout is a fixed 100vh flex row). Restoring
  // window.scrollY was a no-op the first time around for exactly that
  // reason; scrollContainer.scrollTop is the real fix. Plain container
  // (rather than scrollContainer) was the original version of this fix --
  // correct only while this page is standalone; broke silently, always
  // restoring 0 onto an inner div that never itself scrolls, the moment
  // it got wrapped inside a tabbed page (confirmed live via console
  // logging -- see scrollContainer's own comment for the full story).
  async function loadPreservingScroll() {
    const y = scrollContainer.scrollTop;
    await load();
    scrollContainer.scrollTop = y;
  }

  // Several selected orders can share the same real Autotask ticket --
  // server.js's own POST /items/bulk-close groups by DISTINCT ticket id and
  // posts exactly one merged note/close per ticket, never one per order
  // (see that route's own groupsByTicket comment). The confirm dialog below
  // is about tickets, not orders, so its count must match that grouping --
  // counts unique o.ticketLinks[].autotaskId values across the given
  // orders, not the number of orders itself (real bug, confirmed: passing
  // orders.length here said "mark 12 tickets" for a selection of 12 orders
  // that actually only resolved to 6 distinct tickets).
  function distinctTicketCount(orders) {
    const ids = new Set();
    for (const o of orders) {
      for (const link of o.ticketLinks || []) {
        if (link.autotaskId != null) ids.add(link.autotaskId);
      }
    }
    return ids.size;
  }

  // A real "Close Ticket" / "Write Note (Don't Close)" / "Do Neither"
  // confirmation, by request -- native confirm() can't relabel its own
  // buttons or offer a third choice, so this is a small custom modal (same
  // overlay/panel shell) instead. Resolves one of 'close' | 'note-only' |
  // 'none' (Escape and clicking outside the panel both resolve 'none',
  // same as the old Cancel button did); never rejects. Only ever shown for
  // ticking ALL DONE ON when there's a real linked ticket to act on (see
  // the .cc-toggle change handler below) -- unticking, or an item with no
  // ticket link, skips this entirely.
  //
  // `warningLines` (by request) -- one line per order whose linked ticket's
  // CURRENT status isn't "Billing - Contract", shown in a red box above the
  // main message. Uses o.ticketStatus, the same field server.js's
  // attachTicketDetails() already fetches for the ticket-number hover
  // tooltip -- no extra request needed here. Empty/omitted renders nothing.
  function confirmCloseTicket(count = 1, warningLines = []) {
    const message =
      count > 1
        ? `This will write ticket notes and mark ${count} tickets as COMPLETE.`
        : 'This will write the ticket note and mark the ticket as COMPLETE.';
    const warningHtml =
      warningLines.length > 0
        ? `<p class="cc-confirm-warning">${warningLines.map((l) => escapeHtml(l)).join('<br>')}</p>`
        : '';
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'history-modal-overlay';
      overlay.innerHTML = `
        <div class="history-modal-panel wsp-qa-modal-panel cc-confirm-close-modal-panel">
          <div class="history-modal-panel-header">
            <span>${count > 1 ? 'Close Tickets?' : 'Close Ticket?'}</span>
          </div>
          <div class="history-modal-body">
            ${warningHtml}
            <p class="status">${escapeHtml(message)}</p>
            <div class="wsp-form-actions">
              <button type="button" class="button-link cc-confirm-close-button">${count > 1 ? 'Write Notes<br>Complete Tickets' : 'Write Note<br>Complete Ticket'}</button>
              <button type="button" class="cc-confirm-note-only-button">${count > 1 ? "Write Notes<br>Don't Complete Tickets" : "Write Note<br>Don't Complete Ticket"}</button>
              <button type="button" class="cc-confirm-cancel-button">Cancel This</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
      const finish = (value) => {
        overlay.remove();
        document.removeEventListener('keydown', onKeydown);
        resolve(value);
      };
      function onKeydown(e) {
        if (e.key === 'Escape') finish('none');
      }
      document.addEventListener('keydown', onKeydown);
      overlay.querySelector('.cc-confirm-close-button').addEventListener('click', () => finish('close'));
      overlay.querySelector('.cc-confirm-note-only-button').addEventListener('click', () => finish('note-only'));
      overlay.querySelector('.cc-confirm-cancel-button').addEventListener('click', () => finish('none'));
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) finish('none');
      });
    });
  }

  // Same overlay/panel shell as confirmCloseTicket() above, for the
  // opposite action -- unticking ALL DONE on an item with a real linked
  // ticket, by request, asks which status to REOPEN it to rather than
  // always sending it back to Billing - Contract. Resolves 'leave' (the
  // ticket stays Complete, no Autotask call at all), a status id string
  // ('20'/'50'/'15'), or 'cancel' (Escape/outside-click/Cancel button all
  // resolve here, same as confirmCloseTicket()'s 'none') -- never rejects.
  function confirmReopenTicket() {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'history-modal-overlay';
      overlay.innerHTML = `
        <div class="history-modal-panel wsp-qa-modal-panel">
          <div class="history-modal-panel-header">
            <span>Reopen Ticket?</span>
          </div>
          <div class="history-modal-body">
            <p class="status">Unticking ALL DONE reopens this order. What should the linked ticket's status become?</p>
            <select class="wsp-field cc-reopen-status-select">
              <option value="20" selected>Set to Billing - Contract</option>
              <option value="50">Set to FIX Billing</option>
              <option value="15">Needs Internal Update</option>
              <option value="leave">Leave as COMPLETE</option>
            </select>
            <div class="wsp-form-actions">
              <button type="button" class="button-link cc-reopen-confirm-button">Confirm</button>
              <button type="button" class="cc-reopen-cancel-button">Cancel</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
      const finish = (value) => {
        overlay.remove();
        document.removeEventListener('keydown', onKeydown);
        resolve(value);
      };
      function onKeydown(e) {
        if (e.key === 'Escape') finish('cancel');
      }
      document.addEventListener('keydown', onKeydown);
      const select = overlay.querySelector('.cc-reopen-status-select');
      overlay.querySelector('.cc-reopen-confirm-button').addEventListener('click', () => finish(select.value));
      overlay.querySelector('.cc-reopen-cancel-button').addEventListener('click', () => finish('cancel'));
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) finish('cancel');
      });
    });
  }

  // Re-applies bulkSelection onto whatever .cc-row-select checkboxes are
  // currently in the DOM -- called after every render() (fresh checkboxes,
  // all unchecked by default) and after any selection change. Only
  // checkboxes for the selected client stay enabled once 1+ row is picked,
  // by request ("Only allow tickets of the same client to be chosen").
  function updateRowSelectionUI() {
    resultsEl.querySelectorAll('.cc-row-select').forEach((el) => {
      const id = Number(el.dataset.id);
      el.checked = bulkSelection.itemIds.has(id);
      el.disabled = bulkSelection.itemIds.size > 0 && el.dataset.customerId !== bulkSelection.customerId;
    });
    // The per-client-group "select all" header checkbox, by request --
    // re-derived fresh here too (not tracked as its own separate state),
    // same "recompute from bulkSelection every time" approach the row
    // checkboxes above already use. checked = every row in this group is
    // selected; indeterminate = some but not all (standard tri-state
    // select-all convention); disabled = same rule as its own rows
    // (another client's selection is active).
    resultsEl.querySelectorAll('.cc-select-all-checkbox').forEach((selectAllEl) => {
      const groupEl = selectAllEl.closest('.resource-group');
      const rowEls = groupEl ? [...groupEl.querySelectorAll('.cc-row-select')] : [];
      if (rowEls.length === 0) {
        selectAllEl.checked = false;
        selectAllEl.indeterminate = false;
        selectAllEl.disabled = true;
        return;
      }
      const groupCustomerId = rowEls[0].dataset.customerId;
      const selectedCount = rowEls.filter((el) => bulkSelection.itemIds.has(Number(el.dataset.id))).length;
      selectAllEl.disabled = bulkSelection.itemIds.size > 0 && groupCustomerId !== bulkSelection.customerId;
      selectAllEl.checked = selectedCount === rowEls.length;
      selectAllEl.indeterminate = selectedCount > 0 && selectedCount < rowEls.length;
    });
    // The per-column "tick every bulk-close-selected row" header
    // checkboxes (Contract..Others only), by request -- visible ONLY in
    // the group matching the active bulk-close selection (nothing to act
    // on in any other client's group), and only while at least one row is
    // selected there at all. checked/indeterminate recomputed fresh each
    // time from just the SELECTED rows in this column (same tri-state
    // convention as .cc-select-all-checkbox above), ignoring any selected
    // row that's locked (ALL DONE already ticked on it) -- a header
    // checkbox with nothing actionable left among its selection disables
    // itself entirely.
    resultsEl.querySelectorAll('.cc-toggle-select-all').forEach((headerEl) => {
      const groupEl = headerEl.closest('.resource-group');
      const groupCustomerId = groupEl?.querySelector('.cc-row-select')?.dataset.customerId;
      const showHere = bulkSelection.itemIds.size > 0 && groupCustomerId === bulkSelection.customerId;
      headerEl.hidden = !showHere;
      if (!showHere) return;
      const selectedEls = [...groupEl.querySelectorAll(`.cc-toggle[data-field="${headerEl.dataset.field}"]`)].filter((el) =>
        bulkSelection.itemIds.has(Number(el.dataset.id))
      );
      const actionableEls = selectedEls.filter((el) => !el.disabled);
      if (actionableEls.length === 0) {
        headerEl.checked = false;
        headerEl.indeterminate = false;
        headerEl.disabled = true;
        return;
      }
      const checkedCount = actionableEls.filter((el) => el.checked).length;
      headerEl.disabled = false;
      headerEl.checked = checkedCount === actionableEls.length;
      headerEl.indeterminate = checkedCount > 0 && checkedCount < actionableEls.length;
    });
    // Restores any pending (unsaved) ALL DONE ticks too -- a render()
    // triggered by an unrelated toggle elsewhere on the page shouldn't
    // silently un-tick boxes the user already ticked as part of building
    // up the bulk set.
    resultsEl.querySelectorAll('.cc-toggle[data-field="all_done"]').forEach((el) => {
      const id = Number(el.dataset.id);
      if (bulkAllDoneTicked.has(id)) el.checked = true;
    });
  }

  function wireRowActions(groupEl) {
    groupEl.querySelectorAll('.cc-row-select').forEach((el) => {
      el.addEventListener('change', () => {
        const id = Number(el.dataset.id);
        if (el.checked) {
          if (bulkSelection.itemIds.size === 0) bulkSelection.customerId = el.dataset.customerId;
          bulkSelection.itemIds.add(id);
        } else {
          bulkSelection.itemIds.delete(id);
          bulkAllDoneTicked.delete(id); // deselecting a row also drops any pending (unsaved) ALL DONE tick on it
          if (bulkSelection.itemIds.size === 0) {
            bulkSelection.customerId = null;
            bulkAllDoneTicked = new Set();
          }
        }
        updateRowSelectionUI();
      });
    });

    // The header "select all" checkbox for this client's group, by request
    // -- ticks/unticks every row in THIS table only (bulk selection is
    // already single-client-only, so this never reaches across groups).
    // Goes through the exact same bulkSelection add/delete logic as a real
    // row click, just applied to every row at once, with updateRowSelectionUI()
    // called once at the end rather than per row.
    const selectAllEl = groupEl.querySelector('.cc-select-all-checkbox');
    if (selectAllEl) {
      selectAllEl.addEventListener('change', () => {
        const rowEls = [...groupEl.querySelectorAll('.cc-row-select')];
        if (selectAllEl.checked) {
          for (const el of rowEls) {
            const id = Number(el.dataset.id);
            if (bulkSelection.itemIds.size === 0) bulkSelection.customerId = el.dataset.customerId;
            bulkSelection.itemIds.add(id);
          }
        } else {
          for (const el of rowEls) {
            const id = Number(el.dataset.id);
            bulkSelection.itemIds.delete(id);
            bulkAllDoneTicked.delete(id);
          }
          if (bulkSelection.itemIds.size === 0) {
            bulkSelection.customerId = null;
            bulkAllDoneTicked = new Set();
          }
        }
        updateRowSelectionUI();
      });
    }

    // Per-column "tick every bulk-close-selected row" header checkbox
    // (Contract..Others only), by request -- only acts on rows that are
    // PART of the active bulk-close selection (bulkSelection.itemIds),
    // never every row in the table, and never the locked (ALL DONE)
    // ones. ALL DONE has its own confirm/Autotask-note dance and its own
    // distinct bulk-close mechanism already (the .cc-toggle change
    // handler further below) -- these 5 fields have no server-side side
    // effect to merge, so a plain PATCH per changed row (same
    // /items/:id/toggle route a single click already uses) is all that's
    // needed, with just ONE reload at the end rather than one per row.
    groupEl.querySelectorAll('.cc-toggle-select-all').forEach((headerEl) => {
      headerEl.addEventListener('change', async () => {
        const field = headerEl.dataset.field;
        const targets = [...groupEl.querySelectorAll(`.cc-toggle[data-field="${field}"]`)].filter(
          (el) => !el.disabled && bulkSelection.itemIds.has(Number(el.dataset.id)) && el.checked !== headerEl.checked
        );
        if (targets.length === 0) return;
        headerEl.disabled = true;
        const newValue = headerEl.checked;
        targets.forEach((el) => {
          el.checked = newValue;
          el.disabled = true;
        });
        try {
          const results = await Promise.allSettled(
            targets.map((el) => fetchJson(`/api/contract-checks/items/${el.dataset.id}/toggle`, 'PATCH', { field, value: newValue }))
          );
          const failed = results.filter((r) => r.status === 'rejected');
          if (failed.length > 0) {
            alert(`${failed.length} of ${targets.length} failed to save:\n${failed.map((r) => r.reason.message).join('\n')}`);
          }
        } finally {
          await loadPreservingScroll();
        }
      });
    });

    groupEl.querySelectorAll('.cc-ticket-link').forEach((el) => {
      el.addEventListener('click', (e) => {
        // Only a plain left-click is redirected into openInNewWindow() --
        // ctrl/cmd/shift/middle-click stay native browser behavior (new
        // tab/background tab/new window per the browser's own convention),
        // same as any other link.
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        openInNewWindow(el.href);
      });
    });

    groupEl.querySelectorAll('.cc-po-edit-btn').forEach((el) => {
      el.addEventListener('click', () => openPoNumberModal(el.dataset.id, findOrder(el.dataset.id)));
    });

    groupEl.querySelectorAll('.order-copy-btn').forEach((el) => {
      const o = findOrder(el.dataset.id);
      if (!o) return;
      el.addEventListener('mouseenter', () => warmOrderTicketTooltip(el, o), { once: true });
      el.addEventListener('click', () => openOrderSearchModal(o));
    });

    groupEl.querySelectorAll('.cc-toggle').forEach((el) => {
      el.addEventListener('change', async () => {
        const itemId = Number(el.dataset.id);

        // Bulk-close path -- only for a row that's part of an active
        // multi-row selection (2+ rows chosen via the leading checkbox, all
        // the same client). Ticking (or unticking) ALL DONE here is purely
        // LOCAL and unsaved -- by request, nothing is sent to the server at
        // all until every selected row's ALL DONE is ticked. Whichever tick
        // completes that full set is what actually fires the whole batch --
        // not a fixed "last row in the list", the last one YOU tick,
        // whatever order that happens in. Unticking one before the set is
        // complete just removes it from the pending set, no save either way.
        if (el.dataset.field === 'all_done' && bulkSelection.itemIds.size > 1 && bulkSelection.itemIds.has(itemId)) {
          if (el.checked) bulkAllDoneTicked.add(itemId);
          else bulkAllDoneTicked.delete(itemId);

          const allTicked = [...bulkSelection.itemIds].every((id) => bulkAllDoneTicked.has(id));
          if (!allTicked) return; // still waiting on the rest -- nothing saved yet

          // One warning line per selected order whose linked ticket's
          // current status isn't "Billing - Contract" -- prefixed with its
          // own order number here (unlike the single-item call site below)
          // since a bulk batch can span several different tickets/statuses
          // at once.
          const bulkOrders = [...bulkSelection.itemIds].map((id) => findOrder(String(id))).filter(Boolean);
          const bulkWarningLines = bulkOrders
            .filter((order) => order.ticketStatus && order.ticketStatus !== 'Billing - Contract')
            .map((order) => `Warning: ${order.orderNumber} Ticket Status is ${order.ticketStatus}`);
          const choice = await confirmCloseTicket(distinctTicketCount(bulkOrders), bulkWarningLines);
          if (choice === 'none') {
            // Revert just this last tick -- the OTHER already-ticked rows
            // stay ticked (still pending), ready to re-complete the set later.
            el.checked = false;
            bulkAllDoneTicked.delete(itemId);
            return;
          }
          el.disabled = true;
          try {
            const result = await fetchJson('/api/contract-checks/items/bulk-close', 'POST', {
              itemIds: [...bulkSelection.itemIds],
              closeTicket: choice === 'close', // false for "Write Note (Don't Close)" -- applies to the whole batch
            });
            // Several orders can share one real ticket -- server.js posts
            // ONE merged note/close per ticket, not one each, so group
            // failures by the ticketAction's own content here too (not
            // object identity -- JSON round-tripping over HTTP never
            // preserves that), rather than repeating the identical error
            // once per order that happened to share it.
            const failedByAction = new Map(); // JSON string -> { error, orderNumbers[] }
            for (const r of result.results || []) {
              if (!r.ticketAction || r.ticketAction.ok) continue;
              const key = JSON.stringify(r.ticketAction);
              if (!failedByAction.has(key)) failedByAction.set(key, { error: r.ticketAction.error, orderNumbers: [] });
              failedByAction.get(key).orderNumbers.push(r.orderNumber);
            }
            if (failedByAction.size > 0) {
              const lines = [...failedByAction.values()].map(({ error, orderNumbers }) => `${orderNumbers.join(', ')}: ${error}`);
              alert(`ALL DONE saved for every selected order, but some Autotask actions failed:\n${lines.join('\n')}`);
            }
            bulkSelection = { customerId: null, itemIds: new Set() };
            bulkAllDoneTicked = new Set();
            await loadPreservingScroll();
          } catch (err) {
            el.checked = false;
            bulkAllDoneTicked.delete(itemId);
            alert(`Error: ${err.message}`);
          } finally {
            el.disabled = false;
          }
          return;
        }

        // Confirm before ticking ALL DONE ON for an item with a real
        // linked ticket -- this is the one toggle with a real side effect
        // (writing a note, and by default closing the ticket), by request.
        // Unticking one asks a different question instead -- which status
        // to reopen the ticket to (confirmReopenTicket()), also by request.
        // An item with no ticket link (nothing will actually happen either
        // way) skips both popups entirely. `closeTicket`/`reopenStatus`
        // stay at their harmless defaults when there's nothing to confirm
        // -- the server only ever consults them when a ticketAction is
        // actually going to happen.
        let closeTicket = true;
        let reopenStatus = 'leave';
        if (el.dataset.field === 'all_done') {
          const order = findOrder(el.dataset.id);
          if (order && order.ticketAutotaskId) {
            if (el.checked) {
              const warningLines =
                order.ticketStatus && order.ticketStatus !== 'Billing - Contract' ? [`Warning: Ticket Status is ${order.ticketStatus}`] : [];
              const choice = await confirmCloseTicket(1, warningLines);
              if (choice === 'none') {
                el.checked = false; // the click already toggled it visually -- revert
                return;
              }
              closeTicket = choice === 'close'; // false for "Write Note (Don't Close)"
            } else {
              const choice = await confirmReopenTicket();
              if (choice === 'cancel') {
                el.checked = true; // the click already toggled it visually -- revert
                return;
              }
              reopenStatus = choice; // 'leave' or a status id string
            }
          }
        }
        el.disabled = true;
        try {
          const body = { field: el.dataset.field, value: el.checked };
          if (el.dataset.field === 'all_done') {
            body.closeTicket = closeTicket;
            body.reopenStatus = reopenStatus;
          }
          const result = await fetchJson(`/api/contract-checks/items/${el.dataset.id}/toggle`, 'PATCH', body);
          // Ticking ALL DONE, by request, also writes a note to the linked
          // Autotask ticket -- see PATCH /items/:id/toggle in server.js.
          // By default it also sets the ticket's status to Complete
          // (note titled "Closing Ticket using Dashboard Contract
          // Checks"); "Write Note (Don't Close)" posts the same note
          // (titled "NOT Closing Ticket..." instead) but leaves the status
          // untouched. Only happens when there's a resolved ticket link
          // and the box is being turned ON -- silently skipped otherwise
          // (no ticketAction in the response at all in that case).
          // Success is silent, by request -- the confirmation before the
          // action already told the user what would happen, so nothing
          // further is shown unless something actually went wrong. Both
          // directions now post a note first, then change status (fail-
          // closed -- server.js skips the status change if the note itself
          // failed): ticking ON posts a note and (unless "Write Note
          // (Don't Close)" was chosen) closes the ticket (notePosted/
          // statusClosed); unticking to anything but "Leave as COMPLETE"
          // posts a reopen note and reopens the ticket (notePosted/
          // statusReverted) -- server.js echoes the target status back as
          // newStatus (on success AND failure) so this message can name it.
          if (result.ticketAction && !result.ticketAction.ok) {
            const a = result.ticketAction;
            if ('statusReverted' in a) {
              const statusLabel = TICKET_STATUS_LABELS[a.newStatus] || `status ${a.newStatus}`;
              if (a.notePosted) {
                alert(`ALL DONE saved here, and the reopen note WAS posted to Autotask -- but setting the ticket to ${statusLabel} failed: ${a.error}`);
              } else {
                alert(`ALL DONE saved here, but posting the reopen note to Autotask failed (ticket status left unchanged): ${a.error}`);
              }
            } else if (a.notePosted) {
              // The note went through -- only the status change failed, so
              // don't imply nothing happened on the ticket.
              alert(`ALL DONE saved here, and the note WAS posted to Autotask -- but marking the ticket Complete failed: ${a.error}`);
            } else {
              alert(`ALL DONE saved here, but posting the note to Autotask failed: ${a.error}`);
            }
          }
          await loadPreservingScroll(); // re-fetch so the tooltip history and any ALL-DONE filtering stay correct
        } catch (err) {
          el.checked = !el.checked;
          alert(`Error: ${err.message}`);
        } finally {
          el.disabled = false;
        }
      });
    });

    // Locked once ALL DONE is ticked, by request -- these are <span>s, not
    // real <button>s, so there's no native `disabled` to lean on the way
    // the checkboxes above do; insisting via an alert() on click is the
    // active "no, untick ALL DONE first" this was asked for, rather than a
    // passive greyed-out look. Server-side enforces the same rule (PATCH
    // /items/:id in server.js) either way.
    groupEl.querySelectorAll('.cc-info-icon').forEach((el) => {
      el.addEventListener('click', () => {
        const order = findOrder(el.dataset.id);
        if (order && order.allDoneAt) {
          alert('Untick ALL DONE before changing Info on this order.');
          return;
        }
        openInfoModal(el.dataset.id, order);
      });
    });

    groupEl.querySelectorAll('.cc-ticket-note-icon').forEach((el) => {
      el.addEventListener('click', () => {
        const order = findOrder(el.dataset.id);
        if (order && order.allDoneAt) {
          alert('Untick ALL DONE before changing the Ticket Note on this order.');
          return;
        }
        openTicketNoteModal(el.dataset.id, order);
      });
    });

    groupEl.querySelectorAll('.cc-history-btn').forEach((el) => {
      el.addEventListener('click', () => openHistoryModal(el.dataset.id, findOrder(el.dataset.id)));
    });
  }

  // Combined Q&A popup form -- same shape as Workshop's openQaModal(),
  // reusing the shared .history-modal-* overlay/panel styles. Opened by
  // either Q/A icon (see wireRowActions above) -- both fields are always
  // editable together here. Ticket Note is a SEPARATE editor on purpose
  // (openTicketNoteModal below), by request -- the icon in this column is
  // display-only for it plus its own click target, not folded into this form.
  function openInfoModal(itemId, item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- Info` : `Item #${itemId} -- Info`;
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="wsp-qa-modal-label">
            <span class="wsp-qa-icon wsp-qa-icon--q wsp-qa-icon--set">?</span>
            <input type="text" class="wsp-field cc-info-question-input" value="${escapeHtml((item && item.infoQuestion) || '')}" placeholder="Leave a question..." maxlength="300" />
          </label>
          <label class="wsp-qa-modal-label">
            <span class="wsp-qa-icon wsp-qa-icon--a wsp-qa-icon--set">A</span>
            <input type="text" class="wsp-field cc-info-answer-input" value="${escapeHtml((item && item.infoAnswer) || '')}" placeholder="Leave an answer..." maxlength="300" />
          </label>
          <p class="status error cc-info-modal-error" hidden></p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link cc-info-save-button">Save</button>
            <button type="button" class="cc-info-cancel-button">Cancel</button>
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
    overlay.querySelector('.cc-info-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const questionInput = overlay.querySelector('.cc-info-question-input');
    const answerInput = overlay.querySelector('.cc-info-answer-input');

    async function save() {
      const errorEl = overlay.querySelector('.cc-info-modal-error');
      errorEl.hidden = true;
      try {
        await fetchJson(`/api/contract-checks/items/${itemId}`, 'PATCH', {
          infoQuestion: questionInput.value.trim(),
          infoAnswer: answerInput.value.trim(),
        });
        close();
        await loadPreservingScroll();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
      }
    }
    overlay.querySelector('.cc-info-save-button').addEventListener('click', save);
    questionInput.focus();
  }

  // Ticket Note's own separate popup form, by request -- distinct from the
  // Q&A modal above (same overlay/panel shell, just its own single field).
  function openTicketNoteModal(itemId, item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- Ticket Note` : `Item #${itemId} -- Ticket Note`;
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel cc-ticket-note-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="wsp-qa-modal-label wsp-qa-modal-label--top">
            <span class="wsp-qa-icon wsp-qa-icon--t wsp-qa-icon--set">T</span>
            <textarea class="wsp-field cc-ticket-note-input" rows="11" placeholder="Leave a ticket note...">${escapeHtml((item && item.ticketNote) || '')}</textarea>
          </label>
          <p class="status error cc-ticket-note-modal-error" hidden></p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link cc-ticket-note-save-button">Save</button>
            <button type="button" class="cc-ticket-note-cancel-button">Cancel</button>
            <button type="button" class="cc-ticket-note-template-button">Get Note Template</button>
            <button type="button" class="link-button cc-ticket-note-edit-template-button">Edit Template</button>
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
    overlay.querySelector('.cc-ticket-note-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const noteInput = overlay.querySelector('.cc-ticket-note-input');
    const saveButton = overlay.querySelector('.cc-ticket-note-save-button');

    // Plain local save -- closing out the real Autotask ticket moved to
    // the ALL DONE checkbox instead (see the .cc-toggle change handler in
    // wireRowActions below), by request.
    async function save() {
      const errorEl = overlay.querySelector('.cc-ticket-note-modal-error');
      errorEl.hidden = true;
      saveButton.disabled = true;
      saveButton.textContent = 'Saving...';
      try {
        await fetchJson(`/api/contract-checks/items/${itemId}`, 'PATCH', { ticketNote: noteInput.value.trim() });
        close();
        await loadPreservingScroll();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
        saveButton.disabled = false;
        saveButton.textContent = 'Save';
      }
    }
    saveButton.addEventListener('click', save);

    // "Get Note Template" -- fetches the current DB-stored template (see
    // db.js -- editable via "Edit Template" below, so it can be kept up to
    // date without a code change) and fills it in directly when the note is
    // empty; when it isn't, warns before overwriting rather than silently
    // discarding whatever's already been typed, by request. Doesn't save on
    // its own -- it only fills the textarea, so Save/Cancel still work
    // normally afterward.
    overlay.querySelector('.cc-ticket-note-template-button').addEventListener('click', async () => {
      const errorEl = overlay.querySelector('.cc-ticket-note-modal-error');
      errorEl.hidden = true;
      if (noteInput.value.trim() && !confirm('This action will overwrite your current note. Save your current note first if needed. Continue?')) {
        return;
      }
      try {
        const template = await fetchJson('/api/contract-checks/templates/ticket_note', 'GET');
        noteInput.value = template.content;
        noteInput.focus();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error loading template: ${err.message}`;
      }
    });

    overlay.querySelector('.cc-ticket-note-edit-template-button').addEventListener('click', () => {
      if (!currentUserIsAdmin) {
        alert('See Amber to edit the note template.');
        return;
      }
      openEditTemplateModal();
    });

    noteInput.focus();
  }

  // "Change Report" -- a little report of every order/termination a human
  // has actually worked on (any checkbox toggle or field edit -- see
  // listChangedItemsSince()'s own comment in db.js) since a date picked in
  // a popup when the report is requested, by request. Same overlay/panel
  // shell every other popup on this page uses -- step one (date + Generate)
  // and step two (the results) both live in the SAME modal instance rather
  // than opening a second one, so Escape/click-outside/the close button all
  // still just work without extra wiring.
  // "Terminating Annual (#)" / "Terminating Monthly (#)" / "Renewing Annual
  // (#)" buttons, in the page title's own old spot, by request -- reuses
  // Subscriptions Expiring's own /api/subscriptions-expiring endpoint and
  // categorisation (termType() below mirrors that page's client.js exactly)
  // rather than duplicating the Ingram subscription-period lookup here.
  // Window fixed at 7 days -- confirmed with Amber as Subscriptions
  // Expiring's own default view -- not adjustable from this page; the
  // other windows/"Expired Recently" stay exclusive to that page itself.
  // SUBS_EXPIRING_WINDOW/CATEGORIES/subsExpiringRows/subsExpiringLoadError
  // are declared up near subsExpiringButtonEls, not here -- see that
  // declaration's own comment for why.

  // Always fetched fresh on mount -- not wired into Refresh/Check IM for
  // More, since those drive this page's own Ingram order data, not
  // Autotask subscription expiry.
  async function loadSubsExpiringCounts() {
    try {
      const res = await fetch(`/api/subscriptions-expiring?window=${SUBS_EXPIRING_WINDOW}`);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
      subsExpiringRows = (data && data.rows) || [];
      subsExpiringLoadError = null;
    } catch (err) {
      subsExpiringRows = [];
      subsExpiringLoadError = err.message;
      console.error('Subscriptions Expiring counts failed to load:', err);
    }
    renderSubsExpiringButtons();
  }

  // Blue pill (matches Change Report) at 0, red pill (matches Mark
  // Renewals as Done) above 0 -- by request, the same "nothing to act on"
  // vs. "something needs attention" distinction .cc-mark-renewals-btn's
  // own red already carries on this page.
  // "Client (#)" per distinct client in `rows`, one per line (a <title>
  // tooltip renders \n as a real line break), sorted alphabetically -- by
  // request, a quick hover preview of who's in a category without
  // actually opening its modal.
  function clientBreakdownTooltip(rows) {
    const counts = new Map();
    for (const r of rows) counts.set(r.clientName, (counts.get(r.clientName) || 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => `${name} (${count})`)
      .join('\n');
  }

  function renderSubsExpiringButtons() {
    for (const cat of SUBS_EXPIRING_CATEGORIES) {
      const btn = subsExpiringButtonEls.get(cat.key);
      if (!btn) continue;
      const matchedRows = subsExpiringRows.filter(cat.match);
      const count = matchedRows.length;
      btn.textContent = subsExpiringLoadError ? `${cat.label} (?)` : `${cat.label} (${count})`;
      // Grey "(?)" (same look as the initial pre-load state, by request)
      // while unknown -- a failed fetch, same as not having loaded yet --
      // otherwise blue at 0, red above 0 (green instead for Renewing
      // Annual, cat.alertGreen -- see SUBS_EXPIRING_CATEGORIES above).
      const isAlert = !subsExpiringLoadError && count > 0;
      btn.classList.toggle('cc-subs-expiring-btn--pending', !!subsExpiringLoadError);
      btn.classList.toggle('cc-subs-expiring-btn--alert', isAlert && !cat.alertGreen);
      btn.classList.toggle('cc-subs-expiring-btn--alert-green', isAlert && !!cat.alertGreen);
      btn.title = subsExpiringLoadError
        ? `Couldn't load Subscriptions Expiring data: ${subsExpiringLoadError}`
        : count > 0
          ? clientBreakdownTooltip(matchedRows)
          : '';
    }
  }

  function openSubsExpiringModal(categoryKey) {
    const cat = SUBS_EXPIRING_CATEGORIES.find((c) => c.key === categoryKey);
    if (!cat) return;
    const rows = [...subsExpiringRows]
      .filter(cat.match)
      .sort((a, b) => a.clientName.localeCompare(b.clientName) || a.name.localeCompare(b.name));

    const bodyHtml = subsExpiringLoadError
      ? `<p class="status error">Couldn't load Subscriptions Expiring data: ${escapeHtml(subsExpiringLoadError)}</p>`
      : rows.length === 0
        ? '<p class="status">Nothing in this category right now.</p>'
        : subsExpiringTableHtml(rows);

    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel cc-subs-expiring-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(cat.label)} (${subsExpiringLoadError ? '?' : rows.length})</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          ${bodyHtml}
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
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
  }

  // Same table shape (and same term/day formatting) as Subscriptions
  // Expiring's own section() -- reproduced here rather than imported, since
  // that page's client.js exports nothing beyond id/label/mount().
  function subsExpiringTableHtml(rows) {
    return `
      <table class="contract-checks-table">
        <thead>
          <tr><th>Client</th><th>Subscription</th><th>Status</th><th>Auto-Renews</th><th>Term</th><th>Expires</th><th>Days</th></tr>
        </thead>
        <tbody>
          ${rows
            .map(
              (r) => `
            <tr>
              <td>${escapeHtml(r.clientName)}</td>
              <td>${escapeHtml(r.name)}</td>
              <td${r.status === 'pending' ? ' class="cell-flag-blue"' : ''}>${escapeHtml(r.status === 'hold' ? 'On Hold' : capitalize(r.status))}</td>
              <td class="${r.autoRenews ? 'cell-flag-green' : 'cell-flag-red'}">${r.autoRenews ? 'Yes' : 'No'}</td>
              <td class="ticket-number">${formatPeriod(r.term)}</td>
              <td class="ticket-number">${formatDate(r.expirationDate)}</td>
              <td class="ticket-number">${formatDays(r.daysUntilExpiry)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  // "Recently Terminated"/"Recently Renewed" links, by request -- one
  // plain text link under each of the 3 Subscriptions Expiring buttons
  // above ("Recently Terminated" appears twice, under both Terminating
  // Annual and Terminating Monthly, since THIS page's own order data has
  // no Annual/Monthly split for terminations the way Subscriptions
  // Expiring's Autotask-sourced data above does -- both trigger the exact
  // same termination query). Window: items actually marked ALL DONE back
  // to the 1st of the PREVIOUS month if today (AEST) is the 8th or
  // earlier, otherwise the 1st of the CURRENT month -- by request. AEST
  // "today" computed the same way this page's own defaultSinceISO() is,
  // just with its own 8th-of-month threshold rather than that function's
  // 7th -- kept as its own function rather than sharing, since the two
  // thresholds are a deliberate, separate choice, not a shared constant.
  function recentlyCompletedSinceISO() {
    const aestNow = new Date(Date.now() + 10 * 60 * 60 * 1000);
    const year = aestNow.getUTCFullYear();
    const month = aestNow.getUTCMonth();
    const day = aestNow.getUTCDate();
    const targetMonth = day <= 8 ? month - 1 : month;
    return new Date(Date.UTC(year, targetMonth, 1)).toISOString().slice(0, 10);
  }

  async function openRecentlyCompletedModal(orderType, label) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel cc-subs-expiring-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(label)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <p class="status">Loading...</p>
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
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const headerSpanEl = overlay.querySelector('.history-modal-panel-header span');
    const bodyEl = overlay.querySelector('.history-modal-body');
    try {
      const since = recentlyCompletedSinceISO();
      const params = new URLSearchParams({ orderType, since });
      const res = await fetch(`/api/contract-checks/recently-completed?${params.toString()}`);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
      const items = data.items || [];
      headerSpanEl.textContent = `${label} (${items.length})`;
      bodyEl.innerHTML =
        items.length === 0 ? `<p class="status">Nothing completed since ${escapeHtml(formatDate(since))}.</p>` : recentlyCompletedTableHtml(items);
    } catch (err) {
      bodyEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  // Sorted server-side (listRecentlyCompleted() in db.js) by effective
  // date (provisionedCellHtml()'s own date, falling back to when it was
  // completed) latest first, by request -- not re-sorted here.
  function recentlyCompletedTableHtml(items) {
    return `
      <table class="contract-checks-table">
        <thead>
          <tr><th>Client</th><th>Product</th><th>Effective Date</th></tr>
        </thead>
        <tbody>
          ${items
            .map(
              (o) => `
            <tr>
              <td>${escapeHtml(o.clientName || '')}</td>
              <td class="cc-product-cell">${escapeHtml((o.products || []).map((p) => p.name).join(', '))}</td>
              <td class="ticket-number">${provisionedCellHtml(o)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  // Ingram's term shape is {type: 'month'|'year'|..., duration: N} -- same
  // bucketing Subscriptions Expiring's own termType()/formatPeriod() use.
  function termType(term) {
    if (term?.type === 'year') return 'Annual';
    if (term?.type === 'month') return 'Monthly';
    return 'Other';
  }

  function formatPeriod(period) {
    if (!period) return '';
    const { type, duration } = period;
    if (duration === 1) {
      if (type === 'month') return 'Monthly';
      if (type === 'year') return 'Annual';
      if (type === 'day') return 'Daily';
    }
    return `${duration} ${type}${duration === 1 ? '' : 's'}`;
  }

  // "in 3 days" / "Today" / "3 days ago" -- same as Subscriptions Expiring's
  // own formatDays().
  function formatDays(days) {
    if (days === 0) return 'Today';
    if (days > 0) return `in ${days} day${days === 1 ? '' : 's'}`;
    return `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`;
  }

  function openChangeReportModal() {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel cc-change-report-modal-panel">
        <div class="history-modal-panel-header">
          <span>Change Report</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <div class="cc-change-report-form">
            <label class="wsp-qa-modal-label">
              Since
              <input type="date" class="wsp-field cc-change-report-since-input" value="${defaultSinceISO()}" />
            </label>
            <div class="wsp-form-actions">
              <button type="button" class="button-link cc-change-report-generate-button">Generate</button>
              <button type="button" class="cc-change-report-cancel-button">Cancel</button>
            </div>
          </div>
          <p class="status error cc-change-report-error" hidden></p>
          <div class="cc-change-report-results"></div>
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
    overlay.querySelector('.cc-change-report-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const sinceInputEl = overlay.querySelector('.cc-change-report-since-input');
    const generateButton = overlay.querySelector('.cc-change-report-generate-button');
    const errorEl = overlay.querySelector('.cc-change-report-error');
    // Named distinctly from the page's own outer resultsEl (mount()-scope,
    // the main table's own container) -- this function sits inside that
    // same closure, so a same-named local here would shadow it rather than
    // error, easy to trip over later.
    const reportResultsEl = overlay.querySelector('.cc-change-report-results');

    generateButton.addEventListener('click', async () => {
      const since = sinceInputEl.value;
      if (!since) {
        errorEl.hidden = false;
        errorEl.textContent = 'Pick a date first.';
        return;
      }
      errorEl.hidden = true;
      generateButton.disabled = true;
      generateButton.textContent = 'Generating...';
      reportResultsEl.innerHTML = '';
      try {
        const data = await fetchJson(`/api/contract-checks/change-report?since=${encodeURIComponent(since)}`, 'GET');
        reportResultsEl.innerHTML = changeReportHtml(data.events, since);
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
      } finally {
        generateButton.disabled = false;
        generateButton.textContent = 'Generate';
      }
    });
    sinceInputEl.focus();
  }

  // "Mark Renewals as Done" -- a dedicated bulk workflow for renewal orders
  // that are the ONLY order present for their client (db.js's own
  // listRenewalsEligibleForBulkDone() has the exact eligibility rule), by
  // request. A separate popup rather than folding into the existing
  // same-client-only row-selection bulk-close above (see the .cc-toggle
  // change handler further up) -- that mechanism was built around one
  // client at a time; this list can span however many different clients
  // happen to qualify right now. server.js's own POST /items/bulk-close
  // still only ever accepts items from ONE client per call though (see its
  // own comment), so markSelectedRenewalsDone-equivalent logic here groups
  // the confirmed selection by customerId and issues one bulk-close call
  // per client, reusing confirmCloseTicket() for the same Write Notes &
  // Complete / Write Notes, Don't Complete / Cancel choice the existing
  // bulk-close flow already asks once per batch.
  function openMarkRenewalsModal() {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel cc-mark-renewals-modal-panel">
        <div class="history-modal-panel-header">
          <span>Mark Renewals as Done</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <p class="cc-confirm-warning">Have you run "Check IM for More"? This list is only as fresh as the last sync.</p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link button-link--small cc-mark-renewals-sync-button">Check IM for More</button>
          </div>
          <p class="status cc-mark-renewals-status">Loading eligible renewals...</p>
          <div class="cc-mark-renewals-list" hidden></div>
          <div class="wsp-form-actions cc-mark-renewals-actions" hidden>
            <button type="button" class="button-link cc-mark-renewals-confirm-button">Mark Selected as Done</button>
            <button type="button" class="cc-mark-renewals-cancel-button">Cancel</button>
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
    overlay.querySelector('.cc-mark-renewals-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const syncBtn = overlay.querySelector('.cc-mark-renewals-sync-button');
    const modalStatusEl = overlay.querySelector('.cc-mark-renewals-status');
    const listEl = overlay.querySelector('.cc-mark-renewals-list');
    const actionsEl = overlay.querySelector('.cc-mark-renewals-actions');
    const confirmButton = overlay.querySelector('.cc-mark-renewals-confirm-button');

    let eligibleItems = [];

    async function loadEligible() {
      modalStatusEl.hidden = false;
      modalStatusEl.className = 'status';
      modalStatusEl.textContent = 'Loading eligible renewals...';
      listEl.hidden = true;
      actionsEl.hidden = true;
      try {
        const data = await fetchJson('/api/contract-checks/renewals-eligible', 'GET');
        eligibleItems = data.items || [];
        renderList();
      } catch (err) {
        modalStatusEl.className = 'status error';
        modalStatusEl.textContent = `Error: ${err.message}`;
      }
    }

    function renderList() {
      if (eligibleItems.length === 0) {
        modalStatusEl.hidden = false;
        modalStatusEl.className = 'status';
        modalStatusEl.textContent = 'No renewals currently qualify -- either nothing is a client’s only order right now, or everything eligible is already marked done.';
        listEl.hidden = true;
        actionsEl.hidden = true;
        return;
      }
      modalStatusEl.hidden = true;
      listEl.hidden = false;
      actionsEl.hidden = false;
      listEl.innerHTML = `
        <table class="contract-checks-table">
          <thead>
            <tr>
              <th><input type="checkbox" class="cc-mark-renewals-select-all" checked title="Select/deselect all" /></th>
              <th>Client</th>
              <th>Order #</th>
              <th>Product</th>
              <th>Term</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            ${eligibleItems
              .map((o) => {
                // Real structured term (sync.js's own subscriptionPeriod
                // capture, server.js's shapeItem()), same termType()
                // helper Subscriptions Expiring already uses elsewhere on
                // this page -- not a product-name text guess (tried that
                // first, by request; it wasn't reliable). Annual shades
                // the row green, by request.
                const term = termType(o.term);
                return `
              <tr${term === 'Annual' ? ' class="cc-mark-renewals-row--annual"' : ''}>
                <td><input type="checkbox" class="cc-mark-renewals-row-select" data-id="${o.id}" checked /></td>
                <td>${escapeHtml(o.clientName)}</td>
                <td class="ticket-number">${escapeHtml(o.orderNumber)}</td>
                <td class="cc-product-cell">${escapeHtml((o.products || []).map((p) => p.name).join(', '))}</td>
                <td class="ticket-number">${term || ''}</td>
                <td class="ticket-number">${formatDateTime(o.creationDate)}</td>
              </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      `;
      const selectAllEl = listEl.querySelector('.cc-mark-renewals-select-all');
      const rowEls = () => [...listEl.querySelectorAll('.cc-mark-renewals-row-select')];
      selectAllEl.addEventListener('change', () => {
        rowEls().forEach((el) => (el.checked = selectAllEl.checked));
      });
      rowEls().forEach((el) => {
        el.addEventListener('change', () => {
          selectAllEl.checked = rowEls().every((r) => r.checked);
        });
      });
    }

    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      modalStatusEl.hidden = false;
      modalStatusEl.className = 'status loading';
      modalStatusEl.textContent = 'Checking Ingram Micro for new or changed orders, and for new terminations -- this can take a little while...';
      listEl.hidden = true;
      actionsEl.hidden = true;
      try {
        await fetchJson('/api/contract-checks/sync', 'POST');
        await loadEligible();
      } catch (err) {
        modalStatusEl.className = 'status error';
        modalStatusEl.textContent = `Error: ${err.message}`;
      } finally {
        syncBtn.disabled = false;
      }
    });

    confirmButton.addEventListener('click', async () => {
      const selectedIds = new Set(
        [...listEl.querySelectorAll('.cc-mark-renewals-row-select')].filter((el) => el.checked).map((el) => Number(el.dataset.id))
      );
      if (selectedIds.size === 0) {
        alert('Select at least one renewal first.');
        return;
      }
      const selectedItems = eligibleItems.filter((o) => selectedIds.has(o.id));

      const warningLines = selectedItems
        .filter((o) => o.ticketStatus && o.ticketStatus !== 'Billing - Contract')
        .map((o) => `Warning: ${o.orderNumber} Ticket Status is ${o.ticketStatus}`);
      const choice = await confirmCloseTicket(distinctTicketCount(selectedItems), warningLines);
      if (choice === 'none') return;

      confirmButton.disabled = true;
      confirmButton.textContent = 'Marking as Done...';
      try {
        // One bulk-close call per client -- see this function's own
        // top-of-block comment for why (server.js's bulk-close route
        // enforces a single client per call, but this selection can span
        // several).
        const byCustomer = new Map();
        for (const item of selectedItems) {
          if (!byCustomer.has(item.customerId)) byCustomer.set(item.customerId, []);
          byCustomer.get(item.customerId).push(item);
        }
        const failedByAction = new Map();
        for (const items of byCustomer.values()) {
          const result = await fetchJson('/api/contract-checks/items/bulk-close', 'POST', {
            itemIds: items.map((i) => i.id),
            closeTicket: choice === 'close',
          });
          for (const r of result.results || []) {
            if (!r.ticketAction || r.ticketAction.ok) continue;
            const key = JSON.stringify(r.ticketAction);
            if (!failedByAction.has(key)) failedByAction.set(key, { error: r.ticketAction.error, orderNumbers: [] });
            failedByAction.get(key).orderNumbers.push(r.orderNumber);
          }
        }
        if (failedByAction.size > 0) {
          const lines = [...failedByAction.values()].map(({ error, orderNumbers }) => `${orderNumbers.join(', ')}: ${error}`);
          alert(`ALL DONE saved for every selected renewal, but some Autotask actions failed:\n${lines.join('\n')}`);
        }
        close();
        await load();
      } catch (err) {
        alert(`Error: ${err.message}`);
      } finally {
        confirmButton.disabled = false;
        confirmButton.textContent = 'Mark Selected as Done';
      }
    });

    loadEligible();
  }

  // "Sent to Autotask" / "Failed: <error>" / "Not sent (left as Complete)"
  // / "No linked ticket" / blank -- ticketActionResult is only ever set on
  // an all_done event that actually had something to send (see
  // recordTicketActionOutcome()'s own comment in db.js); a blank
  // ticketActionResult on an all_done event (ON or OFF) means there was no
  // linked ticket to act on at all -- these rows were already included in
  // this report (confirmed against real data), just indistinguishable at
  // a glance from a non-all_done checkbox toggle (checked_contract/
  // m365_ok/...), which also always leaves this column blank since it has
  // no ticket-action concept at all. Calling it out explicitly here, by
  // request, so a done-with-no-ticket order reads as "included, nothing
  // to send" rather than looking skipped/missing.
  function ticketActionText(e) {
    if (e.ticketActionResult === 'sent') return 'Sent to Autotask';
    if (e.ticketActionResult === 'skipped') return 'Not sent (left as Complete)';
    // A localhost/dev session -- see isLocalDevRequest() in server.js --
    // kept distinct from the plain 'skipped' case above so this report
    // can tell "chose not to send" apart from "never even attempted,
    // this was a dev session".
    if (e.ticketActionResult === 'local_dev_skipped') return 'Not sent (localhost dev session)';
    if (e.ticketActionResult === 'failed') return `Failed: ${e.ticketActionError || 'unknown error'}`;
    if (e.field === 'all_done') return 'No linked ticket';
    return '';
  }

  // Groups already-fetched Change Report EVENTS (one per audit_log row --
  // an earlier version of this summarized to one row per item, replaced
  // entirely by request: "put the change history in this report instead...
  // which ticks were ticked and when the Done was done and whether it was
  // written to Autotask") by Client, then sorts each client's own events by
  // Product (the same joined product-name string the main table's own
  // Product column already builds) -- the two-level order originally
  // requested, kept as-is; only the CONTENT under it changed. A single
  // order with several ticks in the window shows up as several rows here,
  // one per actual tick -- by design, this is a history, not a summary.
  // Newest-first within a product/order, matching listChangeEventsSince()'s
  // own ORDER BY. `since` is only used here for the "no changes" message.
  function changeReportHtml(events, since) {
    if (events.length === 0) return `<p class="status">No changes since ${escapeHtml(since)}.</p>`;

    const productNames = (e) => (e.products || []).map((p) => p.name).join(', ');

    const byClient = new Map();
    for (const e of events) {
      const key = e.clientName || '(unknown)';
      if (!byClient.has(key)) byClient.set(key, []);
      byClient.get(key).push(e);
    }
    const clientNames = [...byClient.keys()].sort((a, b) => a.localeCompare(b));

    const itemCount = new Set(events.map((e) => e.itemId)).size;

    const groupsHtml = clientNames
      .map((clientName) => {
        // Product first (the requested order), events already newest-first
        // within that (the query's own ORDER BY, preserved by a stable
        // sort here) -- not re-sorted by date, so several ticks on the
        // same order still read top-to-bottom as they actually happened.
        const rows = [...byClient.get(clientName)].sort((a, b) => productNames(a).localeCompare(productNames(b)));
        const rowsHtml = rows
          .map((e) => {
            const actionText = e.action === 'on' ? 'Ticked ON' : 'Unticked OFF';
            const ticketText = ticketActionText(e);
            return `
          <tr>
            <td class="cc-product-cell">${escapeHtml(productNames(e))}</td>
            <td class="ticket-number">${escapeHtml(e.orderNumber || '')}</td>
            <td>${escapeHtml(FIELD_LABELS[e.field] || e.field)}</td>
            <td${e.action === 'on' ? '' : ' class="cell-flag-blue"'}>${escapeHtml(actionText)}</td>
            <td class="ticket-number">${formatDateTime(e.changedAt)}</td>
            <td>${escapeHtml(e.changedByName || '')}</td>
            <td${e.ticketActionResult === 'failed' ? ' class="cell-flag-red"' : ''}>${escapeHtml(ticketText)}</td>
          </tr>`;
          })
          .join('');
        return `
        <div class="resource-group">
          <div class="resource-group-header"><span>${escapeHtml(clientName)}</span></div>
          <table class="contract-checks-table cc-change-report-table">
            <thead><tr><th>Product</th><th>Order #</th><th>Field</th><th>Action</th><th>Changed</th><th>By</th><th>Autotask</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>`;
      })
      .join('');

    return `<p class="inline-subtext">${events.length} change${events.length === 1 ? '' : 's'} across ${itemCount} order${itemCount === 1 ? '' : 's'} and ${clientNames.length} client${clientNames.length === 1 ? '' : 's'} since ${escapeHtml(since)}.</p>${groupsHtml}`;
  }

  // Small editor for the PO # (Ticket #), by request -- same overlay/panel
  // shell, opened from the pencil icon poNumberCellHtml() always shows.
  // Saving re-resolves the linked Autotask ticket server-side (see PATCH
  // /items/:id in server.js) -- correcting a PO # here also fixes/clears
  // its ticket link, not just the displayed text.
  function openPoNumberModal(itemId, item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- Ticket Number` : `Item #${itemId} -- Ticket Number`;
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="wsp-qa-modal-label">
            <input type="text" class="wsp-field cc-po-input" value="${escapeHtml((item && item.poNumber) || '')}" placeholder="e.g. T20260828.0017 (or several, separated by & / - / space)" maxlength="150" />
          </label>
          <p class="status error cc-po-modal-error" hidden></p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link cc-po-save-button">Save</button>
            <button type="button" class="cc-po-cancel-button">Cancel</button>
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
    overlay.querySelector('.cc-po-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const poInput = overlay.querySelector('.cc-po-input');
    const saveButton = overlay.querySelector('.cc-po-save-button');

    saveButton.addEventListener('click', async () => {
      const errorEl = overlay.querySelector('.cc-po-modal-error');
      errorEl.hidden = true;
      saveButton.disabled = true;
      saveButton.textContent = 'Saving...'; // a real Autotask lookup happens server-side, not instant
      try {
        await fetchJson(`/api/contract-checks/items/${itemId}`, 'PATCH', { poNumber: poInput.value.trim() });
        close();
        await loadPreservingScroll();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
        saveButton.disabled = false;
        saveButton.textContent = 'Save';
      }
    });
    poInput.focus();
  }

  // A small editor for the DB-stored 'ticket_note' template itself, by
  // request ("so that it can be easily updated if required") -- reuses the
  // same overlay/panel shell, opened from the "Edit Template" link inside
  // openTicketNoteModal above. Saving here only updates the stored
  // template, not any order's own Ticket Note.
  async function openEditTemplateModal() {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel">
        <div class="history-modal-panel-header">
          <span>Edit Ticket Note Template</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <p class="status">Loading...</p>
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
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const body = overlay.querySelector('.history-modal-body');
    try {
      const template = await fetchJson('/api/contract-checks/templates/ticket_note', 'GET');
      body.innerHTML = `
        <label class="wsp-qa-modal-label">
          <span class="wsp-qa-modal-field-label">Name</span>
          <input type="text" class="wsp-field cc-edit-template-name-input" value="${escapeHtml(template.name)}" maxlength="100" />
        </label>
        <label class="wsp-qa-modal-label wsp-qa-modal-label--top">
          <span class="wsp-qa-modal-field-label">Content</span>
          <textarea class="wsp-field cc-edit-template-input" rows="12">${escapeHtml(template.content)}</textarea>
        </label>
        <p class="status error cc-edit-template-error" hidden></p>
        <div class="wsp-form-actions">
          <button type="button" class="button-link cc-edit-template-save-button">Save</button>
          <button type="button" class="cc-edit-template-cancel-button">Cancel</button>
        </div>
      `;
      overlay.querySelector('.cc-edit-template-cancel-button').addEventListener('click', close);
      const nameInput = overlay.querySelector('.cc-edit-template-name-input');
      const contentInput = overlay.querySelector('.cc-edit-template-input');
      overlay.querySelector('.cc-edit-template-save-button').addEventListener('click', async () => {
        const errorEl = overlay.querySelector('.cc-edit-template-error');
        errorEl.hidden = true;
        if (!nameInput.value.trim()) {
          errorEl.hidden = false;
          errorEl.textContent = 'Name is required.';
          return;
        }
        try {
          await fetchJson('/api/contract-checks/templates/ticket_note', 'PATCH', { name: nameInput.value.trim(), content: contentInput.value });
          close();
        } catch (err) {
          errorEl.hidden = false;
          errorEl.textContent = `Error: ${err.message}`;
        }
      });
      nameInput.focus();
    } catch (err) {
      body.innerHTML = `<p class="status error">Error loading template: ${escapeHtml(err.message)}</p>`;
    }
  }

  // Full audit trail -- same shape as Workshop's openHistoryModal()/
  // historyEntryHtml(), reusing the shared .history-modal-* overlay/panel.
  async function openHistoryModal(itemId, item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- History` : `Item #${itemId} -- History`;
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body"><p class="status">Loading...</p></div>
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
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    try {
      const data = await fetchJson(`/api/contract-checks/items/${itemId}/history`, 'GET');
      const body = overlay.querySelector('.history-modal-body');
      if (!data.history || data.history.length === 0) {
        body.innerHTML = '<p class="status">No history found.</p>';
        return;
      }
      body.innerHTML = `<ul class="history-modal-list">${data.history.map(historyEntryHtml).join('')}</ul>`;
    } catch (err) {
      overlay.querySelector('.history-modal-body').innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function historyEntryHtml(entry) {
    const label = FIELD_LABELS[entry.field] || entry.field;
    let changeText;
    if (TOGGLE_FIELD_SET.has(entry.field)) {
      changeText = `${escapeHtml(label)}: ${entry.newValue ? 'ON' : 'OFF'}`;
    } else if (entry.field === 'ticket_note') {
      // Multi-line content (the template text, most of the time) -- the
      // plain "old → new" single-line format every other text field uses
      // reads as a garbled run-on for this one, by request. Old/new shown
      // as their own preserved-whitespace blocks instead of side by side.
      const block = (value) =>
        value ? `<div class="cc-history-note-block">${escapeHtml(value)}</div>` : `<div class="cc-history-note-block cc-history-note-empty">(none)</div>`;
      changeText = `<div>${escapeHtml(label)}:</div><div class="cc-history-note-label">Before</div>${block(entry.oldValue)}<div class="cc-history-note-label">After</div>${block(entry.newValue)}`;
    } else {
      changeText = `${escapeHtml(label)}: ${escapeHtml(entry.oldValue || '(none)')} → ${escapeHtml(entry.newValue || '(none)')}`;
    }
    const when = `${escapeHtml(entry.changedByName)} -- ${escapeHtml(formatDateTime(entry.changedAt))}`;
    return `<li class="history-modal-entry"><div>${changeText}</div><div class="history-modal-when">${when}</div></li>`;
  }

  // No auto-load on mount, by request-following convention (same as Ingram
  // Orders/Subscriptions) -- this page only fetches when Refresh is
  // explicitly clicked. `lastData` still restores instantly on a
  // same-session re-mount.
  // This mount is now the active one -- see activeRender's own comment up
  // top.
  activeRender = render;

  if (lastData) render(lastData);

  // The "(IM: DD/MM/YYYY)" label, by request -- independent of the main
  // "no auto-load" convention above (lastData/Refresh), since this is
  // just a single cheap read of when sync.js (the "Check IM for More"
  // button, or the daily scheduled task) last actually ran, not the
  // page's own heavier ticket data. Always fetched fresh on mount,
  // regardless of lastData -- best-effort, same "silently show nothing
  // if it fails" reasoning every other small status fetch on this
  // dashboard already uses.
  fetchImLastSync();
  async function fetchImLastSync() {
    try {
      const res = await fetch('/api/contract-checks/sync-state');
      const data = await res.json();
      if (!res.ok) return;
      imLastSyncEl.textContent = data.lastRunAt ? `(IM: ${formatImDate(data.lastRunAt)})` : '';
    } catch {
      // Best-effort -- the label just stays blank if this fails.
    }
  }

  // DD/MM/YYYY HH:MM specifically, by request -- not toLocaleDateString()/
  // toLocaleTimeString()'s own locale-dependent ordering (which would show
  // MM/DD/YYYY and a 12-hour AM/PM clock for an en-US browser) -- AEST-
  // anchored (Australia/Brisbane, no DST in Queensland), same convention
  // formatDate() above already uses for a date-only value; this one's a
  // real timestamp (sync.js's own nowIso()), so it's genuinely a moment
  // that needs a timezone to resolve to a calendar date and time, not
  // just a label. hour12: false for a 24-hour HH:MM, not 12-hour + AM/PM.
  function formatImDate(iso) {
    const parts = new Intl.DateTimeFormat('en-AU', {
      timeZone: 'Australia/Brisbane',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(iso));
    const get = (type) => parts.find((p) => p.type === type).value;
    return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')}`;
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

  function capitalize(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString();
  }

  // Plain YYYY-MM-DD date (no time component) -- for pendingDate, a
  // calendar date (either parsed straight out of a description string or a
  // subscription's own renewalDate), not a real timestamp. Same
  // AEST-anchored convention Ingram Subscriptions/Orders already use.
  function formatDate(isoDateOnly) {
    if (!isoDateOnly) return '';
    return new Date(`${isoDateOnly}T00:00:00.000Z`).toLocaleDateString(undefined, { timeZone: 'Australia/Brisbane' });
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
