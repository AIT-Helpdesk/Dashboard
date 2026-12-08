export const id = "asked-for-review";
export const label = "Asked for Review";

// Module-scope, not inside mount() -- the shell fully tears down and re-mounts a
// page's DOM on every navigation away and back, but the dynamically-imported
// module itself is cached by the browser and stays alive for the session, so a
// module-level variable survives across re-mounts and lets the last result
// restore instantly instead of coming back blank.
let lastParams = null; // { from, to }
let lastData = null;

// Whichever mount() is CURRENTLY on screen registers its own render()
// here. Fixes a real bug: loadDate()'s render(data) call is a closure
// over THAT mount's own statusEl/resultsEl -- if you navigate away before
// a load resolves and come back before it actually finishes, the old
// mount's loadDate() still runs to completion and would otherwise call
// its own (now detached, invisible) render(), so the currently-visible
// new mount never shows the result. Routing loadDate()'s render call
// through this instead means whichever mount is actually visible always
// receives it.
let activeRender = null;

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>Asked for Review</h1>
      <form id="date-form" class="date-form">
        <label for="from-input">From</label>
        <input type="date" id="from-input" name="from" required />
        <label for="to-input">To</label>
        <input type="date" id="to-input" name="to" required />
        <button type="submit">Load</button>
      </form>
    </header>
    <p id="status" class="status">Pick a date range and click Load.</p>
    <div id="summary" class="summary" hidden></div>
    <div id="results" class="results"></div>
  `;

  const form = container.querySelector('#date-form');
  const fromInput = container.querySelector('#from-input');
  const toInput = container.querySelector('#to-input');
  const statusEl = container.querySelector('#status');
  const summaryEl = container.querySelector('#summary');
  const resultsEl = container.querySelector('#results');

  // AEST (UTC+10, no DST in Queensland) "today", not the browser's own local
  // timezone -- computed explicitly so the date pickers default to the
  // business's calendar day regardless of where the browser happens to be.
  function todayISO() {
    return new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  // Both default to Today (by request, Dec 2026, "allow date range From &
  // to entry defaulting to Today") -- replaces the old single date picker
  // that snapped to the whole Monday-Sunday week the picked date fell in.
  if (lastParams) {
    fromInput.value = lastParams.from;
    toInput.value = lastParams.to;
  } else {
    const today = todayISO();
    fromInput.value = today;
    toInput.value = today;
  }

  // This mount is now the active one -- see activeRender's own comment
  // up top.
  activeRender = render;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    load(fromInput.value, toInput.value);
  });

  async function load(from, to) {
    if (to < from) {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = 'Error: "To" must not be before "From".';
      return;
    }

    const button = form.querySelector('button');
    button.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = `Loading tickets asked for review from ${from} to ${to}...`;
    summaryEl.hidden = true;
    resultsEl.innerHTML = '';

    try {
      const qs = new URLSearchParams({ from, to });
      const res = await fetch(`/api/asked-for-review?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastParams = { from, to };
      lastData = data;
      activeRender(data);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      button.disabled = false;
    }
  }

  function render(data) {
    statusEl.hidden = true;

    summaryEl.hidden = false;
    const dateLabel = data.from === data.to ? formatDate(data.from) : `${formatDate(data.from)} - ${formatDate(data.to)}`;
    summaryEl.innerHTML = `<strong>${data.totalCount}</strong> ticket${data.totalCount === 1 ? '' : 's'} asked for review, ${dateLabel}`;

    resultsEl.innerHTML = '';

    // One flat list (by request, Dec 2026, "show only the results ...
    // does not need to be split up by each day") -- server.js still
    // groups data.days internally (each ticket keeps its own dayKey),
    // just flattened and re-sorted here instead of one section per day.
    const tickets = data.days.flatMap((d) => d.tickets).sort((a, b) => a.company.localeCompare(b.company));

    if (tickets.length === 0) {
      resultsEl.innerHTML = '<p class="status">None.</p>';
      return;
    }

    const table = document.createElement('table');
    table.className = 'asked-for-review-table';
    table.innerHTML = `
      <thead>
        <tr><th>Date</th><th>Company</th><th>Ticket #</th><th>Title</th><th>Completed By</th></tr>
      </thead>
      <tbody>
        ${tickets
          .map(
            (t) => `
          <tr>
            <td>${escapeHtml(formatDate(t.dayKey))}</td>
            <td>${escapeHtml(t.company)}</td>
            <td class="ticket-number">${ticketLink(t)}</td>
            <td${t.billingContract ? ' class="cell-flag-blue"' : ''}>${escapeHtml(t.title)}</td>
            <td>${escapeHtml(t.completedBy)}</td>
          </tr>`
          )
          .join('')}
      </tbody>
    `;
    resultsEl.appendChild(table);
  }

  if (lastData) render(lastData);

  function ticketLink(t) {
    const label = escapeHtml(t.ticketNumber);
    if (!t.ticketUrl) return label;
    // A real popup window, not just a new tab -- specifying window features
    // (width/height/etc.) is what signals that to the browser. Same pattern
    // as Service Calls' own ticket links. target/rel kept as a fallback for
    // JS-disabled or a manual middle-click/right-click "open in new tab".
    return `<a href="${escapeHtml(t.ticketUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>`;
  }

  function formatDate(isoDateOnly) {
    if (!isoDateOnly) return '';
    // isoDateOnly is a plain YYYY-MM-DD (no time, and already an AEST
    // calendar date -- see server.js), parsed as UTC-midnight (per spec)
    // then displayed with timeZone: 'Australia/Brisbane' to match -- shifts
    // forward 10 hours within the same day, so the date shown is always the
    // one in isoDateOnly, never rolled back a day the way a negative-offset
    // browser timezone could.
    const d = new Date(`${isoDateOnly}T00:00:00.000Z`);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Australia/Brisbane' });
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
