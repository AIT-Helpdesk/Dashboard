export const id = "find-passwords";
export const label = "Find Passwords";

// Module-scope, not inside mount() -- the shell fully tears down and re-mounts a
// page's DOM on every navigation away and back, but the dynamically-imported
// module itself is cached by the browser and stays alive for the session, so a
// module-level variable survives across re-mounts and lets the last result
// restore instantly instead of coming back blank.
let lastTerm = '';
let lastData = null;

// Per-column filters, same convention Product Mappings/Check Client's M365
// Users table use -- a second header row, one plain text input per column,
// every active filter ANDed together. Module-scope (not inside mount()) so
// filters survive a navigate-away-and-back the same way lastTerm/lastData
// already do, instead of resetting blank on every remount.
let lastFilters = {
  clientName: '',
  passwordName: '',
  username: '',
  shareable: '',
  type: '',
  category: '',
  otpConfigured: '',
  dateLastChanged: '',
};

// Whichever mount() is CURRENTLY on screen registers its own render()
// here. Fixes a real bug: load()'s render(data) call is a closure over
// THAT mount's own statusEl/resultsEl -- if you navigate away before a
// search resolves and come back before it actually finishes, the old
// mount's load() still runs to completion and would otherwise call its
// own (now detached, invisible) render(), so the currently-visible new
// mount never shows the result. Routing load()'s render call through this
// instead means whichever mount is actually visible always receives it.
let activeRender = null;

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>Find Passwords</h1>
      <form id="filter-form" class="date-form">
        <label for="name-input">Password Name</label>
        <input type="text" id="name-input" name="name" placeholder="e.g. *M365*, *Admin* (wildcards with *)" required />
        <button type="submit" id="search-button">Search</button>
        <button type="button" id="export-csv-button" class="button-link button-link--small">Export CSV</button>
      </form>
    </header>
    <p id="status" class="status">Type a password name (wildcards with *) and click Search. Metadata only -- the password itself and any notes are never retrieved or shown here.</p>
    <div id="summary" class="summary" hidden></div>
    <div id="results" class="results"></div>
  `;

  const form = container.querySelector('#filter-form');
  const nameInput = container.querySelector('#name-input');
  const searchButton = container.querySelector('#search-button');
  const exportCsvButton = container.querySelector('#export-csv-button');
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');

  if (lastTerm) nameInput.value = lastTerm;

  // This mount is now the active one -- see activeRender's own comment
  // up top.
  activeRender = render;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    load(nameInput.value);
  });

  // Exports whatever's currently VISIBLE -- i.e. after the column filters
  // below are applied, not every row the last search fetched -- same
  // "export what's on screen" convention Classification Summary's own
  // Export CSV button uses for its expanded groups. Metadata only, matching
  // the page's own "password/notes never retrieved" guarantee.
  exportCsvButton.addEventListener('click', () => {
    if (visibleResults.length === 0) {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = 'No results to export -- run a search first, or clear the column filters.';
      return;
    }
    downloadCsv(visibleResults);
  });

  function csvField(value) {
    const str = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  }

  function downloadCsv(results) {
    const headers = ['Client Name', 'Password Name', 'Username', 'Shareable', 'Type', 'Category', 'OTP Configured', 'Date Last Changed'];
    const lines = [headers.map(csvField).join(',')];
    for (const p of results) {
      lines.push(
        [
          p.clientName,
          p.passwordName,
          p.username,
          p.shareable ? 'Yes' : 'No',
          p.type,
          p.category,
          p.otpConfigured ? 'Yes' : 'No',
          formatDateTime(p.dateLastChanged),
        ].map(csvField).join(',')
      );
    }
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = url;
    a.download = `find-passwords-${(lastTerm || 'export').replace(/[^a-z0-9]+/gi, '-')}-${today}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Updated by renderRows() below every time the filters change, so the
  // Export CSV handler (defined above, outside render()'s own scope) always
  // sees exactly what's on screen right now.
  let visibleResults = [];

  async function load(term) {
    searchButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = `Searching for "${term}"...`;
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';

    try {
      const params = new URLSearchParams({ name: term });
      const res = await fetch(`/api/find-passwords?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastTerm = term;
      lastData = data;
      activeRender(data);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      searchButton.disabled = false;
    }
  }

  // One text column (name, label) per <th> above -- drives both the filter
  // row's inputs and the per-row filter match below, so a column can't
  // drift out of sync between the two.
  const FILTER_COLUMNS = [
    { key: 'clientName', label: 'Client Name' },
    { key: 'passwordName', label: 'Password Name' },
    { key: 'username', label: 'Username' },
    { key: 'shareable', label: 'Shareable' },
    { key: 'type', label: 'Type' },
    { key: 'category', label: 'Category' },
    { key: 'otpConfigured', label: 'OTP Configured' },
    { key: 'dateLastChanged', label: 'Date Last Changed' },
  ];

  // Plain-text value per column, same shape the cell actually renders as
  // (e.g. "Yes"/"No" for the two boolean columns, the formatted date for
  // dateLastChanged) -- so a filter matches what the user can see, not the
  // raw field underneath it.
  function filterCellText(p, key) {
    switch (key) {
      case 'shareable':
        return p.shareable ? 'Yes' : 'No';
      case 'otpConfigured':
        return p.otpConfigured ? 'Yes' : 'No';
      case 'dateLastChanged':
        return formatDateTime(p.dateLastChanged);
      default:
        return p[key] || '';
    }
  }

  function render(data) {
    statusEl.hidden = true;
    summaryEl.hidden = false;
    summaryEl.innerHTML = `<strong>${data.totalCount}</strong> password${data.totalCount === 1 ? '' : 's'} matching "${escapeHtml(data.nameTerm)}"<span class="inline-subtext"> -- as of ${formatDateTime(data.asOf)}</span>`;

    resultsEl.innerHTML = '';
    if (data.results.length === 0) {
      visibleResults = [];
      resultsEl.innerHTML = `<p class="status">No passwords found matching "${escapeHtml(data.nameTerm)}".</p>`;
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'resource-group';
    wrap.style.overflowX = 'auto';
    wrap.innerHTML = `
      <table>
        <thead>
          <tr class="shaded-row">
            ${FILTER_COLUMNS.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}
          </tr>
          <tr class="fp-filter-row">
            ${FILTER_COLUMNS.map(
              (c) => `<th><input type="text" class="fp-filter-input" data-filter-key="${c.key}" placeholder="Filter..." value="${escapeHtml(lastFilters[c.key])}" /></th>`
            ).join('')}
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    `;
    resultsEl.appendChild(wrap);

    const tbody = wrap.querySelector('tbody');

    function renderRows() {
      visibleResults = data.results.filter((p) =>
        FILTER_COLUMNS.every((c) => {
          const f = lastFilters[c.key];
          return !f || filterCellText(p, c.key).toLowerCase().includes(f.toLowerCase());
        })
      );
      tbody.innerHTML =
        visibleResults.length > 0
          ? visibleResults.map((p) => resultRowHtml(p)).join('')
          : `<tr><td colspan="${FILTER_COLUMNS.length}" class="status">No passwords match these filters.</td></tr>`;
    }

    wrap.querySelectorAll('.fp-filter-input').forEach((input) => {
      input.addEventListener('input', () => {
        lastFilters[input.dataset.filterKey] = input.value;
        renderRows();
      });
    });

    renderRows();
  }

  function resultRowHtml(p) {
    // Real popup window, not just a new tab -- same convention every other
    // Autotask/IT Glue link on this dashboard uses.
    const nameCell = p.itglueUrl
      ? `<a href="${escapeHtml(p.itglueUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${escapeHtml(p.passwordName)}</a>`
      : escapeHtml(p.passwordName);
    return `
      <tr>
        <td>${escapeHtml(p.clientName || '')}</td>
        <td>${nameCell}</td>
        <td>${escapeHtml(p.username || '')}</td>
        <td${p.shareable ? ' class="cell-flag-green"' : ''}>${p.shareable ? 'Yes' : 'No'}</td>
        <td>${escapeHtml(p.type || '')}</td>
        <td>${escapeHtml(p.category || '')}</td>
        <td${p.otpConfigured ? ' class="cell-flag-green"' : ''}>${p.otpConfigured ? 'Yes' : 'No'}</td>
        <td class="ticket-number">${formatDateTime(p.dateLastChanged)}</td>
      </tr>`;
  }

  if (lastData) render(lastData);

  function formatDateTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString();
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
