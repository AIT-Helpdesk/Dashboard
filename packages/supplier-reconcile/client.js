export const id = "supplier-reconcile";
export const label = "Supplier Reconciliation";

// Module-scope cache, same "survive a re-mount instantly" reasoning every
// other page's own lastData uses -- the shell tears down and re-creates
// this page's DOM on every navigation away and back, but this module
// itself stays loaded.
let lastUploads = null;
let lastSuppliers = null;
let lastSupplierStatus = null;
let lastFoxitReconcile = null;
let lastAussieBroadbandReconcile = null;
let lastEasyDmarcReconcile = null;
let lastExclaimerReconcile = null;
let lastHuntressReconcile = null;
let lastFilesSupplier = null;
let lastFilesData = null;

// Per-column filter text for each of the 4 reconciliation tables, by
// request ("add filters on all columns... amount and percentage columns
// able to use > and <") -- module-scope so a filter typed in survives a
// page remount, same lifetime as the lastXxxReconcile data it filters.
// Keyed by each table's own COLUMNS[].key below.
let foxitColumnFilters = {};
let abColumnFilters = {};
let easydmarcColumnFilters = {};
let exclaimerColumnFilters = {};
let huntressColumnFilters = {};

const FOXIT_SUPPLIER_NAME = 'Foxit (from Pax8)';
const AUSSIE_BROADBAND_SUPPLIER_NAME = 'Aussie Broadband';
const EASYDMARC_SUPPLIER_NAME = 'EasyDMARC';
const EXCLAIMER_SUPPLIER_NAME = 'Exclaimer';
const HUNTRESS_SUPPLIER_NAME = 'Huntress';
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// One entry per filterable column, in the exact on-screen column order,
// for each of the 4 reconciliation tables -- `value` reads the plain
// comparable value (a number for amount/percentage columns, text
// otherwise), same "plain value, not the rendered HTML" convention
// contact-search's own COLUMNS already uses for the same reason. A
// column left out of a row's data (e.g. Foxit's Contract Qty / Exclaimer's
// Contract Units when there's no Name:PAX8/exact-company match at all)
// reads back as null, which a > / < / = filter always excludes and a
// plain-text filter treats as empty rather than the literal word "null".
const FOXIT_COLUMNS = [
  { key: 'client', type: 'text', value: (r) => r.companyName },
  { key: 'pax8Qty', type: 'number', value: (r) => r.pax8Quantity },
  { key: 'contractQty', type: 'number', value: (r) => (r.matchedToAutotask ? r.contractQuantity : null) },
  { key: 'cost', type: 'number', value: (r) => r.contractCost },
  { key: 'sell', type: 'number', value: (r) => r.contractSell },
  { key: 'diff', type: 'number', value: (r) => r.contractSell - r.contractCost },
  { key: 'percent', type: 'number', value: (r) => r.marginPercent },
  { key: 'changes', type: 'text', value: (r) => r.recentChanges.map((c) => `${c.ticketNumber || ''} ${c.description || ''} ${c.period || ''}`).join(' ') },
];
const AB_COLUMNS = [
  { key: 'client', type: 'text', value: (r) => (r.matched ? r.companyName : r.clientNameFromCsv) },
  { key: 'avcOvc', type: 'text', value: (r) => r.avcOvc },
  { key: 'product', type: 'text', value: (r) => r.productName },
  { key: 'cost', type: 'number', value: (r) => r.contractCost },
  { key: 'sell', type: 'number', value: (r) => r.contractSell },
  { key: 'diff', type: 'number', value: (r) => r.contractSell - r.contractCost },
  { key: 'percent', type: 'number', value: (r) => r.marginPercent },
];
// EasyDMARC's own rows aren't per-circuit like the others -- see
// easyDmarcNormalizedRows() below, which flattens its client rows AND its
// one aggregate "missing" row into this same shape so one filter
// framework can cover every table on the page.
const EASYDMARC_COLUMNS = [
  { key: 'client', type: 'text', value: (r) => r.clientName },
  { key: 'domains', type: 'text', value: (r) => r.domains.join(' ') },
  { key: 'cost', type: 'number', value: (r) => r.totalCost },
];
const EXCLAIMER_COLUMNS = [
  { key: 'client', type: 'text', value: (r) => r.companyName || r.clientNameFromPdf },
  { key: 'edition', type: 'text', value: (r) => r.edition },
  { key: 'invoicedUsers', type: 'number', value: (r) => r.invoicedUsers },
  { key: 'contractUnits', type: 'number', value: (r) => (r.matchedToAutotask ? r.contractUnits : null) },
  { key: 'cost', type: 'number', value: (r) => r.cost },
  { key: 'sell', type: 'number', value: (r) => r.sell },
  { key: 'diff', type: 'number', value: (r) => r.diff },
  { key: 'percent', type: 'number', value: (r) => r.marginPercent },
];
// Huntress's own rows aren't per-circuit/per-invoice either -- same
// "flatten client rows and the unresolved-org rows into one common shape"
// reasoning as EASYDMARC_COLUMNS above (see huntressNormalizedRows()).
const HUNTRESS_COLUMNS = [
  { key: 'client', type: 'text', value: (r) => r.clientName },
  { key: 'orgs', type: 'text', value: (r) => r.orgs.join(' ') },
  { key: 'endpoints', type: 'number', value: (r) => r.totalQuantity },
  { key: 'managedServices', type: 'number', value: (r) => r.managedServicesCount },
  // The $ cost of endpoints NOT covered by a Managed Services seat -- by
  // request (Jan 2027), this is a LOSS (Huntress bills per endpoint
  // regardless of seat coverage), never shown for the opposite direction
  // (more seats than endpoints isn't a cost problem). See
  // huntressNormalizedRows() for how it's computed.
  { key: 'loss', type: 'number', value: (r) => r.lossCost },
  { key: 'cost', type: 'number', value: (r) => r.totalCost },
];

// A column filter box's own text, parsed against one column -- text
// columns (and a number column with no leading operator) do the same
// plain case-insensitive substring match contact-search's own per-column
// filters already use; a number/percentage column ADDITIONALLY accepts a
// leading >, <, >=, <= or = against that column's raw number (e.g.
// ">100" or "<=-5"), by request. A row with no value at all for a number
// column (null) never matches an operator, same reasoning as the
// COLUMNS[].value comment above.
const NUMERIC_FILTER_RE = /^\s*(>=|<=|>|<|=)\s*(-?\d+(?:\.\d+)?)\s*$/;
function columnMatches(col, row, filterText) {
  const trimmed = (filterText || '').trim();
  if (!trimmed) return true;
  const raw = col.value(row);
  if (col.type === 'number') {
    const m = trimmed.match(NUMERIC_FILTER_RE);
    if (m) {
      if (raw === null || raw === undefined || Number.isNaN(raw)) return false;
      const num = Number(m[2]);
      switch (m[1]) {
        case '>':
          return raw > num;
        case '<':
          return raw < num;
        case '>=':
          return raw >= num;
        case '<=':
          return raw <= num;
        case '=':
          return raw === num;
      }
    }
  }
  const text = raw === null || raw === undefined ? '' : String(raw);
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

// `alwaysShow`, when given, bypasses every column filter for a row --
// used only by Exclaimer's own "Could not read" parse-error rows, which
// carry none of the real columns' data and should never silently vanish
// behind a filter someone typed for a different row.
function applyColumnFilters(columns, rows, filters, alwaysShow) {
  return rows.filter((row) => (alwaysShow && alwaysShow(row)) || columns.every((col) => columnMatches(col, row, filters[col.key])));
}

function filterRowHtml(tableKey, columns) {
  return `<tr class="src-filter-row">${columns
    .map(
      (col) =>
        `<th><input type="text" class="cs-column-filter-input" data-table="${tableKey}" data-filter-key="${col.key}" placeholder="${col.type === 'number' ? '>/< or text' : 'Filter...'}" /></th>`
    )
    .join('')}</tr>`;
}

export function mount(container) {
  container.innerHTML = `
    <style>
      /* Fit-to-content, not full page width, by request -- same
         .dns-check-compact-table/.m365-table-compact convention every
         other "shrink this table to its own content" table on this
         dashboard already uses. */
      .src-table-wrap { display: inline-block; width: auto; overflow-x: auto; max-width: 100%; }
      .src-table-wrap table { width: auto; }
      .src-file-link { color: var(--accent); }
      .src-form-row { display: flex; gap: 0.6rem; flex-wrap: wrap; align-items: center; }
      #supplier-input { width: 16rem; }
      #year-input { width: 5rem; }
      #month-input { width: 4.5rem; }
      /* Same tighter font-size/padding recipe .contract-services-table
         already uses, by request -- the default dashboard-wide th/td
         (0.9rem/0.5rem 1rem) read as too roomy for this many columns.
         Applied to every table on this page, not just one -- by request,
         "1/2 a job", "Change the text size and row size to be like the
         Upload Log" (for the Available Reconciliations table too). */
      .src-foxit-table th,
      .src-foxit-table td,
      .src-ab-table th,
      .src-ab-table td,
      .src-easydmarc-table th,
      .src-easydmarc-table td,
      .src-exclaimer-table th,
      .src-exclaimer-table td,
      .src-huntress-table th,
      .src-huntress-table td,
      .src-reconciliations-table th,
      .src-reconciliations-table td,
      .src-uploads-table th,
      .src-uploads-table td {
        font-size: 0.78rem;
        padding: 0.3rem 0.75rem;
        vertical-align: top;
      }
      /* One pill button per known supplier, by request -- "we won't want
         every supplier listed like this" (a whole always-visible section
         per supplier) -- these replace that with a single compact status
         row. Colors reuse the exact dashboard-wide .cell-flag-* values,
         just as a filled pill rather than plain text, same "!important,
         always wins" reasoning those already need. */
      .src-supplier-buttons { flex-wrap: wrap; margin-bottom: 0.5rem; }
      .src-supplier-status-red { background: color-mix(in srgb, #dc2626 18%, transparent) !important; color: #dc2626 !important; }
      .src-supplier-status-orange { background: color-mix(in srgb, #f59e0b 18%, transparent) !important; color: #f59e0b !important; }
      .src-supplier-status-green { background: color-mix(in srgb, #16a34a 18%, transparent) !important; color: #16a34a !important; }
      .src-supplier-status-filetypes { color: var(--muted) !important; font-weight: 400; }
      /* The files a reconciliation ran against, listed BELOW its own
         description text -- by request -- rather than inline in the
         middle of the sentence. Same text size as the table content
         below it (0.78rem, see above), and a real gap before that table
         -- by request, both were too close/same-looking before. */
      .src-reconcile-files { font-size: 0.78rem; margin-bottom: 0.75rem; }
      .src-reconcile-files ul { margin: 0.2rem 0 0; padding-left: 1.2rem; }
      /* Bigger/bolder than the red churn mark next to it, by request --
         easier to spot a new client at a glance. */
      .src-churn-new { font-size: 1.1rem; font-weight: 700; }
      /* The per-period Files cell's own marker+filename grid -- by
         request, so churn icons get their own fixed-width column (no
         header, just wide enough for the icon) and every filename in
         the period starts at the same x-position regardless of whether
         its own row has a marker. Overrides the outer table's own
         td padding, which would otherwise cascade in here too. */
      .src-reconciliations-table .src-file-list-table { border-collapse: collapse; font-size: 0.78rem; }
      .src-reconciliations-table .src-file-list-table td { padding: 0 0.3rem 0 0; border: none; }
      .src-reconciliations-table .src-file-marker-cell { width: 1%; white-space: nowrap; }
      /* One totals row right under the column headers, by request -- bold
         + a border sets it apart as a summary, same weight the existing
         Client Totals convention elsewhere on this dashboard already
         uses, just positioned at the top instead of the bottom here. */
      .src-totals-row { font-weight: 700; border-bottom: 2px solid var(--border); background: color-mix(in srgb, var(--fg) 8%, transparent) !important; }
    </style>
    <header class="page-header">
      <h1>Supplier Reconciliation</h1>
    </header>
    <p class="inline-subtext">Upload a supplier's spreadsheet or PDF (statement, usage report, etc.) to file it in SharePoint for reconciling against the matching Autotask contract. This page only files the upload for now -- it doesn't read or reconcile anything in it yet.</p>
    <div class="date-form src-form-row">
      <input type="text" id="supplier-input" class="wsp-field" list="supplier-options" placeholder="Supplier name" autocomplete="off" />
      <datalist id="supplier-options"></datalist>
      <input type="number" id="year-input" class="wsp-field" placeholder="Year" />
      <input type="number" id="month-input" class="wsp-field" placeholder="Month" min="1" max="12" />
      <input type="file" id="file-input" accept=".pdf,.xlsx,.xls,.csv" />
      <button type="button" id="upload-button" class="button-link button-link--small" disabled>Upload</button>
      <button type="button" id="toggle-upload-log-button" class="button-link button-link--small">Show Upload Log</button>
    </div>
    <p id="upload-status" class="status" hidden></p>

    <h2 id="reconcile-heading">Reconcile</h2>
    <p class="inline-subtext"><span class="cell-flag-red">Red</span>: nothing filed yet.<br><span class="cell-flag-orange">Orange</span>: latest available isn't the current period.<br><span class="cell-flag-green">Green</span>: latest available IS the current period.<br>Click a supplier to reconcile its latest period (where a supplier has real reconciliation logic) and see its files below.</p>
    <div class="date-form src-supplier-buttons" id="supplier-status-buttons"></div>
    <p id="supplier-status-status" class="status" hidden></p>

    <div id="foxit-table-section" hidden>
      <p id="foxit-note" class="inline-subtext"></p>
      <div id="foxit-files" class="inline-subtext src-reconcile-files"></div>
      <p id="foxit-status" class="status" hidden></p>
      <div class="src-table-wrap">
        <table class="src-foxit-table">
          <thead>
            <tr class="shaded-row">
              <th>Client</th>
              <th>Pax8 Qty</th>
              <th>Contract Qty</th>
              <th>Cost</th>
              <th>Sell</th>
              <th>Diff</th>
              <th>%</th>
              <th>Recent Changes</th>
            </tr>
            ${filterRowHtml('foxit', FOXIT_COLUMNS)}
          </thead>
          <tbody id="foxit-table-body"></tbody>
        </table>
      </div>
    </div>

    <div id="ab-table-section" hidden>
      <p id="ab-note" class="inline-subtext"></p>
      <div id="ab-files" class="inline-subtext src-reconcile-files"></div>
      <p id="ab-status" class="status" hidden></p>
      <div class="src-table-wrap">
        <table class="src-ab-table">
          <thead>
            <tr class="shaded-row">
              <th>Client</th>
              <th>AVC/OVC</th>
              <th>Product</th>
              <th>Cost</th>
              <th>Sell</th>
              <th>Diff</th>
              <th>%</th>
            </tr>
            ${filterRowHtml('ab', AB_COLUMNS)}
          </thead>
          <tbody id="ab-table-body"></tbody>
        </table>
      </div>
    </div>

    <div id="easydmarc-table-section" hidden>
      <p id="easydmarc-note" class="inline-subtext"></p>
      <div id="easydmarc-files" class="inline-subtext src-reconcile-files"></div>
      <p id="easydmarc-status" class="status" hidden></p>
      <div class="src-table-wrap">
        <table class="src-easydmarc-table">
          <thead>
            <tr class="shaded-row">
              <th>Client</th>
              <th>Domains</th>
              <th>Cost</th>
            </tr>
            ${filterRowHtml('easydmarc', EASYDMARC_COLUMNS)}
          </thead>
          <tbody id="easydmarc-table-body"></tbody>
        </table>
      </div>
    </div>

    <div id="exclaimer-table-section" hidden>
      <p id="exclaimer-note" class="inline-subtext"></p>
      <div id="exclaimer-files" class="inline-subtext src-reconcile-files"></div>
      <p id="exclaimer-status" class="status" hidden></p>
      <div class="src-table-wrap">
        <table class="src-exclaimer-table">
          <thead>
            <tr class="shaded-row">
              <th>Client</th>
              <th>Edition</th>
              <th>Invoiced Users</th>
              <th>Contract Units</th>
              <th>Cost</th>
              <th>Sell</th>
              <th>Diff</th>
              <th>%</th>
            </tr>
            ${filterRowHtml('exclaimer', EXCLAIMER_COLUMNS)}
          </thead>
          <tbody id="exclaimer-table-body"></tbody>
        </table>
      </div>
    </div>

    <div id="huntress-table-section" hidden>
      <p id="huntress-note" class="inline-subtext"></p>
      <div id="huntress-files" class="inline-subtext src-reconcile-files"></div>
      <p id="huntress-status" class="status" hidden></p>
      <div class="src-table-wrap">
        <table class="src-huntress-table">
          <thead>
            <tr class="shaded-row">
              <th>Client</th>
              <th>Organizations</th>
              <th>Endpoints</th>
              <th>Managed Services</th>
              <th>Loss</th>
              <th>Cost</th>
            </tr>
            ${filterRowHtml('huntress', HUNTRESS_COLUMNS)}
          </thead>
          <tbody id="huntress-table-body"></tbody>
        </table>
      </div>
    </div>

    <h2>Available Reconciliations</h2>
    <p class="inline-subtext">Every real file SharePoint has for the selected supplier, grouped by the period in its own filename -- not just what's been uploaded through this page.</p>
    <p id="files-status" class="status" hidden></p>
    <div class="src-table-wrap">
      <table class="src-reconciliations-table">
        <thead>
          <tr class="shaded-row">
            <th></th>
            <th>Year - Month</th>
            <th>Count</th>
            <th>Files</th>
          </tr>
        </thead>
        <tbody id="files-table-body"></tbody>
      </table>
    </div>

    <div id="table-section" hidden>
      <h2>Upload Log</h2>
      <p id="table-note" class="inline-subtext"></p>
      <div class="src-table-wrap">
        <table class="src-uploads-table">
          <thead>
            <tr class="shaded-row">
              <th>When (AEST)</th>
              <th>Supplier</th>
              <th>Year</th>
              <th>Month</th>
              <th>File</th>
              <th>Uploaded By</th>
            </tr>
          </thead>
          <tbody id="table-body"></tbody>
        </table>
      </div>
    </div>
  `;

  const supplierInput = container.querySelector('#supplier-input');
  const supplierOptionsEl = container.querySelector('#supplier-options');
  const yearInput = container.querySelector('#year-input');
  const monthInput = container.querySelector('#month-input');
  const fileInput = container.querySelector('#file-input');
  const uploadButton = container.querySelector('#upload-button');
  const uploadStatusEl = container.querySelector('#upload-status');
  const reconcileHeadingEl = container.querySelector('#reconcile-heading');
  const toggleUploadLogButton = container.querySelector('#toggle-upload-log-button');
  const tableSectionEl = container.querySelector('#table-section');
  const tableNoteEl = container.querySelector('#table-note');
  const tableBodyEl = container.querySelector('#table-body');
  const supplierStatusButtonsEl = container.querySelector('#supplier-status-buttons');
  const supplierStatusStatusEl = container.querySelector('#supplier-status-status');
  const foxitNoteEl = container.querySelector('#foxit-note');
  const foxitFilesEl = container.querySelector('#foxit-files');
  const foxitStatusEl = container.querySelector('#foxit-status');
  const foxitTableSectionEl = container.querySelector('#foxit-table-section');
  const foxitTableBodyEl = container.querySelector('#foxit-table-body');
  const abNoteEl = container.querySelector('#ab-note');
  const abFilesEl = container.querySelector('#ab-files');
  const abStatusEl = container.querySelector('#ab-status');
  const abTableSectionEl = container.querySelector('#ab-table-section');
  const abTableBodyEl = container.querySelector('#ab-table-body');
  const easydmarcNoteEl = container.querySelector('#easydmarc-note');
  const easydmarcFilesEl = container.querySelector('#easydmarc-files');
  const easydmarcStatusEl = container.querySelector('#easydmarc-status');
  const easydmarcTableSectionEl = container.querySelector('#easydmarc-table-section');
  const easydmarcTableBodyEl = container.querySelector('#easydmarc-table-body');
  const exclaimerNoteEl = container.querySelector('#exclaimer-note');
  const exclaimerFilesEl = container.querySelector('#exclaimer-files');
  const exclaimerStatusEl = container.querySelector('#exclaimer-status');
  const exclaimerTableSectionEl = container.querySelector('#exclaimer-table-section');
  const exclaimerTableBodyEl = container.querySelector('#exclaimer-table-body');
  const huntressNoteEl = container.querySelector('#huntress-note');
  const huntressFilesEl = container.querySelector('#huntress-files');
  const huntressStatusEl = container.querySelector('#huntress-status');
  const huntressTableSectionEl = container.querySelector('#huntress-table-section');
  const huntressTableBodyEl = container.querySelector('#huntress-table-body');
  const filesStatusEl = container.querySelector('#files-status');
  const filesTableBodyEl = container.querySelector('#files-table-body');

  const now = new Date();
  yearInput.value = now.getFullYear();
  monthInput.value = now.getMonth() + 1;

  function updateUploadButton() {
    const month = Number(monthInput.value);
    uploadButton.disabled =
      !supplierInput.value.trim() || !yearInput.value.trim() || !(month >= 1 && month <= 12) || !fileInput.files.length;
  }
  supplierInput.addEventListener('input', updateUploadButton);
  yearInput.addEventListener('input', updateUploadButton);
  monthInput.addEventListener('input', updateUploadButton);
  fileInput.addEventListener('change', updateUploadButton);

  async function fetchJson(url, method, body) {
    const res = await fetch(url, body ? { method, body } : undefined);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  async function loadSuppliers() {
    try {
      const data = await fetchJson('/api/supplier-reconcile/suppliers');
      lastSuppliers = data.suppliers;
      renderSupplierOptions(data.suppliers);
    } catch {
      // Best-effort -- the supplier field still works as a plain free-text input without suggestions.
    }
  }

  function renderSupplierOptions(suppliers) {
    supplierOptionsEl.innerHTML = suppliers.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('');
  }

  function formatMoney(n) {
    return n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });
  }

  // Which suppliers have real reconciliation logic behind them -- add an
  // entry here the day a THIRD supplier gets one, same shape either
  // existing one already follows. Driven entirely by SUPPLIER NAME, not a
  // separate id -- matches db.js's own `supplier` column and every other
  // lookup on this page.
  const RECONCILERS = {
    [FOXIT_SUPPLIER_NAME]: { load: loadFoxitReconcile, tableSectionEl: foxitTableSectionEl },
    [AUSSIE_BROADBAND_SUPPLIER_NAME]: { load: loadAussieBroadbandReconcile, tableSectionEl: abTableSectionEl },
    [EASYDMARC_SUPPLIER_NAME]: { load: loadEasyDmarcReconcile, tableSectionEl: easydmarcTableSectionEl },
    [EXCLAIMER_SUPPLIER_NAME]: { load: loadExclaimerReconcile, tableSectionEl: exclaimerTableSectionEl },
    [HUNTRESS_SUPPLIER_NAME]: { load: loadHuntressReconcile, tableSectionEl: huntressTableSectionEl },
  };

  // Only one supplier's own results are ever worth looking at at once --
  // hides whichever ISN'T the one just requested, so switching supplier
  // never leaves a stale result sitting around further down the page.
  function hideOtherReconcileResults(exceptEl) {
    for (const { tableSectionEl } of Object.values(RECONCILERS)) {
      if (tableSectionEl !== exceptEl) tableSectionEl.hidden = true;
    }
  }

  // "YYYY-MM" for TODAY, AEST -- same Australia/Brisbane convention
  // (true AEST year-round, no daylight saving) every other operational
  // timestamp on this dashboard already follows. Used only to decide a
  // supplier status button's own color (green: latest available data IS
  // this month; orange: it's older) -- never sent anywhere, purely a
  // display decision made with the viewer's own notion of "now".
  function currentMonthKeyAest() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Brisbane', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
    return `${parts.find((p) => p.type === 'year').value}-${parts.find((p) => p.type === 'month').value}`;
  }

  async function loadSupplierStatus() {
    supplierStatusStatusEl.hidden = false;
    supplierStatusStatusEl.className = 'status loading';
    supplierStatusStatusEl.textContent = 'Loading...';
    try {
      const data = await fetchJson('/api/supplier-reconcile/supplier-status');
      lastSupplierStatus = data.suppliers;
      renderSupplierStatusButtons(data.suppliers);
      supplierStatusStatusEl.hidden = true;
    } catch (err) {
      supplierStatusStatusEl.className = 'status error';
      supplierStatusStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  // Label format and colors both by request: "{Supplier} : {latest
  // available Period (Show Month Only)}" when there's real data, plain
  // "{Supplier}" (red) when there's none at all; green when the latest
  // available period IS the current one, orange when it's older. The
  // file type(s) behind that latest period are appended in grey,
  // bracketed, by request (Nov 2026) -- "xlsx, csv, pdf (yes there will
  // be some PDFs later)".
  function supplierStatusButtonHtml(s) {
    const fileTypesHtml = s.fileTypes && s.fileTypes.length ? ` <span class="src-supplier-status-filetypes">(${escapeHtml(s.fileTypes.join(', '))})</span>` : '';
    if (!s.latestMonthKey) {
      return `<button type="button" class="button-link button-link--small src-supplier-status-button src-supplier-status-red" data-supplier="${escapeHtml(s.name)}">${escapeHtml(s.name)}</button>`;
    }
    const [y, m] = s.latestMonthKey.split('-');
    const colorClass = s.latestMonthKey === currentMonthKeyAest() ? 'src-supplier-status-green' : 'src-supplier-status-orange';
    return `<button type="button" class="button-link button-link--small src-supplier-status-button ${colorClass}" data-supplier="${escapeHtml(s.name)}" data-year="${escapeHtml(y)}" data-month="${escapeHtml(m)}">${escapeHtml(s.name)} : ${MONTH_NAMES[Number(m) - 1]}${fileTypesHtml}</button>`;
  }

  function renderSupplierStatusButtons(suppliers) {
    supplierStatusButtonsEl.innerHTML = suppliers.map(supplierStatusButtonHtml).join('');
    supplierStatusButtonsEl.querySelectorAll('.src-supplier-status-button').forEach((btn) => {
      btn.addEventListener('click', () => selectSupplier(btn.dataset.supplier));
    });
  }

  // "Reconcile" (nothing chosen yet) -> "Getting Files List {Supplier}"
  // (files are being fetched, right after a supplier button is clicked)
  // -> "Reconciling {Supplier}" (files are showing, but no period picked
  // yet) -> "Reconciling {Supplier} for {Period}" (a period's own
  // reconciliation is running) -> "Reconciliation Below {Supplier} for
  // {Period}" (that run finished and its outcome is showing below) -- by
  // request.
  function setFilesLoadingHeading(supplierName) {
    reconcileHeadingEl.textContent = `Getting Files List ${supplierName}`;
  }
  function setReconcileHeading(supplierName, periodText) {
    reconcileHeadingEl.textContent = periodText ? `Reconciling ${supplierName} for ${periodText}` : `Reconciling ${supplierName}`;
  }
  function setReconcileDoneHeading(supplierName, periodText) {
    reconcileHeadingEl.textContent = periodText ? `Reconciliation Below ${supplierName} for ${periodText}` : `Reconciling ${supplierName}`;
  }

  // Only ever SELECTS a supplier (shows its files below) -- by request,
  // "in the first instance we pick a supplier then choose the period to
  // reconcile... clicking a different supplier [used to] just start
  // processing... wait for a choice" -- never reconciles anything on its
  // own. A specific period only ever gets reconciled from its own
  // "Reconcile" button in the Available Reconciliations table below (see
  // renderFilesSection()), the same action every time, first supplier or
  // the fifth.
  async function selectSupplier(supplierName) {
    // Clears any OTHER supplier's own reconciliation table still showing
    // from before -- by request ("this says Netsip and then EasyDMARC and
    // then Netsip again... messy"). Picking a supplier never itself runs a
    // reconciliation (see this function's own comment below), so there's
    // nothing of ITS OWN to preserve here either -- a fresh period pick
    // always shows its own result from scratch via its own "Reconcile"
    // button anyway.
    hideOtherReconcileResults();
    setFilesLoadingHeading(supplierName);
    await loadFiles(supplierName);
    setReconcileHeading(supplierName);
  }

  async function loadUploads() {
    try {
      const data = await fetchJson('/api/supplier-reconcile/uploads');
      lastUploads = data.uploads;
      renderUploads(data.uploads);
    } catch (err) {
      tableBodyEl.innerHTML = `<tr><td colspan="6" class="status error">Error loading uploads: ${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function renderUploads(uploads) {
    tableNoteEl.textContent = `Showing ${uploads.length} most recent upload${uploads.length === 1 ? '' : 's'}.`;
    if (uploads.length === 0) {
      tableBodyEl.innerHTML = `<tr><td colspan="6" class="status">No uploads yet.</td></tr>`;
      return;
    }
    tableBodyEl.innerHTML = uploads.map(uploadRowHtml).join('');
  }

  function uploadRowHtml(u) {
    const fileCell = u.fileUrl
      ? `<a class="src-file-link" href="${escapeHtml(u.fileUrl)}" target="_blank" rel="noopener">${escapeHtml(u.filename)}</a>`
      : escapeHtml(u.filename);
    return `
      <tr>
        <td>${formatAest(u.createdAt)}</td>
        <td>${escapeHtml(u.supplier)}</td>
        <td>${escapeHtml(u.year)}</td>
        <td>${escapeHtml(u.month || '')}</td>
        <td>${fileCell}</td>
        <td>${escapeHtml(u.uploadedByName || '')}</td>
      </tr>
    `;
  }

  // Lazy -- by request, the Upload Log itself is now a "show if
  // requested" button, so there's no reason to fetch it before anyone's
  // actually asked to see it.
  let uploadLogShown = false;
  toggleUploadLogButton.addEventListener('click', async () => {
    uploadLogShown = !uploadLogShown;
    tableSectionEl.hidden = !uploadLogShown;
    toggleUploadLogButton.textContent = uploadLogShown ? 'Hide Upload Log' : 'Show Upload Log';
    if (uploadLogShown && !lastUploads) await loadUploads();
  });

  // Against one PERIOD -- explicitly passed { year, month } (a row's own
  // "Reconcile" button in Available Reconciliations) or, when omitted,
  // the most recent one SharePoint actually has (server.js's own
  // default, and what a supplier's own status button above asks for).
  // Re-downloaded fresh from SharePoint and re-queried against Autotask
  // live every call, nothing cached, so re-running this later (after a
  // contract's been fixed up) always reflects the current real state of
  // both sides.
  async function loadFoxitReconcile(period) {
    hideOtherReconcileResults(foxitTableSectionEl);
    foxitTableSectionEl.hidden = false;
    foxitStatusEl.hidden = false;
    foxitStatusEl.className = 'status loading';
    foxitStatusEl.textContent = 'Checking...';
    try {
      const qs = period ? `?year=${encodeURIComponent(period.year)}&month=${encodeURIComponent(period.month)}` : '';
      const data = await fetchJson(`/api/supplier-reconcile/foxit-reconcile${qs}`);
      lastFoxitReconcile = data;
      renderFoxitReconcile(data);
      foxitStatusEl.hidden = true;
      setReconcileDoneHeading(FOXIT_SUPPLIER_NAME, data.period ? periodLabel(data.period) : null);
    } catch (err) {
      foxitStatusEl.className = 'status error';
      foxitStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  function filesListHtml(files) {
    return `<ul>${files.map((f) => `<li><a class="src-file-link" href="${escapeHtml(f.webUrl)}" target="_blank" rel="noopener">${escapeHtml(f.name)}</a></li>`).join('')}</ul>`;
  }

  // Shared by Foxit/Aussie Broadband/EasyDMARC -- by request ("A file that
  // is not recognised when reconciling... should be removed and dumped in
  // the Supplier Docs/Reconcile/File Not Recognised folder"), server.js's
  // three reconcile routes each already did that move and report which
  // files; this just makes it visible here rather than the file silently
  // vanishing from the list with no explanation. Exclaimer has no
  // equivalent -- its own files are read-only from Invoice Intake's
  // already-filed tree, never moved by this page.
  function notRecognisedNoteHtml(data) {
    if (!data.notRecognised || data.notRecognised.length === 0) return '';
    const names = data.notRecognised.map((f) => escapeHtml(f.name)).join(', ');
    return ` <span class="cell-flag-red">${data.notRecognised.length} file${data.notRecognised.length === 1 ? '' : 's'} not recognised, moved to Supplier Docs/Reconcile/File Not Recognised: ${names}.</span>`;
  }

  function renderFoxitReconcile(data) {
    if (!data.period) {
      foxitNoteEl.textContent = `No "${FOXIT_SUPPLIER_NAME}" files found yet -- upload one above to see it reconciled here.`;
      foxitFilesEl.innerHTML = '';
      foxitTableBodyEl.innerHTML = '';
      return;
    }
    foxitNoteEl.innerHTML = `<strong>${escapeHtml(FOXIT_SUPPLIER_NAME)}</strong> -- vs. each client's own contract for ${escapeHtml(data.period.monthKey || '')}. Target markup: ${escapeHtml(data.minMarkupPercent)}%+.${notRecognisedNoteHtml(data)}`;
    foxitFilesEl.innerHTML = filesListHtml(data.period.files);
    renderFoxitBody(data);
  }

  // Split out from renderFoxitReconcile() above so a column-filter
  // keystroke can re-render just the rows/totals without re-fetching or
  // touching the note/files text above the table -- same split every
  // other reconciliation table on this page follows (see renderAbBody()
  // etc. below).
  function renderFoxitBody(data) {
    if (!data.rows.length) {
      foxitTableBodyEl.innerHTML = `<tr><td colspan="8" class="status">No client rows found in that file.</td></tr>`;
      return;
    }
    const visible = applyColumnFilters(FOXIT_COLUMNS, data.rows, foxitColumnFilters);
    foxitTableBodyEl.innerHTML = visible.length
      ? foxitTotalsRowHtml(visible) + visible.map(foxitRowHtml).join('')
      : `<tr><td colspan="8" class="status">No rows match the current column filters.</td></tr>`;
  }

  // One totals row, right under the column headers -- by request, sums
  // of every count/money column plus an OVERALL Diff/% (computed from the
  // summed Cost/Sell, not an average of each row's own %, so it stays
  // mathematically consistent with the summed figures beside it).
  function foxitTotalsRowHtml(rows) {
    const totalPax8Qty = rows.reduce((s, r) => s + r.pax8Quantity, 0);
    const totalContractQty = rows.reduce((s, r) => s + (r.contractQuantity || 0), 0);
    const totalCost = rows.reduce((s, r) => s + (r.contractCost || 0), 0);
    const totalSell = rows.reduce((s, r) => s + (r.contractSell || 0), 0);
    const totalDiff = totalSell - totalCost;
    const diffClass = totalDiff > 0 ? 'cell-flag-green' : totalDiff < 0 ? 'cell-flag-red' : '';
    return `
      <tr class="src-totals-row">
        <td>Total</td>
        <td>${totalPax8Qty}</td>
        <td>${totalContractQty}</td>
        <td>${formatMoney(totalCost)}</td>
        <td>${formatMoney(totalSell)}</td>
        <td><span class="${diffClass}">${formatMoney(totalDiff)}</span></td>
        <td><span class="${diffClass}">${totalCost ? `${((totalDiff / totalCost) * 100).toFixed(1)}%` : '--'}</span></td>
        <td></td>
      </tr>
    `;
  }

  // Quantity: red if the contract has FEWER seats than Pax8 is billing for
  // (under-provisioned -- the client's using more than they're charged
  // for), green if the contract has MORE (over-provisioned, the other
  // direction), plain/default on an exact match -- by request. No
  // Name:PAX8 match at all is a different kind of problem (nothing to
  // compare, not a quantity mismatch), shown as a plain "--" instead.
  function foxitQtyCellHtml(r) {
    if (!r.matchedToAutotask) {
      return `<span class="cell-flag-orange" title="No Name:PAX8 match for this company_id yet">--</span>`;
    }
    const cls = r.contractQuantity < r.pax8Quantity ? 'cell-flag-red' : r.contractQuantity > r.pax8Quantity ? 'cell-flag-green' : '';
    return `<span class="${cls}">${escapeHtml(r.contractQuantity)}</span>`;
  }

  function foxitRowHtml(r) {
    const diff = r.contractSell - r.contractCost;
    const marginClass = r.marginGood === null ? '' : r.marginGood ? 'cell-flag-green' : 'cell-flag-red';
    const changesHtml = r.recentChanges.length
      ? r.recentChanges
          .map((c) => `${c.ticketNumber ? `${escapeHtml(c.ticketNumber)}: ` : ''}${escapeHtml(c.description || '')}${c.period ? ` (${escapeHtml(c.period)})` : ''}`)
          .join('<br>')
      : '';
    return `
      <tr>
        <td>${escapeHtml(r.companyName)}</td>
        <td>${escapeHtml(r.pax8Quantity)}</td>
        <td>${foxitQtyCellHtml(r)}</td>
        <td>${formatMoney(r.contractCost)}</td>
        <td>${formatMoney(r.contractSell)}</td>
        <td><span class="${marginClass}">${formatMoney(diff)}</span></td>
        <td><span class="${marginClass}">${r.marginPercent === null ? '--' : `${r.marginPercent.toFixed(1)}%`}</span></td>
        <td class="inline-subtext">${changesHtml}</td>
      </tr>
    `;
  }

  // Same "one period, explicit or the most recent real one" shape as
  // loadFoxitReconcile() above.
  async function loadAussieBroadbandReconcile(period) {
    hideOtherReconcileResults(abTableSectionEl);
    abTableSectionEl.hidden = false;
    abStatusEl.hidden = false;
    abStatusEl.className = 'status loading';
    abStatusEl.textContent = 'Checking... (this one can take close to a minute -- it scans every active Internet contract account-wide, there is no per-client shortcut)';
    try {
      const qs = period ? `?year=${encodeURIComponent(period.year)}&month=${encodeURIComponent(period.month)}` : '';
      const data = await fetchJson(`/api/supplier-reconcile/aussie-broadband-reconcile${qs}`);
      lastAussieBroadbandReconcile = data;
      renderAussieBroadbandReconcile(data);
      abStatusEl.hidden = true;
      setReconcileDoneHeading(AUSSIE_BROADBAND_SUPPLIER_NAME, data.period ? periodLabel(data.period) : null);
    } catch (err) {
      abStatusEl.className = 'status error';
      abStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  function renderAussieBroadbandReconcile(data) {
    if (!data.period) {
      abNoteEl.textContent = `No "${AUSSIE_BROADBAND_SUPPLIER_NAME}" files found yet -- upload one above to see it reconciled here.`;
      abFilesEl.innerHTML = '';
      abTableBodyEl.innerHTML = '';
      return;
    }
    const noCircuitNote = data.noCircuitCount
      ? ` ${data.noCircuitCount} row${data.noCircuitCount === 1 ? '' : 's'} had no AVC/OVC at all (e.g. mobile broadband) and aren't reconciled here.`
      : '';
    abNoteEl.innerHTML = `<strong>${escapeHtml(AUSSIE_BROADBAND_SUPPLIER_NAME)}</strong> -- matched by circuit (AVC/OVC) against every active Internet contract for ${escapeHtml(data.period.monthKey || '')}. Target markup: ${escapeHtml(data.minMarkupPercent)}%+.${noCircuitNote}${notRecognisedNoteHtml(data)}`;
    abFilesEl.innerHTML = filesListHtml(data.period.files);
    renderAbBody(data);
  }

  // Same split-from-render reasoning as renderFoxitBody() above.
  function renderAbBody(data) {
    if (!data.rows.length) {
      abTableBodyEl.innerHTML = `<tr><td colspan="7" class="status">No circuits found in that file.</td></tr>`;
      return;
    }
    const visible = applyColumnFilters(AB_COLUMNS, data.rows, abColumnFilters);
    abTableBodyEl.innerHTML = visible.length
      ? abTotalsRowHtml(visible) + visible.map(abRowHtml).join('')
      : `<tr><td colspan="7" class="status">No rows match the current column filters.</td></tr>`;
  }

  // Same "one totals row under the headers" convention as Foxit's own.
  function abTotalsRowHtml(rows) {
    const totalCost = rows.reduce((s, r) => s + (r.contractCost || 0), 0);
    const totalSell = rows.reduce((s, r) => s + (r.contractSell || 0), 0);
    const totalDiff = totalSell - totalCost;
    const diffClass = totalDiff > 0 ? 'cell-flag-green' : totalDiff < 0 ? 'cell-flag-red' : '';
    return `
      <tr class="src-totals-row">
        <td>Total</td>
        <td></td>
        <td></td>
        <td>${formatMoney(totalCost)}</td>
        <td>${formatMoney(totalSell)}</td>
        <td><span class="${diffClass}">${formatMoney(totalDiff)}</span></td>
        <td><span class="${diffClass}">${totalCost ? `${((totalDiff / totalCost) * 100).toFixed(1)}%` : '--'}</span></td>
      </tr>
    `;
  }

  function abClientCellHtml(r) {
    if (!r.matched) {
      return `<span class="cell-flag-red" title="No active Internet contract has this AVC/OVC anywhere in its service name">${escapeHtml(r.clientNameFromCsv || '(unknown)')} -- no match</span>`;
    }
    const nameHtml = r.contractUrl
      ? `<a href="${escapeHtml(r.contractUrl)}" target="_blank" rel="noopener">${escapeHtml(r.companyName)}</a>`
      : escapeHtml(r.companyName);
    const updateFlag = r.needsUpdate
      ? `<br><span class="cell-flag-orange chk-check-contract-badge" title="The AVC/OVC is in this contract line's name, but not at the start -- rename it to the canonical &quot;AVC...: Description&quot; format">needs an update</span>`
      : '';
    return `${nameHtml}${updateFlag}`;
  }

  function abRowHtml(r) {
    const diff = r.contractSell - r.contractCost;
    const marginClass = r.marginGood === null ? '' : r.marginGood ? 'cell-flag-green' : 'cell-flag-red';
    return `
      <tr>
        <td>${abClientCellHtml(r)}</td>
        <td>${escapeHtml(r.avcOvc)}</td>
        <td>${escapeHtml(r.productName || '--')}</td>
        <td>${formatMoney(r.contractCost)}</td>
        <td>${formatMoney(r.contractSell)}</td>
        <td><span class="${marginClass}">${formatMoney(diff)}</span></td>
        <td><span class="${marginClass}">${r.marginPercent === null ? '--' : `${r.marginPercent.toFixed(1)}%`}</span></td>
      </tr>
    `;
  }

  // Same "one period, explicit or the most recent real one" shape as
  // loadFoxitReconcile() above. No per-domain dollar amount exists in
  // EasyDMARC's own export at all -- this is a flat $10/domain cost-
  // recognition + IT Glue coverage check, not a Cost/Sell margin
  // comparison (clients aren't billed per-domain yet, by request Nov
  // 2026), so there's no "close to a minute" warning needed here -- the
  // IT Glue lookup is one cheap bulk call, same speed class as Foxit's.
  async function loadEasyDmarcReconcile(period) {
    hideOtherReconcileResults(easydmarcTableSectionEl);
    easydmarcTableSectionEl.hidden = false;
    easydmarcStatusEl.hidden = false;
    easydmarcStatusEl.className = 'status loading';
    easydmarcStatusEl.textContent = 'Checking...';
    try {
      const qs = period ? `?year=${encodeURIComponent(period.year)}&month=${encodeURIComponent(period.month)}` : '';
      const data = await fetchJson(`/api/supplier-reconcile/easydmarc-reconcile${qs}`);
      lastEasyDmarcReconcile = data;
      renderEasyDmarcReconcile(data);
      easydmarcStatusEl.hidden = true;
      setReconcileDoneHeading(EASYDMARC_SUPPLIER_NAME, data.period ? periodLabel(data.period) : null);
    } catch (err) {
      easydmarcStatusEl.className = 'status error';
      easydmarcStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  function renderEasyDmarcReconcile(data) {
    if (!data.period) {
      easydmarcNoteEl.textContent = `No "${EASYDMARC_SUPPLIER_NAME}" files found yet -- upload one above to see it reconciled here.`;
      easydmarcFilesEl.innerHTML = '';
      easydmarcTableBodyEl.innerHTML = '';
      return;
    }
    const missingNote = data.missingCount
      ? ` ${data.missingCount} domain${data.missingCount === 1 ? '' : 's'} not found in IT Glue, flagged below.`
      : '';
    const excludedNote = data.excludedNotBillable
      ? ` ${data.excludedNotBillable} domain${data.excludedNotBillable === 1 ? '' : 's'} excluded as not billable.`
      : '';
    easydmarcNoteEl.innerHTML = `<strong>${escapeHtml(EASYDMARC_SUPPLIER_NAME)}</strong> -- each billable domain looked up in IT Glue for ${escapeHtml(data.period.monthKey || '')}, grouped by Client. Cost: $${escapeHtml(data.costPerDomain)}/domain, total ${formatMoney(data.totalCost)} across ${data.domainCount} domain${data.domainCount === 1 ? '' : 's'}.${missingNote}${excludedNote}${notRecognisedNoteHtml(data)}`;
    easydmarcFilesEl.innerHTML = filesListHtml(data.period.files);
    renderEasyDmarcBody(data);
  }

  // EasyDMARC's own per-client rows and its one aggregate "missing" row
  // are two different shapes (see easyDmarcClientRowHtml()/
  // easyDmarcMissingRowHtml() below) -- flattened into this one common
  // { clientName, domains[], totalCost, raw } shape so EASYDMARC_COLUMNS'
  // own value() readers (and every other table's filter framework) can
  // treat them the same way. `raw` is handed straight back to whichever
  // of the two existing row-html functions actually renders it.
  function easyDmarcNormalizedRows(data) {
    const rows = data.clients.map((c) => ({ clientName: c.clientName, domains: c.domains, totalCost: c.totalCost, type: 'client', raw: c }));
    if (data.missing.length) {
      const totalCost = data.missing.reduce((sum, m) => sum + m.cost, 0);
      rows.push({ clientName: 'Not found in IT Glue', domains: data.missing.map((m) => m.domain), totalCost, type: 'missing', raw: data.missing });
    }
    return rows;
  }

  function easyDmarcRowHtml(row) {
    return row.type === 'client' ? easyDmarcClientRowHtml(row.raw) : easyDmarcMissingRowHtml(row.raw);
  }

  // Same split-from-render reasoning as renderFoxitBody() above.
  function renderEasyDmarcBody(data) {
    const allRows = easyDmarcNormalizedRows(data);
    if (!allRows.length) {
      easydmarcTableBodyEl.innerHTML = `<tr><td colspan="3" class="status">No domains found in that file.</td></tr>`;
      return;
    }
    const visible = applyColumnFilters(EASYDMARC_COLUMNS, allRows, easydmarcColumnFilters);
    easydmarcTableBodyEl.innerHTML = visible.length
      ? easyDmarcTotalsRowHtml(visible) + visible.map(easyDmarcRowHtml).join('')
      : `<tr><td colspan="3" class="status">No rows match the current column filters.</td></tr>`;
  }

  // Same "one totals row under the headers" convention as Foxit/Aussie
  // Broadband's own -- no Diff/% here, there's no Cost/Sell comparison
  // for EasyDMARC to begin with (see reconcile-easydmarc.js's own
  // comment), so this is just the domain count and summed cost. Takes
  // the (possibly column-filtered) normalized rows now, not the raw
  // `data` object, so it reflects what's actually visible -- same
  // "totals follow the filtered set" rule contact-search's own comment
  // on its column filters documents.
  function easyDmarcTotalsRowHtml(rows) {
    const domainCount = rows.reduce((s, r) => s + r.domains.length, 0);
    const totalCost = rows.reduce((s, r) => s + r.totalCost, 0);
    return `
      <tr class="src-totals-row">
        <td>Total</td>
        <td>${domainCount} domain${domainCount === 1 ? '' : 's'}</td>
        <td>${formatMoney(totalCost)}</td>
      </tr>
    `;
  }

  function easyDmarcClientRowHtml(c) {
    const nameHtml = c.clientUrl
      ? `<a href="${escapeHtml(c.clientUrl)}" target="_blank" rel="noopener">${escapeHtml(c.clientName)}</a>`
      : escapeHtml(c.clientName);
    return `
      <tr>
        <td>${nameHtml}</td>
        <td>${c.domains.map(escapeHtml).join('<br>')}</td>
        <td>${formatMoney(c.totalCost)}</td>
      </tr>
    `;
  }

  function easyDmarcMissingRowHtml(missing) {
    if (!missing.length) return '';
    const totalCost = missing.reduce((sum, m) => sum + m.cost, 0);
    return `
      <tr>
        <td><span class="cell-flag-red" title="These domains aren't in IT Glue at all">Not found in IT Glue</span></td>
        <td>${missing.map((m) => escapeHtml(m.domain)).join('<br>')}</td>
        <td>${formatMoney(totalCost)}</td>
      </tr>
    `;
  }

  // Same "one period, explicit or the most recent real one" shape as
  // loadFoxitReconcile() above -- Exclaimer's own periods come off its
  // real Invoice Intake filing tree (Year/Month folders), never off an
  // upload through this page, but the period-picking convention is
  // otherwise identical.
  async function loadExclaimerReconcile(period) {
    hideOtherReconcileResults(exclaimerTableSectionEl);
    exclaimerTableSectionEl.hidden = false;
    exclaimerStatusEl.hidden = false;
    exclaimerStatusEl.className = 'status loading';
    exclaimerStatusEl.textContent = 'Checking...';
    try {
      const qs = period ? `?year=${encodeURIComponent(period.year)}&month=${encodeURIComponent(period.month)}` : '';
      const data = await fetchJson(`/api/supplier-reconcile/exclaimer-reconcile${qs}`);
      lastExclaimerReconcile = data;
      renderExclaimerReconcile(data);
      exclaimerStatusEl.hidden = true;
      setReconcileDoneHeading(EXCLAIMER_SUPPLIER_NAME, data.period ? periodLabel(data.period) : null);
    } catch (err) {
      exclaimerStatusEl.className = 'status error';
      exclaimerStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  function renderExclaimerReconcile(data) {
    if (!data.period) {
      exclaimerNoteEl.textContent = `No "${EXCLAIMER_SUPPLIER_NAME}" invoices found yet.`;
      exclaimerFilesEl.innerHTML = '';
      exclaimerTableBodyEl.innerHTML = '';
      return;
    }
    exclaimerNoteEl.innerHTML = `<strong>${escapeHtml(EXCLAIMER_SUPPLIER_NAME)}</strong> -- each client's own invoice PDF vs. their Autotask contract for ${escapeHtml(data.period.monthKey || '')}. Target markup: ${escapeHtml(data.minMarkupPercent)}%+. An annual invoice's cost is shown as a monthly equivalent (Net Amount / Months).`;
    exclaimerFilesEl.innerHTML = filesListHtml(data.period.files);
    renderExclaimerBody(data);
  }

  // Same split-from-render reasoning as renderFoxitBody() above. A
  // "Could not read" parse-error row always stays visible regardless of
  // any column filter -- see applyColumnFilters()'s own `alwaysShow`
  // comment above.
  function renderExclaimerBody(data) {
    if (!data.rows.length) {
      exclaimerTableBodyEl.innerHTML = `<tr><td colspan="8" class="status">No invoices found in that period.</td></tr>`;
      return;
    }
    const visible = applyColumnFilters(EXCLAIMER_COLUMNS, data.rows, exclaimerColumnFilters, (r) => !!r.parseError);
    exclaimerTableBodyEl.innerHTML = visible.length
      ? exclaimerTotalsRowHtml(visible) + visible.map(exclaimerRowHtml).join('')
      : `<tr><td colspan="8" class="status">No rows match the current column filters.</td></tr>`;
  }

  // Same "one totals row under the headers" convention as Foxit/Aussie
  // Broadband's own -- a row that failed to parse/reconcile (parseError
  // set) contributes nothing to any total, same as it shows "--" for
  // every money column of its own.
  function exclaimerTotalsRowHtml(rows) {
    const ok = rows.filter((r) => !r.parseError);
    const totalInvoicedUsers = ok.reduce((s, r) => s + (r.invoicedUsers || 0), 0);
    const totalContractUnits = ok.reduce((s, r) => s + (r.contractUnits || 0), 0);
    const totalCost = ok.reduce((s, r) => s + (r.cost || 0), 0);
    const totalSell = ok.reduce((s, r) => s + (r.sell || 0), 0);
    const totalDiff = totalSell - totalCost;
    const diffClass = totalDiff > 0 ? 'cell-flag-green' : totalDiff < 0 ? 'cell-flag-red' : '';
    return `
      <tr class="src-totals-row">
        <td>Total</td>
        <td></td>
        <td>${totalInvoicedUsers}</td>
        <td>${totalContractUnits}</td>
        <td>${formatMoney(totalCost)}</td>
        <td>${formatMoney(totalSell)}</td>
        <td><span class="${diffClass}">${formatMoney(totalDiff)}</span></td>
        <td><span class="${diffClass}">${totalCost ? `${((totalDiff / totalCost) * 100).toFixed(1)}%` : '--'}</span></td>
      </tr>
    `;
  }

  function exclaimerUnitsCellHtml(r) {
    if (!r.matchedToAutotask) {
      return `<span class="cell-flag-orange" title="No exact Autotask Company name match for this client">--</span>`;
    }
    const cls = r.contractUnits < r.invoicedUsers ? 'cell-flag-red' : r.contractUnits > r.invoicedUsers ? 'cell-flag-green' : '';
    return `<span class="${cls}">${escapeHtml(r.contractUnits)}</span>`;
  }

  function exclaimerRowHtml(r) {
    if (r.parseError) {
      return `
        <tr>
          <td colspan="8"><span class="cell-flag-red" title="${escapeHtml(r.parseError)}">Could not read</span> -- <a class="src-file-link" href="${escapeHtml(r.fileUrl)}" target="_blank" rel="noopener">${escapeHtml(r.fileName)}</a></td>
        </tr>
      `;
    }
    const companyNameHtml = r.companyUrl
      ? `<a href="${escapeHtml(r.companyUrl)}" target="_blank" rel="noopener">${escapeHtml(r.companyName)}</a>`
      : escapeHtml(r.companyName || r.clientNameFromPdf);
    // More than one real invoice this period for the same client (its own
    // billing date doesn't always land inside one calendar month) --
    // summed into this one row, by request ("Macemark and SES appear
    // twice"), with each contributing invoice still linked here.
    const multiInvoiceHtml =
      r.invoiceCount > 1
        ? `<br><span class="inline-subtext" style="font-size: 0.9em;">${r.invoiceCount} invoices: ${r.files.map((f) => `<a class="src-file-link" href="${escapeHtml(f.fileUrl)}" target="_blank" rel="noopener">${escapeHtml(f.invoiceNumber || f.fileName)}</a>`).join(', ')}</span>`
        : '';
    const nameHtml = `${companyNameHtml}${multiInvoiceHtml}`;
    const marginClass = r.marginGood === null ? '' : r.marginGood ? 'cell-flag-green' : 'cell-flag-red';
    return `
      <tr>
        <td>${nameHtml}</td>
        <td>${escapeHtml(r.edition)}</td>
        <td>${escapeHtml(r.invoicedUsers)}</td>
        <td>${exclaimerUnitsCellHtml(r)}</td>
        <td>${formatMoney(r.cost)}</td>
        <td>${formatMoney(r.sell)}</td>
        <td><span class="${marginClass}">${formatMoney(r.diff)}</span></td>
        <td><span class="${marginClass}">${r.marginPercent === null ? '--' : `${r.marginPercent.toFixed(1)}%`}</span></td>
      </tr>
    `;
  }

  // Same "one period, explicit or the most recent real one" shape as
  // loadFoxitReconcile() above. No Huntress/EDR contract line exists in
  // Autotask at all (see reconcile-huntress.js's own comment) -- this is a
  // flat $/endpoint cost-recognition + company-match check, not a
  // Cost/Sell margin comparison, same reasoning as EasyDMARC's own.
  async function loadHuntressReconcile(period) {
    hideOtherReconcileResults(huntressTableSectionEl);
    huntressTableSectionEl.hidden = false;
    huntressStatusEl.hidden = false;
    huntressStatusEl.className = 'status loading';
    huntressStatusEl.textContent = 'Checking...';
    try {
      const qs = period ? `?year=${encodeURIComponent(period.year)}&month=${encodeURIComponent(period.month)}` : '';
      const data = await fetchJson(`/api/supplier-reconcile/huntress-reconcile${qs}`);
      lastHuntressReconcile = data;
      renderHuntressReconcile(data);
      huntressStatusEl.hidden = true;
      setReconcileDoneHeading(HUNTRESS_SUPPLIER_NAME, data.period ? periodLabel(data.period) : null);
    } catch (err) {
      huntressStatusEl.className = 'status error';
      huntressStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  function renderHuntressReconcile(data) {
    if (!data.period) {
      huntressNoteEl.textContent = `No "${HUNTRESS_SUPPLIER_NAME}" files found yet -- upload one above to see it reconciled here.`;
      huntressFilesEl.innerHTML = '';
      huntressTableBodyEl.innerHTML = '';
      return;
    }
    const unresolvedNote = data.unresolvedCount
      ? ` ${data.unresolvedCount} organization${data.unresolvedCount === 1 ? '' : 's'} not matched to a client, flagged below.`
      : '';
    const uncostedNote = data.uncostedCount
      ? ` ${data.uncostedCount} row${data.uncostedCount === 1 ? '' : 's'} for product(s) not yet costed (${data.uncostedProducts.join(', ')}), excluded from the totals.`
      : '';
    // costSource names the real invoice the rate was read from (by
    // request, Jan 2027); null means no current invoice could be read, so
    // reconcile-huntress.js's own FALLBACK_COST_PER_ENDPOINT was used instead.
    const rateSourceNote = data.costSource
      ? ` (from the ${escapeHtml(periodLabel({ monthKey: data.costSource.monthKey }))} invoice)`
      : ' (fallback rate -- no current invoice found)';
    huntressNoteEl.innerHTML = `<strong>${escapeHtml(HUNTRESS_SUPPLIER_NAME)}</strong> -- EDR endpoint count matched to each Autotask Client for ${escapeHtml(data.period.monthKey || '')}, alongside each client's own Tech Cover Elite Managed Services seat count for comparison. Cost: $${escapeHtml(data.costPerEndpoint)}/endpoint/month${rateSourceNote}, total ${formatMoney(data.totalCost)} across ${data.endpointCount} endpoint${data.endpointCount === 1 ? '' : 's'}.${unresolvedNote}${uncostedNote}${notRecognisedNoteHtml(data)}`;
    huntressFilesEl.innerHTML = filesListHtml(data.period.files);
    renderHuntressBody(data);
  }

  // Huntress's own per-client rows and its unresolved (unmatched/ambiguous)
  // org rows are two different shapes -- flattened into this one common
  // { clientName, orgs[], totalQuantity, totalCost, type, raw } shape, same
  // reasoning as easyDmarcNormalizedRows() above. Each unresolved org is
  // its own row (not rolled into one aggregate like EasyDMARC's "missing")
  // since an "unmatched" (no Autotask company at all) and an "ambiguous"
  // (several candidates -- not yet seen live, but handled) org call for
  // different follow-up and are rare enough in practice not to need
  // collapsing.
  function huntressNormalizedRows(data) {
    const rows = data.clients.map((c) => ({
      clientName: c.companyName,
      orgs: c.orgs.map((o) => o.orgName),
      totalQuantity: c.totalQuantity,
      managedServicesCount: c.managedServicesCount,
      // Cost of the endpoints NOT covered by a Managed Services seat --
      // a LOSS, by request (Jan 2027): Huntress bills per endpoint
      // regardless of how many seats Tech Cover Elite counts, so every
      // endpoint beyond the seat count is cost with no matching revenue
      // line. Only computed when endpoints > seats and a seat count
      // exists at all -- the reverse (more seats than endpoints) isn't a
      // cost problem, so stays null/"--", never a negative number.
      lossCost:
        c.managedServicesCount !== null && c.totalQuantity > c.managedServicesCount
          ? (c.totalQuantity - c.managedServicesCount) * data.costPerEndpoint
          : null,
      totalCost: c.totalCost,
      type: 'client',
      raw: c,
    }));
    for (const u of data.unresolved) {
      rows.push({
        clientName: u.status === 'ambiguous' ? `Ambiguous (${u.candidateCount} matches)` : 'Not matched to a client',
        orgs: [u.orgName],
        totalQuantity: u.quantity,
        managedServicesCount: null,
        lossCost: null,
        totalCost: u.cost,
        type: 'unresolved',
        raw: u,
      });
    }
    return rows;
  }

  // managedServicesCount is informational, not an exact-match rule (see
  // reconcile-huntress.js's own comment) -- `null` means the client isn't
  // even on a Tech Cover Elite contract at all, shown as "--", never 0.
  // Red specifically when ENDPOINTS exceed seats (by request, Jan 2027 --
  // that's the direction with a real cost exposure, see lossCost above);
  // orange for the reverse mismatch (more seats than endpoints -- not a
  // cost problem, just worth a look, e.g. a plan that also counts M365
  // tenancy/websites).
  function huntressManagedServicesCellHtml(row) {
    if (row.managedServicesCount === null) return '--';
    if (row.totalQuantity > row.managedServicesCount) {
      return `<span class="cell-flag-red" title="This client has more EDR endpoints than Tech Cover Elite's own Managed Services seat count -- see the Loss column">${row.managedServicesCount}</span>`;
    }
    if (row.totalQuantity < row.managedServicesCount) {
      return `<span class="cell-flag-orange" title="Tech Cover Elite's own Managed Services seat count is higher than this client's EDR endpoint count -- may be expected (its own plan can include non-device units like M365 tenancy or websites) or worth a look">${row.managedServicesCount}</span>`;
    }
    return String(row.managedServicesCount);
  }

  function huntressLossCellHtml(row) {
    return row.lossCost === null ? '--' : `<span class="cell-flag-red">${formatMoney(row.lossCost)}</span>`;
  }

  function huntressRowHtml(row) {
    if (row.type === 'unresolved') {
      const flagClass = row.raw.status === 'ambiguous' ? 'cell-flag-orange' : 'cell-flag-red';
      const title =
        row.raw.status === 'ambiguous'
          ? `${row.raw.candidateCount} Autotask companies match this name -- pick the right one`
          : 'No Autotask company matches this organization name';
      return `
        <tr>
          <td><span class="${flagClass}" title="${escapeHtml(title)}">${escapeHtml(row.clientName)}</span></td>
          <td>${escapeHtml(row.raw.orgName)}</td>
          <td>${row.totalQuantity}</td>
          <td>--</td>
          <td>--</td>
          <td>${formatMoney(row.totalCost)}</td>
        </tr>
      `;
    }
    const nameHtml = row.raw.companyUrl
      ? `<a href="${escapeHtml(row.raw.companyUrl)}" target="_blank" rel="noopener">${escapeHtml(row.clientName)}</a>`
      : escapeHtml(row.clientName);
    const inactiveFlag =
      row.raw.companyActive === false
        ? ` <span class="cell-flag-orange" title="This Autotask company is marked inactive">(inactive)</span>`
        : '';
    return `
      <tr>
        <td>${nameHtml}${inactiveFlag}</td>
        <td>${row.orgs.map(escapeHtml).join('<br>')}</td>
        <td>${row.totalQuantity}</td>
        <td>${huntressManagedServicesCellHtml(row)}</td>
        <td>${huntressLossCellHtml(row)}</td>
        <td>${formatMoney(row.totalCost)}</td>
      </tr>
    `;
  }

  // Same split-from-render reasoning as renderFoxitBody() above.
  function renderHuntressBody(data) {
    const allRows = huntressNormalizedRows(data);
    if (!allRows.length) {
      huntressTableBodyEl.innerHTML = `<tr><td colspan="6" class="status">No organizations found in that file.</td></tr>`;
      return;
    }
    const visible = applyColumnFilters(HUNTRESS_COLUMNS, allRows, huntressColumnFilters);
    huntressTableBodyEl.innerHTML = visible.length
      ? huntressTotalsRowHtml(visible) + visible.map(huntressRowHtml).join('')
      : `<tr><td colspan="6" class="status">No rows match the current column filters.</td></tr>`;
  }

  // Same "one totals row under the headers" convention as EasyDMARC's own
  // (see reconcile-huntress.js's own comment on why there's no Cost/Sell
  // comparison for Huntress to begin with). Managed Services has no
  // meaningful total of its own (it's a per-client sanity check, not a
  // quantity to sum), left blank; Loss sums the real $ total across every
  // client actually showing one.
  function huntressTotalsRowHtml(rows) {
    const totalQuantity = rows.reduce((s, r) => s + r.totalQuantity, 0);
    const totalLoss = rows.reduce((s, r) => s + (r.lossCost || 0), 0);
    const totalCost = rows.reduce((s, r) => s + r.totalCost, 0);
    return `
      <tr class="src-totals-row">
        <td>Total</td>
        <td></td>
        <td>${totalQuantity}</td>
        <td></td>
        <td>${totalLoss > 0 ? formatMoney(totalLoss) : ''}</td>
        <td>${formatMoney(totalCost)}</td>
      </tr>
    `;
  }

  // "Year - Month", matching the Available Reconciliations table's own
  // column header literally -- by request (it previously read "Month
  // Year", disagreeing with the header above it).
  function periodLabel(p) {
    if (!p.monthKey) return 'Unknown period';
    const [y, m] = p.monthKey.split('-');
    return `${y} - ${MONTH_NAMES[Number(m) - 1]}`;
  }

  async function loadFiles(supplier) {
    filesStatusEl.hidden = false;
    filesStatusEl.className = 'status loading';
    filesStatusEl.textContent = 'Loading...';
    try {
      const data = await fetchJson(`/api/supplier-reconcile/files?supplier=${encodeURIComponent(supplier)}`);
      lastFilesSupplier = supplier;
      lastFilesData = data;
      renderFilesSection(data);
      // By request ("When a Supplier button is pressed, check the
      // Incoming folder and move new files for this supplier to their
      // right place in Loaded/{Supplier}...") -- server.js's own
      // sortIncomingFiles() already did the actual move before this
      // response came back; this just says so, rather than files quietly
      // appearing in the list below with no explanation of where they
      // came from.
      if (data.movedFromIncoming && data.movedFromIncoming.length > 0) {
        filesStatusEl.hidden = false;
        filesStatusEl.className = 'status';
        filesStatusEl.textContent = `Moved ${data.movedFromIncoming.length} file${data.movedFromIncoming.length === 1 ? '' : 's'} from Incoming: ${data.movedFromIncoming.map((f) => f.finalName).join(', ')}.`;
      } else {
        filesStatusEl.hidden = true;
      }
    } catch (err) {
      filesStatusEl.className = 'status error';
      filesStatusEl.textContent = `Error: ${err.message}`;
    }
  }

  // Month-to-month churn markers -- by request (Nov 2026), Netsip only
  // (any supplier whose files carry a `clientFolder`, i.e. filed one
  // level deeper than Year -- see server.js's own collectFilesRecursively()):
  // a red mark on a file whose client has NO file in the NEXT (more
  // recent) real period -- they look to have dropped off; a green mark on
  // a file whose client had NO file in the PREVIOUS (older) real period --
  // new this month. Matched by client FOLDER name, never by filename
  // (which varies month to month -- invoice numbers, occasional "(2)").
  // `data.periods` is already newest-first; the "unknown period" bucket
  // (no real monthKey) is excluded from the comparison entirely -- there's
  // no real month to compare it against.
  function buildClientChurnLookup(periods) {
    const realPeriods = periods.filter((p) => p.monthKey);
    const clientsByMonthKey = new Map();
    for (const p of realPeriods) {
      clientsByMonthKey.set(p.monthKey, new Set(p.files.map((f) => f.clientFolder).filter(Boolean)));
    }
    return function churnFor(period) {
      if (!period.monthKey) return { nextClients: null, prevClients: null };
      const i = realPeriods.indexOf(period);
      const nextPeriod = i > 0 ? realPeriods[i - 1] : null; // more recent
      const prevPeriod = i >= 0 && i < realPeriods.length - 1 ? realPeriods[i + 1] : null; // older
      return {
        nextClients: nextPeriod ? clientsByMonthKey.get(nextPeriod.monthKey) : null,
        prevClients: prevPeriod ? clientsByMonthKey.get(prevPeriod.monthKey) : null,
      };
    };
  }

  function fileChurnMarkerHtml(f, nextClients, prevClients) {
    if (!f.clientFolder) return '';
    let marker = '';
    if (nextClients && !nextClients.has(f.clientFolder)) {
      marker += `<span class="cell-flag-red" title="No file for this client the following month">&#10007;</span>`;
    }
    if (prevClients && !prevClients.has(f.clientFolder)) {
      marker += `<span class="cell-flag-green src-churn-new" title="No file for this client the previous month -- new">+</span>`;
    }
    return marker;
  }

  function renderFilesSection(data) {
    if (data.periods.length === 0) {
      filesTableBodyEl.innerHTML = `<tr><td colspan="4" class="status">No files found for "${escapeHtml(data.supplier)}" yet.</td></tr>`;
      return;
    }
    const churnFor = buildClientChurnLookup(data.periods);
    filesTableBodyEl.innerHTML = data.periods
      .map((p) => {
        const { nextClients, prevClients } = churnFor(p);
        // A small marker-then-filename grid, not a flat <br>-joined list
        // -- by request, so the churn icons get their own fixed-width
        // column and filenames always start at the same x-position,
        // whether or not a given row has a marker.
        const fileRowsHtml = p.files
          .map(
            (f) =>
              `<tr><td class="src-file-marker-cell">${fileChurnMarkerHtml(f, nextClients, prevClients)}</td><td><a class="src-file-link" href="${escapeHtml(f.webUrl)}" target="_blank" rel="noopener">${escapeHtml(f.name)}</a></td></tr>`
          )
          .join('');
        const filesHtml = `<table class="src-file-list-table"><tbody>${fileRowsHtml}</tbody></table>`;
        // Only a supplier with real reconciliation logic behind it gets
        // this button, and only for a real (not "unknown") period -- see
        // server.js's own GET /foxit-reconcile and
        // GET /aussie-broadband-reconcile, which both need a year+month
        // to look anything up by. Wrapped in a bare .date-form span so it
        // picks up the real .button-link--small pill styling, which only
        // applies inside one.
        const reconcileBtn =
          RECONCILERS[data.supplier] && p.monthKey
            ? `<span class="date-form"><button type="button" class="button-link button-link--small src-reconcile-period-button" data-supplier="${escapeHtml(data.supplier)}" data-year="${escapeHtml(p.year)}" data-month="${escapeHtml(p.month)}" data-period-label="${escapeHtml(periodLabel(p))}">Reconcile</button></span>`
            : '';
        return `
          <tr>
            <td>${reconcileBtn}</td>
            <td>${escapeHtml(periodLabel(p))}</td>
            <td>${p.files.length}</td>
            <td>${filesHtml}</td>
          </tr>
        `;
      })
      .join('');

    filesTableBodyEl.querySelectorAll('.src-reconcile-period-button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const reconciler = RECONCILERS[btn.dataset.supplier];
        if (!reconciler) return;
        setReconcileHeading(btn.dataset.supplier, btn.dataset.periodLabel);
        reconciler.load({ year: btn.dataset.year, month: btn.dataset.month });
        reconciler.tableSectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  uploadButton.addEventListener('click', async () => {
    uploadButton.disabled = true;
    uploadStatusEl.hidden = false;
    uploadStatusEl.className = 'status loading';
    uploadStatusEl.textContent = 'Uploading...';
    try {
      const formData = new FormData();
      formData.append('file', fileInput.files[0]);
      formData.append('supplier', supplierInput.value.trim());
      formData.append('year', yearInput.value.trim());
      formData.append('month', monthInput.value.trim());
      const data = await fetchJson('/api/supplier-reconcile/upload', 'POST', formData);
      uploadStatusEl.className = 'status';
      uploadStatusEl.textContent = `Uploaded "${data.filename}".`;
      fileInput.value = '';
      const reloads = [loadSuppliers(), loadSupplierStatus()];
      if (uploadedSupplier === lastFilesSupplier) reloads.push(loadFiles(uploadedSupplier));
      if (uploadLogShown) reloads.push(loadUploads());
      if (RECONCILERS[uploadedSupplier]) reloads.push(RECONCILERS[uploadedSupplier].load());
      await Promise.all(reloads);
    } catch (err) {
      uploadStatusEl.className = 'status error';
      uploadStatusEl.textContent = `Error: ${err.message}`;
    } finally {
      updateUploadButton();
    }
  });

  // AEST regardless of the viewer's own machine time zone, by request --
  // this is operational data about this MSP's own filing, same convention
  // every other operational timestamp on this dashboard follows (see
  // packages/autotask-client's own toAest()). Australia/Brisbane (true
  // AEST year-round, no daylight saving), same choice invoice-intake's own
  // client.js already made for the same reason.
  function formatAest(iso) {
    if (!iso) return '';
    try {
      return new Intl.DateTimeFormat('en-AU', {
        timeZone: 'Australia/Brisbane',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Wires up one table's own filter-row <input>s (see filterRowHtml()
  // above) -- restores whatever was already typed (module-scope
  // filterState, survives a page remount) and re-renders just that
  // table's body on every keystroke. Called once per table, right after
  // mount's own container.innerHTML is in place.
  function setupColumnFilters(tableKey, filterState, renderBody) {
    container.querySelectorAll(`.cs-column-filter-input[data-table="${tableKey}"]`).forEach((input) => {
      const key = input.dataset.filterKey;
      input.value = filterState[key] || '';
      input.addEventListener('input', () => {
        filterState[key] = input.value;
        renderBody();
      });
    });
  }
  setupColumnFilters('foxit', foxitColumnFilters, () => lastFoxitReconcile && renderFoxitBody(lastFoxitReconcile));
  setupColumnFilters('ab', abColumnFilters, () => lastAussieBroadbandReconcile && renderAbBody(lastAussieBroadbandReconcile));
  setupColumnFilters('easydmarc', easydmarcColumnFilters, () => lastEasyDmarcReconcile && renderEasyDmarcBody(lastEasyDmarcReconcile));
  setupColumnFilters('exclaimer', exclaimerColumnFilters, () => lastExclaimerReconcile && renderExclaimerBody(lastExclaimerReconcile));
  setupColumnFilters('huntress', huntressColumnFilters, () => lastHuntressReconcile && renderHuntressBody(lastHuntressReconcile));

  updateUploadButton();

  if (lastSuppliers) {
    renderSupplierOptions(lastSuppliers);
  } else {
    loadSuppliers();
  }

  // Deliberately NOT auto-loaded on mount -- a reconciliation check is a
  // real Autotask round trip (several seconds for Foxit, close to a
  // minute for Aussie Broadband's own account-wide scan), so firing it
  // automatically every time this page is merely VISITED is wasted work
  // most of the time. A cached result from earlier THIS session still
  // shows immediately, same as every other section on this page.
  if (lastSupplierStatus) {
    renderSupplierStatusButtons(lastSupplierStatus);
  } else {
    loadSupplierStatus();
  }

  if (lastFoxitReconcile) {
    foxitTableSectionEl.hidden = false;
    renderFoxitReconcile(lastFoxitReconcile);
  }

  if (lastAussieBroadbandReconcile) {
    abTableSectionEl.hidden = false;
    renderAussieBroadbandReconcile(lastAussieBroadbandReconcile);
  }

  if (lastEasyDmarcReconcile) {
    easydmarcTableSectionEl.hidden = false;
    renderEasyDmarcReconcile(lastEasyDmarcReconcile);
  }

  if (lastExclaimerReconcile) {
    exclaimerTableSectionEl.hidden = false;
    renderExclaimerReconcile(lastExclaimerReconcile);
  }

  if (lastHuntressReconcile) {
    huntressTableSectionEl.hidden = false;
    renderHuntressReconcile(lastHuntressReconcile);
  }

  if (lastFilesSupplier && lastFilesData) {
    renderFilesSection(lastFilesData);
  } else {
    filesTableBodyEl.innerHTML = `<tr><td colspan="3" class="status">Click a supplier above to see its files.</td></tr>`;
  }
}
