export const id = "at-status";
// Renamed from "AT Status" to "Autotask Codes" (by request, Dec 2026) --
// label/title only, the underlying id/route/folder/package name are
// deliberately left as "at-status" (production's own live nav-layout.json,
// which is never deployed via git, places this page by id -- changing it
// would silently drop the page from its "Amber Only" sidebar slot).
export const label = "Autotask Codes";

// Module-scope, not inside mount() -- see Clients by Classification's own
// client.js for why (the shell tears down/re-mounts the DOM on every nav,
// but this module stays alive for the session).
// Four tabs (by request, Dec 2026: "Autotask Status List"/"Autotask
// Priority List"/"Ticket Categories"/"Ticket Presets"), each with its OWN
// cached data -- fetched lazily, only once that tab's been opened, not
// all four up front on mount.
let activeTab = 'statuses';
let lastStatusesData = null;
let lastPrioritiesData = null;
let lastCategoriesData = null;
let lastPresetsData = null;
let lastIssueTypesData = null;
let activeRender = null;

const TABS = [
  { key: 'statuses', label: 'Autotask Status List' },
  { key: 'priorities', label: 'Autotask Priority List' },
  { key: 'categories', label: 'Ticket Categories' },
  { key: 'presets', label: 'Ticket Presets' },
  { key: 'issueTypes', label: 'Issue Types & Sub-Types' },
];
// Same picklist shape (ID/Active/Default/System/Sort Order) for all three --
// only Ticket Presets is a fixed, small config summary, not a picklist.
const TAB_META = {
  statuses: { plural: 'ticket statuses', column: 'Status' },
  priorities: { plural: 'ticket priorities', column: 'Priority' },
  categories: { plural: 'ticket categories', column: 'Category' },
};
const TABS_WITH_ACTIVE_FILTER = new Set(['statuses', 'priorities', 'categories', 'issueTypes']);

export function mount(container) {
  // Newer table format (by request, Dec 2026) -- blue shaded headers
  // (shared .shaded-row class) + tighter/smaller rows, same override DNS
  // Check's own .dns-check-page already uses, scoped the same way.
  container.classList.add('at-status-page');
  container.innerHTML = `
    <header class="page-header">
      <h1>Autotask Codes</h1>
    </header>
    <div id="at-status-tabs" class="rmmf-tabs"></div>
    <div id="active-filter-row" class="date-form">
      <label for="active-filter">Active?</label>
      <select id="active-filter">
        <option value="yes" selected>Yes</option>
        <option value="no">No</option>
        <option value="all">All</option>
      </select>
      <button type="button" id="refresh-button">Refresh</button>
    </div>
    <p id="status" class="status">Loading...</p>
    <p id="summary" class="summary" hidden></p>
    <div id="results" class="results"></div>
  `;

  const tabsEl = container.querySelector('#at-status-tabs');
  const activeFilterRowEl = container.querySelector('#active-filter-row');
  const refreshButton = container.querySelector('#refresh-button');
  const activeFilterEl = container.querySelector('#active-filter');
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');

  function currentEndpoint() {
    if (activeTab === 'statuses') return '/api/at-status';
    if (activeTab === 'priorities') return '/api/at-status/priorities';
    if (activeTab === 'categories') return '/api/at-status/categories';
    if (activeTab === 'issueTypes') return '/api/at-status/issue-types';
    return '/api/at-status/ticket-presets';
  }
  function currentDataKey() {
    if (activeTab === 'statuses') return 'statuses';
    if (activeTab === 'priorities') return 'priorities';
    if (activeTab === 'categories') return 'categories';
    return 'presets';
  }
  function currentLastData() {
    if (activeTab === 'statuses') return lastStatusesData;
    if (activeTab === 'priorities') return lastPrioritiesData;
    if (activeTab === 'categories') return lastCategoriesData;
    if (activeTab === 'issueTypes') return lastIssueTypesData;
    return lastPresetsData;
  }
  function setLastData(data) {
    if (activeTab === 'statuses') lastStatusesData = data;
    else if (activeTab === 'priorities') lastPrioritiesData = data;
    else if (activeTab === 'categories') lastCategoriesData = data;
    else if (activeTab === 'issueTypes') lastIssueTypesData = data;
    else lastPresetsData = data;
  }

  function renderTabs() {
    tabsEl.innerHTML = TABS.map(
      (t) => `<button type="button" class="rmmf-tab${t.key === activeTab ? ' rmmf-tab--active' : ''}" data-tab-key="${t.key}">${escapeHtml(t.label)}</button>`
    ).join('');
    tabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tabKey === activeTab) return;
        activeTab = btn.dataset.tabKey;
        renderTabs();
        activeFilterRowEl.hidden = !TABS_WITH_ACTIVE_FILTER.has(activeTab);
        const existing = currentLastData();
        if (existing) {
          render(existing);
        } else {
          load();
        }
      });
    });
  }

  refreshButton.addEventListener('click', load);
  // Filters the already-loaded data in place -- no need to re-fetch from
  // Autotask just to change which rows are shown.
  activeFilterEl.addEventListener('change', () => {
    const existing = currentLastData();
    if (existing) render(existing);
  });

  async function load() {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Loading...';
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';

    try {
      const res = await fetch(currentEndpoint());
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      setLastData(data);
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
    if (activeTab === 'presets') {
      renderPresets(data);
      return;
    }
    if (activeTab === 'issueTypes') {
      renderIssueTypes(data);
      return;
    }

    // Same shape for Status/Priority/Category tabs -- Autotask's
    // entityInformation/fields endpoint reports the same Active/Default/
    // System/Sort-Order metadata for every picklist field.
    const meta = TAB_META[activeTab];
    const thing = meta.plural;
    const allItems = [...data[currentDataKey()]].sort((a, b) => a.value - b.value);
    const activeCount = allItems.filter((s) => s.isActive).length;
    const inactiveCount = allItems.length - activeCount;

    const filter = activeFilterEl.value; // 'yes' | 'no' | 'all'
    const items = filter === 'all' ? allItems : allItems.filter((s) => s.isActive === (filter === 'yes'));

    summaryEl.hidden = false;
    summaryEl.textContent =
      filter === 'all'
        ? `${allItems.length} ${thing} (${activeCount} active, ${inactiveCount} inactive).`
        : `${items.length} of ${allItems.length} ${thing} shown (Active? = ${filter === 'yes' ? 'Yes' : 'No'}).`;

    if (items.length === 0) {
      resultsEl.innerHTML = '<p class="status">No items match this filter.</p>';
      return;
    }

    resultsEl.innerHTML = `
      <table>
        <thead>
          <tr class="shaded-row">
            <th>ID</th>
            <th>${meta.column}</th>
            <th>Active?</th>
            <th>Default?</th>
            <th>System?</th>
            <th>Sort Order</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map(
              (s) => `
            <tr${s.isActive ? '' : ' class="at-status-inactive-row"'}>
              <td>${s.value}</td>
              <td>${escapeHtml(s.label)}</td>
              <td>${s.isActive ? 'Yes' : 'No'}</td>
              <td>${s.isDefaultValue ? 'Yes' : ''}</td>
              <td>${s.isSystem ? 'Yes' : ''}</td>
              <td>${s.sortOrder ?? ''}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  // One table, columns driven by the caller -- shared by both preset
  // systems below (Create Ticket's own 7-column table vs. Append's
  // narrower 4-column one, since Append presets only ever set priority/
  // status/due date, by request Dec 2026: "needs to do the Create ticket
  // items and the Append ticket items").
  function presetTableHtml(presets, columns) {
    if (presets.length === 0) return '<p class="status">No presets configured.</p>';
    return `
      <table>
        <thead>
          <tr class="shaded-row">${columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}</tr>
        </thead>
        <tbody>
          ${presets
            .map((p) => {
              if (p.missing) {
                return `<tr class="at-status-inactive-row"><td>${escapeHtml(p.name)}</td><td colspan="${columns.length - 1}">Missing -- ${escapeHtml(p.envKey)} is not set in .env</td></tr>`;
              }
              if (p.error) {
                return `<tr class="at-status-inactive-row"><td>${escapeHtml(p.name)}</td><td colspan="${columns.length - 1}">${escapeHtml(p.error)}</td></tr>`;
              }
              return `<tr>${columns.map((c) => `<td>${escapeHtml(p[c.key] || '—')}</td>`).join('')}</tr>`;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  const CREATE_PRESET_COLUMNS = [
    { key: 'name', label: 'Preset' },
    { key: 'priority', label: 'Priority' },
    { key: 'status', label: 'Status' },
    { key: 'queue', label: 'Queue' },
    { key: 'source', label: 'Source' },
    { key: 'category', label: 'Category' },
    { key: 'dueDate', label: 'Due Date' },
  ];
  const APPEND_PRESET_COLUMNS = [
    { key: 'name', label: 'Preset' },
    { key: 'priority', label: 'Priority' },
    { key: 'status', label: 'Status' },
    { key: 'dueDate', label: 'Due Date' },
  ];
  const ISSUE_PRESET_COLUMNS = [
    { key: 'name', label: 'Preset' },
    { key: 'issueTypeLabel', label: 'Issue Type' },
    { key: 'subIssueTypeLabel', label: 'Sub-Type' },
  ];

  // Read-only summary of Helpdesk Inbound's own HELPDESK_TICKET_PRESET_*
  // AND HELPDESK_TICKET_APPEND_PRESET_* config (by request, Dec 2026) --
  // each field already comes from the server as "Label (code)", resolved
  // against the real live picklists; two separate tables since they're
  // two separate, independently-configured preset systems (Create Ticket
  // vs. Add to Existing Ticket).
  function renderPresets(data) {
    const presets = data.presets || [];
    const appendPresets = data.appendPresets || [];
    const issuePresets = data.issuePresets || [];
    summaryEl.hidden = false;
    summaryEl.textContent = `${presets.length} Create Ticket preset${presets.length === 1 ? '' : 's'}, ${appendPresets.length} Add to Existing Ticket preset${appendPresets.length === 1 ? '' : 's'}, ${issuePresets.length} Issue Type preset${issuePresets.length === 1 ? '' : 's'}.`;

    resultsEl.innerHTML = `
      <h3 class="at-status-presets-heading">Create Ticket presets <span class="hdm-ticket-optional-hint">(HELPDESK_TICKET_PRESET_NAMES)</span></h3>
      ${presetTableHtml(presets, CREATE_PRESET_COLUMNS)}
      <h3 class="at-status-presets-heading">Add to Existing Ticket presets <span class="hdm-ticket-optional-hint">(HELPDESK_TICKET_APPEND_PRESET_NAMES)</span></h3>
      ${presetTableHtml(appendPresets, APPEND_PRESET_COLUMNS)}
      <h3 class="at-status-presets-heading">Issue Type presets <span class="hdm-ticket-optional-hint">(HELPDESK_ISSUE_PRESET_NAMES)</span></h3>
      ${presetTableHtml(issuePresets, ISSUE_PRESET_COLUMNS)}
    `;
  }

  // "Issue Types & Sub-Types" tab (by request, Dec 2026). Only ONE table
  // shown -- Issue Types -- fit-width like every other table on this page
  // (by request: "Don't make the tables 100% width"); Sub-Issue Type is
  // parent-scoped (see server.js's own comment), so rather than a second,
  // always-shown table of all 280+ of them, each Issue Type row gets a
  // "View" button that pops up just ITS OWN sub-types (by request: "show
  // the Sub-Issue Types as a pop up when selecting the Issue Type"). The
  // shared Active?/No/All filter applies to both the Issue Types table
  // AND which sub-types count/appear in the popup.
  function renderIssueTypes(data) {
    const allIssueTypes = [...(data.issueTypes || [])].sort((a, b) => a.value - b.value);
    const allSubIssueTypes = data.subIssueTypes || [];
    const filter = activeFilterEl.value; // 'yes' | 'no' | 'all'
    const issueTypes = filter === 'all' ? allIssueTypes : allIssueTypes.filter((o) => o.isActive === (filter === 'yes'));
    const subIssueTypes = filter === 'all' ? allSubIssueTypes : allSubIssueTypes.filter((o) => o.isActive === (filter === 'yes'));

    summaryEl.hidden = false;
    summaryEl.textContent =
      filter === 'all'
        ? `${allIssueTypes.length} issue types, ${allSubIssueTypes.length} sub-issue types (click View on a row for its own sub-types).`
        : `${issueTypes.length} of ${allIssueTypes.length} issue types shown (Active? = ${filter === 'yes' ? 'Yes' : 'No'}; Sub-Types popup uses the same filter).`;

    if (issueTypes.length === 0) {
      resultsEl.innerHTML = '<p class="status">No items match this filter.</p>';
      return;
    }

    resultsEl.innerHTML = `
      <table class="at-status-fit-table">
        <thead>
          <tr class="shaded-row">
            <th>ID</th>
            <th>Issue Type</th>
            <th>Active?</th>
            <th>Default?</th>
            <th>System?</th>
            <th>Sort Order</th>
            <th>Sub-Types</th>
          </tr>
        </thead>
        <tbody>
          ${issueTypes
            .map((o) => {
              const subCount = subIssueTypes.filter((s) => s.parentValue === o.value).length;
              return `
            <tr${o.isActive ? '' : ' class="at-status-inactive-row"'}>
              <td>${o.value}</td>
              <td>${escapeHtml(o.label)}</td>
              <td>${o.isActive ? 'Yes' : 'No'}</td>
              <td>${o.isDefaultValue ? 'Yes' : ''}</td>
              <td>${o.isSystem ? 'Yes' : ''}</td>
              <td>${o.sortOrder ?? ''}</td>
              <td>${
                subCount > 0
                  ? `<button type="button" class="button-link button-link--small at-status-view-subtypes-btn" data-issue-type-value="${o.value}">View (${subCount})</button>`
                  : '<span class="hdm-ticket-optional-hint">None</span>'
              }</td>
            </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    `;

    resultsEl.querySelectorAll('.at-status-view-subtypes-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = Number(btn.dataset.issueTypeValue);
        const issueType = allIssueTypes.find((o) => o.value === value);
        const subTypes = subIssueTypes.filter((s) => s.parentValue === value).sort((a, b) => a.value - b.value);
        openSubIssueTypesModal(issueType, subTypes);
      });
    });
  }

  function openSubIssueTypesModal(issueType, subTypes) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel at-status-subtypes-modal-panel">
        <div class="history-modal-panel-header">
          <span>Sub-Issue Types -- ${escapeHtml(issueType ? issueType.label : '')}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <table class="at-status-fit-table">
            <thead>
              <tr class="shaded-row">
                <th>ID</th>
                <th>Sub-Type</th>
                <th>Active?</th>
                <th>Default?</th>
                <th>System?</th>
                <th>Sort Order</th>
              </tr>
            </thead>
            <tbody>
              ${subTypes
                .map(
                  (o) => `
                <tr${o.isActive ? '' : ' class="at-status-inactive-row"'}>
                  <td>${o.value}</td>
                  <td>${escapeHtml(o.label)}</td>
                  <td>${o.isActive ? 'Yes' : 'No'}</td>
                  <td>${o.isDefaultValue ? 'Yes' : ''}</td>
                  <td>${o.isSystem ? 'Yes' : ''}</td>
                  <td>${o.sortOrder ?? ''}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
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

  activeRender = render;
  renderTabs();
  activeFilterRowEl.hidden = !TABS_WITH_ACTIVE_FILTER.has(activeTab);

  const existing = currentLastData();
  if (existing) {
    render(existing);
  } else {
    load();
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
