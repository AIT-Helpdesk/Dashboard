const express = require('express');
const qm = require('@dashboard/quote-manager-client');
const { getClient, getCompanyUrl, getTicketUrl, fetchByFieldIn, getPicklistLabels, mapWithConcurrency, matchesWildcard } = require('@dashboard/autotask-client');
const { resolveOrganizationUrlByName } = require('@dashboard/itglue-client');
const { isDashboardAdmin } = require('@dashboard/shell/registry.js');
const dbStore = require('./db.js');

// First pass at the Orders Manager page -- by request, pulling Quotes,
// Sales Orders and Purchase Orders out of Kaseya Quote Manager so approval
// status/order status/goods-arrival progress can be seen without logging
// into Quote Manager itself. Deliberately scoped to read-only viewing for
// now (the vendor's own API is read-only everywhere anyway -- confirmed
// against the real spec, every single path is a GET). Ticket-level
// integration is limited for now to the one real cross-system link Quote
// carries directly (autotaskOrganizationID/autotaskOpportunityID/
// autotaskQuoteID) -- a genuine "which Autotask tickets relate to this
// order" view would need its own design pass (there's no ticket id
// anywhere in Quote Manager's own data model), left for a follow-up.

// ---- Status/type enum labels, confirmed against the real swagger spec's
// own enum descriptions (e.g. "4 - PendingApproval") -- not guessed. ----
const QUOTE_STATUS_LABELS = { 0: 'Draft', 1: 'Sent', 2: 'Viewed', 3: 'Won', 4: 'Pending Approval', 5: 'Approved', 90: 'Declined' };
const QUOTE_DELIVERY_TYPE_LABELS = { 0: 'Customer', 1: 'Warehouse', 2: 'Pickup' };
const SALES_ORDER_STATUS_LABELS = { 1: 'Draft', 2: 'Approved', 3: 'Processed', 90: 'Cancelled' };
const SALES_ORDER_FULFILLMENT_LABELS = { 0: 'None', 1: 'Fulfilled', 2: 'Partial' };
const PURCHASE_ORDER_STATUS_LABELS = { 0: 'Draft', 1: 'Approved', 2: 'Received', 90: 'Cancelled' };
const PURCHASE_ORDER_TYPE_LABELS = { 0: 'Normal', 1: 'Drop Ship' };

function label(map, value) {
  if (value === null || value === undefined) return null;
  return map[value] || `Unknown (${value})`;
}

function describeError(err) {
  if (err.response) {
    const body = typeof err.response.data === 'string' ? err.response.data : JSON.stringify(err.response.data);
    return `Quote Manager API returned HTTP ${err.response.status}: ${body}`;
  }
  return err.message;
}

// One Map-backed, INCREMENTALLY-refreshed, PERSISTED cache per resource.
// The Map is a fast in-process read cache (so every request doesn't
// re-parse thousands of rows of JSON); `./db.js` is where that Map's data
// actually survives a restart. On module load, each cache hydrates itself
// straight from SQLite -- no network call needed before this page can show
// its last-known-good data -- and its own freshness ("do I need to hit
// Quote Manager before answering this request") is judged against
// `sync_state`'s own persisted `last_run_at`, not a process-memory flag
// that would silently reset to "never synced" on every restart (which is
// exactly the bug this replaced -- see the Dec 2026 conversation that
// flagged a bare in-memory cache here).
//
// Every refresh after the first only asks Quote Manager for rows modified
// since the last successful sync (see @dashboard/quote-manager-client's
// own top comment for where `modifiedAfter` was confirmed live to
// genuinely narrow the result, not just be silently ignored the way some
// vendor APIs' date filters are elsewhere on this dashboard). The cursor
// is set to the time the fetch STARTED, not finished -- a record modified
// mid-fetch is safely re-caught on the NEXT refresh rather than possibly
// missed by a start/finish race -- and is only advanced in `db.js` once
// the fetch-and-upsert fully succeeds, so a failed attempt retries the
// same window next time instead of silently skipping it.
//
// Records are merged by id and never evicted: confirmed against the real
// data model that Quote Manager has no hard-delete concept anywhere --
// every terminal state is a status (Cancelled/Declined/90-*), not a removed
// row -- so an incremental merge never needs to notice something vanishing.
// `employee` has no `modifiedAfter` support (confirmed against the real
// spec) and is always refetched in full, but it's a tiny resource (a
// handful of staff accounts), so that costs nothing.
function makeIncrementalCache(resource, { table, listFromDb, supportsModifiedAfter = true }) {
  const byId = new Map();
  for (const row of listFromDb()) byId.set(row.id, row);
  let lastSyncAt = dbStore.getSyncState(resource)?.cursor_modified_after ?? null;
  let inFlight = null;

  async function doRefresh() {
    const params = {};
    if (supportsModifiedAfter && lastSyncAt) params.modifiedAfter = lastSyncAt;
    const startedAt = new Date().toISOString();
    try {
      const rows = await qm.listAll(resource, params);
      dbStore.upsertRows(table, rows);
      for (const row of rows) byId.set(row.id, row);
      dbStore.recordSyncSuccess(resource, startedAt, rows.length);
      lastSyncAt = startedAt;
      return rows.length;
    } catch (err) {
      dbStore.recordSyncFailure(resource, err.message || String(err));
      throw err;
    }
  }

  // 15 minutes, same order of magnitude as this dashboard's other vendor-
  // report TTL caches (Ingram Orders, SaaS Alerts). `inFlight` de-dupes
  // concurrent cold-cache callers onto the SAME promise, same convention as
  // @dashboard/easydmarc-client's own getAllDomainsOverview() -- without
  // it, two browser tabs loading at once would each kick off their own
  // redundant sync of this same resource.
  const TTL_MS = 15 * 60 * 1000;
  async function ensureFresh(force) {
    if (!force && lastSyncAt && Date.now() - new Date(lastSyncAt).getTime() < TTL_MS) return;
    if (!inFlight) inFlight = doRefresh().finally(() => (inFlight = null));
    return inFlight;
  }

  return {
    byId,
    get all() {
      return [...byId.values()];
    },
    get count() {
      return byId.size;
    },
    get lastSyncAt() {
      return lastSyncAt;
    },
    ensureFresh,
  };
}

const CACHES = {
  quote: makeIncrementalCache('quote', { table: 'quotes', listFromDb: dbStore.listQuotes }),
  salesorder: makeIncrementalCache('salesorder', { table: 'sales_orders', listFromDb: dbStore.listSalesOrders }),
  purchaseorder: makeIncrementalCache('purchaseorder', { table: 'purchase_orders', listFromDb: dbStore.listPurchaseOrders }),
  customer: makeIncrementalCache('customer', { table: 'customers', listFromDb: dbStore.listCustomers }),
  supplier: makeIncrementalCache('supplier', { table: 'suppliers', listFromDb: dbStore.listSuppliers }),
  employee: makeIncrementalCache('employee', { table: 'employees', listFromDb: dbStore.listEmployees, supportsModifiedAfter: false }),
};

async function ensureSnapshotFresh(force) {
  await Promise.all(Object.values(CACHES).map((c) => c.ensureFresh(force)));
}

// Resolves every DISTINCT Autotask company id across `rows[idKey]` exactly
// once (not once per row) and attaches the result as `companyUrl` -- same
// "resolve the set, not the list" shape as ingram-orders' own per-order
// detail batching. getCompanyUrl() caches the zone lookup it depends on
// internally (autotask-client's own getWebUrl()), so this is cheap even
// across hundreds of rows once that first lookup has resolved.
async function attachCompanyUrls(rows, idKey) {
  const ids = [...new Set(rows.map((r) => r[idKey]).filter(Boolean))];
  const urls = await Promise.all(ids.map((id) => getCompanyUrl(id).catch(() => null)));
  const urlById = new Map(ids.map((id, i) => [id, urls[i]]));
  const names = [...new Set(rows.map((r) => r.customerName || r.supplierName).filter(Boolean))];
  const itGlueUrls = await mapWithConcurrency(names, 3, (name) => resolveItGlueOrgUrl(name));
  const itGlueUrlByName = new Map(names.map((name, i) => [name, itGlueUrls[i]]));
  for (const r of rows) {
    r.companyUrl = urlById.get(r[idKey]) || null;
    r.itGlueOrgUrl = itGlueUrlByName.get(r.customerName || r.supplierName) || null;
  }
  return rows;
}

// Same "choice of Autotask or IT Glue" client-name-link convention already
// used by Contract Checks/Client Summary/Client Activity, by request (don't
// reinvent it) -- cached per distinct customer/supplier name since a given
// customer's name essentially never changes and this page re-requests the
// same names often (every tab refresh, every Related Orders popup).
const ITGLUE_LINK_CACHE_TTL_MS = 60 * 60 * 1000;
const itGlueLinkCache = new Map(); // name -> { url, expiresAt }
async function resolveItGlueOrgUrl(name) {
  if (!name) return null;
  const cached = itGlueLinkCache.get(name);
  if (cached && Date.now() < cached.expiresAt) return cached.url;
  const url = await resolveOrganizationUrlByName(name).catch((err) => {
    console.error(`Orders Manager: IT Glue organization lookup failed for "${name}":`, err.message);
    return null;
  });
  itGlueLinkCache.set(name, { url, expiresAt: Date.now() + ITGLUE_LINK_CACHE_TTL_MS });
  return url;
}

// Resolves each row's own ticketNumber (already recovered from free text by
// extractTicketNumber()) to a real Autotask ticket id via a single batched
// `in` query against Tickets.ticketNumber (same exact-match-on-ticketNumber
// idiom Accrued Time/Access4 SMS/Contract Checks already use), then to a
// deep link via autotask-client's own getTicketUrl(). Cached per ticket
// number -- same reasoning as the IT Glue link cache above. A ticketNumber
// that matches no real ticket (typo'd, or the free-text match was actually
// something else) just gets no link -- extractTicketNumber() already
// documents this as best-effort, never guaranteed.
const TICKET_URL_CACHE_TTL_MS = 60 * 60 * 1000;
const ticketUrlCache = new Map(); // ticketNumber -> { url, status, expiresAt }
async function attachTicketUrls(rows) {
  const numbers = [...new Set(rows.map((r) => r.ticketNumber).filter(Boolean))];
  const uncached = numbers.filter((n) => {
    const cached = ticketUrlCache.get(n);
    return !cached || Date.now() >= cached.expiresAt;
  });
  if (uncached.length > 0) {
    const client = await getClient();
    const [tickets, statusLabelById] = await Promise.all([
      fetchByFieldIn(client.tickets, 'ticketNumber', uncached).catch((err) => {
        console.error('Orders Manager: ticket number lookup failed:', err.message);
        return [];
      }),
      getPicklistLabels(client.tickets, 'status'),
    ]);
    const byNumber = new Map(tickets.map((t) => [t.ticketNumber, t]));
    const urls = await Promise.all(uncached.map((n) => (byNumber.has(n) ? getTicketUrl(byNumber.get(n).id) : null)));
    uncached.forEach((n, i) => {
      const ticket = byNumber.get(n);
      const status = ticket && ticket.status !== null && ticket.status !== undefined ? statusLabelById.get(ticket.status) || `Status #${ticket.status}` : null;
      ticketUrlCache.set(n, { url: urls[i], status, expiresAt: Date.now() + TICKET_URL_CACHE_TTL_MS });
    });
  }
  for (const r of rows) {
    const cached = r.ticketNumber ? ticketUrlCache.get(r.ticketNumber) : null;
    r.ticketUrl = cached?.url || null;
    r.ticketStatus = cached?.status || null;
  }
  return rows;
}

function employeeName(employee) {
  if (!employee) return null;
  return [employee.firstName, employee.lastName].filter(Boolean).join(' ') || null;
}

// Deep link into the Quote Manager web app itself (separate from its API,
// which is all this file otherwise talks to) -- by request. Confirmed live
// against two real open records: a Sales Order (.../sales/edit/2848) and a
// Purchase Order (.../purchasing/edit/2305) -- same `{id}` as this file's
// own Quote Manager ids throughout. Account-specific, so the base URL is an
// env var, not hardcoded -- same convention as @dashboard/itglue-client's
// own ITGLUE_WEB_BASE_URL.
const { QUOTE_MANAGER_WEB_BASE_URL } = process.env;
function quoteManagerUrl(section, id) {
  if (!QUOTE_MANAGER_WEB_BASE_URL || !id) return null;
  return `${QUOTE_MANAGER_WEB_BASE_URL.replace(/\/$/, '')}/${section}/edit/${id}`;
}

// Quotes get their own, DIFFERENT link -- by request: the admin edit screen
// (.../admin/quotes/edit/{id}) lets staff accidentally edit or accept a
// quote, so every Quote link instead points at the customer-facing
// read-only view screen, confirmed live as .../quote/{code} -- a different
// base URL (no /admin) AND a different identifier (the quote's own `code`
// field, a long opaque token, NOT its numeric `id` -- confirmed live:
// quote id 2517's own `code` is exactly the token in the real view URL
// given for it). No equivalent customer-facing view exists for Sales
// Orders/Purchase Orders (those stay on quoteManagerUrl() above).
const { QUOTE_MANAGER_VIEW_BASE_URL } = process.env;
function quoteViewUrl(code) {
  if (!QUOTE_MANAGER_VIEW_BASE_URL || !code) return null;
  return `${QUOTE_MANAGER_VIEW_BASE_URL.replace(/\/$/, '')}/quote/${code}`;
}

// A Quote or Sales Order's own Purchase Order(s) can be more than one (split
// across suppliers), so each needs its own link -- purchaseOrderNumbers
// stays the plain comma-joined string (used by search), this is the same
// list but with each PO's own id carried alongside for linking.
function purchaseOrderLinksFor(purchaseOrders) {
  return purchaseOrders.map((po) => ({ number: po.orderNumber, qmUrl: quoteManagerUrl('purchasing', po.id) }));
}

// By request: Quote Manager has no dedicated Autotask ticket id anywhere
// in its data model (confirmed against the real spec -- see this file's
// own top comment), but techs routinely paste the ticket number into
// free-text fields when raising the quote/order, so it can usually be
// recovered from there instead. Pattern and field priority confirmed
// live against this account's real cached data, not guessed: scanning
// quotes' title/privateNote found 1418 of 2451 matching
// /T\d{8}\.\d{4}/ (e.g. "T20261221.0022"), sales orders'
// reference/notes found 410 of 2102, purchase orders'
// reference/note found 1029 of 2306 -- real, common, but not universal
// (older/manually-entered records can have neither), so this is a
// best-effort recovery, not a guaranteed id, and ticketNumber is left
// null rather than guessed when nothing matches. Checked in the given
// order; the first field with a match wins.
const TICKET_NUMBER_PATTERN = /T\d{8}\.\d{4}/i;
function extractTicketNumber(fields) {
  for (const value of fields) {
    if (typeof value !== 'string') continue;
    const match = value.match(TICKET_NUMBER_PATTERN);
    if (match) return match[0];
  }
  return null;
}

// Ambient IT's own internal stock-replenishment orders (restocking spares,
// not raised against an end-client's ticket) have no Autotask ticket to
// find in any field -- by request, once every real ticket-number source
// has already come up empty, label these "Stock" instead of leaving the
// column blank. Scoped to Ambient IT as customer + "stock" somewhere in
// the quote's own title, since that's the real, observed way these orders
// are named in Kaseya Quote Manager.
function resolveTicketNumber(fields, customerName, quoteTitle) {
  const ticketNumber = extractTicketNumber(fields);
  if (ticketNumber) return ticketNumber;
  if (customerName === 'Ambient IT' && quoteTitle && /stock/i.test(quoteTitle)) return 'Stock';
  return null;
}

function buildQuoteView(q) {
  const customer = CACHES.customer.byId.get(q.customerID);
  const employee = CACHES.employee.byId.get(q.ownerEmployeeID);
  const salesOrder = q.salesOrderId ? CACHES.salesorder.byId.get(q.salesOrderId) : null;
  // A quote's own Sales Order can fan out to more than one Purchase Order
  // (split across suppliers, confirmed live -- see server.js's own
  // buildRelatedOrdersPayload() comment), so this is every PO number
  // joined, not a single value.
  const purchaseOrders = salesOrder ? CACHES.purchaseorder.all.filter((po) => po.salesOrderID === salesOrder.id) : [];
  return {
    id: q.id,
    quoteNumber: q.quoteNumber,
    qmUrl: quoteViewUrl(q.code),
    title: q.title,
    ticketNumber: resolveTicketNumber([q.title, q.privateNote], customer?.name, q.title),
    status: q.status,
    statusLabel: label(QUOTE_STATUS_LABELS, q.status),
    customerId: q.customerID,
    customerName: customer?.name || (q.customerID ? `Customer #${q.customerID}` : null),
    contactName: q.contactName || null,
    contactEmail: q.contactEmail || null,
    ownerName: employeeName(employee),
    deliveryType: q.deliveryType,
    deliveryTypeLabel: label(QUOTE_DELIVERY_TYPE_LABELS, q.deliveryType),
    salesOrderId: q.salesOrderId || null,
    salesOrderNumber: salesOrder?.orderNumber || null,
    salesOrderQmUrl: quoteManagerUrl('sales', q.salesOrderId),
    purchaseOrderNumbers: purchaseOrders.map((po) => po.orderNumber).join(', ') || null,
    purchaseOrderLinks: purchaseOrderLinksFor(purchaseOrders),
    autotaskQuoteID: q.autotaskQuoteID || null,
    autotaskOpportunityID: q.autotaskOpportunityID || null,
    autotaskOrganizationID: q.autotaskOrganizationID || null,
    expiryDate: q.expiryDate || null,
    createdDate: q.createdDate || null,
    modifiedDate: q.modifiedDate || null,
  };
}

function buildSalesOrderView(so) {
  const customer = CACHES.customer.byId.get(so.customerID);
  const quote = so.quoteID ? CACHES.quote.byId.get(so.quoteID) : null;
  const purchaseOrders = CACHES.purchaseorder.all.filter((po) => po.salesOrderID === so.id);
  return {
    id: so.id,
    orderNumber: so.orderNumber,
    qmUrl: quoteManagerUrl('sales', so.id),
    reference: so.reference || null,
    // By request: a Sales Order's own reference/notes often don't carry
    // the ticket number even when its linked Quote or Purchase Order(s)
    // do, so fall back to those in turn before giving up.
    ticketNumber: resolveTicketNumber(
      [so.reference, so.notes, quote?.title, quote?.privateNote, ...purchaseOrders.flatMap((po) => [po.reference, po.note])],
      customer?.name,
      quote?.title
    ),
    status: so.status,
    statusLabel: label(SALES_ORDER_STATUS_LABELS, so.status),
    fulfillmentStatus: so.fulfillmentStatus,
    fulfillmentStatusLabel: label(SALES_ORDER_FULFILLMENT_LABELS, so.fulfillmentStatus),
    customerId: so.customerID,
    customerName: customer?.name || (so.customerID ? `Customer #${so.customerID}` : null),
    contactName: [so.contactFirstName, so.contactLastName].filter(Boolean).join(' ') || null,
    contactEmail: so.contactEmail || null,
    quoteId: so.quoteID || null,
    quoteNumber: quote?.quoteNumber || null,
    quoteQmUrl: quoteViewUrl(quote?.code),
    purchaseOrderNumbers: purchaseOrders.map((po) => po.orderNumber).join(', ') || null,
    purchaseOrderLinks: purchaseOrderLinksFor(purchaseOrders),
    // Sales Order carries no Autotask id of its own (confirmed against the
    // real spec) -- only reachable via its own linked Quote, when it has
    // one (a customer-entered order may not).
    autotaskOrganizationID: quote?.autotaskOrganizationID || null,
    orderDate: so.orderDate || null,
    createdDate: so.createdDate || null,
    modifiedDate: so.modifiedDate || null,
  };
}

function buildPurchaseOrderView(po) {
  const supplier = CACHES.supplier.byId.get(po.supplierID);
  const salesOrder = po.salesOrderID ? CACHES.salesorder.byId.get(po.salesOrderID) : null;
  const quote = salesOrder?.quoteID ? CACHES.quote.byId.get(salesOrder.quoteID) : null;
  // The end CLIENT a PO is for (as opposed to supplierName, who it was
  // ordered FROM) -- only reachable via the Sales Order it's linked to
  // (same customerID the Sales Order's own view resolves by), one hop
  // closer than going by way of the Quote. By request, for Waiting Goods
  // (a flat cross-PO list where "which client is this for" matters more
  // than it does on the main Purchase Orders tab, which groups by
  // supplier instead).
  const customer = salesOrder ? CACHES.customer.byId.get(salesOrder.customerID) : null;
  return {
    id: po.id,
    orderNumber: po.orderNumber,
    qmUrl: quoteManagerUrl('purchasing', po.id),
    reference: po.reference || null,
    // Same fallback as Sales Orders (and for the same reason): a PO raised
    // in Kaseya often never gets the ticket number copied into its own
    // reference/note, even though it's right there on the linked Quote's
    // title -- previously this column only checked the PO's own fields.
    ticketNumber: resolveTicketNumber(
      [po.reference, po.note, salesOrder?.reference, salesOrder?.notes, quote?.title, quote?.privateNote],
      customer?.name,
      quote?.title
    ),
    status: po.status,
    statusLabel: label(PURCHASE_ORDER_STATUS_LABELS, po.status),
    type: po.type,
    typeLabel: label(PURCHASE_ORDER_TYPE_LABELS, po.type),
    supplierId: po.supplierID,
    supplierName: supplier?.name || (po.supplierID ? `Supplier #${po.supplierID}` : null),
    customerId: salesOrder?.customerID || null,
    customerName: customer?.name || (salesOrder?.customerID ? `Customer #${salesOrder.customerID}` : null),
    salesOrderId: po.salesOrderID || null,
    salesOrderNumber: salesOrder?.orderNumber || null,
    salesOrderQmUrl: quoteManagerUrl('sales', po.salesOrderID),
    // Same two-hops-removed chain (PO -> Sales Order -> Quote) as
    // autotaskOrganizationID below -- only resolves when it's unbroken.
    quoteId: quote?.id || null,
    quoteNumber: quote?.quoteNumber || null,
    quoteQmUrl: quoteViewUrl(quote?.code),
    // Two hops removed (PO -> Sales Order -> Quote) -- only resolves when
    // the chain is unbroken, which is the best this data model supports;
    // see this file's own top comment about ticket-level integration.
    autotaskOrganizationID: quote?.autotaskOrganizationID || null,
    orderDate: po.orderDate || null,
    dueDate: po.dueDate || null,
    receivedDate: po.receivedDate || null,
    createdDate: po.createdDate || null,
    modifiedDate: po.modifiedDate || null,
  };
}

// Purchase order LINES (the goods-arrival detail: quantity vs
// quantityReceived per line) are deliberately NOT part of the eager
// snapshot above -- confirmed against the real spec that
// purchaseorderline supports a `purchaseOrderID` filter, so fetching one
// PO's own lines on click/expand is a single cheap request instead of
// pulling the whole (larger than the PO table itself) lines table up
// front for every PO regardless of whether anyone looks at it. Same
// "expensive detail is opt-in" pattern as Ingram Orders' own per-client
// order detail. Still persisted (./db.js's own purchase_order_lines table)
// once fetched, so a PO already looked at once survives a restart too --
// only the TTL below decides whether it's worth asking Quote Manager
// again, not whether anything's on disk yet.
const LINE_CACHE_TTL_MS = 10 * 60 * 1000;

// locallyMarkedReceived is merged in from this dashboard's own
// purchase_order_line_overrides table (see db.js's own comment) -- Quote
// Manager's vendor API is read-only everywhere, so there's no real
// "received" write to make in Kaseya itself; this is a LOCAL, display-only
// override, kept distinct from the real quantityReceived-derived status
// rather than faking that field.
async function getPurchaseOrderLines(poId, force) {
  const fetchedAt = dbStore.getPurchaseOrderLinesFetchedAt(poId);
  const isFresh = fetchedAt && Date.now() - new Date(fetchedAt).getTime() < LINE_CACHE_TTL_MS;
  let lines;
  if (!force && isFresh) {
    lines = shapeLines(dbStore.getPurchaseOrderLines(poId));
  } else {
    const fetched = await qm.listAll('purchaseorderline', { purchaseOrderID: poId });
    dbStore.replacePurchaseOrderLines(poId, fetched);
    lines = shapeLines(fetched);
  }
  const overriddenIds = dbStore.getReceivedOverrideLineIds(poId);
  return lines.map((l) => ({ ...l, locallyMarkedReceived: overriddenIds.has(l.id) }));
}

// Quote lines, by request (the Related Orders popup shows what was
// actually quoted, not just the quote's own status row). QuoteLineModel
// has no quoteID of its own to filter by (confirmed against the real
// spec -- only quoteSectionID), so a quote's lines are reached by first
// listing its own sections, then that section's lines -- cheap in
// practice since a quote typically has only 1-2 sections.
async function getQuoteLines(quoteId, force) {
  const fetchedAt = dbStore.getQuoteLinesFetchedAt(quoteId);
  const isFresh = fetchedAt && Date.now() - new Date(fetchedAt).getTime() < LINE_CACHE_TTL_MS;
  if (!force && isFresh) return shapeLines(dbStore.getQuoteLines(quoteId));
  const sections = await qm.listAll('quotesection', { quoteID: quoteId });
  const lines = [];
  for (const section of sections) {
    lines.push(...(await qm.listAll('quoteline', { quoteSectionID: section.id })));
  }
  dbStore.replaceQuoteLines(quoteId, lines);
  return shapeLines(lines);
}

// Sales Order lines -- filterable directly by salesOrderID, same
// single-request shape as Purchase Order lines above.
async function getSalesOrderLines(salesOrderId, force) {
  const fetchedAt = dbStore.getSalesOrderLinesFetchedAt(salesOrderId);
  const isFresh = fetchedAt && Date.now() - new Date(fetchedAt).getTime() < LINE_CACHE_TTL_MS;
  if (!force && isFresh) return shapeLines(dbStore.getSalesOrderLines(salesOrderId));
  const lines = await qm.listAll('salesorderline', { salesOrderID: salesOrderId });
  dbStore.replaceSalesOrderLines(salesOrderId, lines);
  return shapeLines(lines);
}

// quantityReceived/price are undefined on Quote/Sales Order lines (only
// Purchase Order lines carry them) -- left as undefined rather than
// coerced to a fake 0/null, so the client can tell "not applicable to
// this line type" apart from "zero". isOptional/isSelected are only ever
// populated on Quote lines (confirmed live -- Sales Order/Purchase Order
// lines don't carry either field), and only exist to drive
// acceptedQuoteLines() below.
function shapeLines(lines) {
  return lines
    .map((l) => ({
      id: l.id,
      lineNumber: l.lineNumber,
      title: l.title,
      description: l.description || null,
      quantity: l.quantity,
      quantityReceived: l.quantityReceived,
      price: l.price,
      isOptional: l.isOptional,
      isSelected: l.isSelected,
    }))
    .sort((a, b) => (a.lineNumber || 0) - (b.lineNumber || 0));
}

// By request: a Won quote often quotes alternatives for the same need
// (confirmed live -- a wireless vs. wired keyboard/mouse combo, both
// `isOptional: true`, only one `isSelected: true`), and once it's Won
// only the one the customer actually accepted is still relevant --
// everything else quoted stays visible for every OTHER status (still
// being decided, so every option still matters). A non-optional line has
// no choice to make and always counts as accepted.
const QUOTE_STATUS_WON = 3;
function acceptedQuoteLines(lines, quoteStatus) {
  if (quoteStatus !== QUOTE_STATUS_WON) return lines;
  return lines.filter((l) => !l.isOptional || l.isSelected);
}

const router = express.Router();
router.use(express.json());

router.get('/quotes', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  try {
    await ensureSnapshotFresh(req.query.force === 'true');
    let rows = CACHES.quote.all.map(buildQuoteView);
    rows = await attachCompanyUrls(rows, 'autotaskOrganizationID');
    rows = await attachTicketUrls(rows);
    const search = (req.query.search || '').trim();
    if (search) rows = rows.filter((r) => matchesWildcard(r.customerName || '', search) || matchesWildcard(r.quoteNumber || '', search) || matchesWildcard(r.title || '', search) || matchesWildcard(r.ticketNumber || '', search) || matchesWildcard(r.salesOrderNumber || '', search) || matchesWildcard(r.purchaseOrderNumbers || '', search));
    rows.sort((a, b) => (b.createdDate || '').localeCompare(a.createdDate || ''));
    res.json({ asOf: new Date().toISOString(), totalCount: rows.length, rows, isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

// Shared by all three "Related Orders" routes below (one per tab's own
// "Orders" button). Quote -> Sales Order is Quote's own `salesOrderId`
// (confirmed against the real spec: null until a quote is actually
// converted into an order); Sales Order -> Purchase Order(s) is
// purchase_orders.salesOrderID, which can legitimately be more than one
// PO for a single sales order (e.g. split across suppliers) or none at
// all (nothing's been ordered from a supplier yet) -- never assume
// exactly one. Callers pass whichever of quoteRaw/salesOrderRaw they
// already have (a Purchase Order route only has salesOrderRaw to start
// from); this resolves the other direction before building every view.
async function buildRelatedOrdersPayload(quoteRaw, salesOrderRaw, force) {
  if (!quoteRaw && salesOrderRaw?.quoteID) {
    quoteRaw = CACHES.quote.byId.get(salesOrderRaw.quoteID) || null;
  }
  if (!salesOrderRaw && quoteRaw?.salesOrderId) {
    salesOrderRaw = CACHES.salesorder.byId.get(quoteRaw.salesOrderId) || null;
  }

  const quote = quoteRaw ? buildQuoteView(quoteRaw) : null;
  const salesOrder = salesOrderRaw ? buildSalesOrderView(salesOrderRaw) : null;
  let purchaseOrders = salesOrderRaw ? CACHES.purchaseorder.all.filter((po) => po.salesOrderID === salesOrderRaw.id).map(buildPurchaseOrderView) : [];

  // All three resolved views share the same attachCompanyUrls() pass --
  // the array just concatenates existing references, so mutating `url`
  // onto each row mutates `quote`/`salesOrder`/the elements of
  // `purchaseOrders` directly, not copies.
  const relatedRows = [...(quote ? [quote] : []), ...(salesOrder ? [salesOrder] : []), ...purchaseOrders];
  await attachCompanyUrls(relatedRows, 'autotaskOrganizationID');
  await attachTicketUrls(relatedRows);
  purchaseOrders.sort((a, b) => (b.orderDate || b.createdDate || '').localeCompare(a.orderDate || a.createdDate || ''));

  // Line-item detail for all three, by request -- same lazy/cached fetch
  // each already uses elsewhere (Purchase Orders tab's own "Lines"
  // toggle), just gathered together here since the popup wants all three
  // at once.
  if (quote) quote.lines = acceptedQuoteLines(await getQuoteLines(quoteRaw.id, force), quoteRaw.status);
  if (salesOrder) salesOrder.lines = await getSalesOrderLines(salesOrderRaw.id, force);
  for (const po of purchaseOrders) {
    po.lines = await getPurchaseOrderLines(po.id, force);
  }

  return { quote, salesOrder, purchaseOrders };
}

router.get('/quotes/:id/related', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid quote id.' });
  try {
    await ensureSnapshotFresh(false);
    const quoteRaw = CACHES.quote.byId.get(id);
    if (!quoteRaw) return res.status(404).json({ error: 'Quote not found.' });
    res.json({ ...(await buildRelatedOrdersPayload(quoteRaw, null, req.query.force === 'true')), isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

router.get('/salesorders/:id/related', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid sales order id.' });
  try {
    await ensureSnapshotFresh(false);
    const salesOrderRaw = CACHES.salesorder.byId.get(id);
    if (!salesOrderRaw) return res.status(404).json({ error: 'Sales Order not found.' });
    res.json({ ...(await buildRelatedOrdersPayload(null, salesOrderRaw, req.query.force === 'true')), isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

router.get('/purchaseorders/:id/related', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid purchase order id.' });
  try {
    await ensureSnapshotFresh(false);
    const purchaseOrderRaw = CACHES.purchaseorder.byId.get(id);
    if (!purchaseOrderRaw) return res.status(404).json({ error: 'Purchase Order not found.' });
    const salesOrderRaw = purchaseOrderRaw.salesOrderID ? CACHES.salesorder.byId.get(purchaseOrderRaw.salesOrderID) : null;
    res.json({ ...(await buildRelatedOrdersPayload(null, salesOrderRaw, req.query.force === 'true')), isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

router.get('/salesorders', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  try {
    await ensureSnapshotFresh(req.query.force === 'true');
    let rows = CACHES.salesorder.all.map(buildSalesOrderView);
    rows = await attachCompanyUrls(rows, 'autotaskOrganizationID');
    rows = await attachTicketUrls(rows);
    const search = (req.query.search || '').trim();
    if (search) rows = rows.filter((r) => matchesWildcard(r.customerName || '', search) || matchesWildcard(r.orderNumber || '', search) || matchesWildcard(r.quoteNumber || '', search) || matchesWildcard(r.ticketNumber || '', search) || matchesWildcard(r.purchaseOrderNumbers || '', search));
    rows.sort((a, b) => (b.orderDate || b.createdDate || '').localeCompare(a.orderDate || a.createdDate || ''));
    res.json({ asOf: new Date().toISOString(), totalCount: rows.length, rows, isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

router.get('/purchaseorders', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  try {
    await ensureSnapshotFresh(req.query.force === 'true');
    let rows = CACHES.purchaseorder.all.map(buildPurchaseOrderView);
    rows = await attachCompanyUrls(rows, 'autotaskOrganizationID');
    rows = await attachTicketUrls(rows);
    const search = (req.query.search || '').trim();
    if (search) rows = rows.filter((r) => matchesWildcard(r.supplierName || '', search) || matchesWildcard(r.orderNumber || '', search) || matchesWildcard(r.salesOrderNumber || '', search) || matchesWildcard(r.quoteNumber || '', search) || matchesWildcard(r.ticketNumber || '', search));
    rows.sort((a, b) => (b.orderDate || b.createdDate || '').localeCompare(a.orderDate || a.createdDate || ''));
    res.json({ asOf: new Date().toISOString(), totalCount: rows.length, rows, isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

router.get('/purchaseorders/:id/lines', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid purchase order id.' });
  try {
    const lines = await getPurchaseOrderLines(id, req.query.force === 'true');
    res.json({ lines, isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

// Local-only "mark received" override -- see db.js's own comment on why
// Kaseya Quote Manager itself can never be updated (the vendor API is
// read-only everywhere, confirmed against the real spec). Marks/clears
// EVERY line on this PO at once, by request ("mark all goods on POs...
// to Received") -- no per-line granularity was asked for, and the PO is
// the unit this is actually about.
router.put('/purchaseorders/:id/received-override', async (req, res) => {
  // By request, admin-only for now -- the button itself is hidden from
  // everyone else, but the write is gated here too (same convention as
  // every other admin-only route on this dashboard), not just in the UI.
  if (!isDashboardAdmin(req)) {
    return res.status(403).json({ error: 'Marking goods as received locally is restricted to the dashboard admin for now.' });
  }
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid purchase order id.' });
  try {
    if (req.body?.received === true) {
      const lines = await getPurchaseOrderLines(id, false);
      dbStore.setLineReceivedOverrides(id, lines.map((l) => l.id));
    } else {
      dbStore.clearLineReceivedOverrides(id);
    }
    res.json({ lines: await getPurchaseOrderLines(id, false), isAdmin: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

// One row per outstanding PO line, across every Approved PO -- by
// request ("show PO line items which have not yet arrived"). Only
// status=1 (Approved) is considered: Cancelled/Draft POs were never
// really in progress (same exclusion confirmed live against the real
// data for the Jan 2027 bulk "mark received" override, and an
// already-Received PO by definition has nothing left outstanding.
// locallyMarkedReceived lines are excluded too -- once a PO's been
// marked received (for real, or via the local override because it's
// genuinely old stock that arrived without Kaseya ever being updated),
// it should drop out of this list, not keep cluttering it.
//
// CACHE-ONLY, deliberately: this reads each PO's lines straight from
// db.js's own purchase_order_lines table (whatever's already been
// fetched, via getPurchaseOrderLines()'s own cache/the bulk override
// job), never calling Quote Manager live here. An earlier version
// called getPurchaseOrderLines() (which live-fetches on a cache miss)
// across every one of ~1,858 Approved POs per request -- confirmed live
// (Jan 2027) to take minutes AND to 429 the shared account-wide 60/min
// rate limit against the concurrently-running bulk override job. A PO
// whose lines were never fetched (never viewed, and not yet reached by
// the bulk job) simply doesn't appear here yet -- it surfaces as soon as
// its lines are looked at once (the main Purchase Orders tab's own
// "View", or the bulk job), same as every other lazily-cached PO detail
// on this page already works.
//
// attachCompanyUrls/attachTicketUrls run only on the POs that actually
// HAVE an outstanding line, not on every Approved PO candidate -- doing
// it earlier, on the full candidate list, would repeat exactly the
// "resolve a link for every row, every request" cost already flagged as
// this page's main slow-load culprit, for a set of rows most of which
// are filtered back out anyway.
// Temporary, by request (Jan 2027): production hasn't done its initial bulk
// "Mark Received (local only)" pass yet, so every pre-existing outstanding
// line on an older PO would otherwise flood this tab with noise nobody
// needs to action right now. Remove once that bulk pass is done.
const WAITING_GOODS_MIN_ORDER_DATE = '2026-11-01';

router.get('/waiting-goods', async (req, res) => {
  if (!qm.hasCredentials()) return res.status(400).json({ error: 'QUOTE_MANAGER_API_KEY is not set in .env.' });
  try {
    await ensureSnapshotFresh(req.query.force === 'true');
    const approvedPOs = CACHES.purchaseorder.all.filter(
      (po) => po.status === 1 && po.orderDate && po.orderDate >= WAITING_GOODS_MIN_ORDER_DATE
    );

    const waitingByPo = [];
    // POs whose lines have NEVER been fetched on this environment -- not
    // just old data, an ONGOING gap (confirmed Jan 2027: nothing fetches
    // PO lines except a human action -- View, the Orders popup, or Mark
    // Received), so a brand-new Approved PO could otherwise sit invisible
    // here forever. By request: treat "unknown" as "assume still
    // outstanding" rather than silently hiding it -- surfaced as its own
    // placeholder row (see waitingGoodsRowHtml() in client.js) with a
    // "Check Lines" action that fetches+caches for real, rather than
    // guessing at quantities we don't have.
    const uncachedPOs = [];
    for (const po of approvedPOs) {
      const rawLines = dbStore.getPurchaseOrderLines(po.id);
      if (rawLines.length === 0) {
        uncachedPOs.push(po);
        continue;
      }
      const overriddenIds = dbStore.getReceivedOverrideLineIds(po.id);
      const lines = shapeLines(rawLines).map((l) => ({ ...l, locallyMarkedReceived: overriddenIds.has(l.id) }));
      const waiting = lines.filter((l) => !l.locallyMarkedReceived && (l.quantityReceived ?? 0) < (l.quantity ?? 0));
      if (waiting.length > 0) waitingByPo.push({ po, lines: waiting });
    }

    const views = [...waitingByPo.map(({ po }) => po), ...uncachedPOs].map(buildPurchaseOrderView);
    await attachCompanyUrls(views, 'autotaskOrganizationID');
    await attachTicketUrls(views);
    const viewById = new Map(views.map((v) => [v.id, v]));

    let rows = [];
    for (const { po, lines } of waitingByPo) {
      const view = viewById.get(po.id);
      for (const l of lines) {
        const quantity = l.quantity ?? 0;
        const quantityReceived = l.quantityReceived ?? 0;
        rows.push({
          poId: po.id,
          linesUnknown: false,
          orderNumber: view.orderNumber,
          qmUrl: view.qmUrl,
          ticketNumber: view.ticketNumber,
          ticketUrl: view.ticketUrl,
          ticketStatus: view.ticketStatus,
          quoteNumber: view.quoteNumber,
          quoteQmUrl: view.quoteQmUrl,
          salesOrderNumber: view.salesOrderNumber,
          salesOrderQmUrl: view.salesOrderQmUrl,
          customerName: view.customerName,
          supplierName: view.supplierName,
          companyUrl: view.companyUrl,
          itGlueOrgUrl: view.itGlueOrgUrl,
          orderDate: view.orderDate,
          dueDate: view.dueDate,
          lineId: l.id,
          lineNumber: l.lineNumber,
          title: l.title,
          description: l.description,
          quantity,
          quantityReceived,
          remaining: quantity - quantityReceived,
        });
      }
    }
    for (const po of uncachedPOs) {
      const view = viewById.get(po.id);
      rows.push({
        poId: po.id,
        linesUnknown: true,
        orderNumber: view.orderNumber,
        qmUrl: view.qmUrl,
        ticketNumber: view.ticketNumber,
        ticketUrl: view.ticketUrl,
        ticketStatus: view.ticketStatus,
        quoteNumber: view.quoteNumber,
        quoteQmUrl: view.quoteQmUrl,
        salesOrderNumber: view.salesOrderNumber,
        salesOrderQmUrl: view.salesOrderQmUrl,
        customerName: view.customerName,
        supplierName: view.supplierName,
        companyUrl: view.companyUrl,
        itGlueOrgUrl: view.itGlueOrgUrl,
        orderDate: view.orderDate,
        dueDate: view.dueDate,
        lineId: null,
        lineNumber: null,
        title: null,
        description: null,
        quantity: null,
        quantityReceived: null,
        remaining: null,
      });
    }
    const search = (req.query.search || '').trim();
    if (search) rows = rows.filter((r) => matchesWildcard(r.customerName || '', search) || matchesWildcard(r.supplierName || '', search) || matchesWildcard(r.orderNumber || '', search) || matchesWildcard(r.quoteNumber || '', search) || matchesWildcard(r.salesOrderNumber || '', search) || matchesWildcard(r.ticketNumber || '', search) || matchesWildcard(r.title || '', search));
    // Oldest first -- by design, unlike every other tab's newest-first
    // convention: the whole point of this view is surfacing what's been
    // waiting longest, not what's newest.
    rows.sort((a, b) => (a.orderDate || '').localeCompare(b.orderDate || ''));
    res.json({ asOf: new Date().toISOString(), totalCount: rows.length, rows, isAdmin: isDashboardAdmin(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: describeError(err) });
  }
});

router.get('/status', (req, res) => {
  res.json({
    hasCredentials: qm.hasCredentials(),
    resources: Object.fromEntries(
      Object.entries(CACHES).map(([key, cache]) => {
        const state = dbStore.getSyncState(key);
        return [
          key,
          {
            count: cache.count,
            lastSyncAt: cache.lastSyncAt,
            lastRunStatus: state?.last_run_status ?? null,
            lastRunError: state?.last_run_error ?? null,
          },
        ];
      })
    ),
  });
});

module.exports = router;
