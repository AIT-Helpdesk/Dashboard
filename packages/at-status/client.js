export const id = "at-status";
export const label = "AT Status";

// Module-scope, not inside mount() -- see Clients by Classification's own
// client.js for why (the shell tears down/re-mounts the DOM on every nav,
// but this module stays alive for the session).
// Two tabs (by request, Dec 2026: "Autotask Status List"/"Autotask
// Priority List"), each with its OWN cached data -- fetched lazily, only
// once that tab's been opened, not both up front on mount.
let activeTab = 'statuses';
let lastStatusesData = null;
let lastPrioritiesData = null;
let activeRender = null;

const TABS = [
  { key: 'statuses', label: 'Autotask Status List' },
  { key: 'priorities', label: 'Autotask Priority List' },
];

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>AT Status</h1>
    </header>
    <div id="at-status-tabs" class="rmmf-tabs"></div>
    <div class="date-form">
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
  const refreshButton = container.querySelector('#refresh-button');
  const activeFilterEl = container.querySelector('#active-filter');
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');

  function currentEndpoint() {
    return activeTab === 'statuses' ? '/api/at-status' : '/api/at-status/priorities';
  }
  function currentDataKey() {
    return activeTab === 'statuses' ? 'statuses' : 'priorities';
  }
  function currentLastData() {
    return activeTab === 'statuses' ? lastStatusesData : lastPrioritiesData;
  }
  function setLastData(data) {
    if (activeTab === 'statuses') lastStatusesData = data;
    else lastPrioritiesData = data;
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

  // Same shape for both tabs -- Autotask's entityInformation/fields
  // endpoint reports the same Active/Default/System/Sort-Order metadata
  // for every picklist field, status and priority alike -- so one render
  // function, keyed on whichever tab is active, covers both.
  function render(data) {
    statusEl.hidden = true;

    const thing = activeTab === 'statuses' ? 'ticket statuses' : 'ticket priorities';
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
          <tr>
            <th>ID</th>
            <th>${activeTab === 'statuses' ? 'Status' : 'Priority'}</th>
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

  activeRender = render;
  renderTabs();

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
