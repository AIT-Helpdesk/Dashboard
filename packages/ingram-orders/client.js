export const id = "ingram-orders";
export const label = "Ingram Orders";

// Module-scope, not inside mount() -- the shell fully tears down and re-mounts a
// page's DOM on every navigation away and back, but the dynamically-imported
// module itself is cached by the browser and stays alive for the session, so a
// module-level variable survives across re-mounts and lets the last result
// restore instantly instead of coming back blank.
let lastData = null;
let lastSince = null;
let lastFilter = '';
let lastIncludeRenewals = false; // off by default -- partial: renewals only for clients that already have another (non-renewal) order surviving the other filters
let lastIncludeAllRenewals = false; // off by default -- full: every renewal order, unconditionally (the page's original/only renewals behavior)
let lastIncludeCancelled = false; // off by default, by request -- status="cancelled" orders (of any type) are failed/withdrawn attempts
let lastStatusFilter = '';
let lastProductFilter = '';
let lastSortBy = 'recent'; // 'recent' (server default) or 'client' -- purely a display grouping order, see render()

// Whichever mount() is CURRENTLY on screen registers its own render()
// function here, overwriting whatever the previous mount left behind.
// Fixes a real bug (see check-client/client.js's own activeRenderers for
// the fuller writeup): load() below is a closure over ITS OWN mount()'s
// local DOM elements, so if you navigate away before a search finishes and
// come back before it actually resolves, the in-flight fetch's own render
// call was writing into the OLD, torn-down mount's detached elements --
// invisible, so nothing ever seemed to happen. Routing load()'s render
// call through this instead of calling its own closed-over render()
// directly means whichever mount is actually visible always receives the
// update, even when the fetch that produced it was kicked off by a mount
// that no longer exists.
let activeRender = null;

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <div class="ingram-orders-heading-group">
        <h1>Ingram Orders</h1>
        <div id="status" class="status">
          <ul class="ingram-orders-intro-list">
            <li>Pick a date, optionally filter by client/status/product (wildcards with *), then click Refresh.</li>
            <li>Every order since that date shows, whatever its status -- renewals and cancelled orders are excluded by default.</li>
            <li><b>Show Renewals</b> -- include renewals only for clients that already have another order showing.</li>
            <li><b>Show ALL Renewals</b> -- include every renewal, regardless.</li>
            <li><b>Show Cancelled</b> -- include cancelled orders.</li>
            <li>PO numbers and products aren't loaded up front -- click a client's name to fetch theirs, use "Load All Products &amp; Licenses" to fetch everyone's at once, or set a Product filter (loads automatically).</li>
          </ul>
        </div>
      </div>
      <form id="filter-form" class="date-form date-form--stacked">
        <div class="date-form-row">
          <label for="since-input">Since</label>
          <input type="date" id="since-input" name="since" required />
          <label for="client-input">Client</label>
          <input type="text" id="client-input" name="client" placeholder="optional, e.g. Acme* (wildcards with *)" />
          <label for="sort-input">Sort</label>
          <select id="sort-input">
            <option value="recent">Latest Order</option>
            <option value="client">Client: A-Z</option>
          </select>
        </div>
        <div class="date-form-row">
          <label for="status-input">Status</label>
          <input type="text" id="status-input" name="status" placeholder="optional, e.g. complet* (wildcards with *)" />
          <label for="product-input">Product</label>
          <input type="text" id="product-input" name="product" placeholder="optional, e.g. *Business Basic* (wildcards with *)" />
          <button type="submit" id="refresh-button" class="refresh-button--emphasis">Refresh</button>
          <button type="button" id="load-all-button" hidden>Load All Products &amp; Licenses</button>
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
        </div>
      </form>
    </header>
    <div id="summary" class="summary" hidden></div>
    <div id="results" class="results"></div>
  `;

  const form = container.querySelector('#filter-form');
  const includeRenewalsInput = container.querySelector('#include-renewals-input');
  const includeAllRenewalsInput = container.querySelector('#include-all-renewals-input');
  const includeCancelledInput = container.querySelector('#include-cancelled-input');
  const sinceInput = container.querySelector('#since-input');
  const clientInput = container.querySelector('#client-input');
  const statusInput = container.querySelector('#status-input');
  const productInput = container.querySelector('#product-input');
  const sortInput = container.querySelector('#sort-input');
  const refreshButton = container.querySelector('#refresh-button');
  const loadAllButton = container.querySelector('#load-all-button');
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');

  // AEST (UTC+10, no DST in Queensland) "today", not the browser's own local
  // timezone -- same convention as every other date-scoped page.
  function defaultSinceISO() {
    return new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  sinceInput.value = lastSince || defaultSinceISO();
  clientInput.value = lastFilter;
  includeRenewalsInput.checked = lastIncludeRenewals;
  includeAllRenewalsInput.checked = lastIncludeAllRenewals;
  includeCancelledInput.checked = lastIncludeCancelled;
  statusInput.value = lastStatusFilter;
  productInput.value = lastProductFilter;
  sortInput.value = lastSortBy;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    load(
      sinceInput.value,
      clientInput.value,
      includeRenewalsInput.checked,
      includeAllRenewalsInput.checked,
      includeCancelledInput.checked,
      statusInput.value,
      productInput.value
    );
  });

  loadAllButton.addEventListener('click', loadAllDetails);

  // Sort is a pure display/grouping-order choice over data already in hand --
  // unlike every other control here, it doesn't touch the server at all, so
  // switching it just re-renders the already-fetched result instantly rather
  // than round-tripping for the same data again.
  sortInput.addEventListener('change', () => {
    lastSortBy = sortInput.value;
    if (lastData) render(lastData);
  });

  // The server caches each search (keyed by the since-date, filter terms,
  // AND the renewals toggle) for ~20 min. This is the fast base list --
  // client/order number/type/status/dates -- NOT PO numbers or products,
  // which are fetched separately per client on demand (see
  // loadDetailForClient() below), UNLESS a Product filter is set, in which
  // case the server fetches that detail itself as part of building the
  // report (see server.js) -- there's no other way to filter by product,
  // since it isn't on the base list endpoint at all. Refresh always sends
  // `force=true`, which bypasses that cache for the current search and
  // rebuilds -- a button literally labeled "Refresh" should always get
  // current data, not a cached one.
  async function load(since, clientFilter, includeRenewals, includeAllRenewals, includeCancelled, statusFilter, productFilter) {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = productFilter
      ? `Loading orders since ${since} (a Product filter needs to look up every matching order's details, so this may take longer)...`
      : `Loading orders since ${since}...`;
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';

    try {
      const params = new URLSearchParams({ since, force: 'true' });
      if (clientFilter) params.set('client', clientFilter);
      if (includeRenewals) params.set('includeRenewals', 'true');
      if (includeAllRenewals) params.set('includeAllRenewals', 'true');
      if (includeCancelled) params.set('includeCancelled', 'true');
      if (statusFilter) params.set('status', statusFilter);
      if (productFilter) params.set('product', productFilter);
      const res = await fetch(`/api/ingram-orders?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastData = data;
      lastSince = since;
      lastFilter = clientFilter;
      lastIncludeRenewals = includeRenewals;
      lastIncludeAllRenewals = includeAllRenewals;
      lastIncludeCancelled = includeCancelled;
      lastStatusFilter = statusFilter;
      lastProductFilter = productFilter;
      activeRender(data);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  function render(data) {
    statusEl.hidden = true;

    // Each active filter gets its own clause -- Client/Status/Product
    // can all be set at once, so this isn't a single "matching X" string
    // anymore but a joined list of whichever ones are actually in play.
    const filterClauses = [];
    if (data.filterTerm) filterClauses.push(`client "${escapeHtml(data.filterTerm)}"`);
    if (data.statusTerm) filterClauses.push(`status "${escapeHtml(data.statusTerm)}"`);
    if (data.productTerm) filterClauses.push(`product "${escapeHtml(data.productTerm)}"`);
    const filterSuffix = filterClauses.length ? ` matching ${filterClauses.join(', ')}` : '';
    // Generic status breakdown -- built from whatever keys statusCounts
    // actually has, rather than a fixed list, since every order is included
    // regardless of status (no filtering by completion state, by request).
    const statusBreakdown = Object.entries(data.statusCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${count} ${capitalize(status)}`)
      .join(', ');
    // Renewals has three states now, not a plain on/off: fully included
    // (Show ALL Renewals), partially included (Show Renewals -- only for
    // clients that already have another order in the results), or excluded
    // entirely (neither checked). Only the first gets no note at all.
    const noteParts = [];
    if (!data.includeAllRenewals) {
      noteParts.push(data.includeRenewals ? 'renewals limited to clients with other orders' : 'renewals excluded');
    }
    if (!data.includeCancelled) noteParts.push('cancelled excluded');
    const exclusionSuffix = noteParts.length ? ` (${noteParts.join(', ')})` : '';
    summaryEl.hidden = false;
    summaryEl.innerHTML = `<strong>${data.totalCount}</strong> order${data.totalCount === 1 ? '' : 's'} (${statusBreakdown}) across ${data.byClient.length} client${data.byClient.length === 1 ? '' : 's'} since ${data.sinceDate}${filterSuffix}${exclusionSuffix}<span class="inline-subtext"> -- as of ${formatDateTime(data.asOf)}</span>`;

    // A Product filter forces the server to fetch every matched order's
    // detail as part of building the report (there's no other way to filter
    // by product), so those rows arrive already populated -- mark every
    // client as loaded so the table shows Product/Licenses immediately and
    // "Load All" (which would be a no-op) stays hidden, rather than
    // presenting data that's already on screen as still needing a click.
    if (data.detailPreloaded) {
      for (const client of data.byClient) client.detailLoaded = true;
    }

    loadAllButton.hidden = data.byClient.length === 0 || data.detailPreloaded;

    resultsEl.innerHTML = '';
    if (data.byClient.length === 0) {
      resultsEl.innerHTML = `<p class="status">No orders${filterSuffix} since ${data.sinceDate}${exclusionSuffix}.</p>`;
      return;
    }

    // Client GROUP order only -- the orders inside each group stay exactly
    // as the server sent them (newest-to-oldest) either way. Server default
    // ('recent') is already most-recent-order-first, so no re-sort needed;
    // 'client' re-sorts a shallow copy alphabetically for display without
    // touching the underlying data.byClient array (loadAllDetails() etc.
    // still iterate that in its original order, which doesn't matter since
    // they're order-independent operations).
    const orderedClients = lastSortBy === 'client' ? [...data.byClient].sort((a, b) => a.clientName.localeCompare(b.clientName)) : data.byClient;

    for (const client of orderedClients) {
      const groupEl = document.createElement('div');
      groupEl.className = 'resource-group';

      const header = document.createElement('div');
      header.className = 'resource-group-header';
      header.innerHTML = `<span><button type="button" class="link-button client-name-button">${escapeHtml(client.clientName)}</button></span>`;
      const nameButton = header.querySelector('.client-name-button');
      nameButton.addEventListener('click', () => loadDetailForClient(client, groupEl, nameButton));
      groupEl.appendChild(header);

      const table = document.createElement('table');
      table.className = 'ingram-orders-table';
      table.innerHTML = `
        <thead>
          <tr><th>Order #</th><th>Type</th><th>Status</th><th>Created</th><th>Provisioned</th><th>PO #</th><th>Product</th><th>Licenses</th></tr>
        </thead>
        <tbody>${orderRowsHtml(client.orders, client.clientName)}</tbody>
      `;
      groupEl.appendChild(table);
      resultsEl.appendChild(groupEl);
      wireOrderNumberCopy(table, client);
    }
  }

  // Order # cell -- plain text until that order's detail (and therefore
  // `o.ticket`) has been loaded (see loadDetailForClient()/loadAllDetails()
  // below); once it has, the number itself becomes the "copy for ticket"
  // affordance -- by request, replacing the separate Ticket/Copy column
  // this used to be a dedicated column for. The native `title` tooltip
  // previews the exact text a click copies, same multi-line-via-\n
  // convention toggleHistoryTitle()-style tooltips already use elsewhere on
  // this dashboard.
  function orderNumberCellHtml(o, clientName) {
    if (!o.ticket) return escapeHtml(o.orderNumber);
    return `<span class="order-copy-btn" data-order-id="${escapeHtml(o.id)}" title="${escapeHtml(buildTicketText(o, clientName))}">${escapeHtml(o.orderNumber)}</span>`;
  }

  function orderRowsHtml(orders, clientName) {
    return orders
      .map(
        (o) => `
      <tr>
        <td class="ticket-number">${orderNumberCellHtml(o, clientName)}</td>
        <td>${escapeHtml(capitalize(o.type))}</td>
        <td${o.status !== 'completed' ? ' class="cell-flag-blue"' : ''}>${escapeHtml(capitalize(o.status))}</td>
        <td class="ticket-number">${formatDateTime(o.creationDate)}</td>
        <td class="ticket-number">${provisionedCellHtml(o)}</td>
        <td class="ticket-number">${escapeHtml(o.poNumber ?? '')}</td>
        <td>${escapeHtml((o.products || []).map((p) => p.name).join(', '))}</td>
        <td class="ticket-number">${licensesCellHtml(o)}</td>
      </tr>`
      )
      .join('');
  }

  // Wires up every Order # cell with a loaded ticket (`.order-copy-btn`)
  // currently in `tableOrTbodyEl` against `client.orders` -- called fresh any
  // time a table/tbody's HTML is (re)built (orderRowsHtml() produces plain
  // markup, no listeners), so this has to run after EVERY place that sets
  // that innerHTML: the initial render() above, and loadDetailForClient()'s
  // own tbody replacement below. loadAllDetails() doesn't need its own call
  // -- it always finishes with a full render(lastData), which already runs
  // this for every client.
  function wireOrderNumberCopy(tableOrTbodyEl, client) {
    tableOrTbodyEl.querySelectorAll('.order-copy-btn').forEach((el) => {
      el.addEventListener('click', () => copyTicketText(el, client));
    });
  }

  // Plain text, not HTML -- by request, this is meant to be pasted straight
  // into an Autotask ticket note, where only plain text is ever going to
  // read cleanly anyway. Every line is conditional on the underlying field
  // actually having a value, so an order/subscription with gaps (e.g. no PO
  // number, or a renewal/cancellation order with no line-item pricing) just
  // omits that line rather than showing "PO #: " or "Unit price: null".
  function buildTicketText(o, clientName) {
    const t = o.ticket || {};
    const sub = t.subscription;
    const lines = [];
    lines.push(`Ingram Order ${o.orderNumber} (${capitalize(o.type)}) -- ${capitalize(o.status)}`);
    lines.push(`Client: ${clientName}`);
    lines.push(`Created: ${formatDateTime(o.creationDate)}`);
    if (o.provisioningDate) lines.push(`Provisioned: ${formatDateTime(o.provisioningDate)}`);
    if (t.poNumber) lines.push(`PO #: ${t.poNumber}`);
    if (t.lineDescription) {
      lines.push('');
      lines.push(t.lineDescription);
    }
    if (t.unitPrice != null) {
      lines.push(
        `Unit price: ${money(t.unitPrice, t.currency)} | Extended: ${money(t.extendedPrice, t.currency)} | Tax: ${money(t.taxAmount, t.currency)}`
      );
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
          `Current period total: ${money(sub.totalPrice, t.currency)} | Full term: ${money(sub.totalSubscriptionPrice, t.currency)} (cost ${money(sub.totalSubscriptionCost, t.currency)})`
        );
      }
      if (sub.microsoftDomain) lines.push(`Microsoft tenant domain: ${sub.microsoftDomain}`);
      if (sub.microsoftCustomerId) lines.push(`Microsoft customer ID: ${sub.microsoftCustomerId}`);
      if (sub.microsoftSubscriptionId) lines.push(`Microsoft subscription ID: ${sub.microsoftSubscriptionId}`);
      if (sub.cspOrderId) lines.push(`CSP order ID: ${sub.cspOrderId}`);
    }
    return lines.join('\n');
  }

  function money(amount, currency) {
    if (amount === null || amount === undefined) return '';
    return currency ? `$${amount} ${currency}` : `$${amount}`;
  }

  // `btn` is the Order # cell's own <span> (see orderNumberCellHtml()) --
  // its text IS the order number, so "copied" feedback is a brief colour
  // flash (.order-copy-btn--copied) rather than swapping the label the way
  // a dedicated Copy button used to.
  async function copyTicketText(btn, client) {
    const order = client.orders.find((o) => String(o.id) === btn.dataset.orderId);
    if (!order) return;
    try {
      await navigator.clipboard.writeText(buildTicketText(order, client.clientName));
      btn.classList.add('order-copy-btn--copied');
      setTimeout(() => btn.classList.remove('order-copy-btn--copied'), 1200);
    } catch (err) {
      alert(`Couldn't copy: ${err.message}`);
    }
  }

  // Provisioned cell content. `provisioningDate` (a real timestamp) wins
  // whenever Ingram has actually set it -- unchanged from before. Otherwise,
  // for a "pending" (status: processing) order, once its detail has been
  // loaded (click a client's name, "Load All Products & Licenses", or a
  // Product filter -- see server.js's fetchOrderDetailWithRetry(), which is
  // where `effectiveDate` gets resolved), show when the change will take
  // effect instead -- either the actual date parsed from the order's own
  // line-item description, or, when that can't be found, the subscription's
  // next renewal date as a fallback. Shown in red either way, by request,
  // to mark it as a projected/not-yet-provisioned date rather than a
  // confirmed one. Blank for anything else (a non-pending order, or a
  // pending order whose detail hasn't been loaded yet).
  function provisionedCellHtml(o) {
    if (o.provisioningDate) return formatDateTime(o.provisioningDate);
    if (o.status === 'processing' && o.effectiveDate) {
      return `<span class="cell-flag-red">${formatDate(o.effectiveDate)}</span>`;
    }
    return '';
  }

  // Licenses cell content. Two shapes:
  //   - A `change` order with exactly one product line and a known
  //     quantity: the signed delta, colored green (added) or red (removed)
  //     -- confirmed against real data: a downgrade shows -1, adding seats
  //     shows a positive number -- EXCEPT a positive delta on a still-
  //     `processing` order, which is colored blue instead of green (same
  //     "not final yet" blue used in the Status column) and shown without
  //     its "+" prefix -- a seat addition that hasn't completed isn't a
  //     confirmed win the way green implies. A negative delta stays red
  //     (with its "-" prefix) regardless of status, by request -- removing
  //     seats is presented as noteworthy the moment it's requested, not just
  //     once it's confirmed.
  //
  //     A pending (blue) positive quantity SMALLER than the subscription's
  //     current live total is recast as a downgrade instead of shown blue --
  //     confirmed against real data (order CH005810, subscriptionId
  //     1369491): the order's own `quantity` was 10, `scheduledOn` was
  //     `"renewal"`, and the subscription's current total was 11. A pending
  //     order that's genuinely adding seats can't ever be smaller than a
  //     total that doesn't yet include it, so this only fires for the
  //     "scheduledOn: renewal" case, where `quantity` actually reads as the
  //     TARGET total at next renewal rather than a delta to add -- 10 there
  //     means "seats will be 10 as of renewal", i.e. a reduction of 1 from
  //     the current 11, not an addition of 10. Shown red, as
  //     `quantity - currentTotal` (a negative number), same as any other
  //     removal.
  //
  //     Either way, followed by "({currentTotal})" (the subscription's live
  //     CURRENT quantity, not what it was/will be right after this
  //     particular order -- Ingram's order detail has no "resulting
  //     quantity" field, and reconstructing a true historical total by
  //     working backwards through every later change on the subscription
  //     isn't reliable: real data shows some subscriptions have much larger
  //     quantity swings between change orders than a simple running total
  //     would explain, so there's no trustworthy way to derive "the total
  //     right after this order" from what the API exposes. Shown in
  //     parentheses rather than "= N", by request, specifically so it doesn't
  //     read as if it's the total resulting from this exact order. The
  //     bracketed total is deliberately plain text, not colored/bold -- only
  //     the delta itself carries the color+weight (.cell-flag-green/
  //     .cell-flag-blue/.cell-flag-red).
  //   - Everything else (multiple product lines, a non-`change` order, or no
  //     quantity info at all): falls back to a plain comma-joined list of
  //     quantities (or blank), same as before -- there's no meaningful
  //     "delta + current total" concept for a fresh sale or a renewal.
  function licensesCellHtml(o) {
    const products = o.products || [];
    if (o.type === 'change' && products.length === 1 && typeof products[0].quantity === 'number') {
      const qty = products[0].quantity;
      const total = o.currentTotal;
      const isPendingAdd = qty > 0 && o.status === 'processing';

      if (isPendingAdd && typeof total === 'number' && qty < total) {
        const effectiveDelta = qty - total; // negative -- e.g. 10 - 11 = -1
        return `<span class="cell-flag-red">${effectiveDelta}</span> (${total})`;
      }

      const colorClass = qty > 0 ? (isPendingAdd ? 'cell-flag-blue' : 'cell-flag-green') : qty < 0 ? 'cell-flag-red' : '';
      // No "+" prefix on a still-processing addition -- by request, to set
      // it apart from a confirmed (green) addition, on top of the color
      // difference. A confirmed addition and any removal both keep their
      // sign.
      const sign = qty > 0 && !isPendingAdd ? '+' : '';
      const deltaHtml = colorClass ? `<span class="${colorClass}">${sign}${qty}</span>` : `${sign}${qty}`;
      return total === null || total === undefined ? deltaHtml : `${deltaHtml} (${total})`;
    }
    return escapeHtml(products.map((p) => formatLicenseEntry(p, o.type)).join(', '));
  }

  // "+1"/"-1" for a `change` order's quantity (a SIGNED delta), the plain
  // quantity for any other order type (not a delta -- e.g. "18" for a fresh
  // sale of 18 seats, or "450" for a renewal's current seat count), or blank
  // when there's no quantity info at all. Used for the fallback (non-colored)
  // Licenses rendering above -- the common single-product `change` case gets
  // the colored "+1 (45)" treatment instead, via licensesCellHtml().
  function formatLicenseEntry(p, orderType) {
    if (p.quantity === null || p.quantity === undefined) return '';
    if (orderType === 'change') return `${p.quantity > 0 ? '+' : ''}${p.quantity}`;
    return `${p.quantity}`;
  }

  // Fetches PO numbers/products for ONE client's orders and updates only
  // that client's rows in place -- every other client group on screen is
  // left exactly as it was, by request, rather than the whole page
  // reloading. Skips re-fetching if this client's detail is already loaded
  // (clicking again is a no-op, not a redundant round trip).
  async function loadDetailForClient(client, groupEl, nameButton) {
    if (client.detailLoaded || nameButton.disabled) return;
    nameButton.disabled = true;
    nameButton.textContent = `${client.clientName} (loading details...)`;

    try {
      const ids = client.orders.map((o) => o.id).join(',');
      const res = await fetch(`/api/ingram-orders/detail?ids=${encodeURIComponent(ids)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);

      // Mutate the order objects in place -- they're the same objects
      // referenced from `lastData`, so this persists across a same-session
      // re-mount without needing a separate cache structure.
      for (const o of client.orders) {
        const detail = data.details[o.id];
        o.poNumber = detail?.poNumber ?? null;
        o.products = detail?.products ?? [];
        o.currentTotal = detail?.currentTotal ?? null;
        o.effectiveDate = detail?.effectiveDate ?? null;
        o.ticket = detail?.ticket ?? null;
      }
      client.detailLoaded = true;

      const tbody = groupEl.querySelector('tbody');
      tbody.innerHTML = orderRowsHtml(client.orders, client.clientName);
      wireOrderNumberCopy(tbody, client);
      nameButton.textContent = client.clientName;
    } catch (err) {
      nameButton.textContent = `${client.clientName} (failed to load details -- click to retry)`;
    } finally {
      nameButton.disabled = false;
    }
  }

  // Loads PO numbers/products/Licenses for EVERY client still un-loaded in
  // one shot, instead of clicking each client name individually -- one
  // request carrying every un-loaded order ID across all clients together
  // (the server's own /detail route already batches with bounded
  // concurrency, so this is one round trip either way, just a bigger one),
  // rather than N separate per-client requests. Clients already loaded
  // (from an earlier individual click) are skipped, same "already loaded is
  // a no-op" rule loadDetailForClient() follows. A full re-render is the
  // simplest correct way to reflect every group's table and button label at
  // once, rather than patching each one individually.
  async function loadAllDetails() {
    if (!lastData) return;
    const clientsToLoad = lastData.byClient.filter((c) => !c.detailLoaded);
    if (clientsToLoad.length === 0) return;

    loadAllButton.disabled = true;
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = `Loading products & licenses for ${clientsToLoad.length} client${clientsToLoad.length === 1 ? '' : 's'}...`;

    try {
      const ids = clientsToLoad.flatMap((c) => c.orders.map((o) => o.id));
      const res = await fetch(`/api/ingram-orders/detail?ids=${encodeURIComponent(ids.join(','))}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);

      for (const client of clientsToLoad) {
        for (const o of client.orders) {
          const detail = data.details[o.id];
          o.poNumber = detail?.poNumber ?? null;
          o.products = detail?.products ?? [];
          o.currentTotal = detail?.currentTotal ?? null;
          o.effectiveDate = detail?.effectiveDate ?? null;
          o.ticket = detail?.ticket ?? null;
        }
        client.detailLoaded = true;
      }

      render(lastData);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      loadAllButton.disabled = false;
      refreshButton.disabled = false;
    }
  }

  // This mount is now the active one -- see activeRender's own comment up
  // top.
  activeRender = render;

  // No auto-load on mount, by request-following convention (same as Ingram
  // Subscriptions) -- this page only fetches when Refresh is explicitly
  // clicked. `lastData` still restores instantly on a same-session re-mount
  // (e.g. navigating to another page and back), same as every other page.
  if (lastData) render(lastData);

  function capitalize(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString();
  }

  // Plain YYYY-MM-DD date (no time component) -- for effectiveDate, which is
  // a calendar date (either parsed straight out of a description string or a
  // subscription's own renewalDate), not a real timestamp. Same AEST-anchored
  // convention Ingram Subscriptions' own formatDate() uses for renewalDate.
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
