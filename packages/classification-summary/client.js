export const id = "classification-summary";
export const label = "Clients by Classification";

// Module-scope, not inside mount() -- same "survives a shell re-mount"
// convention every other page's client.js on this dashboard already uses.
let activeDimension = 'classification';
let lastDataByDimension = {
  classification: null,
  marketSegment: null,
  referrer: null,
  contractName: null,
  service: null,
};

// Which group names are currently expanded, PER DIMENSION -- by request
// ("each minimized and expand only if required") -- a Set of group names,
// reset whenever that dimension's own data is freshly loaded (a stale name
// from a previous load could otherwise "expand" a same-named group that
// happens to still exist, which is actually fine/harmless, but cleared
// anyway for a predictable "everything starts collapsed on a fresh load"
// experience). Survives a tab switch and back, same "stay how you left it"
// convention this dashboard already follows elsewhere.
let expandedByDimension = {
  classification: new Set(),
  marketSegment: new Set(),
  referrer: new Set(),
  contractName: new Set(),
  service: new Set(),
};

let activeRender = null;

// The real Market Segment picklist (server.js's own GET /market-segments),
// fetched once per page load and reused for every later "Set Market
// Segment" menu open -- same cache-once convention Today Things' own
// ServiceCalls status submenu uses for its identical need. null until the
// first fetch resolves.
let cachedMarketSegments = null;
async function fetchMarketSegments(force) {
  if (cachedMarketSegments && !force) return cachedMarketSegments;
  try {
    const res = await fetch('/api/classification-summary/market-segments');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    cachedMarketSegments = data.segments;
    return cachedMarketSegments;
  } catch {
    return null;
  }
}

// "Show Inactive Clients" checkbox, default unticked -- module scope so it
// survives a re-mount like activeDimension does. Toggling it clears every
// dimension's cached data, since each was loaded under the old setting.
let showInactive = false;

// "No Contracts" checkbox, default unticked -- a flip, not a third "show
// everyone" state: unticked (default) shows clients WITH an active
// contract (the page's original behaviour); ticked flips to clients with
// NO active contracts. Module scope for the same "survives a re-mount"
// reason as showInactive above.
let noContracts = false;

const TABS = [
  { key: 'classification', label: 'By Classification' },
  { key: 'marketSegment', label: 'By Market Segment' },
  { key: 'referrer', label: 'By Referrer' },
  { key: 'contractName', label: 'By Contract Name' },
  { key: 'service', label: 'By Service' },
];

// Local re-implementation of @dashboard/autotask-client's own parseWildcard()/
// matchesWildcard() -- that module is server-only (Node), so the exact same
// leading/trailing "*" convention is duplicated here for CLIENT-SIDE
// filtering, same "small shared logic copied rather than shared across a
// browser/server boundary" convention this dashboard already follows
// elsewhere (e.g. meeting-prep-report-render.js/report-widgets.js's own
// duplicated donutSvg()). An empty term matches everything -- this is what
// makes "leave it blank to retrieve all" work, not a separate code path.
function matchesWildcard(value, term) {
  const t = (term || '').trim();
  if (!t) return true;
  const v = (value || '').toLowerCase();
  const startsWithStar = t.startsWith('*');
  const endsWithStar = t.endsWith('*') && t.length > 1;
  const needle = t.replace(/^\*/, '').replace(/\*$/, '').toLowerCase();
  if (!needle) return true;
  if (endsWithStar && !startsWithStar) return v.startsWith(needle);
  if (startsWithStar && !endsWithStar) return v.endsWith(needle);
  return v.includes(needle);
}

export function mount(container) {
  container.classList.add('classification-summary-page');
  container.innerHTML = `
    <header class="page-header">
      <h1>Clients by Classification</h1>
      <div class="date-form">
        <button type="button" id="refresh-button" class="button-link button-link--small">Refresh</button>
        <button type="button" id="export-csv-button" class="button-link button-link--small">Export CSV</button>
        <button type="button" id="minimise-all-button" class="button-link button-link--small">Minimise All</button>
        <button type="button" id="open-all-button" class="button-link button-link--small">Open All</button>
      </div>
    </header>
    <div id="dimension-tabs" class="rmmf-tabs rmmf-tabs--primary"></div>
    <div class="date-form">
      <label for="search-input">Search (wildcard, e.g. "Tech*" -- blank for all)</label>
      <input type="text" id="search-input" placeholder="Leave blank for all" autocomplete="off" />
      <label class="inline-checkbox-label">
        <input type="checkbox" id="show-inactive-input" /> Show Inactive Clients
      </label>
      <label class="inline-checkbox-label">
        <input type="checkbox" id="no-contracts-input" /> No Contracts
      </label>
    </div>
    <p id="status" class="status">Loading...</p>
    <div id="summary" class="summary" hidden></div>
    <div id="results" class="results"></div>
  `;

  const refreshButton = container.querySelector('#refresh-button');
  const exportCsvButton = container.querySelector('#export-csv-button');
  const minimiseAllButton = container.querySelector('#minimise-all-button');
  const openAllButton = container.querySelector('#open-all-button');
  const dimensionTabsEl = container.querySelector('#dimension-tabs');
  const searchInput = container.querySelector('#search-input');
  const showInactiveInput = container.querySelector('#show-inactive-input');
  showInactiveInput.checked = showInactive;
  const noContractsInput = container.querySelector('#no-contracts-input');
  noContractsInput.checked = noContracts;
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');

  function renderTabs() {
    dimensionTabsEl.innerHTML = TABS.map(
      (t) => `<button type="button" class="rmmf-tab${t.key === activeDimension ? ' rmmf-tab--active' : ''}" data-dimension="${t.key}">${escapeHtml(t.label)}</button>`
    ).join('');
    dimensionTabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchDimension(btn.dataset.dimension));
    });
  }

  function switchDimension(dimension) {
    if (dimension === activeDimension) return;
    activeDimension = dimension;
    searchInput.value = '';
    renderTabs();
    const cached = lastDataByDimension[activeDimension];
    if (cached) render(cached);
    else load();
  }

  // Live client-side filtering, by request ("allow wildcard entry to limit
  // search or retrieve all") -- every group for this dimension is already
  // in memory once loaded, so narrowing by a typed wildcard needs no extra
  // round trip; it just re-renders from the same cached data.
  searchInput.addEventListener('input', () => {
    const cached = lastDataByDimension[activeDimension];
    if (cached) render(cached);
  });

  showInactiveInput.addEventListener('change', () => {
    showInactive = showInactiveInput.checked;
    for (const key of Object.keys(lastDataByDimension)) lastDataByDimension[key] = null;
    load();
  });

  noContractsInput.addEventListener('change', () => {
    noContracts = noContractsInput.checked;
    for (const key of Object.keys(lastDataByDimension)) lastDataByDimension[key] = null;
    load();
  });

  refreshButton.addEventListener('click', () => load(true));

  // By request -- "export only unminimised sections of the currently
  // displayed tab". Reuses the exact same filtered-by-search `groups`
  // list render() already computes, narrowed further to just the ones
  // currently expanded (expandedByDimension) -- a collapsed group was
  // never actually shown, so it's not part of "what's currently
  // displayed" either. Works the same on every tab, not just Market
  // Segment -- a page-wide utility, unlike the client-name menu below.
  exportCsvButton.addEventListener('click', () => {
    const data = lastDataByDimension[activeDimension];
    if (!data) return;
    const term = searchInput.value;
    const expanded = expandedByDimension[activeDimension];
    const visibleGroups = data.groups.filter((g) => matchesWildcard(g.name, term));
    const expandedGroups = visibleGroups.filter((g) => expanded.has(g.name));
    if (expandedGroups.length === 0) {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = 'No expanded sections to export -- open at least one group first.';
      return;
    }
    downloadCsv(expandedGroups);
  });

  // By request ("a Minimise All and Open All capability") -- acts on
  // whichever groups currently pass the search filter, same `groups`
  // computation render() itself uses, so it stays consistent with
  // whatever's actually on screen right now.
  minimiseAllButton.addEventListener('click', () => {
    expandedByDimension[activeDimension].clear();
    const cached = lastDataByDimension[activeDimension];
    if (cached) render(cached);
  });
  openAllButton.addEventListener('click', () => {
    const cached = lastDataByDimension[activeDimension];
    if (!cached) return;
    const term = searchInput.value;
    const expanded = expandedByDimension[activeDimension];
    for (const g of cached.groups.filter((g) => matchesWildcard(g.name, term))) expanded.add(g.name);
    render(cached);
  });

  // Delegated on resultsEl (added once, not per-row) since group bodies
  // are rebuilt and torn down constantly as groups expand/collapse --
  // `[data-name-menu]` exists on every tab's client name now (see
  // companyLink() below), by request (Dec 2026, dashboard-wide "choice of
  // Autotask or IT Glue" rollout).
  resultsEl.addEventListener('click', (e) => {
    const link = e.target.closest('[data-name-menu]');
    if (!link) return;
    e.preventDefault();
    openClientNameMenu(e.clientX, e.clientY, Number(link.dataset.companyId));
  });

  function csvField(value) {
    const str = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  }

  // "Group" leads each row -- by request the export spans every currently
  // expanded group at once (not just one), so the group name is the only
  // thing that keeps a row's own section visible once it's flattened into
  // one CSV.
  function downloadCsv(groups) {
    const headers = ['Group', 'Client Name', 'Classification', 'Market Segment', 'Primary Contact', 'Contracts'];
    const lines = [headers.map(csvField).join(',')];
    for (const g of groups) {
      for (const c of g.companies) {
        lines.push([g.name, c.companyName, c.classification, c.marketSegment, c.primaryContactName, c.contractCount].map(csvField).join(','));
      }
    }
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = url;
    a.download = `classification-summary-${activeDimension}-${today}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function load(force) {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = force ? 'status loading' : 'status';
    statusEl.textContent = force ? 'Refreshing...' : 'Loading...';
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';

    try {
      const res = await fetch(`/api/classification-summary?dimension=${encodeURIComponent(activeDimension)}${showInactive ? '&showInactive=true' : ''}${noContracts ? '&noContracts=true' : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastDataByDimension[data.dimension] = data;
      expandedByDimension[data.dimension] = new Set();
      activeRender(data);
    } catch (err) {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  function render(data) {
    statusEl.hidden = true;
    const term = searchInput.value;
    const groups = data.groups.filter((g) => matchesWildcard(g.name, term));
    const expanded = expandedByDimension[data.dimension];

    summaryEl.hidden = false;
    summaryEl.innerHTML = `<strong>${data.totalCompanies}</strong> ${data.showInactive ? '' : 'active '}client${data.totalCompanies === 1 ? '' : 's'}${data.showInactive ? ' (including inactive)' : ''} ${data.noContracts ? 'with no active contracts' : 'with an active contract'} across ${groups.length} group${groups.length === 1 ? '' : 's'}${term.trim() ? ` matching "${escapeHtml(term.trim())}"` : ''}`;

    if (groups.length === 0) {
      resultsEl.innerHTML = '<p class="status">No groups match.</p>';
      return;
    }

    resultsEl.innerHTML = '';
    for (const g of groups) {
      resultsEl.appendChild(groupEl(g, expanded));
    }
  }

  // Each group starts collapsed, by request ("each minimized and expand
  // only if required") -- same real .resource-group-header--toggle/
  // .toggle-arrow collapsible convention Check Client's own Datto device-
  // type breakdown (and Completed Tickets/Ticket Times' resource groups)
  // already use, reused here rather than invented fresh. The client list
  // is only rendered into the DOM once a group's actually expanded (cheap
  // either way at this scale, but avoids building table HTML for every
  // group up front on a dimension with many of them).
  function groupEl(group, expanded) {
    const wrap = document.createElement('div');
    wrap.className = 'resource-group';

    const isOpen = expanded.has(group.name);
    const header = document.createElement('div');
    header.className = 'resource-group-header resource-group-header--toggle';
    header.innerHTML = `<span><span class="toggle-arrow">${isOpen ? '▾' : '▸'}</span>${escapeHtml(group.name)}</span><span class="count">${group.count} client${group.count === 1 ? '' : 's'}</span>`;
    wrap.appendChild(header);

    const body = document.createElement('div');
    body.hidden = !isOpen;
    if (isOpen) body.innerHTML = clientsTableHtml(group.companies);
    wrap.appendChild(body);

    const arrow = header.querySelector('.toggle-arrow');
    header.addEventListener('click', () => {
      const nowOpen = body.hidden;
      body.hidden = !nowOpen;
      arrow.textContent = nowOpen ? '▾' : '▸';
      if (nowOpen) {
        expanded.add(group.name);
        if (!body.innerHTML) body.innerHTML = clientsTableHtml(group.companies);
      } else {
        expanded.delete(group.name);
      }
    });

    return wrap;
  }

  // Client Name, Classification, Market Segment, Primary Contact,
  // Contracts -- by request, the SAME columns on every tab regardless of
  // which dimension it's grouped by (so e.g. "By Classification" still
  // shows each client's own Classification column, even though that's
  // also the grouping key). Contracts is the count of this client's own
  // active contracts.
  function clientsTableHtml(companies) {
    return `
      <table>
        <thead>
          <tr><th>Client Name</th><th>Classification</th><th>Market Segment</th><th>Primary Contact</th><th>Contracts</th></tr>
        </thead>
        <tbody>
          ${companies
            .map(
              (c) => `
            <tr>
              <td>${companyLink(c)}${c.isActive === false ? ' <span class="muted">(inactive)</span>' : ''}</td>
              <td>${escapeHtml(c.classification)}</td>
              <td>${escapeHtml(c.marketSegment)}</td>
              <td>${escapeHtml(c.primaryContactName)}</td>
              <td${c.contractNames && c.contractNames.length > 0 ? ` title="${escapeHtml(c.contractNames.join('\n'))}"` : ''}>${c.contractCount}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  // Every tab's Client Name now gets the "Open in Autotask / Open in IT
  // Glue" choice, by request (Dec 2026, dashboard-wide rollout) --
  // widened from the original Market Segment-tab-only version. Still a
  // LAZY, click-time-only IT Glue lookup (openItGlue() below), not the
  // eager server-side resolution every other page on this dashboard now
  // uses -- deliberately kept that way: this page can show north of a
  // thousand distinct companies in one load (see server.js's own comment
  // on the abandoned Seats column for why an eager per-row IT Glue
  // lookup at that scale is a real "made the page fail outright" risk,
  // not a hypothetical one). `data-company-id` (not the full row inline)
  // is all the delegated click handler needs -- openClientNameMenu()
  // looks the rest up from this tab's own cached data at click time, same
  // "don't duplicate data into the DOM, read it back from the one source
  // of truth" reasoning this dashboard already follows elsewhere.
  function companyLink(c) {
    const label = escapeHtml(c.companyName);
    if (!c.companyUrl) return label;
    return `<a class="client-name-link" data-name-menu="1" data-company-id="${c.id}" href="${escapeHtml(c.companyUrl)}">${label}</a>`;
  }

  // Looks the clicked row back up from the CURRENTLY ACTIVE tab's own
  // cached data (generalised from the old Market-Segment-only version)
  // rather than threading the full company object through a data-*
  // attribute -- a stale click (the group was re-rendered out from under
  // it, or the tab switched before the click handler ran) just finds
  // nothing and silently does nothing, same as any other "the thing I was
  // about to act on is gone" case elsewhere on this dashboard.
  function findCompanyInData(dimension, companyId) {
    const data = lastDataByDimension[dimension];
    if (!data) return null;
    for (const g of data.groups) {
      const found = g.companies.find((comp) => comp.id === companyId);
      if (found) return found;
    }
    return null;
  }

  // Every tab's own client-name menu, by request -- reuses app.js's own
  // window.showNavContextMenu() (the exact same small menu the sidebar's
  // own right-click, and every other page's "Open in Autotask / Open in
  // IT Glue" Client Name choice, already use) rather than building a
  // second popup-menu implementation. "Set as Inactive/Active" and "Set
  // Market Segment" stay Market-Segment-tab-only, unchanged -- this
  // rollout only widened the read-only Autotask/IT Glue choice to every
  // tab, not those two write actions.
  function openClientNameMenu(x, y, companyId) {
    const c = findCompanyInData(activeDimension, companyId);
    if (!c) return;
    const actions = [
      { label: 'Autotask', onClick: () => window.open(c.companyUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
      { label: 'IT Glue', onClick: () => openItGlue(c) },
    ];
    if (activeDimension === 'marketSegment') {
      actions.push({ label: c.isActive ? 'Set as Inactive' : 'Set as Active', onClick: () => setCompanyActive(c, !c.isActive) });
      actions.push({ label: 'Set Market Segment', onClick: () => openMarketSegmentMenu(x, y, c) });
    }
    window.showNavContextMenu(x, y, actions, { compact: true });
  }

  // Click-time only (see server.js's own comment on why this is never
  // pre-fetched for every row). The menu itself has already closed by the
  // time this resolves (showNavContextMenu() always closes before running
  // the clicked action), so a not-found/failed lookup is reported as a
  // plain alert rather than trying to reopen or update an already-gone
  // menu.
  async function openItGlue(c) {
    try {
      const res = await fetch(`/api/classification-summary/companies/${c.id}/itglue-url?companyName=${encodeURIComponent(c.companyName)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (!data.url) {
        alert(`No IT Glue organisation found for "${c.companyName}".`);
        return;
      }
      window.open(data.url, '_blank', 'noopener,noreferrer,width=1200,height=900');
    } catch (err) {
      alert(`Could not look up IT Glue: ${err.message}`);
    }
  }

  // Confirmation required, by request ("Require confirmation for Active,
  // Inactive, Market Segment") -- a real, immediate write to Autotask once
  // confirmed (server.js's own POST .../active, the same bare-collection
  // PATCH workaround confirmed live elsewhere on this dashboard). Patches
  // the cached data + re-renders afterward rather than a full server
  // reload, by request ("don't do a full refresh every time... just
  // adjust, remove, update the one row if possible") -- see
  // patchCompanyActive()'s own comment for how.
  async function setCompanyActive(c, isActive) {
    if (!confirm(`Set "${c.companyName}" as ${isActive ? 'ACTIVE' : 'INACTIVE'} in Autotask?`)) return;
    try {
      const res = await fetch(`/api/classification-summary/companies/${c.id}/active`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      patchCompanyActive(c.id, isActive);
    } catch (err) {
      alert(`Could not update: ${err.message}`);
    }
  }

  // Removes a company from whichever group in `data` currently holds it
  // (market segment's own cached data -- the only dimension this menu is
  // ever opened from), dropping the group entirely if it becomes empty --
  // matches what a fresh server fetch would show (a group with zero
  // companies is never created there either, see groupByValue() in
  // server.js). Returns the removed company row (not just true/false) so
  // callers that need to re-use it (patchCompanyMarketSegment() below)
  // don't have to look it up a second time.
  function removeCompanyFromGroups(data, companyId) {
    for (const g of data.groups) {
      const idx = g.companies.findIndex((comp) => comp.id === companyId);
      if (idx === -1) continue;
      const [removed] = g.companies.splice(idx, 1);
      g.count = g.companies.length;
      if (g.companies.length === 0) data.groups = data.groups.filter((grp) => grp !== g);
      return removed;
    }
    return null;
  }

  // Patches the ONE row in place, by request -- Active/Inactive is never
  // a grouping dimension on any tab, so this never needs to MOVE a row
  // between groups the way Market Segment does below: either the row
  // just gets its own isActive flag updated (still qualifies for the
  // current view), or it's removed outright (no longer qualifies under
  // "Show Inactive Clients" unticked) -- a company that just went
  // inactive with that box unticked needs to actually disappear, which
  // only removing it (not just re-labelling it) gets right. Only ever
  // touches the Market Segment tab's own cached data -- any OTHER tab's
  // own cached data (if already loaded this session) is left stale until
  // its own Refresh, same tradeoff every cached tab already has.
  function patchCompanyActive(companyId, isActive) {
    const data = lastDataByDimension.marketSegment;
    if (!data) return;
    if (!isActive && !data.showInactive) {
      if (removeCompanyFromGroups(data, companyId)) data.totalCompanies -= 1;
    } else {
      for (const g of data.groups) {
        const row = g.companies.find((comp) => comp.id === companyId);
        if (row) {
          row.isActive = isActive;
          break;
        }
      }
    }
    if (activeDimension === 'marketSegment') render(data);
  }

  // "Set Market Segment" -> one option per real value (fetchMarketSegments(),
  // cached), by request -- a second, separate showNavContextMenu() call
  // rather than a true in-place drill-down submenu (which this shared
  // helper doesn't support) -- same net effect, no new popup-menu
  // implementation needed.
  async function openMarketSegmentMenu(x, y, c) {
    const segments = await fetchMarketSegments();
    if (!segments) {
      alert('Could not load the Market Segment list.');
      return;
    }
    window.showNavContextMenu(
      x,
      y,
      segments.map((s) => ({ label: s.label, onClick: () => setCompanyMarketSegment(c, s) }))
    );
  }

  // Confirmation required, same reasoning as setCompanyActive() above --
  // patches the cached data + re-renders rather than a full reload, by
  // request. See patchCompanyMarketSegment()'s own comment for why this
  // one always has to MOVE the row (not just relabel it in place) --
  // unlike Active/Inactive, Market Segment IS the grouping dimension on
  // this exact tab.
  async function setCompanyMarketSegment(c, segment) {
    if (!confirm(`Set "${c.companyName}"'s Market Segment to "${segment.label}"?`)) return;
    try {
      const res = await fetch(`/api/classification-summary/companies/${c.id}/market-segment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ marketSegmentID: segment.value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      patchCompanyMarketSegment(c.id, segment.label);
    } catch (err) {
      alert(`Could not update: ${err.message}`);
    }
  }

  // Moves the one row to its real new group, by request -- no full
  // reload. This tab groups BY Market Segment itself, so a change here
  // always means the row belongs under a DIFFERENT group box now, not
  // just a different value shown in place; a group this company is the
  // only member of newly moving TO (first one seen in this view) is
  // created on the fly, same shape groupByValue() in server.js would
  // produce. Groups are re-sorted the exact same way the server itself
  // does (count desc, then name) afterward, so the ORDER stays consistent
  // with what a fresh fetch would show.
  function patchCompanyMarketSegment(companyId, newLabel) {
    const data = lastDataByDimension.marketSegment;
    if (!data) return;
    const row = removeCompanyFromGroups(data, companyId);
    if (!row) return;
    row.marketSegment = newLabel;
    let target = data.groups.find((g) => g.name === newLabel);
    if (!target) {
      target = { name: newLabel, count: 0, companies: [] };
      data.groups.push(target);
    }
    target.companies.push(row);
    target.companies.sort((a, b) => a.companyName.localeCompare(b.companyName));
    target.count = target.companies.length;
    data.groups.sort((a, b) => b.companies.length - a.companies.length || a.name.localeCompare(b.name));
    if (activeDimension === 'marketSegment') render(data);
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // This mount is now the active one -- see activeRender's own comment
  // in other pages' client.js for the fuller "fixes a stale re-mount race"
  // reasoning.
  activeRender = render;

  renderTabs();
  const cached = lastDataByDimension[activeDimension];
  if (cached) render(cached);
  else load();
  // Fire-and-forget, not awaited -- primes cachedMarketSegments well
  // before anyone actually opens the Market Segment tab's own "Set Market
  // Segment" menu, without blocking this page's own main load. A no-op
  // once already cached from an earlier mount this session.
  fetchMarketSegments();
}
