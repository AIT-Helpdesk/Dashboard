export const id = "activity-log";
export const label = "Activity Log";

// Module-scope cache, same "survive a re-mount instantly" convention
// every other page here uses.
let lastVisits = null;
let lastUsers = null;
let showRawEvents = false;
let lastEvents = null;

export function mount(container) {
  container.innerHTML = `
    <style>
      .al-table-wrap { display: inline-block; width: auto; overflow-x: auto; max-width: 100%; }
      .al-table-wrap table { width: auto; }
      .al-table th,
      .al-table td {
        font-size: 0.78rem;
        padding: 0.3rem 0.75rem;
        vertical-align: top;
      }
      .al-filter-row { display: flex; gap: 0.6rem; flex-wrap: wrap; align-items: center; }
      .al-filter-row select,
      .al-filter-row input { min-width: 8rem; }
      .al-never-loaded { color: var(--danger, #b42318); font-weight: 600; }
      .al-loaded { color: var(--fg); }
    </style>
    <header class="page-header">
      <h1>Activity Log</h1>
    </header>
    <p class="inline-subtext">One row per page visit: when it was opened, whether its data actually loaded, and when it was left. Admin-only.</p>
    <div class="date-form al-filter-row">
      <select id="al-user-filter" class="wsp-field">
        <option value="">Any user</option>
      </select>
      <input type="text" id="al-page-filter" class="wsp-field" placeholder="Page id" />
      <input type="date" id="al-from-filter" class="wsp-field" />
      <input type="date" id="al-to-filter" class="wsp-field" />
      <button type="button" id="al-refresh-button" class="button-link button-link--small">Refresh</button>
    </div>
    <p id="al-status" class="status" hidden></p>
    <div class="al-table-wrap">
      <table class="al-table">
        <thead>
          <tr class="shaded-row">
            <th>Opened (AEST)</th>
            <th>User</th>
            <th>Page</th>
            <th>Data Loaded?</th>
            <th>Left (AEST)</th>
            <th>Duration</th>
          </tr>
        </thead>
        <tbody id="al-table-body"></tbody>
      </table>
    </div>
    <p style="margin-top:1rem;">
      <button type="button" id="al-toggle-raw-button" class="button-link button-link--small">Show Raw Events</button>
    </p>
    <div id="al-raw-section" hidden>
      <h2>Raw Events</h2>
      <div class="al-table-wrap">
        <table class="al-table">
          <thead>
            <tr class="shaded-row">
              <th>When (AEST)</th>
              <th>User</th>
              <th>Event</th>
              <th>Page</th>
            </tr>
          </thead>
          <tbody id="al-raw-table-body"></tbody>
        </table>
      </div>
    </div>
  `;

  const userFilterEl = container.querySelector('#al-user-filter');
  const pageFilterEl = container.querySelector('#al-page-filter');
  const fromFilterEl = container.querySelector('#al-from-filter');
  const toFilterEl = container.querySelector('#al-to-filter');
  const refreshButton = container.querySelector('#al-refresh-button');
  const statusEl = container.querySelector('#al-status');
  const tableBodyEl = container.querySelector('#al-table-body');
  const toggleRawButton = container.querySelector('#al-toggle-raw-button');
  const rawSectionEl = container.querySelector('#al-raw-section');
  const rawTableBodyEl = container.querySelector('#al-raw-table-body');

  async function fetchJson(url) {
    const res = await fetch(url);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  async function loadUsers() {
    try {
      const data = await fetchJson('/api/activity-log/users');
      lastUsers = data.users;
      renderUserOptions(data.users);
    } catch {
      // Best-effort -- the page still works with the filter showing "Any user" only.
    }
  }

  function renderUserOptions(users) {
    const current = userFilterEl.value;
    userFilterEl.innerHTML =
      '<option value="">Any user</option>' +
      users.map((u) => `<option value="${escapeHtml(u.email)}">${escapeHtml(u.name || u.email)}</option>`).join('');
    userFilterEl.value = current;
  }

  function buildQuery() {
    const params = new URLSearchParams();
    if (userFilterEl.value) params.set('email', userFilterEl.value);
    if (pageFilterEl.value.trim()) params.set('pageId', pageFilterEl.value.trim());
    if (fromFilterEl.value) params.set('from', `${fromFilterEl.value}T00:00:00.000Z`);
    if (toFilterEl.value) params.set('to', `${toFilterEl.value}T23:59:59.999Z`);
    return params.toString();
  }

  async function loadVisits() {
    statusEl.hidden = false;
    statusEl.className = 'status loading';
    statusEl.textContent = 'Loading...';
    try {
      const qs = buildQuery();
      const data = await fetchJson(`/api/activity-log/visits${qs ? `?${qs}` : ''}`);
      lastVisits = data.visits;
      renderVisits(data.visits);
      statusEl.hidden = true;
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    }
  }

  function renderVisits(visits) {
    tableBodyEl.innerHTML = visits.length
      ? visits.map(visitRowHtml).join('')
      : `<tr><td colspan="6" class="status">No page visits found for these filters.</td></tr>`;
  }

  function visitRowHtml(v) {
    const durationMs = v.leftAt && v.openedAt ? new Date(v.leftAt) - new Date(v.openedAt) : null;
    return `
      <tr>
        <td>${formatAest(v.openedAt)}</td>
        <td>${escapeHtml(v.name || v.email)}</td>
        <td>${escapeHtml(v.pageId || '')}</td>
        <td class="${v.dataLoadedAt ? 'al-loaded' : 'al-never-loaded'}">${v.dataLoadedAt ? `Yes (${formatAest(v.dataLoadedAt)})` : 'Never loaded'}</td>
        <td>${v.leftAt ? formatAest(v.leftAt) : '<span class="inline-subtext">still open / closed tab</span>'}</td>
        <td>${formatDuration(durationMs)}</td>
      </tr>
    `;
  }

  async function loadRawEvents() {
    try {
      const qs = buildQuery();
      const data = await fetchJson(`/api/activity-log/events${qs ? `?${qs}` : ''}`);
      lastEvents = data.events;
      renderRawEvents(data.events);
    } catch (err) {
      rawTableBodyEl.innerHTML = `<tr><td colspan="4" class="status error">Error: ${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function renderRawEvents(events) {
    rawTableBodyEl.innerHTML = events.length
      ? events
          .map(
            (e) => `
        <tr>
          <td>${formatAest(e.created_at)}</td>
          <td>${escapeHtml(e.name || e.email)}</td>
          <td>${escapeHtml(e.event_type)}</td>
          <td>${escapeHtml(e.page_id || '')}</td>
        </tr>
      `
          )
          .join('')
      : `<tr><td colspan="4" class="status">No events found for these filters.</td></tr>`;
  }

  function refreshAll() {
    loadVisits();
    if (showRawEvents) loadRawEvents();
  }

  [userFilterEl, pageFilterEl, fromFilterEl, toFilterEl].forEach((el) => {
    el.addEventListener('change', () => refreshAll());
  });
  refreshButton.addEventListener('click', () => refreshAll());

  toggleRawButton.addEventListener('click', () => {
    showRawEvents = !showRawEvents;
    rawSectionEl.hidden = !showRawEvents;
    toggleRawButton.textContent = showRawEvents ? 'Hide Raw Events' : 'Show Raw Events';
    if (showRawEvents && !lastEvents) loadRawEvents();
  });

  function formatDuration(ms) {
    if (ms === null || ms < 0) return '';
    const totalSeconds = Math.round(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }

  function formatAest(iso) {
    if (!iso) return '';
    try {
      return new Intl.DateTimeFormat('en-AU', {
        timeZone: 'Australia/Brisbane',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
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

  if (lastUsers) {
    renderUserOptions(lastUsers);
  } else {
    loadUsers();
  }

  if (lastVisits) {
    renderVisits(lastVisits);
  } else {
    loadVisits();
  }

  rawSectionEl.hidden = !showRawEvents;
  toggleRawButton.textContent = showRawEvents ? 'Hide Raw Events' : 'Show Raw Events';
  if (showRawEvents) {
    if (lastEvents) renderRawEvents(lastEvents);
    else loadRawEvents();
  }
}
