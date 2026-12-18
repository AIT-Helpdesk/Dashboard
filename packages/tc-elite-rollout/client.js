export const id = "tc-elite-rollout";
export const label = "TC Elite Rollout";

// Module-scope, not inside mount() -- the shell tears down and re-mounts a
// page's DOM on every navigation, but the imported module itself stays
// alive for the session, same convention every other page here uses for
// "restore instantly instead of a blank flash on revisit."
let lastGridData = null;
let showAll = false;
let openDetailColumnId = null;
let lastDetailData = null;
// A detail sheet's own Show All, separate from the master grid's -- see
// buildAddStageSection().
let showAllDetail = false;
// Last Action's own wildcard filter -- by request ("Last Action on the
// rollout trackers needs a filter capability"), same wildcard convention
// (leading/trailing *) as packages/shell/public/rollout-tracker-client.js's
// own row-name/Last-Action filters, ported here as this page's own small
// pure copy (parseWildcard/matchesWildcard below) rather than a shared
// import -- this is a separate, bespoke grid (no columns/rows config, no
// drag-reorder, etc), so it never imported from that file to begin with.
// Purely client-side, narrowing whatever loadGrid() already fetched -- no
// new server round trip per keystroke, and nothing written back to the
// database, so this can't touch/overwrite any production content.
let lastActionFilterText = '';
// Client name's own wildcard filter -- same convention as
// lastActionFilterText above, and the shared engine's own rowNameFilterText.
let clientNameFilterText = '';
// columnId -> Set of allowed statuses (absent/empty = no filter for that
// column) -- the per-column mirror of the shared engine's own
// columnStatusFilters, minus that file's 'note'-specific text-search
// extra (tc-elite-rollout's own STATUS_ORDER below has no 'note' state).
const columnStatusFilters = new Map();
// Kept in sync on every renderTbodyRows() call (including a filter-input
// keystroke), so wireBulkColumnButtons' own "Set Column (N visible)" --
// see its own comment -- respects every local filter too, not just
// whatever lastGridData.clients happened to hold before they were applied.
let currentVisibleClientIds = [];
// Fetched fresh on every mount() from /api/me's own `isAdmin` (ADMIN_FULL_
// ACCESS, packages/shell/registry.js) -- used only to give an immediate
// "see Amber" message on click rather than a wasted form-open + round
// trip. Not the real enforcement point -- server.js checks this again on
// the actual POST /columns, since a client-side-only check is trivially
// bypassed by anyone hitting the API directly.
let currentUserIsAdmin = false;

// STATUS_LABELS is what the edit dropdown shows (full text -- no
// ambiguity while actually picking a value); STATUS_SYMBOLS is what a
// cell shows at rest, by request -- compact enough that a whole grid of
// them scans quickly. na keeps its text label either way (no obvious
// single-glyph symbol for "not applicable" the way tick/cross/play/no-
// entry read unambiguously for done/not done/started/cancelled).
const STATUS_LABELS = { not_done: 'Not Done', started: 'Started', done: 'Done', na: 'N/A', cancelled: 'Cancelled', issue: 'Issue' };
const STATUS_SYMBOLS = { not_done: '✗', started: '▶', done: '✓', na: 'N/A', cancelled: '⛔', issue: '⚠️' };
const STATUS_ORDER = ['not_done', 'started', 'done', 'na', 'cancelled', 'issue'];

// Same Material "edit" pencil path Contract Checks' own PO# edit button
// uses (fill="currentColor" so it follows .tcr-rename-btn's own colour,
// same as that one) -- reused rather than a new icon, for a consistent
// "this opens an edit control" look across the dashboard.
const RENAME_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
// Statuses that can carry an optional comment -- na's existing "why
// doesn't this apply" reason, cancelled's "why was this cancelled"
// comment, and issue's "what's the issue" comment. Same list server.js
// keeps (STATUSES_WITH_COMMENT).
const STATUSES_WITH_COMMENT = ['na', 'cancelled', 'issue'];

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>TC Elite Rollout</h1>
      <div class="date-form">
        <label style="display:inline-flex;align-items:center;gap:0.35rem;font-weight:normal;">
          <input type="checkbox" id="show-all-toggle" /> Show All
        </label>
        <button type="button" id="add-client-button">Add Client</button>
        <button type="button" id="add-column-button">Add Column</button>
        <button type="button" id="refresh-button" class="refresh-button--emphasis">Refresh</button>
      </div>
    </header>
    <p id="status" class="status">Loading...</p>

    <div id="add-client-form" class="resource-group" hidden>
      <div class="section-heading">Add Client</div>
      <div class="tcr-form-body">
        <input type="text" id="new-client-name" placeholder="Client name" />
        <input type="text" id="new-client-active-contract" placeholder="Active Contract? (optional)" />
        <input type="text" id="new-client-comment" placeholder="Comment (optional)" />
        <input type="text" id="new-client-contract-signed" placeholder="Contract Signed (optional)" />
        <p id="add-client-error" class="status error" hidden></p>
        <div class="tcr-form-actions">
          <button type="button" id="save-client-button" class="button-link">Save</button>
          <button type="button" id="cancel-client-button">Cancel</button>
        </div>
      </div>
    </div>

    <div id="add-column-form" class="resource-group" hidden>
      <div class="section-heading">Add Column</div>
      <div class="tcr-form-body">
        <input type="text" id="new-column-label" placeholder="Column label" />
        <label><input type="radio" name="new-column-kind" value="simple" checked /> Simple</label>
        <label><input type="radio" name="new-column-kind" value="compound" /> Compound (has its own stages)</label>
        <div id="new-column-stages-fields" hidden>
          <input type="text" id="new-column-status-stages" placeholder="Status stages, comma-separated (e.g. Installed, Verified)" />
          <input type="text" id="new-column-text-stages" placeholder="Text stages, comma-separated -- optional (e.g. Domain, WHO)" />
        </div>
        <p id="add-column-error" class="status error" hidden></p>
        <div class="tcr-form-actions">
          <button type="button" id="save-column-button" class="button-link">Save</button>
          <button type="button" id="cancel-column-button">Cancel</button>
        </div>
      </div>
    </div>

    <div id="grid-container"></div>
    <div id="detail-buttons-container" class="tcr-detail-buttons"></div>
    <div id="detail-container"></div>
  `;

  const statusEl = container.querySelector('#status');
  const refreshButton = container.querySelector('#refresh-button');
  const showAllToggle = container.querySelector('#show-all-toggle');
  const addClientButton = container.querySelector('#add-client-button');
  const addColumnButton = container.querySelector('#add-column-button');
  const addClientForm = container.querySelector('#add-client-form');
  const addColumnForm = container.querySelector('#add-column-form');
  const gridContainer = container.querySelector('#grid-container');
  const detailButtonsContainer = container.querySelector('#detail-buttons-container');
  const detailContainer = container.querySelector('#detail-container');

  refreshButton.addEventListener('click', () => loadGrid());
  showAllToggle.addEventListener('change', () => {
    showAll = showAllToggle.checked;
    loadGrid();
  });

  fetch('/api/me')
    .then((res) => res.json())
    .then((data) => {
      currentUserIsAdmin = !!data.isAdmin;
    })
    .catch(() => {
      // Non-essential for anything except the Add Column gate below --
      // if this fails, that gate just falls back to "not admin" (the
      // server-side check is the real enforcement anyway).
    });

  // One shared tooltip element for every cell's "last changed by <name> on
  // <date>" hover -- fetched on demand per cell (see showCellTooltip
  // below), not eagerly loaded for the whole grid up front, same lazy
  // pattern used for What's On's ticket-number hover tooltips. Reused
  // across mounts (the shell tears down and re-mounts this page's DOM on
  // every navigation, but this element lives on <body>, outside that
  // torn-down subtree) -- the `data-wired` guard below stops the
  // one-time listeners from being attached again on a revisit.
  let tooltipEl = document.querySelector('.tcr-tooltip');
  if (!tooltipEl) {
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'tcr-tooltip';
    tooltipEl.hidden = true;
    document.body.appendChild(tooltipEl);
  }
  let tooltipHideTimer = null;
  let tooltipShowTimer = null;
  function cancelHideTooltip() {
    clearTimeout(tooltipHideTimer);
  }
  function scheduleHideTooltip() {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = setTimeout(() => {
      tooltipEl.hidden = true;
    }, 300);
  }
  function cancelShowTooltip() {
    clearTimeout(tooltipShowTimer);
  }
  // A brief delay before a tooltip actually appears, by request -- without
  // this, sweeping the mouse across the grid (or just moving from one
  // cell toward its OWN tooltip, which sits a little offset from the
  // cursor) fires mouseover on whatever cells happen to be in the way,
  // each one instantly replacing the tooltip's content/position before
  // the cursor ever reaches the "View full history" link. Cancelled on
  // mouseout (see wireCellInteractions) if the cursor leaves before the
  // delay elapses, so a fast pass-through cell never gets a chance to
  // show anything at all.
  function scheduleShowTooltip(td, pageX, pageY) {
    clearTimeout(tooltipShowTimer);
    tooltipShowTimer = setTimeout(() => {
      showCellTooltip(td, pageX, pageY);
    }, 150);
  }
  if (!tooltipEl.dataset.wired) {
    tooltipEl.dataset.wired = '1';
    // The tooltip contains a "View full history" link, so it needs to be
    // hoverable/clickable (not the old pointer-events:none) -- these keep
    // it open while the cursor crosses from the cell into the tooltip
    // itself, rather than hiding the instant the cursor leaves the cell.
    tooltipEl.addEventListener('mouseover', cancelHideTooltip);
    tooltipEl.addEventListener('mouseout', scheduleHideTooltip);
    tooltipEl.addEventListener('click', (e) => {
      if (e.target.closest('.tcr-tooltip-history-link') && tooltipEl._historyCtx) {
        openHistoryModal(tooltipEl._historyCtx);
      }
    });
  }

  // ---- Add Client ----
  addClientButton.addEventListener('click', () => {
    addColumnForm.hidden = true;
    addClientForm.hidden = false;
    container.querySelector('#new-client-name').focus();
  });
  container.querySelector('#cancel-client-button').addEventListener('click', () => {
    addClientForm.hidden = true;
  });
  container.querySelector('#save-client-button').addEventListener('click', async () => {
    const errorEl = container.querySelector('#add-client-error');
    errorEl.hidden = true;
    const name = container.querySelector('#new-client-name').value.trim();
    if (!name) {
      errorEl.hidden = false;
      errorEl.textContent = 'Client name is required.';
      return;
    }
    try {
      const res = await fetch('/api/tc-elite-rollout/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          activeContract: container.querySelector('#new-client-active-contract').value.trim() || null,
          comment: container.querySelector('#new-client-comment').value.trim() || null,
          contractSigned: container.querySelector('#new-client-contract-signed').value.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      addClientForm.hidden = true;
      container.querySelectorAll('#add-client-form input[type="text"]').forEach((i) => (i.value = ''));
      await loadGrid();
    } catch (err) {
      errorEl.hidden = false;
      errorEl.textContent = `Error: ${err.message}`;
    }
  });

  // ---- Add Column ----
  // Restricted to ADMIN_FULL_ACCESS -- see currentUserIsAdmin above and
  // the matching server-side check in server.js. Everyone else can still
  // click the button; they just get told who to see instead of the form
  // opening.
  addColumnButton.addEventListener('click', () => {
    if (!currentUserIsAdmin) {
      alert('See Amber to authorise this function.');
      return;
    }
    addClientForm.hidden = true;
    addColumnForm.hidden = false;
    container.querySelector('#new-column-label').focus();
  });
  container.querySelector('#cancel-column-button').addEventListener('click', () => {
    addColumnForm.hidden = true;
  });
  container.querySelectorAll('input[name="new-column-kind"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      container.querySelector('#new-column-stages-fields').hidden = radio.value !== 'compound' && !container.querySelector('input[name="new-column-kind"][value="compound"]').checked;
    });
  });
  container.querySelector('#save-column-button').addEventListener('click', async () => {
    const errorEl = container.querySelector('#add-column-error');
    errorEl.hidden = true;
    const label = container.querySelector('#new-column-label').value.trim();
    if (!label) {
      errorEl.hidden = false;
      errorEl.textContent = 'Column label is required.';
      return;
    }
    const kind = container.querySelector('input[name="new-column-kind"]:checked').value;
    const stages = [];
    if (kind === 'compound') {
      const statusLabels = container.querySelector('#new-column-status-stages').value.split(',').map((s) => s.trim()).filter(Boolean);
      const textLabels = container.querySelector('#new-column-text-stages').value.split(',').map((s) => s.trim()).filter(Boolean);
      statusLabels.forEach((l) => stages.push({ label: l, type: 'status' }));
      textLabels.forEach((l) => stages.push({ label: l, type: 'text' }));
      if (stages.length === 0) {
        errorEl.hidden = false;
        errorEl.textContent = 'A compound column needs at least one stage.';
        return;
      }
    }
    try {
      const res = await fetch('/api/tc-elite-rollout/columns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, kind, stages }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      addColumnForm.hidden = true;
      container.querySelector('#new-column-label').value = '';
      container.querySelector('#new-column-status-stages').value = '';
      container.querySelector('#new-column-text-stages').value = '';
      await loadGrid();
    } catch (err) {
      errorEl.hidden = false;
      errorEl.textContent = `Error: ${err.message}`;
    }
  });

  loadGrid();

  async function loadGrid() {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Loading...';
    try {
      const res = await fetch(`/api/tc-elite-rollout/${showAll ? '?all=true' : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastGridData = data;
      renderGrid(data);
      renderDetailButtons(data.columns);
      if (openDetailColumnId && !data.columns.some((c) => c.id === openDetailColumnId)) {
        // The open detail column got filtered out of view (fully resolved,
        // Show All is off) -- close its detail sheet rather than leaving a
        // stale one open with nothing left to show.
        openDetailColumnId = null;
        detailContainer.innerHTML = '';
      } else if (openDetailColumnId) {
        await loadDetail(openDetailColumnId);
      }
      statusEl.hidden = true;
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  function renderGrid(data) {
    const { columns, clients, totalClients } = data;
    if (columns.length === 0 && clients.length === 0) {
      const message = showAll
        ? 'Nothing tracked yet -- add a client and a column to get started.'
        : `Nothing outstanding (0/${totalClients}) -- everything tracked is Done or N/A. Try Show All to see everything.`;
      gridContainer.innerHTML = `<p class="status">${message}</p>`;
      return;
    }
    const table = document.createElement('table');
    table.className = 'tcr-table';
    table.innerHTML = `
      <thead>
        <tr class="shaded-row">
          <th>Client (<span class="tcr-visible-count"></span>/${totalClients})</th>
          <th>Last Action</th>
          ${columns.map((col) => `<th>${col.kind === 'simple' ? `<button type="button" class="tcr-bulk-col-btn" data-column-id="${col.id}" title="Set every currently visible client in this column to the same value">⚙</button> ` : ''}${escapeHtml(col.label)}</th>`).join('')}
        </tr>
        <tr class="tcr-filter-row">
          <th><input type="text" class="tcr-client-filter-input" placeholder="e.g. Acme* (wildcards with *)" value="${escapeHtml(clientNameFilterText)}" /></th>
          <th><input type="text" class="tcr-last-action-filter-input" placeholder="e.g. Amber* (wildcards with *)" value="${escapeHtml(lastActionFilterText)}" /></th>
          ${columns
            .map(
              (col) =>
                `<th class="rt-status-filter-cell" data-column-id="${col.id}"><button type="button" class="link-button rt-status-filter-btn" data-column-id="${col.id}">Filter${statusFilterCountLabel(col.id)}</button></th>`
            )
            .join('')}
        </tr>
      </thead>
      <tbody></tbody>
    `;
    gridContainer.innerHTML = '';
    gridContainer.appendChild(table);
    renderTbodyRows(table, columns, clients);
    wireCellInteractions(table);
    wireBulkColumnButtons(table, 'master');
    wireClientFilterInput(table, columns, clients);
    wireLastActionFilterInput(table, columns, clients);
    wireStatusFilterButtons(table, columns, clients);
  }

  // Same shape as packages/shell/public/rollout-tracker-client.js's own
  // applyLocalFilters() -- Client name wildcard, Last Action wildcard,
  // then each column's own status multi-select (columnStatusFilters) --
  // minus that file's 'note'-status text-search extra, since tc-elite-
  // rollout's own STATUS_ORDER has no 'note' state to narrow further.
  function applyLocalFilters(clients, columns) {
    return clients.filter((client) => {
      if (clientNameFilterText && !matchesWildcard(client.name, clientNameFilterText)) return false;
      if (lastActionFilterText && !matchesWildcard(lastActionVisibleText(client.lastAction), lastActionFilterText)) return false;
      for (const col of columns) {
        const selected = columnStatusFilters.get(col.id);
        if (!selected || selected.size === 0) continue;
        const cell = client.cells[col.id] || { status: 'not_done' };
        if (!selected.has(cell.status)) return false;
      }
      return true;
    });
  }

  function statusFilterCountLabel(columnId) {
    const selected = columnStatusFilters.get(columnId);
    return selected && selected.size > 0 ? ` (${selected.size})` : '';
  }

  // Rebuilds ONLY <tbody>, filtered by applyLocalFilters() above -- called
  // on every filter-input keystroke/checkbox change (wire*FilterInput/
  // wireStatusFilterButtons below) as well as once from renderGrid()
  // itself, so the filter row's own inputs/buttons never get torn down/
  // recreated (and so never lose focus/an open popup) just from typing or
  // ticking a box. Same split packages/shell/public/rollout-tracker-
  // client.js's own renderTbodyRows() already uses for the shared engine's
  // grid.
  function renderTbodyRows(table, columns, clients) {
    const visibleClients = applyLocalFilters(clients, columns);
    currentVisibleClientIds = visibleClients.map((c) => c.id);
    const visibleCountEl = table.querySelector('.tcr-visible-count');
    if (visibleCountEl) visibleCountEl.textContent = String(visibleClients.length);
    const tbody = table.querySelector('tbody');
    tbody.innerHTML =
      visibleClients.length > 0
        ? visibleClients
            .map(
              (client) => `
          <tr>
            <td><button type="button" class="tcr-bulk-row-btn" data-client-id="${client.id}" title="Set every column in this row to the same value">⚙</button> <button type="button" class="tcr-rename-btn" data-client-id="${client.id}" data-client-name="${escapeHtml(client.name)}" title="Rename client">${RENAME_ICON_SVG}</button> ${escapeHtml(client.name)}</td>
            <td class="rt-last-action-cell">${lastActionCellHtml(client.lastAction)}</td>
            ${columns.map((col) => masterCellHtml(client, col)).join('')}
          </tr>`
            )
            .join('')
        : `<tr><td colspan="${columns.length + 2}" class="status">No clients matching these filters.</td></tr>`;
    // Only the buttons that live INSIDE tbody rows (destroyed/recreated
    // every time this runs) need re-wiring here -- wireCellInteractions/
    // wireBulkColumnButtons/the filter-row's own inputs and buttons are
    // all delegated straight onto `table`/thead in renderGrid(), so they
    // survive a tbody-only rebuild untouched.
    wireBulkRowButtons(table, 'master');
    wireRenameButtons(table);
  }

  // Client name's own wildcard filter -- the row-name mirror of
  // wireLastActionFilterInput below, same convention as the shared
  // engine's own wireRowNameFilterInput().
  function wireClientFilterInput(table, columns, clients) {
    const input = table.querySelector('.tcr-client-filter-input');
    input.addEventListener('input', () => {
      clientNameFilterText = input.value.trim();
      renderTbodyRows(table, columns, clients);
    });
  }

  // Last Action filter's own wildcard match against the SAME plain-text
  // shape lastActionCellHtml() renders (factored out below) -- mirrors
  // packages/shell/public/rollout-tracker-client.js's own
  // wireLastActionFilterInput(), just rebuilding this page's own tbody
  // instead of the shared grid's.
  function wireLastActionFilterInput(table, columns, clients) {
    const input = table.querySelector('.tcr-last-action-filter-input');
    input.addEventListener('input', () => {
      lastActionFilterText = input.value.trim();
      renderTbodyRows(table, columns, clients);
    });
  }

  // Per-column status multi-select popup -- same shape as the shared
  // engine's own wireStatusFilterButtons(), minus its 'note'-status text-
  // search extra (no 'note' state exists in this page's own STATUS_ORDER).
  function wireStatusFilterButtons(table, columns, clients) {
    table.querySelectorAll('.rt-status-filter-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation(); // otherwise this same click immediately re-triggers the outside-click handler being registered below, on the very popup it just opened
        const filterCell = btn.closest('th');
        const existing = filterCell.querySelector('.rt-status-filter-popup');
        if (existing) {
          existing.remove();
          return;
        }
        const columnId = Number(btn.dataset.columnId);
        if (!columnStatusFilters.has(columnId)) columnStatusFilters.set(columnId, new Set());
        const selected = columnStatusFilters.get(columnId);
        const popup = document.createElement('div');
        popup.className = 'rt-status-filter-popup';
        popup.innerHTML = `
          ${STATUS_ORDER.map(
            (s) => `<label class="rt-status-filter-option"><input type="checkbox" value="${s}"${selected.has(s) ? ' checked' : ''} /> ${STATUS_SYMBOLS[s]} ${STATUS_LABELS[s]}</label>`
          ).join('')}
          <button type="button" class="link-button rt-status-filter-clear">Clear</button>
        `;
        popup.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
          cb.addEventListener('change', () => {
            if (cb.checked) selected.add(cb.value);
            else selected.delete(cb.value);
            btn.textContent = `Filter${statusFilterCountLabel(columnId)}`;
            renderTbodyRows(table, columns, clients);
          });
        });
        popup.querySelector('.rt-status-filter-clear').addEventListener('click', () => {
          selected.clear();
          popup.querySelectorAll('input[type="checkbox"]').forEach((cb) => (cb.checked = false));
          btn.textContent = 'Filter';
          renderTbodyRows(table, columns, clients);
        });
        filterCell.appendChild(popup);
        // Close on an outside click -- see the shared engine's own
        // wireStatusFilterButtons() for why this is safe to register
        // right here (not deferred).
        function onOutsideClick(ev) {
          if (popup.isConnected && popup.contains(ev.target)) return;
          popup.remove();
          document.removeEventListener('click', onOutsideClick);
        }
        document.addEventListener('click', onOutsideClick);
      });
    });
  }

  // "Last Action" column -- column 2, by request ("add a column to the
  // Rollout Tracker pages (add as column 2)... show the User first name
  // and a date of the last action performed on any column for that row.
  // Do not include initial creation. Leave those untouched entries
  // blank"), ported to this page's own bespoke grid the same way
  // @dashboard/shell/public/rollout-tracker-client.js's own
  // lastActionCellHtml() does for the generated trackers -- read-only,
  // synthetic (not a real `columns` entry), so it never gets a bulk-set
  // gear button or any of the real columns' own edit affordances.
  function lastActionCellHtml(lastAction) {
    if (!lastAction) return '';
    return `<span title="${escapeHtml(lastAction.changedByName)} -- ${escapeHtml(formatDateTime(lastAction.changedAt))}">${escapeHtml(lastActionVisibleText(lastAction))}</span>`;
  }

  // Plain-text "Firstname · date" -- factored out of lastActionCellHtml
  // above so the Last Action filter (wireLastActionFilterInput) can match
  // against the exact same text the cell actually shows, not a re-derived
  // guess at it.
  function lastActionVisibleText(lastAction) {
    if (!lastAction) return '';
    const firstName = (lastAction.changedByName || '').trim().split(/\s+/)[0] || lastAction.changedByName;
    return `${firstName} · ${formatDateOnly(lastAction.changedAt)}`;
  }

  function masterCellHtml(client, col) {
    const cell = client.cells[col.id] || { status: 'not_done', reason: null };
    const editable = col.kind === 'simple';
    // Cells at rest only show a symbol now, by request -- the status
    // label, na/cancelled's reason, a note for non-editable compound
    // cells, and who/when it was last changed all live in the hover
    // tooltip instead (see showCellTooltip) -- no native title="" here,
    // it'd just double up with the custom tooltip.
    let note = col.kind === 'compound' ? ' -- derived from its own detail sheet; click its Show Detail button below to edit.' : '';
    return `<td class="tcr-cell tcr-cell--${cell.status}${editable ? ' tcr-cell--editable' : ''}" data-kind="cell" data-client-id="${client.id}" data-column-id="${col.id}" data-status="${cell.status}" data-reason="${escapeHtml(cell.reason || '')}" data-note="${escapeHtml(note)}" data-label="${escapeHtml(col.label)}" data-client-name="${escapeHtml(client.name)}">${STATUS_SYMBOLS[cell.status]}</td>`;
  }

  function renderDetailButtons(columns) {
    const compoundColumns = columns.filter((c) => c.kind === 'compound');
    if (compoundColumns.length === 0) {
      detailButtonsContainer.innerHTML = '';
      return;
    }
    detailButtonsContainer.innerHTML = compoundColumns
      .map(
        (c) =>
          `<button type="button" class="button-link button-link--small tcr-detail-toggle${openDetailColumnId === c.id ? ' tcr-detail-toggle--active' : ''}" data-column-id="${c.id}">${openDetailColumnId === c.id ? 'Hide' : 'Show'} ${escapeHtml(c.label)} Detail</button>`
      )
      .join(' ');
    detailButtonsContainer.querySelectorAll('.tcr-detail-toggle').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const columnId = Number(btn.dataset.columnId);
        if (openDetailColumnId === columnId) {
          openDetailColumnId = null;
          detailContainer.innerHTML = '';
        } else {
          openDetailColumnId = columnId;
          // Fresh sheet, fresh default -- start hidden-by-default same as
          // the master grid does on page load, not whatever this or a
          // previously-viewed sheet's toggle happened to be left at.
          showAllDetail = false;
          await loadDetail(columnId);
        }
        renderDetailButtons(lastGridData.columns);
      });
    });
  }

  async function loadDetail(columnId) {
    detailContainer.innerHTML = '<p class="status">Loading...</p>';
    try {
      const res = await fetch(`/api/tc-elite-rollout/columns/${columnId}/detail${showAllDetail ? '?all=true' : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastDetailData = data;
      renderDetail(data);
    } catch (err) {
      detailContainer.innerHTML = `<p class="status error">Error: ${err.message}</p>`;
    }
  }

  function renderDetail(data) {
    const { column, stages, clients, totalClients } = data;
    const heading = document.createElement('div');
    heading.className = 'section-heading section-heading--scorecard';
    heading.textContent = `${column.label} -- Detail`;
    detailContainer.innerHTML = '';
    detailContainer.appendChild(heading);
    detailContainer.appendChild(buildAddStageSection(column));

    if (clients.length === 0) {
      const message = showAllDetail
        ? 'No clients yet.'
        : `Nothing outstanding on this sheet (0/${totalClients}) -- everything tracked is Done, N/A, or Cancelled. Try Show All to see everything.`;
      detailContainer.appendChild(Object.assign(document.createElement('p'), { className: 'status', textContent: message }));
      return;
    }

    const table = document.createElement('table');
    table.className = 'tcr-table';
    table.innerHTML = `
      <thead>
        <tr class="shaded-row">
          <th>Client (${clients.length}/${totalClients})</th>
          ${stages.map((s) => `<th><button type="button" class="tcr-bulk-col-btn" data-stage-id="${s.id}" data-stage-type="${s.type}" title="Set every currently visible client in this column to the same value">⚙</button> ${escapeHtml(s.label)}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${clients
          .map(
            (client) => `
          <tr>
            <td><button type="button" class="tcr-bulk-row-btn" data-client-id="${client.id}" title="Set every status stage in this row to the same value">⚙</button> ${escapeHtml(client.name)}</td>
            ${stages.map((stage) => stageCellHtml(client, stage)).join('')}
          </tr>`
          )
          .join('')}
      </tbody>
    `;
    detailContainer.appendChild(table);
    wireCellInteractions(table);
    wireBulkRowButtons(table, 'detail', column.id);
    wireBulkColumnButtons(table, 'detail');
  }

  // Add Stage -- restricted to ADMIN_FULL_ACCESS, same as Add Column (see
  // currentUserIsAdmin above and the matching server-side check in
  // server.js). Built fresh on every renderDetail() call (rather than
  // living in the static header HTML like Add Client/Add Column) since
  // it's scoped to whichever compound column's detail sheet is currently
  // open -- detailContainer.innerHTML is wiped on every render, so there's
  // never more than one of these live at once, and closures over the
  // actual elements avoid needing per-column-unique ids.
  function buildAddStageSection(column) {
    const wrapper = document.createElement('div');
    wrapper.className = 'tcr-add-stage';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button-link button-link--small';
    button.textContent = 'Add Stage';
    wrapper.appendChild(button);

    // This detail sheet's own "what's waiting to be done" toggle -- by
    // request, separate from the master grid's own Show All (showAll
    // module-level var), since a detail sheet can be showing/hiding
    // completed rows independently of whatever the master grid is
    // currently doing. Persists across re-renders of this same open
    // sheet (a save reloads via loadDetail(), which reads this each
    // time), resets to hidden-by-default the same as the master grid
    // does on a fresh page load.
    const showAllLabel = document.createElement('label');
    showAllLabel.className = 'tcr-detail-show-all';
    showAllLabel.innerHTML = `<input type="checkbox" class="tcr-detail-show-all-toggle"${showAllDetail ? ' checked' : ''} /> Show All`;
    wrapper.appendChild(showAllLabel);
    showAllLabel.querySelector('.tcr-detail-show-all-toggle').addEventListener('change', (e) => {
      showAllDetail = e.target.checked;
      loadDetail(column.id);
    });

    const form = document.createElement('div');
    form.className = 'resource-group';
    form.hidden = true;
    form.innerHTML = `
      <div class="section-heading">Add Stage to ${escapeHtml(column.label)}</div>
      <div class="tcr-form-body">
        <input type="text" class="tcr-new-stage-label" placeholder="Stage label" />
        <label><input type="radio" name="tcr-new-stage-type" value="status" checked /> Status (one of the 6 states)</label>
        <label><input type="radio" name="tcr-new-stage-type" value="text" /> Text (free-text field, not part of the rollup)</label>
        <p class="status error tcr-add-stage-error" hidden></p>
        <div class="tcr-form-actions">
          <button type="button" class="button-link tcr-save-stage-button">Save</button>
          <button type="button" class="tcr-cancel-stage-button">Cancel</button>
        </div>
      </div>
    `;
    wrapper.appendChild(form);

    button.addEventListener('click', () => {
      if (!currentUserIsAdmin) {
        alert('See Amber to authorise this function.');
        return;
      }
      form.hidden = false;
      form.querySelector('.tcr-new-stage-label').focus();
    });
    form.querySelector('.tcr-cancel-stage-button').addEventListener('click', () => {
      form.hidden = true;
    });
    form.querySelector('.tcr-save-stage-button').addEventListener('click', async () => {
      const errorEl = form.querySelector('.tcr-add-stage-error');
      errorEl.hidden = true;
      const label = form.querySelector('.tcr-new-stage-label').value.trim();
      if (!label) {
        errorEl.hidden = false;
        errorEl.textContent = 'Stage label is required.';
        return;
      }
      const type = form.querySelector('input[name="tcr-new-stage-type"]:checked').value;
      try {
        const res = await fetch(`/api/tc-elite-rollout/columns/${column.id}/stages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label, type }),
        });
        const resData = await res.json();
        if (!res.ok) throw new Error(resData.error || `Request failed (${res.status})`);
        form.hidden = true;
        // loadGrid() re-fetches the master grid AND, since
        // openDetailColumnId is still this column, reloads this detail
        // sheet too -- a freshly added stage can change the master
        // rollup for clients that were previously fully done.
        await loadGrid();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
      }
    });

    return wrapper;
  }

  function stageCellHtml(client, stage) {
    const cell = client.cells[stage.id] || {};
    if (stage.type === 'text') {
      return `<td class="tcr-cell tcr-cell--text tcr-cell--editable" data-kind="stage-text" data-client-id="${client.id}" data-stage-id="${stage.id}" data-reason="${escapeHtml(cell.reason || '')}" data-label="${escapeHtml(stage.label)}" data-client-name="${escapeHtml(client.name)}">${escapeHtml(cell.reason || '')}</td>`;
    }
    const status = cell.status || 'not_done';
    return `<td class="tcr-cell tcr-cell--${status} tcr-cell--editable" data-kind="stage-status" data-client-id="${client.id}" data-stage-id="${stage.id}" data-status="${status}" data-reason="${escapeHtml(cell.reason || '')}" data-label="${escapeHtml(stage.label)}" data-client-name="${escapeHtml(client.name)}">${STATUS_SYMBOLS[status]}</td>`;
  }

  // Click-to-edit + started-hover-tooltip, delegated once per table rather
  // than per cell -- both the master grid and a detail sheet's own table
  // use the exact same wiring.
  function wireCellInteractions(table) {
    table.addEventListener('click', (e) => {
      const editableTd = e.target.closest('.tcr-cell--editable');
      if (editableTd && !editableTd.querySelector('select,input')) {
        openCellEditor(editableTd);
        return;
      }
      // Non-editable cells -- only ever a compound column's own
      // auto-computed rollup on the master grid -- have no other click
      // action, so by request clicking one opens its change history
      // directly instead (editable cells keep click = edit; their history
      // is reached via the "View full history" link inside the hover
      // tooltip -- see showCellTooltip below).
      const readonlyTd = e.target.closest('.tcr-cell:not(.tcr-cell--editable)');
      if (readonlyTd) openHistoryModal(historyContextFor(readonlyTd));
    });
    table.addEventListener('mouseover', (e) => {
      const td = e.target.closest('.tcr-cell');
      if (td) {
        cancelHideTooltip();
        scheduleShowTooltip(td, e.pageX, e.pageY);
      }
    });
    table.addEventListener('mouseout', (e) => {
      const td = e.target.closest('.tcr-cell');
      if (td) {
        cancelShowTooltip();
        scheduleHideTooltip();
      }
    });
  }

  // { kind, clientId, columnId, stageId, label, clientName } for whichever
  // cell/stage a tooltip or history-modal action is about -- read straight
  // off the td's own data-* attributes rather than re-deriving from
  // lastGridData/lastDetailData, since those attributes are exactly what
  // was used to render the cell in the first place.
  function historyContextFor(td) {
    return {
      kind: td.dataset.kind,
      clientId: td.dataset.clientId,
      columnId: td.dataset.columnId,
      stageId: td.dataset.stageId,
      label: td.dataset.label,
      clientName: td.dataset.clientName,
    };
  }

  // "Set this whole row to the same value" -- by request, for a row where
  // one value genuinely applies across the board (e.g. a client that's
  // N/A "too small" for everything) rather than clicking each cell one at
  // a time. `kind` is 'master' (PATCH .../bulk-cells, every simple
  // column) or 'detail' (PATCH .../bulk-stages, every status-type stage
  // of the currently-open compound column, `columnId`) -- server.js skips
  // compound columns / text-type stages either way, so this never needs
  // to know which columns/stages are actually eligible itself.
  function wireBulkRowButtons(table, kind, columnId) {
    table.querySelectorAll('.tcr-bulk-row-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const existing = btn.parentElement.querySelector('.tcr-bulk-row-editor');
        if (existing) {
          existing.remove();
          return;
        }
        const clientId = btn.dataset.clientId;
        const editor = document.createElement('div');
        editor.className = 'tcr-bulk-row-editor';
        editor.innerHTML = `
          <select class="tcr-status-select">
            ${STATUS_ORDER.map((s) => `<option value="${s}">${STATUS_LABELS[s]}</option>`).join('')}
          </select>
          <input type="text" class="tcr-inline-input tcr-reason-input" placeholder="Reason (optional)" style="display:none" />
          <div class="tcr-form-actions">
            <button type="button" class="button-link button-link--small tcr-save">Set Row</button>
            <button type="button" class="tcr-cancel">Cancel</button>
          </div>
        `;
        btn.insertAdjacentElement('afterend', editor);
        const select = editor.querySelector('select');
        const reasonInput = editor.querySelector('.tcr-reason-input');
        select.addEventListener('change', () => {
          reasonInput.style.display = STATUSES_WITH_COMMENT.includes(select.value) ? '' : 'none';
        });
        editor.querySelector('.tcr-cancel').addEventListener('click', () => editor.remove());
        editor.querySelector('.tcr-save').addEventListener('click', async () => {
          const status = select.value;
          const reason = STATUSES_WITH_COMMENT.includes(status) ? reasonInput.value.trim() || null : null;
          try {
            if (kind === 'master') {
              await fetchBulkCells(clientId, status, reason);
              // By request: on the master page specifically (a detail
              // sheet's own row-set is already scoped to just that one
              // sub-sheet, so there's nothing to ask there), offer to
              // extend the same status/reason to every compound column's
              // detail sheet too, not just this client's simple columns.
              if (confirm('Also apply this to all sub-sheets (e.g. AutoElevate, EasyDMARC)?')) {
                // Fetched fresh with ?all=true rather than reusing
                // lastGridData -- a compound column currently hidden by
                // the default "hide fully-resolved" filter would
                // otherwise be silently skipped, even though "all
                // sub-sheets" should really mean all of them.
                const allRes = await fetch('/api/tc-elite-rollout/?all=true');
                const allData = await allRes.json();
                for (const col of allData.columns.filter((c) => c.kind === 'compound')) {
                  await fetchBulkStages(col.id, clientId, status, reason);
                }
              }
            } else {
              await fetchBulkStages(columnId, clientId, status, reason);
            }
            editor.remove();
            await loadGrid();
          } catch (err) {
            alert(`Error: ${err.message}`);
          }
        });
      });
    });
  }

  // Rename a client -- master-grid only, by request. loadGrid() (see its
  // own comment above) already re-fetches whatever compound column's
  // detail sheet is currently open, if any, so a currently-open sub-sheet
  // picks up the new name the same way it picks up any other change; a
  // sub-sheet that isn't open yet just gets the new name naturally the
  // next time it's opened, straight from the single clients.name column
  // (see renameClient()'s own comment in db.js).
  //
  // Own class (.tcr-rename-editor), not .tcr-bulk-row-editor -- both
  // buttons live in the same <td>, so reusing that class for the toggle-
  // open/toggle-closed check below would make clicking Rename while the
  // bulk-set editor is already open just close THAT one instead of
  // opening this one (and vice versa). Same visual look either way (see
  // styles.css).
  function wireRenameButtons(table) {
    table.querySelectorAll('.tcr-rename-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const existing = btn.parentElement.querySelector('.tcr-rename-editor');
        if (existing) {
          existing.remove();
          return;
        }
        const clientId = btn.dataset.clientId;
        const editor = document.createElement('div');
        editor.className = 'tcr-bulk-row-editor tcr-rename-editor';
        editor.innerHTML = `
          <input type="text" class="tcr-inline-input tcr-rename-input" value="${escapeHtml(btn.dataset.clientName)}" />
          <div class="tcr-form-actions">
            <button type="button" class="button-link button-link--small tcr-save">Save</button>
            <button type="button" class="tcr-cancel">Cancel</button>
          </div>
        `;
        btn.insertAdjacentElement('afterend', editor);
        const input = editor.querySelector('.tcr-rename-input');
        input.focus();
        input.select();

        async function save() {
          const newName = input.value.trim();
          if (!newName) {
            alert('Name cannot be blank.');
            return;
          }
          try {
            await fetchRenameClient(clientId, newName);
            editor.remove();
            await loadGrid();
          } catch (err) {
            alert(`Error: ${err.message}`);
          }
        }

        editor.querySelector('.tcr-cancel').addEventListener('click', () => editor.remove());
        editor.querySelector('.tcr-save').addEventListener('click', save);
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') save();
          if (e.key === 'Escape') editor.remove();
        });
      });
    });
  }

  async function fetchRenameClient(clientId, name) {
    const res = await fetch(`/api/tc-elite-rollout/clients/${clientId}/name`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  }

  async function fetchBulkCells(clientId, status, reason) {
    const res = await fetch(`/api/tc-elite-rollout/clients/${clientId}/bulk-cells`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, reason }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  }

  async function fetchBulkStages(columnId, clientId, status, reason) {
    const res = await fetch(`/api/tc-elite-rollout/columns/${columnId}/clients/${clientId}/bulk-stages`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, reason }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  }

  // "Set this whole column to the same value" -- the column-based mirror
  // of wireBulkRowButtons above (which sets a whole row). `kind` is
  // 'master' (PATCH /columns/:columnId/bulk-cells, one simple column --
  // the only kind of gear button that ever appears on the master grid) or
  // 'detail' (PATCH /stages/:stageId/bulk-status, one stage of the
  // currently-open compound column -- status or text type).
  //
  // Scoped to whichever rows are CURRENTLY RENDERED, by request -- not
  // literally every client. For 'master', that's currentVisibleClientIds
  // (kept in sync by renderTbodyRows() on every render, including the
  // Last Action filter -- see its own comment up top), not lastGridData.
  // clients directly, since that still holds the server's own "Show All"-
  // filtered set (applyDefaultFilter in server.js) BEFORE this page's own
  // client-side Last Action filter narrows it further. lastDetailData.
  // clients plays the equivalent role for 'detail' (no local filter there
  // to narrow further yet). Applying to everyone is still possible -- turn
  // Show All on and clear the Last Action filter first, then Set Column.
  function wireBulkColumnButtons(table, kind) {
    table.querySelectorAll('.tcr-bulk-col-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const existing = btn.parentElement.querySelector('.tcr-bulk-row-editor');
        if (existing) {
          existing.remove();
          return;
        }
        const visibleClientIds = kind === 'master' ? currentVisibleClientIds : lastDetailData.clients.map((c) => c.id);
        const isText = btn.dataset.stageType === 'text';
        const editor = document.createElement('div');
        editor.className = 'tcr-bulk-row-editor';
        const saveLabel = `Set Column (${visibleClientIds.length} visible)`;
        editor.innerHTML = isText
          ? `
          <input type="text" class="tcr-inline-input tcr-bulk-col-text" placeholder="Value for every visible client" />
          <div class="tcr-form-actions">
            <button type="button" class="button-link button-link--small tcr-save">${saveLabel}</button>
            <button type="button" class="tcr-cancel">Cancel</button>
          </div>
        `
          : `
          <select class="tcr-status-select">
            ${STATUS_ORDER.map((s) => `<option value="${s}">${STATUS_LABELS[s]}</option>`).join('')}
          </select>
          <input type="text" class="tcr-inline-input tcr-reason-input" placeholder="Reason (optional)" style="display:none" />
          <div class="tcr-form-actions">
            <button type="button" class="button-link button-link--small tcr-save">${saveLabel}</button>
            <button type="button" class="tcr-cancel">Cancel</button>
          </div>
        `;
        btn.insertAdjacentElement('afterend', editor);

        if (!isText) {
          const select = editor.querySelector('select');
          const reasonInput = editor.querySelector('.tcr-reason-input');
          select.addEventListener('change', () => {
            reasonInput.style.display = STATUSES_WITH_COMMENT.includes(select.value) ? '' : 'none';
          });
        }
        editor.querySelector('.tcr-cancel').addEventListener('click', () => editor.remove());
        editor.querySelector('.tcr-save').addEventListener('click', async () => {
          try {
            if (isText) {
              const text = editor.querySelector('.tcr-bulk-col-text').value.trim();
              await fetchBulkStageColumn(btn.dataset.stageId, null, text || null, visibleClientIds);
            } else {
              const status = editor.querySelector('select').value;
              const reason = STATUSES_WITH_COMMENT.includes(status) ? editor.querySelector('.tcr-reason-input').value.trim() || null : null;
              if (kind === 'master') {
                await fetchBulkColumnCells(btn.dataset.columnId, status, reason, visibleClientIds);
              } else {
                await fetchBulkStageColumn(btn.dataset.stageId, status, reason, visibleClientIds);
              }
            }
            editor.remove();
            if (kind === 'master') {
              await loadGrid();
            } else {
              await loadDetail(openDetailColumnId);
            }
          } catch (err) {
            alert(`Error: ${err.message}`);
          }
        });
      });
    });
  }

  async function fetchBulkColumnCells(columnId, status, reason, clientIds) {
    const res = await fetch(`/api/tc-elite-rollout/columns/${columnId}/bulk-cells`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, reason, clientIds }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  }

  async function fetchBulkStageColumn(stageId, status, reason, clientIds) {
    const res = await fetch(`/api/tc-elite-rollout/stages/${stageId}/bulk-status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, reason, clientIds }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  }

  // 'stage-status'/'stage-text' both live on /stages/.../history; a plain
  // master-grid cell (kind 'cell') lives on /cells/.../history.
  function historyUrlFor(ctx) {
    return ctx.kind === 'stage-status' || ctx.kind === 'stage-text'
      ? `/api/tc-elite-rollout/stages/${ctx.clientId}/${ctx.stageId}/history`
      : `/api/tc-elite-rollout/cells/${ctx.clientId}/${ctx.columnId}/history`;
  }

  // Every cell's hover tooltip now, not just 'started' ones -- by request,
  // "who and when" for the most recent change on anything, plus a link to
  // the full history (openHistoryModal). Shows the synchronous status/
  // reason/note content immediately (no flash of empty content), then
  // fills in who/when once the on-hover history fetch resolves. Takes
  // pageX/pageY (captured at mouseover time) rather than the MouseEvent
  // itself -- this only actually runs after scheduleShowTooltip's delay,
  // by which point the original event has served its purpose.
  async function showCellTooltip(td, pageX, pageY) {
    const ctx = historyContextFor(td);
    tooltipEl._historyCtx = ctx;
    tooltipEl.innerHTML = buildTooltipHtml(ctx, td, null);
    tooltipEl.style.left = `${pageX + 12}px`;
    tooltipEl.style.top = `${pageY + 12}px`;
    tooltipEl.hidden = false;

    try {
      const res = await fetch(historyUrlFor(ctx));
      const data = await res.json();
      // The mouse may have moved to a different cell (or away entirely)
      // by the time this resolves -- only apply it if this tooltip is
      // still showing the same cell's context.
      if (tooltipEl._historyCtx !== ctx) return;
      const entry = (data.history || [])[0];
      tooltipEl.innerHTML = buildTooltipHtml(ctx, td, entry);
    } catch {
      // Silent -- a failed history fetch just leaves the base content
      // showing, without the who/when line. Not worth surfacing an error
      // for a hover-only convenience feature.
    }
  }

  function buildTooltipHtml(ctx, td, entry) {
    const status = td.dataset.status;
    const reason = td.dataset.reason;
    const note = td.dataset.note || '';
    let base;
    if (status) {
      base = STATUS_LABELS[status] || status;
      if (STATUSES_WITH_COMMENT.includes(status) && reason) base += `: ${escapeHtml(reason)}`;
      base += note;
    } else {
      // stage-text cell -- the cell's own content already IS the value,
      // nothing extra to say beyond who/when.
      base = ctx.label;
    }
    const whenHtml = entry
      ? `<div class="tcr-tooltip-when">Last changed by ${escapeHtml(entry.changedByName)} on ${escapeHtml(formatDateTime(entry.changedAt))}</div>`
      : `<div class="tcr-tooltip-when">Loading history...</div>`;
    return `<div>${escapeHtml(base)}</div>${whenHtml}<button type="button" class="tcr-tooltip-history-link">View full history</button>`;
  }

  // "open a window with the change history for that object" -- a simple
  // overlay + panel, listing every audit_log entry for this one
  // cell/stage, most recent first (same data the tooltip's "most recent"
  // line already draws from, just the whole list instead of entry[0]).
  // Uses the shared .history-modal-* classes (packages/shell/public/
  // styles.css) -- Workshop's own openHistoryModal() reuses the exact
  // same markup shape/classes for its own per-job history.
  async function openHistoryModal(ctx) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(ctx.clientName || '')} -- ${escapeHtml(ctx.label || '')}</span>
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
      const res = await fetch(historyUrlFor(ctx));
      const data = await res.json();
      const body = overlay.querySelector('.history-modal-body');
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (!data.history || data.history.length === 0) {
        body.innerHTML = '<p class="status">No history found.</p>';
        return;
      }
      const isText = ctx.kind === 'stage-text';
      body.innerHTML = `<ul class="history-modal-list">${data.history.map((entry) => historyEntryHtml(entry, isText)).join('')}</ul>`;
    } catch (err) {
      overlay.querySelector('.history-modal-body').innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function historyEntryHtml(entry, isText) {
    let changeText;
    if (isText) {
      const oldVal = entry.oldReason || '(blank)';
      const newVal = entry.newReason || '(blank)';
      changeText = oldVal === newVal ? escapeHtml(newVal) : `${escapeHtml(oldVal)} &rarr; ${escapeHtml(newVal)}`;
    } else {
      const oldLabel = entry.oldStatus ? STATUS_LABELS[entry.oldStatus] || entry.oldStatus : '(new)';
      const newLabel = entry.newStatus ? STATUS_LABELS[entry.newStatus] || entry.newStatus : '(none)';
      changeText = oldLabel === newLabel ? escapeHtml(newLabel) : `${escapeHtml(oldLabel)} &rarr; ${escapeHtml(newLabel)}`;
      if (entry.newReason) changeText += `: ${escapeHtml(entry.newReason)}`;
    }
    const when = `${escapeHtml(entry.changedByName)} -- ${escapeHtml(formatDateTime(entry.changedAt))}`;
    return `<li class="history-modal-entry"><div>${changeText}</div><div class="history-modal-when">${when}</div></li>`;
  }

  function openCellEditor(td) {
    const kind = td.dataset.kind;
    const originalHtml = td.innerHTML;

    if (kind === 'stage-text') {
      td.innerHTML = `<input type="text" class="tcr-inline-input" value="${escapeHtml(td.dataset.reason || '')}" />`;
      const input = td.querySelector('input');
      input.focus();
      input.select();
      const commit = () => saveStageText(td, input.value.trim(), originalHtml);
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') {
          input.removeEventListener('blur', commit);
          td.innerHTML = originalHtml;
        }
      });
      return;
    }

    const currentStatus = td.dataset.status;
    const currentReason = td.dataset.reason || '';
    td.innerHTML = `
      <select class="tcr-status-select">
        ${STATUS_ORDER.map((s) => `<option value="${s}"${s === currentStatus ? ' selected' : ''}>${STATUS_LABELS[s]}</option>`).join('')}
      </select>
      <input type="text" class="tcr-inline-input tcr-reason-input" placeholder="Reason (optional)" value="${escapeHtml(currentReason)}" style="${STATUSES_WITH_COMMENT.includes(currentStatus) ? '' : 'display:none;'}" />
      <div class="tcr-form-actions">
        <button type="button" class="button-link button-link--small tcr-save">Save</button>
        <button type="button" class="tcr-cancel">Cancel</button>
      </div>
    `;
    const select = td.querySelector('select');
    const reasonInput = td.querySelector('.tcr-reason-input');
    select.addEventListener('change', () => {
      reasonInput.style.display = STATUSES_WITH_COMMENT.includes(select.value) ? '' : 'none';
    });
    td.querySelector('.tcr-cancel').addEventListener('click', () => {
      td.innerHTML = originalHtml;
    });
    td.querySelector('.tcr-save').addEventListener('click', () => {
      const status = select.value;
      const reason = STATUSES_WITH_COMMENT.includes(status) ? reasonInput.value.trim() || null : null;
      if (kind === 'cell') saveCell(td, status, reason, originalHtml);
      else saveStageStatus(td, status, reason, originalHtml);
    });
  }

  async function saveCell(td, status, reason, originalHtml) {
    try {
      const res = await fetch(`/api/tc-elite-rollout/cells/${td.dataset.clientId}/${td.dataset.columnId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      await loadGrid();
    } catch (err) {
      td.innerHTML = originalHtml;
      alert(`Error saving: ${err.message}`);
    }
  }

  async function saveStageStatus(td, status, reason, originalHtml) {
    try {
      const res = await fetch(`/api/tc-elite-rollout/stages/${td.dataset.clientId}/${td.dataset.stageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      // A stage edit can change the parent column's master rollup, so both
      // the grid and this same detail sheet need a fresh fetch, not just
      // this one cell.
      await loadGrid();
    } catch (err) {
      td.innerHTML = originalHtml;
      alert(`Error saving: ${err.message}`);
    }
  }

  async function saveStageText(td, value, originalHtml) {
    try {
      const res = await fetch(`/api/tc-elite-rollout/stages/${td.dataset.clientId}/${td.dataset.stageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      td.dataset.reason = value;
      td.textContent = value;
    } catch (err) {
      td.innerHTML = originalHtml;
      alert(`Error saving: ${err.message}`);
    }
  }
}

function formatDateTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString();
}

// Date only, no time -- by request, for the "Last Action" column's own
// visible text (lastActionCellHtml above) -- its hover tooltip still uses
// formatDateTime() above for the full timestamp.
function formatDateOnly(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString();
}

// Leading/trailing "*" wildcard parsing -- own small pure copy of
// packages/shell/public/rollout-tracker-client.js's own parseWildcard()/
// matchesWildcard(), same "independent copy per file" convention this
// dashboard already uses for these (see normalize() elsewhere on this
// dashboard for the same reasoning).
function parseWildcard(term) {
  if (!term) return null;
  const startsWithStar = term.startsWith('*');
  const endsWithStar = term.endsWith('*');
  let value = term;
  if (startsWithStar) value = value.slice(1);
  if (endsWithStar) value = value.slice(0, -1);
  value = value.trim();
  if (!value) return null;
  if (startsWithStar && endsWithStar) return { op: 'contains', value };
  if (endsWithStar) return { op: 'beginsWith', value };
  if (startsWithStar) return { op: 'endsWith', value };
  return { op: 'contains', value };
}

function matchesWildcard(value, term) {
  const parsed = parseWildcard(term);
  if (!parsed) return true;
  const v = (value || '').toLowerCase();
  const needle = parsed.value.toLowerCase();
  if (parsed.op === 'beginsWith') return v.startsWith(needle);
  if (parsed.op === 'endsWith') return v.endsWith(needle);
  return v.includes(needle);
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
