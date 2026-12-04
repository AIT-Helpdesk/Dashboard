export const id = "helpdesk-mailbox";
export const label = "Helpdesk Mailbox";

// Module-scope, not inside mount() -- same "survive a navigate-away and
// back instantly instead of a blank flash" convention every other page
// here uses (see packages/packages-received/client.js).
let lastMessages = null;
let lastMailbox = null;

// Whichever mount() is CURRENTLY on screen registers its own renderResults
// here -- fixes the same "a stale mount's in-flight fetch writes into
// detached DOM" bug class documented in packages-received/client.js.
let activeRenderResults = null;

// The fixed destination catalog (server.js's own ALLOWED_DESTINATIONS,
// label+key only) -- fetched once and cached module-scope, same
// "doesn't change within a session, no reason to re-fetch on every
// render" reasoning as this file's own lastMessages cache.
let destinationsCache = null;

// Category name -> CSS colour (server.js's own HELPDESK_CATEGORY_COLOURS),
// same fetch-once-cache-module-scope treatment as destinationsCache.
// Exact string match against Graph's own category name -- a category not
// in this map (a typo here, or a real category nobody's assigned a
// colour to) just renders with the existing neutral pill style, never a
// wrong colour.
let categoryColoursCache = null;

// Icon-only, not text labels -- by request. High/Low mirror Outlook's own
// importance icons in spirit (a red "!" for High); Low uses an inverted
// exclamation mark (an upside-down "!") in blue rather than Outlook's own
// downward-arrow glyph, since that's what was asked for specifically.
const IMPORTANCE_GLYPH = { high: '!', low: '¡' }; // '!' / '¡' = '¡'
const FLAG_GLYPH = { flagged: '⚑', complete: '✓' }; // '⚑' = flag ('⚑'), '✓' = check ('✓')
const FLAG_TITLES = { flagged: 'Flagged', complete: 'Flagged complete' };

// Short button text + colour per destination key, by request -- purely a
// display choice for the Move column's buttons, separate from the real
// folder label (still used in the confirm dialog, so what gets confirmed
// is always the real folder name, never the short button text). Keyed by
// server.js's own slugified destination key; a destination not listed
// here (a future addition to HELPDESK_MOVE_TO_FOLDERS) still renders as a
// plain default-styled button using its real label, nothing breaks.
const MOVE_BUTTON_STYLE = {
  actioned: { text: 'DONE', className: 'hdm-move-btn--green' },
  'no-action': { text: 'NO Act', className: 'hdm-move-btn--orange' },
  'checked-ok': { text: 'OK', className: 'hdm-move-btn--blue' },
  invoices: { text: 'Invoice', className: 'hdm-move-btn--yellow' },
};

// The currently-open move-confirm popup's own close() function, if one
// is open -- same single-open-instance-at-a-time shape as app.js's own
// openContextMenu/closeNavContextMenu, just page-local instead of
// dashboard-global (this popup's content -- bold folder name + one
// confirm button -- is specific to this one page, so it isn't built on
// top of window.showNavContextMenu, which only renders plain-text
// buttons; the OPEN/DISMISS mechanics below deliberately mirror that
// shared implementation's own, though).
let openMoveConfirmPopup = null;
function closeMoveConfirmPopup() {
  if (openMoveConfirmPopup) openMoveConfirmPopup();
}

// A small popup anchored right next to the clicked button (by request --
// "so the mouse doesn't have to move"), instead of a native confirm()
// dialog. `messageHtml` is pre-built by the caller (always naming the
// REAL folder label, never a button's own short display text, so what's
// being confirmed is unambiguous) -- a single-message move and a bulk
// move each word it differently ("Move to X?" vs "Move 3 emails to
// X?"), so this function doesn't assume a shape. `colorClassName` (one
// of the .hdm-move-btn--* classes, see MOVE_BUTTON_STYLE) colours the
// popup's own Move button to match the destination button that opened
// it, by request. `onConfirm` runs only if the popup's own Move button
// is clicked; clicking anywhere else, scrolling, or Escape dismiss it
// with no action -- same behaviour as every other dismissable popup
// here.
function showMoveConfirmPopup(anchorEl, messageHtml, colorClassName, onConfirm) {
  closeMoveConfirmPopup();

  const popup = document.createElement('div');
  popup.className = 'hdm-move-confirm-popup';
  popup.innerHTML = `
    <span class="hdm-move-confirm-text">${messageHtml}</span>
    <button type="button" class="hdm-move-confirm-btn ${colorClassName || 'hdm-move-btn--green'}">Move</button>
  `;
  document.body.appendChild(popup);

  // Anchored to the clicked button's RIGHT edge, not its left -- the
  // popup grows LEFTWARD from the click point (by request: "start
  // further to the left so the Move button is closer to the mouse").
  // The Move button is the last/rightmost element in the popup's own
  // flex row, so it lands right where the click happened; the
  // explanatory text extends away from the mouse instead. Clamped only
  // against the left edge of the viewport (the Move column is this
  // table's rightmost, so a right-edge overflow never happens here).
  const rect = anchorEl.getBoundingClientRect();
  const popupRect = popup.getBoundingClientRect();
  const left = Math.max(8, rect.right - popupRect.width);
  popup.style.left = `${left}px`;
  popup.style.top = `${rect.bottom + 4}px`;

  const close = () => {
    popup.remove();
    document.removeEventListener('click', onDismiss);
    document.removeEventListener('scroll', onDismiss, true);
    document.removeEventListener('keydown', onKeydown);
    openMoveConfirmPopup = null;
  };
  const onDismiss = () => close();
  const onKeydown = (e) => {
    if (e.key === 'Escape') close();
  };
  popup.querySelector('.hdm-move-confirm-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    close();
    onConfirm();
  });
  // Deferred by one tick -- same reasoning as showNavContextMenu's own
  // setTimeout: otherwise the click that OPENED this popup (the move
  // button itself) would immediately trigger its own dismiss listener
  // before the popup's even visible.
  setTimeout(() => {
    document.addEventListener('click', onDismiss);
    document.addEventListener('scroll', onDismiss, true);
    document.addEventListener('keydown', onKeydown);
  }, 0);

  openMoveConfirmPopup = close;
}

export function mount(container) {
  container.innerHTML = `
    <div class="hdm-page">
      <header class="page-header">
        <div class="date-form date-form--stacked hdm-controls">
          <div class="date-form-row">
            <button type="button" id="hdm-refresh-button" class="refresh-button--emphasis">Refresh</button>
            <span id="hdm-message-count" class="hdm-header-note"></span>
          </div>
        </div>
      </header>

      <p id="hdm-status" class="status">Loading...</p>
      <div id="hdm-results"></div>
    </div>
  `;

  const statusEl = container.querySelector('#hdm-status');
  const resultsEl = container.querySelector('#hdm-results');
  const refreshButton = container.querySelector('#hdm-refresh-button');
  const messageCountEl = container.querySelector('#hdm-message-count');

  refreshButton.addEventListener('click', () => loadMessages());

  async function loadMessages() {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status loading';
    statusEl.textContent = 'Loading the Inbox...';
    resultsEl.innerHTML = '';
    try {
      const [messagesRes] = await Promise.all([
        fetch('/api/helpdesk-mailbox/messages'),
        // Best-effort -- if this fails, messages still load, the Move
        // column just renders with no select (moveSelectHtml() below
        // returns '' when destinationsCache is empty/unset).
        ensureDestinations().catch((err) => {
          console.error('Helpdesk Mailbox: failed to load destinations:', err);
          return null;
        }),
        // Also best-effort -- categories just render in the neutral pill
        // style if this fails.
        ensureCategoryColours().catch((err) => {
          console.error('Helpdesk Mailbox: failed to load category colours:', err);
          return null;
        }),
      ]);
      const data = await messagesRes.json();
      if (!messagesRes.ok) throw new Error(data.error || `Request failed (${messagesRes.status})`);
      lastMessages = data.messages;
      lastMailbox = data.mailbox;
      statusEl.hidden = true;
      activeRenderResults(data.messages, data.mailbox);
    } catch (err) {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  function renderResults(messages, mailbox) {
    // By request -- up next to the Refresh button, not the mailbox
    // address, just the count.
    messageCountEl.textContent = `${messages.length} message${messages.length === 1 ? '' : 's'} in the Inbox.`;
    resultsEl.innerHTML = '';
    if (messages.length === 0) {
      resultsEl.innerHTML = '<p class="status">Inbox is empty.</p>';
      return;
    }
    const tableGroup = buildTableGroup(messages);
    resultsEl.appendChild(tableGroup);
    wireSelectionAndMoves(tableGroup, messages);
  }

  // The bulk-action bar lives as its OWN header row, directly above the
  // real column-header row, rather than a separate element above the
  // whole table -- by request ("put this directly over the move buttons
  // only ... so that the buttons line up directly"). The count text and
  // the buttons are in TWO SEPARATE cells, not one -- the buttons cell
  // holds ONLY a .hdm-move-buttons div, the exact same markup every
  // per-row Move cell holds, so the Move column's width is driven by
  // identical content in both rows and the buttons always line up. The
  // count text lives in its own colspan="8" cell instead, right-aligned
  // (see styles.css) so it still reads as sitting "right before the
  // buttons" (by request) without affecting the Move column's own width
  // the way sharing one cell did the first time this was tried.
  function buildTableGroup(messages) {
    const group = document.createElement('div');
    group.className = 'resource-group hdm-table-wrap';
    const bulkButtons = destinationsCache ? destinationsCache.map((d) => destinationButtonHtml(d, 'data-bulk="true"')).join('') : '';
    group.innerHTML = `
      <table class="hdm-table">
        <thead>
          <tr class="hdm-bulk-row">
            <th colspan="8" class="hdm-bulk-bar-count">No messages selected</th>
            <th class="hdm-col-move"><div class="hdm-move-buttons">${bulkButtons}</div></th>
          </tr>
          <tr class="shaded-row">
            <th></th>
            <th>Received</th>
            <th>From</th>
            <th>Categories</th>
            <th>Flag</th>
            <th>Subject</th>
            <th class="hdm-col-center">Attached</th>
            <th class="hdm-col-center"><input type="checkbox" class="hdm-select-all" title="Select all" /></th>
            <th>Move</th>
          </tr>
        </thead>
        <tbody>
          ${messages.map(messageRowHtml).join('')}
        </tbody>
      </table>
    `;
    group.querySelectorAll('.hdm-bulk-row .hdm-move-btn').forEach((b) => (b.disabled = true));
    return group;
  }

  function messageRowHtml(m) {
    return `
      <tr>
        <td class="hdm-col-center">${importanceHtml(m.importance)}</td>
        <td class="hdm-nowrap">${escapeHtml(formatReceived(m.receivedDateTime))}</td>
        <td>${fromHtml(m)}</td>
        <td>${categoriesHtml(m.categories)}</td>
        <td class="hdm-col-center">${flagHtml(m.flagStatus)}</td>
        <td class="hdm-col-subject">${escapeHtml(m.subject) || '—'}</td>
        <td class="hdm-col-center">${attachmentsHtml(m.attachmentNames)}</td>
        <td class="hdm-col-center"><input type="checkbox" class="hdm-row-select" data-id="${escapeHtml(m.id)}" /></td>
        <td class="hdm-col-move">${moveButtonsHtml(m)}</td>
      </tr>`;
  }

  function destinationButtonHtml(d, extraAttrs) {
    const style = MOVE_BUTTON_STYLE[d.key];
    const text = style ? style.text : d.label;
    const className = style ? style.className : '';
    return `<button type="button" class="hdm-move-btn ${className}" data-key="${escapeHtml(d.key)}" ${extraAttrs} title="Move to ${escapeHtml(d.label)}">${escapeHtml(text)}</button>`;
  }

  function moveButtonsHtml(m) {
    if (!destinationsCache || destinationsCache.length === 0) return '';
    const buttons = destinationsCache.map((d) => destinationButtonHtml(d, `data-id="${escapeHtml(m.id)}"`)).join('');
    return `<div class="hdm-move-buttons">${buttons}</div>`;
  }

  // Wires BOTH the per-row quick-move buttons (unchanged single-message
  // behaviour) and the checkbox/bulk-row selection, together, since both
  // act on the same row set and both need to keep the bulk row's own
  // selected-count/enabled-state in sync as rows get checked, unchecked,
  // or removed after a successful move.
  function wireSelectionAndMoves(group, messages) {
    const selectAll = group.querySelector('.hdm-select-all');
    const rowCheckboxes = () => [...group.querySelectorAll('.hdm-row-select')];

    function updateSelectionState() {
      const boxes = rowCheckboxes();
      const checked = boxes.filter((cb) => cb.checked);
      group.querySelector('.hdm-bulk-bar-count').textContent =
        checked.length === 0 ? 'No messages selected' : `${checked.length} selected`;
      group.querySelectorAll('.hdm-bulk-row .hdm-move-btn').forEach((b) => (b.disabled = checked.length === 0));
      if (selectAll) {
        selectAll.checked = boxes.length > 0 && checked.length === boxes.length;
        selectAll.indeterminate = checked.length > 0 && checked.length < boxes.length;
      }
    }

    selectAll?.addEventListener('change', () => {
      rowCheckboxes().forEach((cb) => (cb.checked = selectAll.checked));
      updateSelectionState();
    });
    rowCheckboxes().forEach((cb) => cb.addEventListener('change', updateSelectionState));

    // One message, via a per-row button -- destLabel/colorClassName are
    // the real folder label and matching colour, as before.
    group.querySelectorAll('.hdm-move-btn[data-id]').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.dataset.key;
        const messageId = button.dataset.id;
        const m = messages.find((x) => x.id === messageId);
        const dest = destinationsCache.find((d) => d.key === key);
        const destLabel = dest ? dest.label : key;
        const colorClassName = MOVE_BUTTON_STYLE[key]?.className;
        showMoveConfirmPopup(button, `Move to <strong>${escapeHtml(destLabel)}</strong>?`, colorClassName, () =>
          moveOne(button.closest('tr'), messageId, key, m)
        );
      });
    });

    // Several messages at once, via the bulk row -- reads whichever
    // checkboxes are checked AT CLICK TIME, moves each sequentially
    // (one at a time, not in parallel -- simplest and kindest to Graph
    // for what's expected to be a handful of messages at a time), and
    // reports how many failed, if any, rather than stopping at the first
    // failure.
    group.querySelectorAll('.hdm-bulk-row .hdm-move-btn').forEach((button) => {
      button.addEventListener('click', () => {
        const checked = rowCheckboxes().filter((cb) => cb.checked);
        if (checked.length === 0) return;
        const key = button.dataset.key;
        const dest = destinationsCache.find((d) => d.key === key);
        const destLabel = dest ? dest.label : key;
        const colorClassName = MOVE_BUTTON_STYLE[key]?.className;
        const count = checked.length;
        showMoveConfirmPopup(
          button,
          `Move ${count} email${count === 1 ? '' : 's'} to <strong>${escapeHtml(destLabel)}</strong>?`,
          colorClassName,
          async () => {
            group.querySelectorAll('.hdm-bulk-row .hdm-move-btn').forEach((b) => (b.disabled = true));
            let failed = 0;
            for (const cb of checked) {
              const messageId = cb.dataset.id;
              const m = messages.find((x) => x.id === messageId);
              const ok = await moveOne(cb.closest('tr'), messageId, key, m, /* silent */ true);
              if (!ok) failed++;
            }
            updateSelectionState();
            if (failed > 0) {
              alert(`${failed} of ${count} selected email${count === 1 ? '' : 's'} failed to move -- check the console, or try again.`);
            }
          }
        );
      });
    });

    // Shared by both the single-row and bulk paths. `silent` suppresses
    // the alert() on failure (the bulk caller reports one combined
    // summary instead of one alert per failed message) and makes this
    // return a plain ok boolean rather than throwing.
    async function moveOne(row, messageId, key, m, silent) {
      row?.querySelectorAll('.hdm-move-btn, .hdm-row-select').forEach((el) => (el.disabled = true));
      try {
        const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(messageId)}/move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ destinationKey: key, subject: m?.subject || null, fromAddress: m?.fromAddress || null }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        row?.remove();
        if (lastMessages) lastMessages = lastMessages.filter((x) => x.id !== messageId);
        return true;
      } catch (err) {
        if (silent) {
          console.error(`Helpdesk Mailbox: failed to move message ${messageId}:`, err.message);
        } else {
          alert(`Error moving message: ${err.message}`);
        }
        row?.querySelectorAll('.hdm-move-btn, .hdm-row-select').forEach((el) => (el.disabled = false));
        return false;
      }
    }

    updateSelectionState();
  }

  async function ensureDestinations() {
    if (destinationsCache) return destinationsCache;
    const res = await fetch('/api/helpdesk-mailbox/destinations');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    destinationsCache = data.destinations;
    return destinationsCache;
  }

  async function ensureCategoryColours() {
    if (categoryColoursCache) return categoryColoursCache;
    const res = await fetch('/api/helpdesk-mailbox/category-colours');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    categoryColoursCache = data.colours || {};
    return categoryColoursCache;
  }

  function importanceHtml(importance) {
    const glyph = IMPORTANCE_GLYPH[importance];
    if (!glyph) return '';
    const label = importance === 'high' ? 'High' : 'Low';
    return `<span class="hdm-importance hdm-importance-${escapeHtml(importance)}" title="${label} importance">${glyph}</span>`;
  }

  function fromHtml(m) {
    const name = m.fromName || m.fromAddress || 'Unknown';
    const title = m.fromAddress && m.fromName ? ` title="${escapeHtml(m.fromAddress)}"` : '';
    return `<span${title}>${escapeHtml(name)}</span>`;
  }

  function attachmentsHtml(names) {
    if (!names || names.length === 0) return '';
    return `<span class="hdm-attachments" title="${escapeHtml(names.join('\n'))}">${names.length}</span>`;
  }

  function categoriesHtml(categories) {
    if (!categories || categories.length === 0) return '—';
    return categories
      .map((c) => {
        // Colour lookup matches the REAL category name (HELPDESK_CATEGORY_COLOURS'
        // own keys) -- only the displayed text drops the leading "N. "
        // ordering prefix, by request ("they were only for forcing order").
        const colour = categoryColoursCache?.[c];
        const style = colour ? ` style="color:${escapeHtml(colour)};border-color:${escapeHtml(colour)}"` : '';
        return `<span class="hdm-category"${style}>${escapeHtml(stripCategoryOrderPrefix(c))}</span>`;
      })
      .join(' ');
  }

  function stripCategoryOrderPrefix(name) {
    return name.replace(/^\d+\.\s*/, '');
  }

  function flagHtml(flagStatus) {
    const glyph = FLAG_GLYPH[flagStatus];
    if (!glyph) return '';
    return `<span class="hdm-flag hdm-flag-${escapeHtml(flagStatus)}" title="${FLAG_TITLES[flagStatus]}">${glyph}</span>`;
  }

  // This mount is now the active one -- see activeRenderResults' own
  // comment up top.
  activeRenderResults = renderResults;

  if (lastMessages) {
    statusEl.hidden = true;
    renderResults(lastMessages, lastMailbox);
  } else {
    loadMessages();
  }
}

// Explicit fixed Australia/Brisbane timezone (not the browser's local
// time) -- same "always AEST, never silently local" rule every other
// AEST-sensitive display on this dashboard follows, and Brisbane never
// observes daylight saving, matching the fixed-AEST-no-DST assumption
// packages/voice-scheduler/server.js's own GRAPH_EVENT_TIMEZONE already
// makes.
function formatReceived(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-AU', {
    timeZone: 'Australia/Brisbane',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
