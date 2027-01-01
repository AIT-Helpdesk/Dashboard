export const id = 'orders-manager';
export const label = 'Orders Manager';

// Module-scope, not inside mount() -- same reasoning as every other tabbed
// page on this dashboard (at-status/client.js, etc): the shell tears down
// and re-mounts the DOM on every nav, but this module stays alive for the
// session, so each tab keeps its own already-fetched data across a nav
// away and back instead of re-fetching for free.
let activeTab = 'waitinggoods';
let lastWaitingGoodsData = null;
let lastQuotesData = null;
let lastSalesOrdersData = null;
let lastPurchaseOrdersData = null;
const lineCacheByPoId = new Map(); // poId -> lines array, cleared on Refresh

// Whether THIS viewer is the dashboard admin -- by request, the "Mark
// Received" override button is hidden from everyone else for now. Every
// route that can render it returns its own isAdmin (isDashboardAdmin(req)
// server-side, same convention the shell's own tab-page-client.js already
// uses), so one shared flag here, set by whichever response lands first,
// is enough -- no need to track it per-endpoint.
let isAdmin = false;
function noteAdminFlag(data) {
  if (typeof data?.isAdmin === 'boolean') isAdmin = data.isAdmin;
}

// Per-tab sort state, module-scope for the same reason as lastQuotesData
// etc. above -- survives a nav away and back. Each tab's table is always
// re-derived from its own full row array (lastXData.rows), never
// accumulated on top of whatever's currently rendered -- same
// click-to-sort/click-again-to-reverse convention as SaaS Alerts
// Customers' own sortState (packages/saasalerts-customers/client.js) and
// Live Health Scores'. Filtering stays this page's own pre-existing
// single Search box (server-side), not a per-column mechanism -- an
// earlier per-column filter-row version didn't match how any other page
// on this dashboard does it and looked out of place; dropped by request.
const tableState = {};
function getTableState(tabKey) {
  if (!tableState[tabKey]) tableState[tabKey] = { sortKey: null, sortDir: 1 };
  return tableState[tabKey];
}

// Applies this tab's current sort (if any column's been clicked) to
// `rows`. Returns `active: true` when a sort is in effect, so the caller
// knows to show every row instead of applying its own default recency
// split -- sorting by, say, Supplier should show every supplier, not just
// whichever happen to fall in the last 2 months.
function applySort(tabKey, rows, columns) {
  const state = getTableState(tabKey);
  if (!state.sortKey) return { rows, active: false };
  const col = columns.find((c) => c.key === state.sortKey);
  if (!col) return { rows, active: false };
  return { rows: [...rows].sort((a, b) => compareForSort(col, a, b) * state.sortDir), active: true };
}

// Nulls always sort to the end regardless of direction -- reversing the
// sort shouldn't make "missing data" jump to the top, which would read
// as more surprising than useful (same reasoning/shape as SaaS Alerts
// Customers' own compareForSort()). `numeric: true` makes a mixed
// alphanumeric column (ticket/order numbers) sort in natural rather than
// strict-lexicographic order.
function compareForSort(col, a, b) {
  const fn = col.sortValue || col.value;
  const av = fn(a);
  const bv = fn(b);
  const aMissing = av === null || av === undefined || av === '';
  const bMissing = bv === null || bv === undefined || bv === '';
  if (aMissing || bMissing) return aMissing && bMissing ? 0 : aMissing ? 1 : -1;
  if (typeof av === 'number' && typeof bv === 'number') return av - bv;
  return String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
}

// One sortable-header row, shared by every tab on this page -- exact same
// button-in-th shape as SaaS Alerts Customers' own sortableHeaderHtml()/
// .sac-sort-btn (and Live Health Scores' .lhs-sort-btn), just scoped
// under this page's own class per those pages' own convention. A column
// with sortable:false renders a plain <th> (no click target) -- used for
// button-only columns like "Orders"/"Lines" that have no underlying data
// value of their own.
function tableHeaderHtml(tabKey, columns) {
  const state = getTableState(tabKey);
  const headCells = columns
    .map((c) => {
      if (c.sortable === false) return `<th>${escapeHtml(c.label)}</th>`;
      const isActive = state.sortKey === c.key;
      const arrow = isActive ? (state.sortDir === 1 ? ' \u25B2' : ' \u25BC') : '';
      return `<th><button type="button" class="ordm-sort-btn${isActive ? ' ordm-sort-btn--active' : ''}" data-sort-key="${c.key}">${escapeHtml(c.label)}${arrow}</button></th>`;
    })
    .join('');
  return `<tr class="shaded-row">${headCells}</tr>`;
}

// Wires the sort buttons just rendered into `resultsEl` for one tab's
// table. `rerender` re-derives the whole table from that tab's own full
// row array (the same closure every render*() function already has over
// its own `rows` parameter) -- sort state lives here, not in the DOM, so
// a full re-render is always safe and correct, never accumulative.
function wireSortButtons(resultsEl, tabKey, rerender) {
  resultsEl.querySelectorAll('.ordm-sort-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const state = getTableState(tabKey);
      const key = btn.dataset.sortKey;
      if (state.sortKey === key) state.sortDir *= -1;
      else {
        state.sortKey = key;
        state.sortDir = 1;
      }
      rerender();
    });
  });
}

const TABS = [
  { key: 'waitinggoods', label: 'Waiting Goods' },
  { key: 'quotes', label: 'Quotes' },
  { key: 'salesorders', label: 'Sales Orders' },
  { key: 'purchaseorders', label: 'Purchase Orders' },
];

// One column spec per tab, driving tableHeaderHtml()/applySort() above.
// Column order here must match each row-html function's own <td> order
// exactly. Button-only columns (Orders/Lines/the Waiting Goods action
// column) carry sortable:false and no value -- they have nothing of
// their own to sort by.
const WAITING_GOODS_COLUMNS = [
  { key: 'ticketNumber', label: 'Ticket #', value: (r) => r.ticketNumber },
  { key: 'quoteNumber', label: 'Quote #', value: (r) => r.quoteNumber },
  { key: 'salesOrderNumber', label: 'SO #', value: (r) => r.salesOrderNumber },
  { key: 'orderNumber', label: 'PO #', value: (r) => r.orderNumber },
  { key: 'orders', label: 'Orders', sortable: false },
  { key: 'customerName', label: 'Client', value: (r) => r.customerName },
  { key: 'supplierName', label: 'Supplier', value: (r) => r.supplierName },
  { key: 'title', label: 'Item', value: (r) => r.title },
  { key: 'quantity', label: 'Ordered', value: (r) => r.quantity },
  { key: 'quantityReceived', label: 'Received', value: (r) => r.quantityReceived },
  { key: 'remaining', label: 'Remaining', value: (r) => r.remaining },
  { key: 'orderDate', label: 'Order Date', value: (r) => r.orderDate },
  { key: 'dueDate', label: 'Due', value: (r) => r.dueDate },
  { key: 'actions', label: '', sortable: false },
];

const QUOTE_COLUMNS = [
  { key: 'ticketNumber', label: 'Ticket #', value: (q) => q.ticketNumber },
  { key: 'quoteNumber', label: 'Quote #', value: (q) => q.quoteNumber },
  { key: 'salesOrderNumber', label: 'SO #', value: (q) => q.salesOrderNumber },
  { key: 'purchaseOrderNumbers', label: 'PO #', value: (q) => q.purchaseOrderNumbers },
  { key: 'orders', label: 'Orders', sortable: false },
  { key: 'title', label: 'Title', value: (q) => q.title },
  { key: 'customerName', label: 'Customer', value: (q) => q.customerName },
  { key: 'contactName', label: 'Contact', value: (q) => q.contactName },
  { key: 'statusLabel', label: 'Status', value: (q) => q.statusLabel },
  { key: 'deliveryTypeLabel', label: 'Delivery', value: (q) => q.deliveryTypeLabel },
  { key: 'expiryDate', label: 'Expiry', value: (q) => q.expiryDate },
  { key: 'createdDate', label: 'Created', value: (q) => q.createdDate },
];

const SALES_ORDER_COLUMNS = [
  { key: 'ticketNumber', label: 'Ticket #', value: (o) => o.ticketNumber },
  { key: 'quoteNumber', label: 'Quote #', value: (o) => o.quoteNumber },
  { key: 'orderNumber', label: 'SO #', value: (o) => o.orderNumber },
  { key: 'purchaseOrderNumbers', label: 'PO #', value: (o) => o.purchaseOrderNumbers },
  { key: 'orders', label: 'Orders', sortable: false },
  { key: 'customerName', label: 'Customer', value: (o) => o.customerName },
  { key: 'contactName', label: 'Contact', value: (o) => o.contactName },
  { key: 'statusLabel', label: 'Status', value: (o) => o.statusLabel },
  { key: 'fulfillmentStatusLabel', label: 'Fulfillment', value: (o) => o.fulfillmentStatusLabel },
  { key: 'orderDate', label: 'Order Date', value: (o) => o.orderDate },
];

const PURCHASE_ORDER_COLUMNS = [
  { key: 'ticketNumber', label: 'Ticket #', value: (po) => po.ticketNumber },
  { key: 'quoteNumber', label: 'Quote #', value: (po) => po.quoteNumber },
  { key: 'salesOrderNumber', label: 'SO #', value: (po) => po.salesOrderNumber },
  { key: 'orderNumber', label: 'PO #', value: (po) => po.orderNumber },
  { key: 'orders', label: 'Orders', sortable: false },
  { key: 'supplierName', label: 'Supplier', value: (po) => po.supplierName },
  { key: 'typeLabel', label: 'Type', value: (po) => po.typeLabel },
  { key: 'statusLabel', label: 'Status', value: (po) => po.statusLabel },
  { key: 'orderDate', label: 'Order Date', value: (po) => po.orderDate },
  { key: 'dueDate', label: 'Due', value: (po) => po.dueDate },
  { key: 'receivedDate', label: 'Received', value: (po) => po.receivedDate },
  { key: 'lines', label: 'Lines', sortable: false },
];

// By request: each tab's default (non-search) list only shows rows from
// the last 2 calendar months, with everything older collapsed behind a
// "Show N older" row at the bottom of the table -- these tabs can hold
// thousands of records, and most of the time only recent activity
// matters. A search is exempt (never filtered by date) since searching
// for an older order by number/customer/supplier should still find it.
function splitByRecency(rows, dateFn) {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 2);
  const recent = [];
  const older = [];
  for (const row of rows) {
    const raw = dateFn(row);
    const time = raw ? new Date(raw).getTime() : NaN;
    (!isNaN(time) && time >= cutoff.getTime() ? recent : older).push(row);
  }
  return { recent, older };
}

// Wires the "Show N older" row at the bottom of a table body -- reveals
// every row tagged .ordm-older-row within this render and removes itself.
function wireShowOlderButton(resultsEl) {
  const btn = resultsEl.querySelector('.ordm-show-older-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    resultsEl.querySelectorAll('.ordm-older-row').forEach((row) => {
      row.hidden = false;
    });
    btn.closest('tr').remove();
  });
}

function showOlderRowHtml(olderCount, colspan) {
  if (olderCount === 0) return '';
  return `<tr class="ordm-show-older-row"><td colspan="${colspan}"><button type="button" class="button-link button-link--small ordm-show-older-btn">Show ${olderCount} older result${olderCount === 1 ? '' : 's'}</button></td></tr>`;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' });
}

// Same "choice of Autotask or IT Glue" client-name-link convention already
// used by Contract Checks/Client Summary/Client Activity, by request (don't
// reinvent it): a real choice (data-name-menu, wired below) only when BOTH
// urls resolved, a plain direct link when just one did, plain text when
// neither did.
// `plainLink`: skips the Autotask-vs-IT-Glue dropdown choice (data-name-menu/
// wireNameMenus()) even when both URLs resolved, always linking straight to
// whichever is available (Autotask preferred). Needed for the Related
// Orders popup -- a real separate browser window (see
// openRelatedOrdersModal()), not more DOM in the main page -- since
// wireNameMenus()'s click handler calls the main page's own global
// window.showNavContextMenu(), which renders the menu into the MAIN
// window's document regardless of which window's link was actually
// clicked; there's no main-page DOM node to point it at from inside a
// separate window, so the dropdown variant isn't usable there at all.
function customerCellHtml(name, companyUrl, itGlueOrgUrl, plainLink = false) {
  const text = escapeHtml(name || '—');
  if (!companyUrl && !itGlueOrgUrl) return text;
  if (companyUrl && itGlueOrgUrl && !plainLink) {
    return `<a href="${escapeHtml(companyUrl)}" data-name-menu="1" data-autotask-url="${escapeHtml(companyUrl)}" data-itglue-url="${escapeHtml(itGlueOrgUrl)}">${text}</a>`;
  }
  const url = companyUrl || itGlueOrgUrl;
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${text}</a>`;
}

// Wires every data-name-menu link rendered within `container` -- a no-op
// where customerCellHtml() above rendered the plain-link or plain-text
// variant instead (same convention as those other pages' own
// wireClientNameMenu()).
function wireNameMenus(container) {
  container.querySelectorAll('a[data-name-menu]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      window.showNavContextMenu(e.clientX, e.clientY, [
        { label: 'Autotask', onClick: () => window.open(link.dataset.autotaskUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
        { label: 'IT Glue', onClick: () => window.open(link.dataset.itglueUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
      ], { compact: true });
    });
  });
}

function ticketNumberCellHtml(ticketNumber, ticketUrl, ticketStatus) {
  if (!ticketNumber) return '—';
  const statusHtml = ticketStatus ? `<span class="cell-subtext">${escapeHtml(ticketStatus)}</span>` : '';
  if (!ticketUrl) return `${escapeHtml(ticketNumber)}${statusHtml}`;
  return `<a href="${escapeHtml(ticketUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(ticketNumber)}</a>${statusHtml}`;
}

// Deep link into Quote Manager's own web app for a Quote #/Order # cell --
// own-record cells always have a number; cross-referenced ones (e.g. a
// Quote row's own "SO #" column) can be '—' when there's no linked record.
function qmLinkHtml(text, url) {
  if (!text) return '—';
  if (!url) return escapeHtml(text);
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(text)}</a>`;
}

// A Quote/Sales Order's own "PO #" column can hold more than one Purchase
// Order (split across suppliers) -- each gets its own link, comma-joined.
function qmLinksHtml(links) {
  if (!links || links.length === 0) return '—';
  return links.map((l) => qmLinkHtml(l.number, l.qmUrl)).join(', ');
}

// Status/fulfillment text colour -- reuses the dashboard-wide
// .cell-flag-red/green/blue/orange classes (confirmed already defined in
// packages/shell/public/styles.css, used by many other pages) rather than
// inventing new one-off classes for this page.
function flagClassFor(kind, rawStatus) {
  if (kind === 'quote') {
    if (rawStatus === 90) return 'cell-flag-red'; // Declined
    if (rawStatus === 5 || rawStatus === 3) return 'cell-flag-green'; // Approved / Won
    if (rawStatus === 4) return 'cell-flag-orange'; // Pending Approval
    return '';
  }
  if (kind === 'salesorder') {
    if (rawStatus === 90) return 'cell-flag-red'; // Cancelled
    if (rawStatus === 2) return 'cell-flag-green'; // Approved
    if (rawStatus === 3) return 'cell-flag-blue'; // Processed
    return '';
  }
  if (kind === 'fulfillment') {
    if (rawStatus === 1) return 'cell-flag-green'; // Fulfilled
    if (rawStatus === 2) return 'cell-flag-orange'; // Partial
    return '';
  }
  if (kind === 'purchaseorder') {
    if (rawStatus === 90) return 'cell-flag-red'; // Cancelled
    if (rawStatus === 2) return 'cell-flag-green'; // Received
    if (rawStatus === 1) return 'cell-flag-blue'; // Approved (sent, awaiting arrival)
    return '';
  }
  return '';
}

function statusCellHtml(kind, rawStatus, labelText) {
  const cls = flagClassFor(kind, rawStatus);
  return `<span${cls ? ` class="${cls}"` : ''}>${escapeHtml(labelText || '—')}</span>`;
}

export function mount(container) {
  container.classList.add('ordm-page');
  container.innerHTML = `
    <header class="page-header">
      <h1>Orders Manager</h1>
    </header>
    <div id="ordm-tabs" class="rmmf-tabs"></div>
    <div class="date-form">
      <label for="ordm-search">Search</label>
      <input type="text" id="ordm-search" placeholder="Customer, supplier, order #..." />
      <button type="button" id="ordm-search-button">Search</button>
      <button type="button" id="ordm-refresh-button">Refresh</button>
    </div>
    <p id="ordm-status" class="status">Loading...</p>
    <p id="ordm-summary" class="summary" hidden></p>
    <div id="ordm-results" class="results"></div>
  `;

  const tabsEl = container.querySelector('#ordm-tabs');
  const searchEl = container.querySelector('#ordm-search');
  const searchButton = container.querySelector('#ordm-search-button');
  const refreshButton = container.querySelector('#ordm-refresh-button');
  const statusEl = container.querySelector('#ordm-status');
  const summaryEl = container.querySelector('#ordm-summary');
  const resultsEl = container.querySelector('#ordm-results');

  function currentEndpoint(force) {
    const base =
      activeTab === 'waitinggoods'
        ? '/api/orders-manager/waiting-goods'
        : activeTab === 'quotes'
          ? '/api/orders-manager/quotes'
          : activeTab === 'salesorders'
            ? '/api/orders-manager/salesorders'
            : '/api/orders-manager/purchaseorders';
    const params = new URLSearchParams();
    if (searchEl.value.trim()) params.set('search', searchEl.value.trim());
    if (force) params.set('force', 'true');
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }
  function currentLastData() {
    if (activeTab === 'waitinggoods') return lastWaitingGoodsData;
    if (activeTab === 'quotes') return lastQuotesData;
    if (activeTab === 'salesorders') return lastSalesOrdersData;
    return lastPurchaseOrdersData;
  }
  function setLastData(data) {
    noteAdminFlag(data);
    if (activeTab === 'waitinggoods') lastWaitingGoodsData = data;
    else if (activeTab === 'quotes') lastQuotesData = data;
    else if (activeTab === 'salesorders') lastSalesOrdersData = data;
    else lastPurchaseOrdersData = data;
  }

  function renderTabs() {
    tabsEl.innerHTML = TABS.map((t) => `<button type="button" class="rmmf-tab${t.key === activeTab ? ' rmmf-tab--active' : ''}" data-tab-key="${t.key}">${escapeHtml(t.label)}</button>`).join('');
    tabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tabKey === activeTab) return;
        activeTab = btn.dataset.tabKey;
        // Bumping here too (not just inside load()) matters even on a
        // cache-hit switch (no new fetch started): it invalidates any
        // still-in-flight fetch from the tab just left, so its eventual
        // response can't land on top of the tab just switched to -- see
        // load()'s own comment on the bug this guards against.
        loadGeneration += 1;
        renderTabs();
        const existing = currentLastData();
        if (existing) render(existing);
        else load(false);
      });
    });
  }

  // Guards against a stale fetch resolving after a newer one started (e.g.
  // switching tabs, or hitting Refresh twice) -- without this, whichever
  // request happens to resolve LAST wins, even if it was for a
  // since-abandoned tab, and gets stored/rendered under the CURRENT
  // activeTab via setLastData()/render() (both of which read activeTab at
  // call time, not at fetch-start time). Confirmed live (Jan 2027): the
  // default 'quotes' tab's own slow fetch resolving after the user had
  // already switched to the new, much faster 'waitinggoods' tab caused
  // quote rows to render through the Waiting Goods table.
  let loadGeneration = 0;

  async function load(force) {
    const myGeneration = ++loadGeneration;
    refreshButton.disabled = true;
    searchButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Loading...';
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';
    if (force) lineCacheByPoId.clear();

    try {
      const res = await fetch(currentEndpoint(force));
      const data = await res.json();
      if (myGeneration !== loadGeneration) return; // superseded by a newer load
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      data.isSearch = !!searchEl.value.trim();
      setLastData(data);
      render(data);
    } catch (err) {
      if (myGeneration !== loadGeneration) return;
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      if (myGeneration === loadGeneration) {
        refreshButton.disabled = false;
        searchButton.disabled = false;
      }
    }
  }

  refreshButton.addEventListener('click', () => load(true));
  searchButton.addEventListener('click', () => load(false));
  searchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') load(false);
  });

  function render(data) {
    statusEl.hidden = true;
    summaryEl.hidden = false;
    const asOfPhrase = data.asOf ? ` (as of ${new Date(data.asOf).toLocaleTimeString('en-AU')})` : '';
    summaryEl.textContent = `${data.totalCount} record${data.totalCount === 1 ? '' : 's'}${asOfPhrase}.`;

    if (data.totalCount === 0) {
      resultsEl.innerHTML = '<p class="status">No records match.</p>';
      return;
    }
    if (activeTab === 'waitinggoods') renderWaitingGoods(data.rows);
    else if (activeTab === 'quotes') renderQuotes(data.rows, data.isSearch);
    else if (activeTab === 'salesorders') renderSalesOrders(data.rows, data.isSearch);
    else renderPurchaseOrders(data.rows, data.isSearch);
  }

  // One row per outstanding PO line, across every Approved PO (see
  // server.js's own /waiting-goods route). No recency split here, unlike
  // every other tab -- the whole point is surfacing old outstanding
  // orders, so hiding anything behind "Show older" would defeat it.
  //
  // "Orders" column right after PO # -- same relatedButtonHtml()/
  // wireRelatedButtons()/openRelatedOrdersModal() every other tab already
  // uses, not a separate mechanism. A PO whose lines have never been
  // fetched on this environment (r.linesUnknown) gets a placeholder row
  // instead of item/quantity detail -- opening Orders for it fetches and
  // shows the real lines there (same as it does for any other PO).
  function waitingGoodsRowHtml(r) {
    const markBtn = isAdmin ? `<button type="button" class="button-link button-link--small ordm-waiting-mark-btn" data-po-id="${r.poId}">Mark Received</button>` : '';
    const itemCellsHtml = r.linesUnknown
      ? `<td colspan="4" class="status ordm-lines-unknown-cell">Lines not yet checked on this copy of the dashboard -- open Orders to check now.</td>`
      : `
        <td>${escapeHtml(r.title)}${r.description ? `<span class="cell-subtext">${escapeHtml(r.description)}</span>` : ''}</td>
        <td>${r.quantity}</td>
        <td>${r.quantityReceived}</td>
        <td><span class="cell-flag-red">${r.remaining}</span></td>
      `;
    return `
      <tr data-waiting-po-id="${r.poId}">
        <td class="ticket-number">${ticketNumberCellHtml(r.ticketNumber, r.ticketUrl, r.ticketStatus)}</td>
        <td class="ticket-number">${qmLinkHtml(r.quoteNumber, r.quoteQmUrl)}</td>
        <td class="ticket-number">${qmLinkHtml(r.salesOrderNumber, r.salesOrderQmUrl)}</td>
        <td class="ticket-number">${qmLinkHtml(r.orderNumber, r.qmUrl)}</td>
        <td>${relatedButtonHtml('purchaseorders', r.poId, r.orderNumber)}</td>
        <td>${customerCellHtml(r.customerName, r.companyUrl, r.itGlueOrgUrl)}</td>
        <td>${escapeHtml(r.supplierName || '—')}</td>
        ${itemCellsHtml}
        <td>${formatDate(r.orderDate)}</td>
        <td>${formatDate(r.dueDate)}</td>
        <td>${markBtn}</td>
      </tr>`;
  }

  // "Mark Received" here applies the same local-only, whole-PO override
  // as the main Purchase Orders tab's own toolbar
  // (markReceivedToolbarHtml()/wireMarkReceivedButtons()) -- clicking it
  // removes every row for that PO from THIS list at once, since the
  // override covers every line on the PO, not just the one clicked.
  function renderWaitingGoods(rows) {
    const { rows: sorted } = applySort('waitinggoods', rows, WAITING_GOODS_COLUMNS);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>${tableHeaderHtml('waitinggoods', WAITING_GOODS_COLUMNS)}</thead>
          <tbody>
            ${sorted.map((r) => waitingGoodsRowHtml(r)).join('')}
          </tbody>
        </table>
      </div>
    `;
    wireNameMenus(resultsEl);
    wireSortButtons(resultsEl, 'waitinggoods', () => renderWaitingGoods(rows));
    wireRelatedButtons(resultsEl);
    resultsEl.querySelectorAll('.ordm-waiting-mark-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const poId = Number(btn.dataset.poId);
        btn.disabled = true;
        btn.textContent = 'Marking...';
        try {
          const res = await fetch(`/api/orders-manager/purchaseorders/${poId}/received-override`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ received: true }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          lineCacheByPoId.set(poId, data.lines);
          resultsEl.querySelectorAll(`tr[data-waiting-po-id="${poId}"]`).forEach((row) => row.remove());
          if (lastWaitingGoodsData) {
            lastWaitingGoodsData.rows = lastWaitingGoodsData.rows.filter((r) => r.poId !== poId);
            lastWaitingGoodsData.totalCount = lastWaitingGoodsData.rows.length;
            if (activeTab === 'waitinggoods') summaryEl.textContent = `${lastWaitingGoodsData.totalCount} record${lastWaitingGoodsData.totalCount === 1 ? '' : 's'}.`;
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = `Error: ${err.message}`;
        }
      });
    });
  }

  // Shared by the "Orders" button on all three tabs -- data-related-kind
  // matches the server's own /quotes|salesorders|purchaseorders/:id/related
  // route for whichever row this button sits on, so one click handler
  // (wireRelatedButtons() below) and one modal function cover all three,
  // rather than three near-identical copies.
  function relatedButtonHtml(kind, id, label) {
    return `<button type="button" class="button-link button-link--small ordm-related-btn" data-related-kind="${kind}" data-related-id="${id}" data-related-label="${escapeHtml(label)}">View</button>`;
  }
  function wireRelatedButtons(resultsEl) {
    resultsEl.querySelectorAll('.ordm-related-btn').forEach((btn) => {
      btn.addEventListener('click', () => openRelatedOrdersModal(btn.dataset.relatedKind, Number(btn.dataset.relatedId), btn.dataset.relatedLabel));
    });
  }

  function quoteRowHtml(q, isOlder) {
    return `
      <tr${isOlder ? ' class="ordm-older-row" hidden' : ''}>
        <td class="ticket-number">${ticketNumberCellHtml(q.ticketNumber, q.ticketUrl, q.ticketStatus)}</td>
        <td class="ticket-number">${qmLinkHtml(q.quoteNumber, q.qmUrl)}</td>
        <td class="ticket-number">${qmLinkHtml(q.salesOrderNumber, q.salesOrderQmUrl)}</td>
        <td class="ticket-number">${qmLinksHtml(q.purchaseOrderLinks)}</td>
        <td>${relatedButtonHtml('quotes', q.id, q.quoteNumber)}</td>
        <td>${escapeHtml(q.title)}</td>
        <td>${customerCellHtml(q.customerName, q.companyUrl, q.itGlueOrgUrl)}</td>
        <td>${escapeHtml(q.contactName)}</td>
        <td>${statusCellHtml('quote', q.status, q.statusLabel)}</td>
        <td>${escapeHtml(q.deliveryTypeLabel)}</td>
        <td>${formatDate(q.expiryDate)}</td>
        <td>${formatDate(q.createdDate)}</td>
      </tr>`;
  }

  function renderQuotes(rows, isSearch) {
    const { rows: sortedRows, active } = applySort('quotes', rows, QUOTE_COLUMNS);
    const { recent, older } = isSearch || active ? { recent: sortedRows, older: [] } : splitByRecency(sortedRows, (q) => q.createdDate);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>${tableHeaderHtml('quotes', QUOTE_COLUMNS)}</thead>
          <tbody>
            ${recent.map((q) => quoteRowHtml(q, false)).join('')}
            ${older.map((q) => quoteRowHtml(q, true)).join('')}
            ${showOlderRowHtml(older.length, QUOTE_COLUMNS.length)}
          </tbody>
        </table>
      </div>
    `;

    wireRelatedButtons(resultsEl);
    wireShowOlderButton(resultsEl);
    wireNameMenus(resultsEl);
    wireSortButtons(resultsEl, 'quotes', () => renderQuotes(rows, isSearch));
  }

  // The "Orders" button on all three tabs, by request -- the matching
  // Quote/Sales Order/Purchase Order(s) for whichever row was clicked,
  // rather than making someone cross-reference order/quote numbers by
  // hand across tabs. `kind` is whichever of
  // quotes/salesorders/purchaseorders the row belongs to -- the server
  // resolves the other two from there (see server.js's own
  // buildRelatedOrdersPayload()). Fetched on demand (not part of the base
  // list for any tab) since most rows are looked at far more often than
  // they're drilled into this way.
  //
  // A real browser window (window.open()), not the shared history-modal-
  // overlay/-panel popup every other page on this dashboard uses -- by
  // request ("non-modal so that it can be resized and moved"), same
  // reasoning/shape as Helpdesk Mailbox's own Learned Rules window
  // (openRulesManagementModal(), helpdesk-mailbox/client.js): native move/
  // resize/minimise, no backdrop to click through, and it can sit
  // alongside the main dashboard instead of blocking it. Fixed window name
  // ('ordmRelatedOrdersWindow') so opening it again (even for a different
  // row) reuses the same window rather than spawning a new one each time.
  //
  // customerCellHtml() is called with plainLink:true throughout
  // relatedOrdersHtml() -- its normal Autotask-vs-IT-Glue dropdown choice
  // (wireNameMenus()) calls the MAIN page's global window.showNavContext-
  // Menu(), which always renders into the MAIN window's own document; from
  // inside this separate window there's no main-page DOM node to point it
  // at, so that variant isn't usable here at all -- see customerCellHtml()'s
  // own comment.
  async function openRelatedOrdersModal(kind, id, label) {
    const win = window.open('', 'ordmRelatedOrdersWindow', 'width=1100,height=800,resizable=yes,scrollbars=yes');
    if (!win) {
      alert('Could not open the Related Orders window -- check your browser is not blocking popups for this site.');
      return;
    }
    const winDoc = win.document;
    winDoc.title = `Related Orders -- ${label}`;
    const link = winDoc.createElement('link');
    link.rel = 'stylesheet';
    // Resolved against THIS window's own location, not left as a bare
    // "/styles.css" -- a blank window.open() target's base URI for
    // resolving an absolute path isn't reliably the opener's origin in
    // every browser, so this computes the real absolute URL up front.
    link.href = new URL('/styles.css', window.location.href).href;
    winDoc.head.appendChild(link);
    winDoc.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') || '');
    winDoc.body.style.margin = '0';
    winDoc.body.innerHTML = `
      <div class="hdm-rules-window-header"><h1>Related Orders -- ${escapeHtml(label)}</h1></div>
      <div class="hdm-rules-window-body ordm-related-window-body"><p class="status">Loading...</p></div>
    `;
    const body = winDoc.querySelector('.hdm-rules-window-body');
    win.focus();

    try {
      const res = await fetch(`/api/orders-manager/${kind}/${id}/related`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      noteAdminFlag(data);
      body.innerHTML = relatedOrdersHtml(data);
      wireMarkReceivedButtons(body);
    } catch (err) {
      body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function relatedOrdersHtml(data) {
    const q = data.quote;
    const so = data.salesOrder;
    const purchaseOrders = data.purchaseOrders || [];

    const quoteHtml = q
      ? `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead><tr class="shaded-row"><th>Ticket #</th><th>Quote #</th><th>Title</th><th>Customer</th><th>Contact</th><th>Status</th><th>Delivery</th><th>Expiry</th><th>Created</th></tr></thead>
          <tbody>
            <tr>
              <td class="ticket-number">${ticketNumberCellHtml(q.ticketNumber, q.ticketUrl, q.ticketStatus)}</td>
              <td class="ticket-number">${qmLinkHtml(q.quoteNumber, q.qmUrl)}</td>
              <td>${escapeHtml(q.title)}</td>
              <td>${customerCellHtml(q.customerName, q.companyUrl, q.itGlueOrgUrl, true)}</td>
              <td>${escapeHtml(q.contactName)}</td>
              <td>${statusCellHtml('quote', q.status, q.statusLabel)}</td>
              <td>${escapeHtml(q.deliveryTypeLabel)}</td>
              <td>${formatDate(q.expiryDate)}</td>
              <td>${formatDate(q.createdDate)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="ordm-related-items-indent">${linesTableHtml(q.lines || [], false, q.status === 3 ? 'Item/s Selected' : 'Item')}</div>`
      : '<p class="status">Quote not found.</p>';

    const salesOrderHtml = so
      ? `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead><tr class="shaded-row"><th>Ticket #</th><th>Order #</th><th>Customer</th><th>Status</th><th>Fulfillment</th><th>Order Date</th></tr></thead>
          <tbody>
            <tr>
              <td class="ticket-number">${ticketNumberCellHtml(so.ticketNumber, so.ticketUrl, so.ticketStatus)}</td>
              <td class="ticket-number">${qmLinkHtml(so.orderNumber, so.qmUrl)}</td>
              <td>${customerCellHtml(so.customerName, so.companyUrl, so.itGlueOrgUrl, true)}</td>
              <td>${statusCellHtml('salesorder', so.status, so.statusLabel)}</td>
              <td>${statusCellHtml('fulfillment', so.fulfillmentStatus, so.fulfillmentStatusLabel)}</td>
              <td>${formatDate(so.orderDate)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="ordm-related-items-indent">${linesTableHtml(so.lines || [], false)}</div>`
      : '<p class="status">No linked Sales Order yet.</p>';

    const purchaseOrdersHtml =
      purchaseOrders.length > 0
        ? purchaseOrders
            .map(
              (po) => `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead><tr class="shaded-row"><th>Ticket #</th><th>Order #</th><th>Supplier</th><th>Type</th><th>Status</th><th>Order Date</th><th>Due</th><th>Received</th></tr></thead>
          <tbody>
              <tr>
                <td class="ticket-number">${ticketNumberCellHtml(po.ticketNumber, po.ticketUrl, po.ticketStatus)}</td>
                <td class="ticket-number">${qmLinkHtml(po.orderNumber, po.qmUrl)}</td>
                <td>${customerCellHtml(po.supplierName, po.companyUrl, po.itGlueOrgUrl, true)}</td>
                <td>${escapeHtml(po.typeLabel)}</td>
                <td>${statusCellHtml('purchaseorder', po.status, po.statusLabel)}</td>
                <td>${formatDate(po.orderDate)}</td>
                <td>${formatDate(po.dueDate)}</td>
                <td>${formatDate(po.receivedDate)}</td>
              </tr>
          </tbody>
        </table>
      </div>
      <div class="ordm-related-items-indent" data-po-lines-container="${po.id}">${linesTableHtml(po.lines || [], true, 'Item', po.id)}</div>`
            )
            .join('')
        : '<p class="status">No linked Purchase Orders yet.</p>';

    return `
      <h3 class="at-status-presets-heading">Quote</h3>
      ${quoteHtml}
      <h3 class="at-status-presets-heading">Sales Order</h3>
      ${salesOrderHtml}
      <h3 class="at-status-presets-heading">Purchase Order${purchaseOrders.length === 1 ? '' : 's'}</h3>
      ${purchaseOrdersHtml}
    `;
  }

  function salesOrderRowHtml(o, isOlder) {
    return `
      <tr${isOlder ? ' class="ordm-older-row" hidden' : ''}>
        <td class="ticket-number">${ticketNumberCellHtml(o.ticketNumber, o.ticketUrl, o.ticketStatus)}</td>
        <td class="ticket-number">${qmLinkHtml(o.quoteNumber, o.quoteQmUrl)}</td>
        <td class="ticket-number">${qmLinkHtml(o.orderNumber, o.qmUrl)}</td>
        <td class="ticket-number">${qmLinksHtml(o.purchaseOrderLinks)}</td>
        <td>${relatedButtonHtml('salesorders', o.id, o.orderNumber)}</td>
        <td>${customerCellHtml(o.customerName, o.companyUrl, o.itGlueOrgUrl)}</td>
        <td>${escapeHtml(o.contactName)}</td>
        <td>${statusCellHtml('salesorder', o.status, o.statusLabel)}</td>
        <td>${statusCellHtml('fulfillment', o.fulfillmentStatus, o.fulfillmentStatusLabel)}</td>
        <td>${formatDate(o.orderDate)}</td>
      </tr>`;
  }

  function renderSalesOrders(rows, isSearch) {
    const { rows: sortedRows, active } = applySort('salesorders', rows, SALES_ORDER_COLUMNS);
    const { recent, older } = isSearch || active ? { recent: sortedRows, older: [] } : splitByRecency(sortedRows, (o) => o.orderDate || o.createdDate);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>${tableHeaderHtml('salesorders', SALES_ORDER_COLUMNS)}</thead>
          <tbody>
            ${recent.map((o) => salesOrderRowHtml(o, false)).join('')}
            ${older.map((o) => salesOrderRowHtml(o, true)).join('')}
            ${showOlderRowHtml(older.length, SALES_ORDER_COLUMNS.length)}
          </tbody>
        </table>
      </div>
    `;
    wireRelatedButtons(resultsEl);
    wireShowOlderButton(resultsEl);
    wireNameMenus(resultsEl);
    wireSortButtons(resultsEl, 'salesorders', () => renderSalesOrders(rows, isSearch));
  }

  function purchaseOrderRowHtml(po, isOlder) {
    return `
      <tr data-po-id="${po.id}" class="ordm-po-row${isOlder ? ' ordm-older-row' : ''}"${isOlder ? ' hidden' : ''}>
        <td class="ticket-number">${ticketNumberCellHtml(po.ticketNumber, po.ticketUrl, po.ticketStatus)}</td>
        <td class="ticket-number">${qmLinkHtml(po.quoteNumber, po.quoteQmUrl)}</td>
        <td class="ticket-number">${qmLinkHtml(po.salesOrderNumber, po.salesOrderQmUrl)}</td>
        <td class="ticket-number">${qmLinkHtml(po.orderNumber, po.qmUrl)}</td>
        <td>${relatedButtonHtml('purchaseorders', po.id, po.orderNumber)}</td>
        <td>${customerCellHtml(po.supplierName, po.companyUrl, po.itGlueOrgUrl)}</td>
        <td>${escapeHtml(po.typeLabel)}</td>
        <td>${statusCellHtml('purchaseorder', po.status, po.statusLabel)}</td>
        <td>${formatDate(po.orderDate)}</td>
        <td>${formatDate(po.dueDate)}</td>
        <td>${formatDate(po.receivedDate)}</td>
        <td><button type="button" class="button-link button-link--small ordm-lines-toggle" data-po-id="${po.id}">View</button></td>
      </tr>
      <tr class="ordm-lines-row" data-po-lines-for="${po.id}" hidden><td colspan="12" data-po-lines-container="${po.id}"></td></tr>`;
  }

  // Purchase Orders get an extra "Lines" column -- click to expand an
  // inline sub-row showing the goods-arrival detail (quantity vs
  // quantityReceived per line), fetched on demand and cached per PO id
  // (cleared on Refresh) -- the base Purchase Orders list itself never
  // carries line-level data (see server.js's own comment on why). Its
  // sibling .ordm-lines-row is deliberately left untagged by recency --
  // it already starts `hidden` regardless, and only "Show older" needs
  // to know about the main .ordm-po-row; the lines row's own visibility
  // stays entirely owned by its "View"/"Hide" toggle (toggleLines()).
  function renderPurchaseOrders(rows, isSearch) {
    const { rows: sortedRows, active } = applySort('purchaseorders', rows, PURCHASE_ORDER_COLUMNS);
    const { recent, older } = isSearch || active ? { recent: sortedRows, older: [] } : splitByRecency(sortedRows, (po) => po.orderDate || po.createdDate);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>${tableHeaderHtml('purchaseorders', PURCHASE_ORDER_COLUMNS)}</thead>
          <tbody>
            ${recent.map((po) => purchaseOrderRowHtml(po, false)).join('')}
            ${older.map((po) => purchaseOrderRowHtml(po, true)).join('')}
            ${showOlderRowHtml(older.length, PURCHASE_ORDER_COLUMNS.length)}
          </tbody>
        </table>
      </div>
    `;
    wireRelatedButtons(resultsEl);
    wireSortButtons(resultsEl, 'purchaseorders', () => renderPurchaseOrders(rows, isSearch));

    resultsEl.querySelectorAll('.ordm-lines-toggle').forEach((btn) => {
      btn.addEventListener('click', () => toggleLines(btn));
    });
    wireShowOlderButton(resultsEl);
    wireNameMenus(resultsEl);
  }

  async function toggleLines(btn) {
    const poId = Number(btn.dataset.poId);
    const linesRow = resultsEl.querySelector(`tr[data-po-lines-for="${poId}"]`);
    const cell = linesRow.querySelector('td');
    if (!linesRow.hidden) {
      linesRow.hidden = true;
      btn.textContent = 'View';
      return;
    }
    linesRow.hidden = false;
    btn.textContent = 'Hide';
    if (lineCacheByPoId.has(poId)) {
      cell.innerHTML = linesTableHtml(lineCacheByPoId.get(poId), true, 'Item', poId);
      wireMarkReceivedButtons(cell);
      return;
    }
    cell.innerHTML = '<span class="status">Loading lines...</span>';
    try {
      const res = await fetch(`/api/orders-manager/purchaseorders/${poId}/lines`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      noteAdminFlag(data);
      lineCacheByPoId.set(poId, data.lines);
      cell.innerHTML = linesTableHtml(data.lines, true, 'Item', poId);
      wireMarkReceivedButtons(cell);
    } catch (err) {
      cell.innerHTML = `<span class="status error">Error: ${escapeHtml(err.message)}</span>`;
    }
  }

  // showArrival defaults on for Purchase Order lines (the only level that
  // actually carries quantityReceived -- see the arrival-derivation
  // comment below); the Related Orders popup passes false for Quote/Sales
  // Order lines, which have quantity/price but no receiving concept of
  // their own. `poId` is only given for PO lines (showArrival) -- it
  // drives the local "mark received" override toolbar below, which
  // needs to know which PO to write the override against.
  //
  // locallyMarkedReceived (see db.js's own comment) is a LOCAL-ONLY
  // override -- Kaseya Quote Manager's own vendor API is read-only
  // everywhere, so this is never a real vendor-confirmed receipt. Labelled
  // "Received (local)" and tooltipped, rather than rendered identically to
  // a real "Received", so it's never mistaken for one.
  function linesTableHtml(lines, showArrival = true, itemHeaderLabel = 'Item', poId = null) {
    const toolbarHtml = showArrival && poId && lines.length > 0 ? markReceivedToolbarHtml(poId, lines) : '';
    if (lines.length === 0) return `${toolbarHtml}<p class="status">No lines on this order.</p>`;
    return `
      ${toolbarHtml}
      <table class="ordm-table ordm-lines-table">
        <thead>
          <tr class="shaded-row"><th>#</th><th>${escapeHtml(itemHeaderLabel)}</th><th>${showArrival ? 'Qty Ordered' : 'Qty'}</th>${showArrival ? '<th>Qty Received</th><th>Arrival</th>' : ''}</tr>
        </thead>
        <tbody>
          ${lines
            .map((l) => {
              const ordered = l.quantity ?? 0;
              const itemCell = `${escapeHtml(l.title)}${l.description ? `<span class="cell-subtext">${escapeHtml(l.description)}</span>` : ''}`;
              if (!showArrival) {
                return `
            <tr>
              <td>${l.lineNumber ?? ''}</td>
              <td>${itemCell}</td>
              <td>${ordered}</td>
            </tr>`;
              }
              const received = l.quantityReceived ?? 0;
              // Confirmed against the real swagger spec: PurchaseOrderLine
              // has no explicit "fully received" flag of its own -- this
              // compares the two quantity fields directly rather than
              // relying on the parent PO's own status (which is a single
              // value across every line on the order). A local override
              // wins over that real comparison, by request.
              let arrivalLabel = received <= 0 ? 'Awaiting' : received < ordered ? 'Partial' : 'Received';
              let arrivalClass = received <= 0 ? 'cell-flag-red' : received < ordered ? 'cell-flag-orange' : 'cell-flag-green';
              let arrivalTitle = '';
              if (l.locallyMarkedReceived) {
                arrivalLabel = 'Received (local)';
                arrivalClass = 'cell-flag-green';
                arrivalTitle = ' title="Marked received manually in this dashboard -- not confirmed in Kaseya Quote Manager itself (its API is read-only)"';
              }
              return `
            <tr>
              <td>${l.lineNumber ?? ''}</td>
              <td>${itemCell}</td>
              <td>${ordered}</td>
              <td>${received}</td>
              <td><span class="${arrivalClass}"${arrivalTitle}>${arrivalLabel}</span></td>
            </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  // One toggle button per PO's lines, not per line -- by request ("mark
  // all goods on POs... to Received"), the PO is the unit this is about,
  // and per-line granularity wasn't asked for. Wrapped in a div keyed by
  // poId so a click handler can replace just this block after the PUT
  // succeeds, whether it's sitting in the main Purchase Orders tab's
  // lazy-loaded lines cell or inside the Related Orders popup (which can
  // show more than one PO's lines at once).
  function markReceivedToolbarHtml(poId, lines) {
    if (!isAdmin) return '';
    const allOverridden = lines.every((l) => l.locallyMarkedReceived);
    return `
      <div class="ordm-mark-received-toolbar">
        <button type="button" class="button-link button-link--small ordm-mark-received-btn" data-po-id="${poId}" data-action="${allOverridden ? 'clear' : 'set'}">
          ${allOverridden ? 'Clear Local "Received" Override' : 'Mark All Received (local only)'}
        </button>
        <span class="ordm-mark-received-error status error" hidden></span>
      </div>
    `;
  }

  // Finds the one element holding this PO's own linesTableHtml() output --
  // either `root` itself (the main Purchase Orders tab's lazy-loaded lines
  // <td>, already tagged with this attribute in purchaseOrderRowHtml) or a
  // descendant of it (the Related Orders popup, which wraps each linked
  // PO's block the same way -- see relatedOrdersHtml()). querySelector
  // never matches the element it's called on, so both cases need checking.
  function findPoLinesContainer(root, poId) {
    const selector = `[data-po-lines-container="${poId}"]`;
    return root.matches?.(selector) ? root : root.querySelector(selector);
  }

  // Shared by both the main Purchase Orders tab (lines cell) and the
  // Related Orders popup (one container per linked PO) -- re-renders just
  // that PO's own lines block in place after the override PUT succeeds,
  // and keeps the lazy-load cache (lineCacheByPoId) in step so re-opening
  // "View" later doesn't show stale data. `root` is whatever scope the
  // caller wired from (the lines <td> itself, or the whole popup body).
  function wireMarkReceivedButtons(root) {
    root.querySelectorAll('.ordm-mark-received-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const poId = Number(btn.dataset.poId);
        const received = btn.dataset.action === 'set';
        const errorEl = btn.parentElement.querySelector('.ordm-mark-received-error');
        btn.disabled = true;
        errorEl.hidden = true;
        try {
          const res = await fetch(`/api/orders-manager/purchaseorders/${poId}/received-override`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ received }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          lineCacheByPoId.set(poId, data.lines);
          const container = findPoLinesContainer(root, poId);
          container.innerHTML = linesTableHtml(data.lines, true, 'Item', poId);
          wireMarkReceivedButtons(container);
        } catch (err) {
          btn.disabled = false;
          errorEl.textContent = `Error: ${err.message}`;
          errorEl.hidden = false;
        }
      });
    });
  }

  renderTabs();
  const existing = currentLastData();
  if (existing) render(existing);
  else load(false);
}
