// Persists what @dashboard/quote-manager-client pulls down, so a server
// restart (dev restart, or a production redeploy -- this dashboard's own
// Pull-DashBoard.ps1 restarts the shell process on every deploy) never has
// to pay a full ~90-100-request cold resync again before this page shows
// anything. Same node:sqlite (DatabaseSync) + WAL house style every other
// page's own data.db already uses on this dashboard (workshop, supplier-
// reconcile, helpdesk-mailbox, packages-received).
//
// Each vendor record is kept in full as `raw_json` (the single source of
// truth an upsert ever needs, and a forward-compat safety net for any
// field not worth its own column yet -- same "promote a column later via a
// guarded ALTER TABLE" reasoning used elsewhere on this dashboard), PLUS a
// handful of flattened columns for the foreign keys/dates/status this page
// actually filters or sorts by today. The brief behind this page pulls
// from more than just Quote Manager (ticket info, goods tracking) -- this
// schema only covers what Quote Manager itself supplies; a later source
// gets its own table(s) here rather than being forced into these ones.
//
// `sync_state` holds ONE row per resource: `cursor_modified_after` is the
// ISO timestamp to pass as Quote Manager's own `modifiedAfter` filter on
// the NEXT incremental fetch (confirmed live to genuinely narrow results --
// see quote-manager-client's own top comment) -- set to the time a fetch
// STARTED, not finished, so a record modified mid-fetch is safely re-caught
// next time rather than possibly missed by a start/finish race. Only
// advanced after a fetch-and-upsert fully succeeds; a failed attempt
// leaves the old cursor in place so the next attempt retries the same
// window instead of silently skipping it.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS quotes (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER,
    owner_employee_id INTEGER,
    created_date TEXT,
    modified_date TEXT,
    raw_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_quotes_customer ON quotes(customer_id);

  CREATE TABLE IF NOT EXISTS sales_orders (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER,
    quote_id INTEGER,
    order_date TEXT,
    created_date TEXT,
    modified_date TEXT,
    raw_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_salesorders_customer ON sales_orders(customer_id);
  CREATE INDEX IF NOT EXISTS idx_salesorders_quote ON sales_orders(quote_id);

  CREATE TABLE IF NOT EXISTS purchase_orders (
    id INTEGER PRIMARY KEY,
    supplier_id INTEGER,
    sales_order_id INTEGER,
    status INTEGER,
    order_date TEXT,
    due_date TEXT,
    received_date TEXT,
    created_date TEXT,
    modified_date TEXT,
    raw_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_purchaseorders_supplier ON purchase_orders(supplier_id);
  CREATE INDEX IF NOT EXISTS idx_purchaseorders_salesorder ON purchase_orders(sales_order_id);

  CREATE TABLE IF NOT EXISTS purchase_order_lines (
    id INTEGER PRIMARY KEY,
    purchase_order_id INTEGER NOT NULL,
    raw_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_polines_po ON purchase_order_lines(purchase_order_id);
  -- One row per PO whose lines have ever been fetched -- fetched_at drives
  -- that PO's own line-detail TTL (separate from the main snapshot TTL,
  -- since lines are fetched lazily per order, not eagerly for every order).
  CREATE TABLE IF NOT EXISTS purchase_order_lines_fetched (
    purchase_order_id INTEGER PRIMARY KEY,
    fetched_at TEXT NOT NULL
  );

  -- Same lazy-fetch, persisted-once-looked-at shape as purchase_order_lines
  -- above, for Quote and Sales Order's own line items (by request -- the
  -- Related Orders popup shows what's actually in each, not just the
  -- order-level status rows). Quote lines have no 'quoteID' of their own
  -- to filter by (confirmed against the real spec -- only
  -- 'quoteSectionID'), so they're looked up via that quote's own sections
  -- first; 'quote_id' is still recorded here as the key THIS cache reads
  -- back by, even though it's not a column Quote Manager's own API filters
  -- on.
  CREATE TABLE IF NOT EXISTS quote_lines (
    id INTEGER PRIMARY KEY,
    quote_id INTEGER NOT NULL,
    raw_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_quotelines_quote ON quote_lines(quote_id);
  CREATE TABLE IF NOT EXISTS quote_lines_fetched (
    quote_id INTEGER PRIMARY KEY,
    fetched_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sales_order_lines (
    id INTEGER PRIMARY KEY,
    sales_order_id INTEGER NOT NULL,
    raw_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_salesorderlines_so ON sales_order_lines(sales_order_id);
  CREATE TABLE IF NOT EXISTS sales_order_lines_fetched (
    sales_order_id INTEGER PRIMARY KEY,
    fetched_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY,
    raw_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS suppliers (
    id INTEGER PRIMARY KEY,
    raw_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY,
    raw_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    resource TEXT PRIMARY KEY,
    cursor_modified_after TEXT,
    last_run_at TEXT,
    last_run_status TEXT,
    last_run_error TEXT,
    last_run_rows INTEGER
  );
`);

const FLAT_COLUMNS = {
  quotes: (q) => ({ $id: q.id, $customer_id: q.customerID ?? null, $owner_employee_id: q.ownerEmployeeID ?? null, $created_date: q.createdDate ?? null, $modified_date: q.modifiedDate ?? null }),
  sales_orders: (o) => ({ $id: o.id, $customer_id: o.customerID ?? null, $quote_id: o.quoteID ?? null, $order_date: o.orderDate ?? null, $created_date: o.createdDate ?? null, $modified_date: o.modifiedDate ?? null }),
  purchase_orders: (o) => ({
    $id: o.id,
    $supplier_id: o.supplierID ?? null,
    $sales_order_id: o.salesOrderID ?? null,
    $status: o.status ?? null,
    $order_date: o.orderDate ?? null,
    $due_date: o.dueDate ?? null,
    $received_date: o.receivedDate ?? null,
    $created_date: o.createdDate ?? null,
    $modified_date: o.modifiedDate ?? null,
  }),
  customers: (c) => ({ $id: c.id }),
  suppliers: (s) => ({ $id: s.id }),
  employees: (e) => ({ $id: e.id }),
};

const UPSERT_STATEMENTS = {};
function upsertStatementFor(table) {
  if (UPSERT_STATEMENTS[table]) return UPSERT_STATEMENTS[table];
  const flatCols = Object.keys(FLAT_COLUMNS[table]({})).map((c) => c.slice(1)); // strip leading '$'
  const allCols = [...flatCols, 'raw_json'];
  const placeholders = allCols.map((c) => `$${c}`).join(', ');
  const stmt = db.prepare(`INSERT OR REPLACE INTO ${table} (${allCols.join(', ')}) VALUES (${placeholders})`);
  UPSERT_STATEMENTS[table] = stmt;
  return stmt;
}

// Upserts a batch of vendor records (keyed by their own real `id`) into
// `table`, wrapped in one transaction -- thousands of individual
// auto-committing statements is needlessly slow next to one batch commit,
// and this page's own sync can easily be upserting 1,000+ rows at once on
// a cold start.
function upsertRows(table, rows) {
  if (rows.length === 0) return;
  const stmt = upsertStatementFor(table);
  const mapRow = FLAT_COLUMNS[table];
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      stmt.run({ ...mapRow(row), $raw_json: JSON.stringify(row) });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function listAllFromTable(table) {
  return db
    .prepare(`SELECT raw_json FROM ${table}`)
    .all()
    .map((r) => JSON.parse(r.raw_json));
}

function listQuotes() {
  return listAllFromTable('quotes');
}
function listSalesOrders() {
  return listAllFromTable('sales_orders');
}
function listPurchaseOrders() {
  return listAllFromTable('purchase_orders');
}
function listCustomers() {
  return listAllFromTable('customers');
}
function listSuppliers() {
  return listAllFromTable('suppliers');
}
function listEmployees() {
  return listAllFromTable('employees');
}

function getSyncState(resource) {
  return db.prepare(`SELECT * FROM sync_state WHERE resource = ?`).get(resource) || null;
}

function recordSyncSuccess(resource, cursorModifiedAfter, rowCount) {
  db.prepare(
    `INSERT INTO sync_state (resource, cursor_modified_after, last_run_at, last_run_status, last_run_error, last_run_rows)
     VALUES ($resource, $cursor, $lastRunAt, 'ok', NULL, $rows)
     ON CONFLICT(resource) DO UPDATE SET cursor_modified_after = $cursor, last_run_at = $lastRunAt, last_run_status = 'ok', last_run_error = NULL, last_run_rows = $rows`
  ).run({ $resource: resource, $cursor: cursorModifiedAfter, $lastRunAt: new Date().toISOString(), $rows: rowCount });
}

function recordSyncFailure(resource, errorMessage) {
  const existing = getSyncState(resource);
  db.prepare(
    `INSERT INTO sync_state (resource, cursor_modified_after, last_run_at, last_run_status, last_run_error, last_run_rows)
     VALUES ($resource, $cursor, $lastRunAt, 'error', $error, $rows)
     ON CONFLICT(resource) DO UPDATE SET last_run_at = $lastRunAt, last_run_status = 'error', last_run_error = $error`
  ).run({
    $resource: resource,
    $cursor: existing?.cursor_modified_after ?? null, // cursor NOT advanced on failure -- next attempt retries the same window
    $lastRunAt: new Date().toISOString(),
    $error: errorMessage,
    $rows: existing?.last_run_rows ?? 0,
  });
}

// Child-line stores (Quote Lines / Sales Order Lines / Purchase Order
// Lines) all share this exact shape: raw_json-only rows keyed by their
// parent's id (a line is only ever read as part of "this order's own
// lines", never looked up individually), plus a sibling `*_fetched` table
// recording when that parent's lines were last pulled, so the caller's own
// TTL can decide whether it's worth asking Quote Manager again. One
// factory rather than three near-identical copies of replace/list/
// getFetchedAt.
function makeChildLinesStore(table, fetchedTable, parentColumn) {
  function replace(parentId, lines) {
    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM ${table} WHERE ${parentColumn} = $parent`).run({ $parent: parentId });
      const stmt = db.prepare(`INSERT INTO ${table} (id, ${parentColumn}, raw_json) VALUES ($id, $parent, $raw)`);
      for (const line of lines) {
        stmt.run({ $id: line.id, $parent: parentId, $raw: JSON.stringify(line) });
      }
      db.prepare(
        `INSERT INTO ${fetchedTable} (${parentColumn}, fetched_at) VALUES ($parent, $at)
         ON CONFLICT(${parentColumn}) DO UPDATE SET fetched_at = $at`
      ).run({ $parent: parentId, $at: new Date().toISOString() });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function list(parentId) {
    return db
      .prepare(`SELECT raw_json FROM ${table} WHERE ${parentColumn} = ? ORDER BY id`)
      .all(parentId)
      .map((r) => JSON.parse(r.raw_json));
  }

  function getFetchedAt(parentId) {
    const row = db.prepare(`SELECT fetched_at FROM ${fetchedTable} WHERE ${parentColumn} = ?`).get(parentId);
    return row ? row.fetched_at : null;
  }

  return { replace, list, getFetchedAt };
}

const purchaseOrderLinesStore = makeChildLinesStore('purchase_order_lines', 'purchase_order_lines_fetched', 'purchase_order_id');
const quoteLinesStore = makeChildLinesStore('quote_lines', 'quote_lines_fetched', 'quote_id');
const salesOrderLinesStore = makeChildLinesStore('sales_order_lines', 'sales_order_lines_fetched', 'sales_order_id');

module.exports = {
  upsertRows,
  listQuotes,
  listSalesOrders,
  listPurchaseOrders,
  listCustomers,
  listSuppliers,
  listEmployees,
  getSyncState,
  recordSyncSuccess,
  recordSyncFailure,
  replacePurchaseOrderLines: purchaseOrderLinesStore.replace,
  getPurchaseOrderLines: purchaseOrderLinesStore.list,
  getPurchaseOrderLinesFetchedAt: purchaseOrderLinesStore.getFetchedAt,
  replaceQuoteLines: quoteLinesStore.replace,
  getQuoteLines: quoteLinesStore.list,
  getQuoteLinesFetchedAt: quoteLinesStore.getFetchedAt,
  replaceSalesOrderLines: salesOrderLinesStore.replace,
  getSalesOrderLines: salesOrderLinesStore.list,
  getSalesOrderLinesFetchedAt: salesOrderLinesStore.getFetchedAt,
};
