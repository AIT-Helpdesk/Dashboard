export const id = 'saasalerts-smartview';
export const label = 'SaaS Alerts Smart View';

// Module-scope, not inside mount() -- the shell tears down/re-mounts the DOM
// on every nav away and back, but this module stays alive for the session
// (same convention as at-status/client.js).
let activeTab = 'client';
let lastClients = null;
let selectedClientId = null;
let lastClientStories = null;
let lastAlertTypes = null;
let selectedAlertType = null;
let lastAlertTypeEvents = null;
let alertTypeSearchQuery = '';
let alertClientSearchQuery = '';
let lastTopStories = null;
let lastPatterns = null;
let lastExceptions = null;
let lastScoringConfig = null;

const TABS = [
  { key: 'client', label: 'Client View' },
  { key: 'alert', label: 'Alert View' },
  { key: 'top', label: 'Top Stories' },
  { key: 'patterns', label: 'Patterns & Exceptions' },
];

const LENS_LABELS = { chain: 'Chain', repetition: 'Repetition', spread: 'Spread', threat_intel: 'Threat Intel', multiplier: 'Multiplier' };

// Shared sort+filter state per table (module-scope so it survives a tab
// switch/re-render, same reasoning as every other module-level variable
// above) -- same `.hdm-sortable`/▲▼-arrow/free-text-filter convention
// Helpdesk Inbound's own Learned Rules table already uses, generalized
// here into one reusable helper set instead of four bespoke copies.
function createTableState() {
  return { filterText: '', sort: { column: null, direction: 'asc' } };
}
const clientStoriesTableState = createTableState();
const topStoriesTableState = createTableState();
const alertEventsTableState = createTableState();
const patternsTableState = createTableState();
const suppressionsTableState = createTableState();

// Wildcard filter for the Alert View dropdowns' own search boxes (distinct
// from the plain-substring .svw-filter-input convention the tables elsewhere
// in this file use) -- by request, Dec 2026: "Wildcard searches." `*`
// matches any run of characters; every other regex metacharacter is escaped
// so a name containing e.g. "." or "(" still matches literally.
function wildcardMatch(haystack, query) {
  const needle = query.trim();
  if (!needle) return true;
  const pattern = needle
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(pattern, 'i').test(haystack || '');
}

function sortArrowHtml(state, column) {
  if (state.sort.column !== column) return '';
  return state.sort.direction === 'asc' ? ' ▲' : ' ▼';
}

// `getters` maps a sort/filter key -> a function reading that value off one
// item. `filterKeys` is the subset of those keys a free-text filter should
// search across (e.g. not `score`, a number nobody types a numeric filter
// against the same way they'd type a name).
function applyFilterSort(state, items, getters, filterKeys) {
  let list = items;
  const needle = state.filterText.trim().toLowerCase();
  if (needle) {
    list = list.filter((item) => filterKeys.some((key) => String(getters[key](item) ?? '').toLowerCase().includes(needle)));
  }
  if (state.sort.column && getters[state.sort.column]) {
    const getter = getters[state.sort.column];
    list = [...list].sort((a, b) => {
      const av = getter(a);
      const bv = getter(b);
      if (av < bv) return -1;
      if (av > bv) return 1;
      return 0;
    });
    if (state.sort.direction === 'desc') list.reverse();
  }
  return list;
}

// Wires up both the sortable `<th class="hdm-sortable" data-sort-key="...">`
// headers and the `.svw-filter-input` box inside `container` -- `rerender`
// is called with no args and is expected to regenerate the same container's
// innerHTML (including re-calling this function), same pattern Learned
// Rules uses to keep the caret position stable across a filter keystroke.
function attachSortAndFilterHandlers(container, state, rerender) {
  container.querySelectorAll('.hdm-sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sortKey;
      if (state.sort.column === key) state.sort.direction = state.sort.direction === 'asc' ? 'desc' : 'asc';
      else state.sort = { column: key, direction: 'asc' };
      rerender();
    });
  });
  const filterInput = container.querySelector('.svw-filter-input');
  if (filterInput) {
    filterInput.addEventListener('input', (e) => {
      state.filterText = e.target.value;
      const selectionStart = e.target.selectionStart;
      rerender();
      const newInput = container.querySelector('.svw-filter-input');
      if (newInput) {
        newInput.focus();
        newInput.setSelectionRange(selectionStart, selectionStart);
      }
    });
  }
}

export function mount(container) {
  container.classList.add('saasalerts-smartview-page');
  container.innerHTML = `
    <header class="page-header">
      <h1>SaaS Alerts Smart View</h1>
    </header>
    <div id="svw-tabs" class="rmmf-tabs"></div>
    <div id="svw-tab-client"></div>
    <div id="svw-tab-alert" hidden></div>
    <div id="svw-tab-top" hidden></div>
    <div id="svw-tab-patterns" hidden></div>
  `;

  const tabsEl = container.querySelector('#svw-tabs');
  const panels = {
    client: container.querySelector('#svw-tab-client'),
    alert: container.querySelector('#svw-tab-alert'),
    top: container.querySelector('#svw-tab-top'),
    patterns: container.querySelector('#svw-tab-patterns'),
  };

  function renderTabs() {
    tabsEl.innerHTML = TABS.map(
      (t) => `<button type="button" class="rmmf-tab${t.key === activeTab ? ' rmmf-tab--active' : ''}" data-tab-key="${t.key}">${escapeHtml(t.label)}</button>`
    ).join('');
    tabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tabKey === activeTab) return;
        activeTab = btn.dataset.tabKey;
        showActivePanel();
      });
    });
  }

  function showActivePanel() {
    renderTabs();
    for (const key of Object.keys(panels)) panels[key].hidden = key !== activeTab;
    if (activeTab === 'client') mountClientTab(panels.client);
    else if (activeTab === 'alert') mountAlertTab(panels.alert);
    else if (activeTab === 'top') mountTopStoriesTab(panels.top);
    else mountPatternsTab(panels.patterns);
  }

  // ---- Client View ----

  function mountClientTab(panel) {
    if (panel.dataset.mounted) {
      if (lastClients) renderClientPicker(panel);
      return;
    }
    panel.dataset.mounted = '1';
    panel.innerHTML = `
      <div class="date-form">
        <label for="svw-client-select">Client</label>
        <select id="svw-client-select"></select>
        <button type="button" id="svw-client-refresh" class="button-link button-link--small">Refresh</button>
      </div>
      <p id="svw-client-status" class="status">Loading clients...</p>
      <div id="svw-client-stories"></div>
    `;
    panel.querySelector('#svw-client-refresh').addEventListener('click', () => loadClients(panel, true));
    loadClients(panel);
  }

  async function loadClients(panel, force) {
    const statusEl = panel.querySelector('#svw-client-status');
    if (!lastClients || force) {
      statusEl.hidden = false;
      statusEl.className = 'status';
      statusEl.textContent = 'Loading clients...';
      try {
        const res = await fetch('/api/saasalerts-smartview/clients');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        lastClients = data.clients;
      } catch (err) {
        statusEl.className = 'status error';
        statusEl.textContent = `Error: ${err.message}`;
        return;
      }
    }
    statusEl.hidden = true;
    renderClientPicker(panel);
  }

  function renderClientPicker(panel) {
    const select = panel.querySelector('#svw-client-select');
    if (!lastClients.length) {
      select.innerHTML = '<option value="">No clients cached yet</option>';
      panel.querySelector('#svw-client-stories').innerHTML = '<p class="status">No events cached yet -- the sync job backfills on its own schedule.</p>';
      return;
    }
    // lastClients itself stays ranked by score (highest-score client is the
    // sensible default pick below); the dropdown's own option order is
    // alphabetical -- by request, Dec 2026 ("random order ... nearly
    // impossible to use") -- a picker sorted by a score that shifts between
    // loads is unusable for finding a specific client by name.
    if (!selectedClientId || !lastClients.find((c) => c.id === selectedClientId)) selectedClientId = lastClients[0].id;
    select.innerHTML = [...lastClients]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => `<option value="${escapeHtml(c.id)}"${c.id === selectedClientId ? ' selected' : ''}>${escapeHtml(c.name)} (score ${c.topScore}, ${c.storyCount} stor${c.storyCount === 1 ? 'y' : 'ies'})</option>`)
      .join('');
    select.onchange = () => {
      selectedClientId = select.value;
      loadClientStories(panel);
    };
    loadClientStories(panel);
  }

  async function loadClientStories(panel) {
    const storiesEl = panel.querySelector('#svw-client-stories');
    if (!selectedClientId) {
      storiesEl.innerHTML = '';
      return;
    }
    storiesEl.innerHTML = '<p class="status">Loading stories...</p>';
    try {
      const res = await fetch(`/api/saasalerts-smartview/clients/${encodeURIComponent(selectedClientId)}/stories`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastClientStories = data.stories;
      renderStoriesTable(storiesEl, data.stories, { showClient: false, state: clientStoriesTableState });
    } catch (err) {
      storiesEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  // ---- Alert View ----

  function mountAlertTab(panel) {
    if (panel.dataset.mounted) return;
    panel.dataset.mounted = '1';
    // Alert Type above Client, each with its own wildcard search box right
    // above its dropdown -- by request, Dec 2026 ("random order... nearly
    // impossible to use" / "put the Client dropdown below the Alert Type
    // dropdown" / "add ... a search box (for each)").
    panel.innerHTML = `
      <div class="date-form date-form--stacked svw-alert-filters">
        <div class="svw-filter-group">
          <label for="svw-alert-type-search">Alert Type</label>
          <input type="search" id="svw-alert-type-search" class="svw-filter-input" placeholder="Filter alert types... (* = wildcard)" />
          <select id="svw-alert-type-select"></select>
        </div>
        <div class="svw-filter-group">
          <label for="svw-alert-client-search">Client (optional)</label>
          <input type="search" id="svw-alert-client-search" class="svw-filter-input" placeholder="Filter clients... (* = wildcard)" />
          <select id="svw-alert-client-filter"><option value="">All clients</option></select>
        </div>
        <div class="date-form-row">
          <label><input type="checkbox" id="svw-alert-show-suppressed" /> Show suppressed</label>
          <button type="button" id="svw-alert-refresh" class="button-link button-link--small">Refresh</button>
        </div>
      </div>
      <p id="svw-alert-status" class="status">Loading alert types...</p>
      <div id="svw-alert-events"></div>
    `;
    panel.querySelector('#svw-alert-refresh').addEventListener('click', () => loadAlertTypeEvents(panel));
    panel.querySelector('#svw-alert-show-suppressed').addEventListener('change', () => loadAlertTypeEvents(panel));
    panel.querySelector('#svw-alert-client-filter').addEventListener('change', () => loadAlertTypeEvents(panel));
    panel.querySelector('#svw-alert-type-search').addEventListener('input', (e) => {
      alertTypeSearchQuery = e.target.value;
      renderAlertTypeSelectOptions(panel);
    });
    panel.querySelector('#svw-alert-client-search').addEventListener('input', (e) => {
      alertClientSearchQuery = e.target.value;
      renderAlertClientFilterOptions(panel);
    });
    loadAlertTypes(panel);
    populateAlertClientFilter(panel);
  }

  // Shares the same cached /clients list Client View uses (fetches it if
  // neither tab has loaded it yet) -- the filter needs the real opaque
  // customerId as its option value, never a name a user might type, since
  // the server matches it exactly against events.customer_id.
  async function populateAlertClientFilter(panel) {
    if (!lastClients) {
      try {
        const res = await fetch('/api/saasalerts-smartview/clients');
        const data = await res.json();
        if (res.ok) lastClients = data.clients;
      } catch {
        return; // filter just stays "All clients" if this fails
      }
    }
    renderAlertClientFilterOptions(panel);
  }

  function renderAlertClientFilterOptions(panel) {
    const select = panel.querySelector('#svw-alert-client-filter');
    if (!select || !lastClients) return;
    const current = select.value;
    select.innerHTML =
      '<option value="">All clients</option>' +
      [...lastClients]
        .filter((c) => wildcardMatch(c.name, alertClientSearchQuery))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
        .join('');
    select.value = current; // falls back to "All clients" on its own if the search filtered the previous value out
  }

  async function loadAlertTypes(panel) {
    const statusEl = panel.querySelector('#svw-alert-status');
    try {
      const res = await fetch('/api/saasalerts-smartview/alert-types');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastAlertTypes = data.alertTypes;
      if (!lastAlertTypes.length) {
        panel.querySelector('#svw-alert-type-select').innerHTML = '<option value="">No alert types cached yet</option>';
        statusEl.hidden = false;
        statusEl.textContent = 'No events cached yet -- the sync job backfills on its own schedule.';
        return;
      }
      // lastAlertTypes stays ranked by count (so the busiest type is still
      // the sensible default pick below); the dropdown itself lists
      // alphabetically by its displayed label.
      if (!selectedAlertType) selectedAlertType = lastAlertTypes[0].jointType;
      renderAlertTypeSelectOptions(panel);
      statusEl.hidden = true;
      loadAlertTypeEvents(panel);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    }
  }

  function renderAlertTypeSelectOptions(panel) {
    const select = panel.querySelector('#svw-alert-type-select');
    if (!select || !lastAlertTypes) return;
    select.innerHTML = [...lastAlertTypes]
      .filter((t) => wildcardMatch(t.jointDesc || t.jointType, alertTypeSearchQuery))
      .sort((a, b) => (a.jointDesc || a.jointType).localeCompare(b.jointDesc || b.jointType))
      .map((t) => `<option value="${escapeHtml(t.jointType)}"${t.jointType === selectedAlertType ? ' selected' : ''}>${escapeHtml(t.jointDesc || t.jointType)} (${t.count})</option>`)
      .join('');
    select.onchange = () => {
      selectedAlertType = select.value;
      loadAlertTypeEvents(panel);
    };
  }

  async function loadAlertTypeEvents(panel) {
    if (!selectedAlertType) return;
    const eventsEl = panel.querySelector('#svw-alert-events');
    const clientFilter = panel.querySelector('#svw-alert-client-filter').value;
    const showSuppressed = panel.querySelector('#svw-alert-show-suppressed').checked;
    eventsEl.innerHTML = '<p class="status">Loading events...</p>';
    try {
      const params = new URLSearchParams();
      if (clientFilter) params.set('customerId', clientFilter);
      if (showSuppressed) params.set('showSuppressed', 'true');
      const res = await fetch(`/api/saasalerts-smartview/alert-types/${encodeURIComponent(selectedAlertType)}/events?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastAlertTypeEvents = data.events;
      renderAlertTypeEvents(eventsEl, data.events, data.totalCount);
    } catch (err) {
      eventsEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  const EVENT_GETTERS = {
    time: (e) => e.time,
    client: (e) => e.customerName || '',
    user: (e) => e.userName || '',
    severity: (e) => e.severity || '',
    detail: (e) => e.detail || '',
    location: (e) => e.location || '',
  };
  const EVENT_FILTER_KEYS = ['client', 'user', 'severity', 'detail', 'location'];

  function renderAlertTypeEvents(container, allEvents, totalCount) {
    if (!allEvents.length) {
      container.innerHTML = '<p class="status">No events for this alert type in the last 30 days.</p>';
      return;
    }
    const state = alertEventsTableState;
    const events = applyFilterSort(state, allEvents, EVENT_GETTERS, EVENT_FILTER_KEYS);
    const cappedNote = totalCount != null && totalCount > allEvents.length ? ` (most recent ${allEvents.length} of ${totalCount} total)` : '';
    container.innerHTML = `
      <p class="summary">${allEvents.length} event${allEvents.length === 1 ? '' : 's'}${cappedNote}${events.length !== allEvents.length ? ` (${events.length} shown)` : ''}.</p>
      <div class="svw-filter-row"><input type="text" class="svw-filter-input" placeholder="Filter events (client, user, severity, detail, location)..." value="${escapeHtml(state.filterText)}" /></div>
      <table>
        <thead>
          <tr class="shaded-row">
            <th class="hdm-sortable" data-sort-key="time">Time${sortArrowHtml(state, 'time')}</th>
            <th class="hdm-sortable" data-sort-key="client">Client${sortArrowHtml(state, 'client')}</th>
            <th class="hdm-sortable" data-sort-key="user">User${sortArrowHtml(state, 'user')}</th>
            <th class="hdm-sortable" data-sort-key="severity">Severity${sortArrowHtml(state, 'severity')}</th>
            <th class="hdm-sortable" data-sort-key="detail">Detail${sortArrowHtml(state, 'detail')}</th>
            <th class="hdm-sortable" data-sort-key="location">IP / Location${sortArrowHtml(state, 'location')}</th>
            <th>Ticket</th>
          </tr>
        </thead>
        <tbody>
          ${
            events.length === 0
              ? `<tr><td colspan="7" class="status">No events match "${escapeHtml(state.filterText)}".</td></tr>`
              : events
                  .map(
                    (e) => `
            <tr>
              <td class="ticket-number">${formatDateTime(e.time)}</td>
              <td>${escapeHtml(e.customerName || '')}</td>
              <td>${escapeHtml(e.userName || '')}</td>
              <td class="${e.severity === 'critical' ? 'cell-flag-red' : e.severity === 'medium' ? 'cell-flag-orange' : 'cell-flag-blue'}">${escapeHtml(capitalize(e.severity))}</td>
              <td>${escapeHtml(e.detail || '')}</td>
              <td>${locationCellHtml(e)}</td>
              <td class="ticket-number">${e.ticketUrl ? `<a href="${escapeHtml(e.ticketUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(e.ticketNumber)}</a>` : ''}</td>
            </tr>`
                  )
                  .join('')
          }
        </tbody>
      </table>
    `;
    attachSortAndFilterHandlers(container, state, () => renderAlertTypeEvents(container, allEvents));
  }

  // IP + location + threat flags, shared by the Alert View events table and
  // the story-detail timeline below -- a location outside Australia is
  // flagged red/bold (by request), since for this dashboard's client base a
  // foreign login is the single highest-signal thing in this column.
  function locationCellHtml(e) {
    const locationHtml = e.location ? `<span class="cell-subtext${e.isForeignLocation ? ' cell-flag-red' : ''}">${escapeHtml(e.location)}</span>` : '';
    const threatHtml = e.threatFlags.length ? `<span class="cell-subtext cell-flag-red">${e.threatFlags.map((f) => f.replace('is_', '').replace(/_/g, ' ')).join(', ')}</span>` : '';
    return `${escapeHtml(e.ip || '')}${locationHtml}${threatHtml}`;
  }

  // ---- Top Stories ----

  function mountTopStoriesTab(panel) {
    if (panel.dataset.mounted) return;
    panel.dataset.mounted = '1';
    panel.innerHTML = `
      <div class="date-form"><button type="button" id="svw-top-refresh" class="button-link button-link--small">Refresh</button></div>
      <p id="svw-top-status" class="status">Loading top stories...</p>
      <div id="svw-top-stories"></div>
    `;
    panel.querySelector('#svw-top-refresh').addEventListener('click', () => loadTopStories(panel));
    loadTopStories(panel);
  }

  async function loadTopStories(panel) {
    const statusEl = panel.querySelector('#svw-top-status');
    const storiesEl = panel.querySelector('#svw-top-stories');
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Loading top stories...';
    try {
      const res = await fetch('/api/saasalerts-smartview/top-stories');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastTopStories = data.stories;
      statusEl.hidden = true;
      renderStoriesTable(storiesEl, data.stories, { showClient: true, state: topStoriesTableState });
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    }
  }

  // ---- Shared stories table + inline expand (used by Client View and Top Stories) ----

  const STORY_GETTERS = {
    client: (s) => s.customerName || '',
    user: (s) => s.userName || '',
    score: (s) => s.score,
    lenses: (s) => s.reasons.map((r) => LENS_LABELS[r.lens] || r.lens).join(', '),
  };
  const STORY_FILTER_KEYS_WITH_CLIENT = ['client', 'user', 'lenses'];
  const STORY_FILTER_KEYS = ['user', 'lenses'];

  function renderStoriesTable(container, allStories, { showClient, state }) {
    if (!allStories.length) {
      container.innerHTML = '<p class="status">No scored stories in the current window.</p>';
      return;
    }
    const colCount = showClient ? 5 : 4;
    const stories = applyFilterSort(state, allStories, STORY_GETTERS, showClient ? STORY_FILTER_KEYS_WITH_CLIENT : STORY_FILTER_KEYS);
    container.innerHTML = `
      <div class="svw-filter-row"><input type="text" class="svw-filter-input" placeholder="Filter stories (client, user, lenses)..." value="${escapeHtml(state.filterText)}" /></div>
      <table>
        <thead>
          <tr class="shaded-row">
            <th></th>
            ${showClient ? `<th class="hdm-sortable" data-sort-key="client">Client${sortArrowHtml(state, 'client')}</th>` : ''}
            <th class="hdm-sortable" data-sort-key="user">User${sortArrowHtml(state, 'user')}</th>
            <th class="hdm-sortable" data-sort-key="score">Score${sortArrowHtml(state, 'score')}</th>
            <th class="hdm-sortable" data-sort-key="lenses">Lenses${sortArrowHtml(state, 'lenses')}</th>
          </tr>
        </thead>
        <tbody>
          ${
            stories.length === 0
              ? `<tr><td colspan="${colCount}" class="status">No stories match "${escapeHtml(state.filterText)}".</td></tr>`
              : stories
                  .map(
                    (s) => `
            <tr class="svw-story-row" data-story-id="${escapeHtml(s.storyId)}">
              <td class="toggle-arrow">▸</td>
              ${showClient ? `<td>${escapeHtml(s.customerName)}</td>` : ''}
              <td>${escapeHtml(s.userName)}</td>
              <td class="${s.score >= 100 ? 'cell-flag-red' : s.score >= 50 ? 'cell-flag-orange' : 'cell-flag-blue'}" style="font-weight:600;">${s.score}</td>
              <td>${s.reasons.map((r) => LENS_LABELS[r.lens] || r.lens).join(', ')}</td>
            </tr>
            <tr class="svw-story-detail-row" data-story-id="${escapeHtml(s.storyId)}" hidden>
              <td colspan="${colCount}"><div class="svw-story-detail"></div></td>
            </tr>`
                  )
                  .join('')
          }
        </tbody>
      </table>
    `;
    container.querySelectorAll('.svw-story-row').forEach((row) => {
      row.addEventListener('click', () => toggleStoryRow(container, row));
    });
    attachSortAndFilterHandlers(container, state, () => renderStoriesTable(container, allStories, { showClient, state }));
  }

  async function toggleStoryRow(container, row) {
    const storyId = row.dataset.storyId;
    const detailRow = container.querySelector(`.svw-story-detail-row[data-story-id="${cssEscape(storyId)}"]`);
    const arrow = row.querySelector('.toggle-arrow');
    const alreadyOpen = !detailRow.hidden;
    if (alreadyOpen) {
      detailRow.hidden = true;
      arrow.textContent = '▸';
      return;
    }
    detailRow.hidden = false;
    arrow.textContent = '▾';
    const detailEl = detailRow.querySelector('.svw-story-detail');
    if (detailEl.dataset.loaded) return;
    detailEl.innerHTML = '<p class="status">Loading...</p>';
    try {
      const res = await fetch(`/api/saasalerts-smartview/stories/${storyId}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      detailEl.dataset.loaded = '1';
      renderStoryDetail(detailEl, data);
    } catch (err) {
      detailEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function renderStoryDetail(container, data) {
    const { story, pattern, autotaskUrl, timeline } = data;
    container.innerHTML = `
      ${
        pattern
          ? `<div class="svw-story-pattern"><strong>${escapeHtml(pattern.name)}</strong>${pattern.explanation ? `<p>${escapeHtml(pattern.explanation)}</p>` : ''}${pattern.suggestedChecks ? `<p class="cell-subtext">Suggested checks:<br>${escapeHtml(pattern.suggestedChecks).replace(/\n/g, '<br>')}</p>` : ''}</div>`
          : ''
      }
      <ul class="svw-story-reasons">
        ${story.reasons.map((r) => `<li>${escapeHtml(r.text)}${r.points != null ? ` <span class="cell-subtext">(+${r.points} pts)</span>` : ''}</li>`).join('')}
      </ul>
      ${autotaskUrl ? `<p><a href="${escapeHtml(autotaskUrl)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(story.customerName)} in Autotask</a></p>` : ''}
      <table>
        <thead>
          <tr class="shaded-row"><th>Time</th><th>Severity</th><th>Event</th><th>Detail</th><th>IP / Location</th><th>Ticket</th></tr>
        </thead>
        <tbody>
          ${timeline
            .map(
              (e) => `
            <tr>
              <td class="ticket-number">${formatDateTime(e.time)}</td>
              <td class="${e.severity === 'critical' ? 'cell-flag-red' : e.severity === 'medium' ? 'cell-flag-orange' : 'cell-flag-blue'}">${escapeHtml(capitalize(e.severity))}</td>
              <td>${escapeHtml(e.jointDesc || e.jointType)}</td>
              <td>${escapeHtml(e.detail || '')}</td>
              <td>${locationCellHtml(e)}</td>
              <td class="ticket-number">${e.ticketUrl ? `<a href="${escapeHtml(e.ticketUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(e.ticketNumber)}</a>` : ''}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  // ---- Patterns & Exceptions ----

  function mountPatternsTab(panel) {
    if (panel.dataset.mounted) {
      return;
    }
    panel.dataset.mounted = '1';
    panel.innerHTML = `
      <div id="svw-pattern-library" class="resource-group"></div>
      <div id="svw-suppressions" class="resource-group"></div>
      <div id="svw-scoring-weights" class="resource-group"></div>
    `;
    loadPatterns(panel);
    loadSuppressions(panel);
    loadScoringConfig(panel);
  }

  async function loadPatterns(panel) {
    const group = panel.querySelector('#svw-pattern-library');
    group.innerHTML = '<div class="resource-group-header"><span>Pattern Library</span></div><p class="status" style="padding:0.75rem 1rem;">Loading...</p>';
    try {
      const res = await fetch('/api/saasalerts-smartview/patterns');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastPatterns = data.patterns;
      renderPatternLibrary(panel);
    } catch (err) {
      group.innerHTML = `<div class="resource-group-header"><span>Pattern Library</span></div><p class="status error" style="padding:0.75rem 1rem;">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  const PATTERN_GETTERS = {
    name: (p) => p.name || '',
    mode: (p) => p.matchMode || '',
    priority: (p) => p.priority,
    active: (p) => (p.active ? 1 : 0),
  };
  const PATTERN_FILTER_KEYS = ['name', 'mode'];

  function renderPatternLibrary(panel) {
    const group = panel.querySelector('#svw-pattern-library');
    const state = patternsTableState;
    const patterns = applyFilterSort(state, lastPatterns, PATTERN_GETTERS, PATTERN_FILTER_KEYS);
    group.innerHTML = `
      <div class="resource-group-header"><span>Pattern Library</span><span class="count">${lastPatterns.length} pattern${lastPatterns.length === 1 ? '' : 's'}</span></div>
      <div style="padding:0.75rem 1rem;">
        <button type="button" id="svw-add-pattern" class="button-link button-link--small">+ Add Pattern</button>
      </div>
      <div class="svw-filter-row" style="padding:0 1rem;"><input type="text" class="svw-filter-input" placeholder="Filter patterns (name, mode)..." value="${escapeHtml(state.filterText)}" /></div>
      <table>
        <thead>
          <tr class="shaded-row">
            <th class="hdm-sortable" data-sort-key="name">Name${sortArrowHtml(state, 'name')}</th>
            <th class="hdm-sortable" data-sort-key="mode">Mode${sortArrowHtml(state, 'mode')}</th>
            <th class="hdm-sortable" data-sort-key="priority">Priority${sortArrowHtml(state, 'priority')}</th>
            <th class="hdm-sortable" data-sort-key="active">Active?${sortArrowHtml(state, 'active')}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${
            patterns.length === 0
              ? `<tr><td colspan="5" class="status">No patterns match "${escapeHtml(state.filterText)}".</td></tr>`
              : patterns
                  .map(
                    (p) => `
            <tr>
              <td>${escapeHtml(p.name)}${p.description ? `<span class="cell-subtext">${escapeHtml(p.description)}</span>` : ''}</td>
              <td>${escapeHtml(p.matchMode)}</td>
              <td class="ticket-number">${p.priority}</td>
              <td>${p.active ? 'Yes' : 'No'}</td>
              <td>
                <button type="button" class="button-link button-link--small" data-edit="${p.id}">Edit</button>
                <button type="button" class="button-link button-link--small" data-duplicate="${p.id}">Duplicate</button>
                <button type="button" class="button-link button-link--small" data-delete="${p.id}">Delete</button>
              </td>
            </tr>`
                  )
                  .join('')
          }
        </tbody>
      </table>
      <div id="svw-pattern-form-wrap" style="padding:0.75rem 1rem;"></div>
    `;
    group.querySelector('#svw-add-pattern').addEventListener('click', () => renderPatternForm(panel, null));
    group.querySelectorAll('[data-edit]').forEach((btn) => btn.addEventListener('click', () => renderPatternForm(panel, lastPatterns.find((p) => p.id === Number(btn.dataset.edit)))));
    group.querySelectorAll('[data-duplicate]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        await fetch(`/api/saasalerts-smartview/patterns/${btn.dataset.duplicate}/duplicate`, { method: 'POST' });
        loadPatterns(panel);
      })
    );
    group.querySelectorAll('[data-delete]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this pattern?')) return;
        await fetch(`/api/saasalerts-smartview/patterns/${btn.dataset.delete}`, { method: 'DELETE' });
        loadPatterns(panel);
      })
    );
    attachSortAndFilterHandlers(group, state, () => renderPatternLibrary(panel));
  }

  const MATCH_MODES = [
    { value: 'chain_subset', label: 'Chain (ordered groups of alert types)' },
    { value: 'same_type_threshold', label: 'Repetition (one type, N+ times)' },
    { value: 'same_type_spread', label: 'Spread (one type, N+ users)' },
    { value: 'threat_intel', label: 'Threat intel (flagged IP)' },
    { value: 'fallback', label: 'Fallback (always matches)' },
  ];

  function renderPatternForm(panel, pattern) {
    const wrap = panel.querySelector('#svw-pattern-form-wrap');
    const p = pattern || { matchMode: 'same_type_threshold', priority: 100, active: true };
    wrap.innerHTML = `
      <div class="vcr-add-key-body">
        <div class="vcr-form-row"><label for="svw-pf-name">Name</label><input type="text" id="svw-pf-name" value="${escapeHtml(p.name || '')}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-description">Description</label><input type="text" id="svw-pf-description" value="${escapeHtml(p.description || '')}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-mode">Match mode</label><select id="svw-pf-mode">${MATCH_MODES.map((m) => `<option value="${m.value}"${m.value === p.matchMode ? ' selected' : ''}>${m.label}</option>`).join('')}</select></div>
        <div class="vcr-form-row"><label for="svw-pf-joint-types">Alert types (comma-separated, blank = any)</label><input type="text" id="svw-pf-joint-types" value="${escapeHtml((p.jointTypes || []).join(', '))}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-min-occ">Min occurrences</label><input type="text" id="svw-pf-min-occ" value="${p.minOccurrences ?? ''}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-min-users">Min distinct users</label><input type="text" id="svw-pf-min-users" value="${p.minDistinctUsers ?? ''}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-explanation">Explanation template</label><input type="text" id="svw-pf-explanation" value="${escapeHtml(p.explanationTemplate || '')}" placeholder="{user}, {client}, {jointType}, {count}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-checks">Suggested checks</label><input type="text" id="svw-pf-checks" value="${escapeHtml(p.suggestedChecks || '')}" /></div>
        <div class="vcr-form-row"><label for="svw-pf-priority">Priority (lower = checked first)</label><input type="text" id="svw-pf-priority" value="${p.priority}" /></div>
        <div class="vcr-form-row"><label><input type="checkbox" id="svw-pf-active" ${p.active ? 'checked' : ''}/> Active</label></div>
        <div class="vcr-form-row">
          <button type="button" id="svw-pf-save" class="button-link button-link--small">Save</button>
          <button type="button" id="svw-pf-cancel" class="button-link button-link--small">Cancel</button>
        </div>
        <p id="svw-pf-status" class="status" hidden></p>
      </div>
    `;
    wrap.querySelector('#svw-pf-cancel').addEventListener('click', () => (wrap.innerHTML = ''));
    wrap.querySelector('#svw-pf-save').addEventListener('click', async () => {
      const statusEl = wrap.querySelector('#svw-pf-status');
      const fields = {
        name: wrap.querySelector('#svw-pf-name').value.trim(),
        description: wrap.querySelector('#svw-pf-description').value.trim() || null,
        matchMode: wrap.querySelector('#svw-pf-mode').value,
        jointTypes: wrap.querySelector('#svw-pf-joint-types').value.split(',').map((s) => s.trim()).filter(Boolean),
        minOccurrences: wrap.querySelector('#svw-pf-min-occ').value.trim() ? Number(wrap.querySelector('#svw-pf-min-occ').value.trim()) : null,
        minDistinctUsers: wrap.querySelector('#svw-pf-min-users').value.trim() ? Number(wrap.querySelector('#svw-pf-min-users').value.trim()) : null,
        explanationTemplate: wrap.querySelector('#svw-pf-explanation').value.trim() || null,
        suggestedChecks: wrap.querySelector('#svw-pf-checks').value.trim() || null,
        priority: Number(wrap.querySelector('#svw-pf-priority').value.trim() || 100),
        active: wrap.querySelector('#svw-pf-active').checked,
      };
      if (!fields.name) {
        statusEl.hidden = false;
        statusEl.className = 'status error';
        statusEl.textContent = 'Name is required.';
        return;
      }
      try {
        const url = pattern ? `/api/saasalerts-smartview/patterns/${pattern.id}` : '/api/saasalerts-smartview/patterns';
        const res = await fetch(url, { method: pattern ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        wrap.innerHTML = '';
        loadPatterns(panel);
      } catch (err) {
        statusEl.hidden = false;
        statusEl.className = 'status error';
        statusEl.textContent = `Error: ${err.message}`;
      }
    });
  }

  async function loadSuppressions(panel) {
    const group = panel.querySelector('#svw-suppressions');
    group.innerHTML = '<div class="resource-group-header"><span>Suppressed Alerts</span></div><p class="status" style="padding:0.75rem 1rem;">Loading...</p>';
    try {
      const res = await fetch('/api/saasalerts-smartview/exceptions');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastExceptions = data.exceptions;
      renderSuppressions(panel);
    } catch (err) {
      group.innerHTML = `<div class="resource-group-header"><span>Suppressed Alerts</span></div><p class="status error" style="padding:0.75rem 1rem;">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  const SUPPRESSION_GETTERS = {
    client: (ex) => ex.customer_name || '',
    type: (ex) => ex.joint_type || '',
    note: (ex) => ex.note || '',
    addedBy: (ex) => ex.created_by_name || ex.created_by_email || '',
  };
  const SUPPRESSION_FILTER_KEYS = ['client', 'type', 'note', 'addedBy'];

  function renderSuppressions(panel) {
    const group = panel.querySelector('#svw-suppressions');
    const state = suppressionsTableState;
    const exceptions = applyFilterSort(state, lastExceptions, SUPPRESSION_GETTERS, SUPPRESSION_FILTER_KEYS);
    group.innerHTML = `
      <div class="resource-group-header"><span>Suppressed Alerts</span><span class="count">${lastExceptions.length} exception${lastExceptions.length === 1 ? '' : 's'}</span></div>
      <div class="svw-filter-row" style="padding:0 1rem;"><input type="text" class="svw-filter-input" placeholder="Filter exceptions (client, type, note, added by)..." value="${escapeHtml(state.filterText)}" /></div>
      <table>
        <thead>
          <tr class="shaded-row">
            <th class="hdm-sortable" data-sort-key="client">Client${sortArrowHtml(state, 'client')}</th>
            <th class="hdm-sortable" data-sort-key="type">Alert Type${sortArrowHtml(state, 'type')}</th>
            <th class="hdm-sortable" data-sort-key="note">Note${sortArrowHtml(state, 'note')}</th>
            <th class="hdm-sortable" data-sort-key="addedBy">Added by${sortArrowHtml(state, 'addedBy')}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${
            exceptions.length === 0
              ? `<tr><td colspan="5" class="status">No exceptions match "${escapeHtml(state.filterText)}".</td></tr>`
              : exceptions
                  .map(
                    (ex) => `
            <tr>
              <td>${escapeHtml(ex.customer_name)}</td>
              <td>${escapeHtml(ex.joint_type)}</td>
              <td>${escapeHtml(ex.note || '')}</td>
              <td>${escapeHtml(ex.created_by_name || ex.created_by_email)}</td>
              <td><button type="button" class="button-link button-link--small" data-remove-exception="${ex.id}">Remove</button></td>
            </tr>`
                  )
                  .join('')
          }
        </tbody>
      </table>
      <div class="vcr-add-key-body">
        <div class="vcr-form-row">
          <label for="svw-ex-client-id">Client ID</label>
          <input type="text" id="svw-ex-client-id" placeholder="customer id" />
        </div>
        <div class="vcr-form-row">
          <label for="svw-ex-client-name">Client Name</label>
          <input type="text" id="svw-ex-client-name" placeholder="display name" />
        </div>
        <div class="vcr-form-row">
          <label for="svw-ex-type">Alert Type</label>
          <input type="text" id="svw-ex-type" placeholder="e.g. file.opened.local" />
        </div>
        <div class="vcr-form-row">
          <label for="svw-ex-note">Note (optional)</label>
          <input type="text" id="svw-ex-note" />
        </div>
        <div class="vcr-form-row">
          <button type="button" id="svw-ex-add" class="button-link button-link--small">Add</button>
        </div>
        <p id="svw-ex-status" class="status" hidden></p>
      </div>
    `;
    group.querySelectorAll('[data-remove-exception]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        await fetch(`/api/saasalerts-smartview/exceptions/${btn.dataset.removeException}`, { method: 'DELETE' });
        loadSuppressions(panel);
      })
    );
    group.querySelector('#svw-ex-add').addEventListener('click', async () => {
      const statusEl = group.querySelector('#svw-ex-status');
      const customerId = group.querySelector('#svw-ex-client-id').value.trim();
      const customerName = group.querySelector('#svw-ex-client-name').value.trim();
      const jointType = group.querySelector('#svw-ex-type').value.trim();
      const note = group.querySelector('#svw-ex-note').value.trim() || null;
      if (!customerId || !customerName || !jointType) {
        statusEl.hidden = false;
        statusEl.className = 'status error';
        statusEl.textContent = 'Client ID, Client Name and Alert Type are all required.';
        return;
      }
      try {
        const res = await fetch('/api/saasalerts-smartview/exceptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ customerId, customerName, jointType, note }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        loadSuppressions(panel);
      } catch (err) {
        statusEl.hidden = false;
        statusEl.className = 'status error';
        statusEl.textContent = `Error: ${err.message}`;
      }
    });
    attachSortAndFilterHandlers(group, state, () => renderSuppressions(panel));
  }

  const SCORING_CONFIG_LABELS = {
    chain_window_minutes: 'Chain window (minutes)',
    chain_points_per_distinct_type: 'Chain points per distinct type',
    chain_max_types_counted: 'Chain max types counted',
    repetition_window_minutes: 'Repetition window (minutes)',
    repetition_points_per_doubling: 'Repetition points per doubling',
    repetition_occurrence_cap: 'Repetition occurrence cap',
    spread_window_minutes: 'Spread window (minutes)',
    spread_points_per_user: 'Spread points per user',
    spread_user_cap: 'Spread user cap',
    spread_min_users_to_count: 'Spread min users to count',
    threat_major_points: 'Threat points (major)',
    threat_major_event_cap: 'Threat event cap (major)',
    threat_minor_points: 'Threat points (minor)',
    threat_minor_event_cap: 'Threat event cap (minor)',
    threat_score_boost_threshold: 'Threat score boost threshold',
    trust_score_penalty_threshold: 'Trust score penalty threshold',
    multi_lens_multiplier_2: 'Multiplier (2 lenses)',
    multi_lens_multiplier_3: 'Multiplier (3 lenses)',
    top_stories_min_score: 'Top Stories min score',
    top_stories_limit: 'Top Stories limit',
    sync_poll_interval_minutes: 'Sync poll interval (minutes)',
    sync_overlap_buffer_minutes: 'Sync overlap buffer (minutes)',
    backfill_days: 'Backfill depth (days)',
    events_retention_days_low: 'Retention, low severity (days)',
    events_retention_days_medium_critical: 'Retention, medium/critical (days)',
  };

  async function loadScoringConfig(panel) {
    const group = panel.querySelector('#svw-scoring-weights');
    group.innerHTML = '<div class="resource-group-header"><span>Scoring Weights</span></div><p class="status" style="padding:0.75rem 1rem;">Loading...</p>';
    try {
      const res = await fetch('/api/saasalerts-smartview/scoring-config');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastScoringConfig = data;
      renderScoringConfig(panel);
    } catch (err) {
      group.innerHTML = `<div class="resource-group-header"><span>Scoring Weights</span></div><p class="status error" style="padding:0.75rem 1rem;">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function renderScoringConfig(panel) {
    const group = panel.querySelector('#svw-scoring-weights');
    const { config, editable } = lastScoringConfig;
    group.innerHTML = `
      <div class="resource-group-header"><span>Scoring Weights</span></div>
      ${editable ? '' : '<p class="cell-subtext" style="padding:0 1rem;">Read-only -- only the dashboard admin can change these.</p>'}
      <table>
        <thead><tr class="shaded-row"><th>Setting</th><th>Value</th></tr></thead>
        <tbody>
          ${Object.entries(config)
            .map(
              ([key, value]) => `
            <tr>
              <td>${escapeHtml(SCORING_CONFIG_LABELS[key] || key)}</td>
              <td>${editable ? `<input type="text" data-config-key="${escapeHtml(key)}" value="${escapeHtml(String(value))}" style="width:6rem;" />` : escapeHtml(String(value))}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
      ${editable ? '<div style="padding:0.75rem 1rem;"><button type="button" id="svw-scoring-save" class="button-link button-link--small">Save</button><p id="svw-scoring-status" class="status" hidden></p></div>' : ''}
    `;
    if (editable) {
      group.querySelector('#svw-scoring-save').addEventListener('click', async () => {
        const statusEl = group.querySelector('#svw-scoring-status');
        const partial = {};
        group.querySelectorAll('[data-config-key]').forEach((input) => {
          const num = Number(input.value);
          partial[input.dataset.configKey] = Number.isFinite(num) ? num : input.value;
        });
        try {
          const res = await fetch('/api/saasalerts-smartview/scoring-config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(partial) });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          lastScoringConfig = { config: data.config, editable: true };
          statusEl.hidden = false;
          statusEl.className = 'status';
          statusEl.textContent = 'Saved.';
        } catch (err) {
          statusEl.hidden = false;
          statusEl.className = 'status error';
          statusEl.textContent = `Error: ${err.message}`;
        }
      });
    }
  }

  showActivePanel();

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function cssEscape(str) {
    return String(str).replace(/["\\]/g, '\\$&');
  }
  function capitalize(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
  }
  function formatDateTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Australia/Brisbane' });
  }
}
