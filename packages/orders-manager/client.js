export const id = 'orders-manager';
export const label = 'Orders Manager';

// Module-scope, not inside mount() -- same reasoning as every other tabbed
// page on this dashboard (at-status/client.js, etc): the shell tears down
// and re-mounts the DOM on every nav, but this module stays alive for the
// session, so each tab keeps its own already-fetched data across a nav
// away and back instead of re-fetching for free.
let activeTab = 'quotes';
let lastQuotesData = null;
let lastSalesOrdersData = null;
let lastPurchaseOrdersData = null;
const lineCacheByPoId = new Map(); // poId -> lines array, cleared on Refresh

const TABS = [
  { key: 'quotes', label: 'Quotes' },
  { key: 'salesorders', label: 'Sales Orders' },
  { key: 'purchaseorders', label: 'Purchase Orders' },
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
function customerCellHtml(name, companyUrl, itGlueOrgUrl) {
  const text = escapeHtml(name || '—');
  if (!companyUrl && !itGlueOrgUrl) return text;
  if (companyUrl && itGlueOrgUrl) {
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

function ticketNumberCellHtml(ticketNumber, ticketUrl) {
  if (!ticketNumber) return '—';
  if (!ticketUrl) return escapeHtml(ticketNumber);
  return `<a href="${escapeHtml(ticketUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(ticketNumber)}</a>`;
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
    const base = activeTab === 'quotes' ? '/api/orders-manager/quotes' : activeTab === 'salesorders' ? '/api/orders-manager/salesorders' : '/api/orders-manager/purchaseorders';
    const params = new URLSearchParams();
    if (searchEl.value.trim()) params.set('search', searchEl.value.trim());
    if (force) params.set('force', 'true');
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }
  function currentLastData() {
    if (activeTab === 'quotes') return lastQuotesData;
    if (activeTab === 'salesorders') return lastSalesOrdersData;
    return lastPurchaseOrdersData;
  }
  function setLastData(data) {
    if (activeTab === 'quotes') lastQuotesData = data;
    else if (activeTab === 'salesorders') lastSalesOrdersData = data;
    else lastPurchaseOrdersData = data;
  }

  function renderTabs() {
    tabsEl.innerHTML = TABS.map((t) => `<button type="button" class="rmmf-tab${t.key === activeTab ? ' rmmf-tab--active' : ''}" data-tab-key="${t.key}">${escapeHtml(t.label)}</button>`).join('');
    tabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tabKey === activeTab) return;
        activeTab = btn.dataset.tabKey;
        renderTabs();
        const existing = currentLastData();
        if (existing) render(existing);
        else load(false);
      });
    });
  }

  async function load(force) {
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
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      data.isSearch = !!searchEl.value.trim();
      setLastData(data);
      render(data);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
      searchButton.disabled = false;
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
    if (activeTab === 'quotes') renderQuotes(data.rows, data.isSearch);
    else if (activeTab === 'salesorders') renderSalesOrders(data.rows, data.isSearch);
    else renderPurchaseOrders(data.rows, data.isSearch);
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
        <td class="ticket-number">${ticketNumberCellHtml(q.ticketNumber, q.ticketUrl)}</td>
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
    const { recent, older } = isSearch ? { recent: rows, older: [] } : splitByRecency(rows, (q) => q.createdDate);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>
            <tr class="shaded-row">
              <th>Ticket #</th><th>Quote #</th><th>SO #</th><th>PO #</th><th>Orders</th><th>Title</th><th>Customer</th><th>Contact</th><th>Status</th><th>Delivery</th><th>Expiry</th><th>Created</th>
            </tr>
          </thead>
          <tbody>
            ${recent.map((q) => quoteRowHtml(q, false)).join('')}
            ${older.map((q) => quoteRowHtml(q, true)).join('')}
            ${showOlderRowHtml(older.length, 12)}
          </tbody>
        </table>
      </div>
    `;

    wireRelatedButtons(resultsEl);
    wireShowOlderButton(resultsEl);
    wireNameMenus(resultsEl);
  }

  // The "Orders" button on all three tabs, by request -- the matching
  // Quote/Sales Order/Purchase Order(s) for whichever row was clicked, in
  // a popup, rather than making someone cross-reference order/quote
  // numbers by hand across tabs. `kind` is whichever of
  // quotes/salesorders/purchaseorders the row belongs to -- the server
  // resolves the other two from there (see server.js's own
  // buildRelatedOrdersPayload()). Fetched on demand (not part of the base
  // list for any tab) since most rows are looked at far more often than
  // they're drilled into this way. Same history-modal-overlay/-panel
  // convention every other popup on this dashboard already uses
  // (at-status's own Sub-Issue Types popup, SaaS Protection's widget
  // popups, etc).
  async function openRelatedOrdersModal(kind, id, label) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel ordm-related-modal-panel">
        <div class="history-modal-panel-header">
          <span>Related Orders -- ${escapeHtml(label)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">&#10005;</button>
        </div>
        <div class="history-modal-body"><p class="status">Loading...</p></div>
      </div>
    `;
    document.body.appendChild(overlay);
    const body = overlay.querySelector('.history-modal-body');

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
      const res = await fetch(`/api/orders-manager/${kind}/${id}/related`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      body.innerHTML = relatedOrdersHtml(data);
      wireNameMenus(body);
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
              <td class="ticket-number">${ticketNumberCellHtml(q.ticketNumber, q.ticketUrl)}</td>
              <td class="ticket-number">${qmLinkHtml(q.quoteNumber, q.qmUrl)}</td>
              <td>${escapeHtml(q.title)}</td>
              <td>${customerCellHtml(q.customerName, q.companyUrl, q.itGlueOrgUrl)}</td>
              <td>${escapeHtml(q.contactName)}</td>
              <td>${statusCellHtml('quote', q.status, q.statusLabel)}</td>
              <td>${escapeHtml(q.deliveryTypeLabel)}</td>
              <td>${formatDate(q.expiryDate)}</td>
              <td>${formatDate(q.createdDate)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      ${linesTableHtml(q.lines || [], false, q.status === 3 ? 'Item/s Selected' : 'Item')}`
      : '<p class="status">Quote not found.</p>';

    const salesOrderHtml = so
      ? `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead><tr class="shaded-row"><th>Ticket #</th><th>Order #</th><th>Customer</th><th>Status</th><th>Fulfillment</th><th>Order Date</th></tr></thead>
          <tbody>
            <tr>
              <td class="ticket-number">${ticketNumberCellHtml(so.ticketNumber, so.ticketUrl)}</td>
              <td class="ticket-number">${qmLinkHtml(so.orderNumber, so.qmUrl)}</td>
              <td>${customerCellHtml(so.customerName, so.companyUrl, so.itGlueOrgUrl)}</td>
              <td>${statusCellHtml('salesorder', so.status, so.statusLabel)}</td>
              <td>${statusCellHtml('fulfillment', so.fulfillmentStatus, so.fulfillmentStatusLabel)}</td>
              <td>${formatDate(so.orderDate)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      ${linesTableHtml(so.lines || [], false)}`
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
                <td class="ticket-number">${ticketNumberCellHtml(po.ticketNumber, po.ticketUrl)}</td>
                <td class="ticket-number">${qmLinkHtml(po.orderNumber, po.qmUrl)}</td>
                <td>${customerCellHtml(po.supplierName, po.companyUrl, po.itGlueOrgUrl)}</td>
                <td>${escapeHtml(po.typeLabel)}</td>
                <td>${statusCellHtml('purchaseorder', po.status, po.statusLabel)}</td>
                <td>${formatDate(po.orderDate)}</td>
                <td>${formatDate(po.dueDate)}</td>
                <td>${formatDate(po.receivedDate)}</td>
              </tr>
          </tbody>
        </table>
      </div>
      ${linesTableHtml(po.lines || [])}`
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
        <td class="ticket-number">${ticketNumberCellHtml(o.ticketNumber, o.ticketUrl)}</td>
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
    const { recent, older } = isSearch ? { recent: rows, older: [] } : splitByRecency(rows, (o) => o.orderDate || o.createdDate);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>
            <tr class="shaded-row">
              <th>Ticket #</th><th>Quote #</th><th>SO #</th><th>PO #</th><th>Orders</th><th>Customer</th><th>Contact</th><th>Status</th><th>Fulfillment</th><th>Order Date</th>
            </tr>
          </thead>
          <tbody>
            ${recent.map((o) => salesOrderRowHtml(o, false)).join('')}
            ${older.map((o) => salesOrderRowHtml(o, true)).join('')}
            ${showOlderRowHtml(older.length, 10)}
          </tbody>
        </table>
      </div>
    `;
    wireRelatedButtons(resultsEl);
    wireShowOlderButton(resultsEl);
    wireNameMenus(resultsEl);
  }

  function purchaseOrderRowHtml(po, isOlder) {
    return `
      <tr data-po-id="${po.id}" class="ordm-po-row${isOlder ? ' ordm-older-row' : ''}"${isOlder ? ' hidden' : ''}>
        <td class="ticket-number">${ticketNumberCellHtml(po.ticketNumber, po.ticketUrl)}</td>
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
      <tr class="ordm-lines-row" data-po-lines-for="${po.id}" hidden><td colspan="12"></td></tr>`;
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
    const { recent, older } = isSearch ? { recent: rows, older: [] } : splitByRecency(rows, (po) => po.orderDate || po.createdDate);
    resultsEl.innerHTML = `
      <div class="ordm-table-wrap">
        <table class="ordm-table">
          <thead>
            <tr class="shaded-row">
              <th>Ticket #</th><th>Quote #</th><th>SO #</th><th>PO #</th><th>Orders</th><th>Supplier</th><th>Type</th><th>Status</th><th>Order Date</th><th>Due</th><th>Received</th><th>Lines</th>
            </tr>
          </thead>
          <tbody>
            ${recent.map((po) => purchaseOrderRowHtml(po, false)).join('')}
            ${older.map((po) => purchaseOrderRowHtml(po, true)).join('')}
            ${showOlderRowHtml(older.length, 12)}
          </tbody>
        </table>
      </div>
    `;
    wireRelatedButtons(resultsEl);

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
      cell.innerHTML = linesTableHtml(lineCacheByPoId.get(poId));
      return;
    }
    cell.innerHTML = '<span class="status">Loading lines...</span>';
    try {
      const res = await fetch(`/api/orders-manager/purchaseorders/${poId}/lines`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lineCacheByPoId.set(poId, data.lines);
      cell.innerHTML = linesTableHtml(data.lines);
    } catch (err) {
      cell.innerHTML = `<span class="status error">Error: ${escapeHtml(err.message)}</span>`;
    }
  }

  // showArrival defaults on for Purchase Order lines (the only level that
  // actually carries quantityReceived -- see the arrival-derivation
  // comment below); the Related Orders popup passes false for Quote/Sales
  // Order lines, which have quantity/price but no receiving concept of
  // their own.
  function linesTableHtml(lines, showArrival = true, itemHeaderLabel = 'Item') {
    if (lines.length === 0) return '<p class="status">No lines on this order.</p>';
    return `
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
              // value across every line on the order).
              const arrivalLabel = received <= 0 ? 'Awaiting' : received < ordered ? 'Partial' : 'Received';
              const arrivalClass = received <= 0 ? 'cell-flag-red' : received < ordered ? 'cell-flag-orange' : 'cell-flag-green';
              return `
            <tr>
              <td>${l.lineNumber ?? ''}</td>
              <td>${itemCell}</td>
              <td>${ordered}</td>
              <td>${received}</td>
              <td><span class="${arrivalClass}">${arrivalLabel}</span></td>
            </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  renderTabs();
  const existing = currentLastData();
  if (existing) render(existing);
  else load(false);
}
