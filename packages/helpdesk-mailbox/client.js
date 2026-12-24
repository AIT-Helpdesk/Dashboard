export const id = "helpdesk-mailbox";
export const label = "Helpdesk Inbound";

// Module-scope, not inside mount() -- same "survive a navigate-away and
// back instantly instead of a blank flash" convention every other page
// here uses (see packages/packages-received/client.js).
let lastMessages = null;
let lastMailbox = null;

// First word of the signed-in user's own Entra display name, for the Who
// popup's "Me" button -- populated once via /api/me in mount(), same
// shared-endpoint convention TC Elite Rollout's/Contract Checks' own
// client.js already use for "who am I" (see this file's own showWhoPopup()
// for the "Me" button itself).
let currentUserFirstName = '';

// Filing tab (AUTO_ATTACH_MAILBOX, Dec 2026) -- a genuinely separate data
// source from the main Inbox's own `messages` array (a different
// mailbox entirely), so it gets its OWN module-scope cache, same
// "survives navigate away and back" convention as lastMessages above,
// rather than being folded into HDM_TABS/messageMatchesTab's content-
// classification scheme.
let lastFilingMessages = null;
let lastFilingMailbox = null;
let lastFilingError = null;
// Filing's own Who-column "Me" filter (by request, Dec 2026 -- "needs to
// work like the other tabs with the Me filter button at the top") --
// Filing has none of the main Inbox's full sort/filter row, so this is
// just the one toggle on its own, same value/semantics as the main
// table's hdmFilters.who (currentUserFirstName, clears back to '' on a
// second click), survives navigate-away-and-back same as the rest above.
let filingWhoFilter = '';

// My Mail tab (Dec 2026) -- the signed-in technician's own mailbox, a
// third genuinely separate data source, same module-scope "survives
// navigate away and back" convention as lastMessages/lastFilingMessages
// above.
let lastMyMailMessages = null;
let lastMyMailError = null;
// Junk Mail tab (by request, Dec 2026: "let's see if we can display the
// Junk Mail on a new Tab") -- same shared mailbox as the main Inbox, a
// fourth genuinely separate data source (a different folder), same
// module-scope "survives navigate away and back" convention as the
// others above.
let lastJunkMessages = null;
let lastJunkError = null;
// Diagnostics (Dec 2026) -- what Graph itself reports for the matched
// folder, so "it says (0) but I can see mail in there" is debuggable from
// the empty-state message alone, without a server-console round trip.
let lastMyMailFolderInfo = null;

// Inbox tabs (by request, Dec 2026) -- NOT mutually exclusive, a message
// can match several of these at once (server.js computes each flag
// independently). "Other" is derived purely client-side (none of the
// other four), so it needs no server field of its own. Module-scope, same
// "survives navigate away and back" convention as lastMessages above.
let activeTab = 'new'; // default tab on open, by request
// "Show all tabs" checkbox state (by request, Dec 2026 -- replacing the
// earlier "hide empty tabs" default) -- module-scope, same survives-
// navigate-away convention as activeTab above.
let showAllTabsChecked = false;
// Tabs hidden by default (server.js's own HELPDESK_TABS_HIDER env var,
// exact tab labels) -- module-scope, same survives-navigate-away
// convention as showAllTabsChecked above. Populated best-effort by
// loadMessages() below; empty until that first resolves, so the very
// first paint can briefly show a tab this is meant to hide.
let hiddenTabLabels = [];
// Tabs that stay visible even at a count of (0) (server.js's own
// HELPDESK_TABS_NEVER_HIDE env var, exact tab labels) -- same "populated
// best-effort by loadMessages(), empty until that first resolves"
// convention as hiddenTabLabels above.
let neverHideTabLabels = [];

// Sort/filter (by request, Dec 2026) -- module-scope, same "survives
// navigate away and back" convention as activeTab above. Sort is a
// single column at a time (click again to flip direction, click a
// different column to switch to it); filters are independent per-column
// substring matches, applied on top of whichever tab is active. "Flags"
// here means the Learned Rules badge column (the ❓/✅/❌/✔️/ℹ️/⚠️ column,
// Dec 2026's own learned-rule feature) -- named differently from the
// pre-existing "Flag" column (notFlagged/flagged/complete) to avoid
// confusing the two in code.
let hdmSort = { column: null, direction: 'asc' };
let hdmFilters = { receivedDateTime: '', fromName: '', who: '', categories: '', subject: '', learnedBadge: '' };
function hdmFlagSortKey(m) {
  if (m.deleteRule) return '0-delete';
  if (m.criticalRule) return '1-critical';
  if (m.monitoringRule) return `2-monitoring-${m.monitoringRule.outcome || 'none'}`;
  if (m.actionHelperRule) return '3-actionHelper';
  return '4-none';
}
function hdmFlagFilterValue(m) {
  if (m.deleteRule) return 'delete';
  if (m.criticalRule) return 'critical';
  if (m.monitoringRule) return `monitoring:${m.monitoringRule.outcome || 'none'}`;
  if (m.actionHelperRule) return 'actionHelper';
  return 'none';
}
// Strips leading Re:/Fw:/Fwd: (any case, any number of them stacked --
// "RE: FW: RE: ...") before SORTING on Subject only (by request, Dec
// 2026), so a reply/forward sorts alongside its own original subject
// instead of grouping separately under "R"/"F". Filtering is untouched
// -- searching for "RE:" to find replies should still work literally.
function hdmStripReplyPrefix(subject) {
  let s = (subject || '').trim();
  let next = s.replace(/^(re|fw|fwd)\s*:\s*/i, '');
  while (next !== s) {
    s = next;
    next = s.replace(/^(re|fw|fwd)\s*:\s*/i, '');
  }
  return s;
}
const HDM_SORT_GETTERS = {
  receivedDateTime: (m) => new Date(m.receivedDateTime).getTime() || 0,
  fromName: (m) => (m.fromName || m.fromAddress || '').toLowerCase(),
  who: (m) => (m.who || '').toLowerCase(),
  categories: (m) => (m.categories || []).join(', ').toLowerCase(),
  subject: (m) => hdmStripReplyPrefix(m.subject).toLowerCase(),
  learnedBadge: (m) => hdmFlagSortKey(m),
};
function hdmSortMessages(list) {
  if (!hdmSort.column) return list;
  const getter = HDM_SORT_GETTERS[hdmSort.column];
  if (!getter) return list;
  const sorted = [...list].sort((a, b) => {
    const av = getter(a);
    const bv = getter(b);
    if (av < bv) return -1;
    if (av > bv) return 1;
    return 0;
  });
  if (hdmSort.direction === 'desc') sorted.reverse();
  return sorted;
}
function hdmFilterMessages(list) {
  const f = hdmFilters;
  return list.filter((m) => {
    if (f.receivedDateTime && !formatReceived(m.receivedDateTime).toLowerCase().includes(f.receivedDateTime.toLowerCase())) return false;
    if (f.fromName && !`${m.fromName || ''} ${m.fromAddress || ''}`.toLowerCase().includes(f.fromName.toLowerCase())) return false;
    if (f.who && !(m.who || '').toLowerCase().includes(f.who.toLowerCase())) return false;
    if (f.categories && !(m.categories || []).join(', ').toLowerCase().includes(f.categories.toLowerCase())) return false;
    if (f.subject && !(m.subject || '').toLowerCase().includes(f.subject.toLowerCase())) return false;
    if (f.learnedBadge && hdmFlagFilterValue(m) !== f.learnedBadge) return false;
    return true;
  });
}
function hdmSortArrowHtml(column) {
  if (hdmSort.column !== column) return '';
  return hdmSort.direction === 'asc' ? ' ▲' : ' ▼';
}
// `workflow: true` marks a tab about HANDLING state (has someone looked
// at/claimed this?) rather than WHAT the email is -- New and Allocated
// are orthogonal to From Client/Has a Ticket/Monitoring/Critical, not
// competing with them, so a message can be e.g. both New AND From Client
// (by request, Dec 2026: "things that are in New should appear on other
// tabs too if appropriate"). Other's own dynamic definition below
// excludes workflow tabs for the same reason -- "no content
// classification matched" and "nobody's triaged this yet" are two
// different questions, so New shouldn't narrow what counts as Other.
const HDM_TABS = [
  { key: 'all', label: 'All', colorClass: 'hdm-tab--pink' },
  { key: 'new', label: 'New', colorClass: 'hdm-tab--green', workflow: true },
  { key: 'fromClient', label: 'From Client', colorClass: 'hdm-tab--blue-light' },
  { key: 'fromVendor', label: 'From Vendor', colorClass: 'hdm-tab--slate' },
  { key: 'hasTicket', label: 'Has a Ticket', colorClass: 'hdm-tab--blue-dark' },
  { key: 'monitoring', label: 'Monitoring', colorClass: 'hdm-tab--teal' },
  { key: 'critical', label: 'Critical/Urgent', colorClass: 'hdm-tab--red' },
  { key: 'toDelete', label: 'To Delete', colorClass: 'hdm-tab--grey' },
  { key: 'fromInternal', label: 'From Internal', colorClass: 'hdm-tab--purple' },
  { key: 'other', label: 'Other', colorClass: 'hdm-tab--pink' },
  { key: 'allocated', label: 'Allocated', colorClass: 'hdm-tab--yellow', workflow: true },
  { key: 'fyiDiscuss', label: 'FYI/Discuss', colorClass: 'hdm-tab--sky' },
];
// FYI/Discuss suppresses every other CONTENT tab (by request, Dec 2026:
// "When an email is flagged FYI Discuss show it only on that tab unless
// it is also flagged as URGENT, then show it also on Critical/Urgent").
// Critical/Urgent is exempt from this suppression (see its own case
// below, which already matches on isUrgentCategory too), so an also-
// URGENT email still shows on both.
const FYI_DISCUSS_SUPPRESSED_TABS = ['fromClient', 'fromVendor', 'hasTicket', 'monitoring', 'toDelete', 'fromInternal'];
// Used only by the New check below -- deliberately excludes 'fyiDiscuss'
// itself (unlike the real "Other" tab's own definition, which treats
// matching FYI/Discuss as "classified" and so does NOT count as "fits
// some other tab" for this purpose).
function messageFitsSomeOtherContentTab(m) {
  return HDM_TABS.some((t) => !t.workflow && t.key !== 'all' && t.key !== 'other' && t.key !== 'fyiDiscuss' && messageMatchesTab(m, t.key));
}
function messageMatchesTab(m, tabKey) {
  if (m.isFyiDiscuss && !m.isUrgentCategory) {
    // New only (by request, Dec 2026: originally "don't show the
    // FYI/Discuss emails on the All or New pages", reversed for All by
    // a later request: "put [FYI/Discuss items] back" on All) -- narrower
    // than the blanket suppression above: only hidden from New when
    // nothing ELSE matches either, so a FYI/Discuss email that's also
    // e.g. Critical by keyword/importance still shows everywhere it
    // normally would.
    if (tabKey === 'new' && !messageFitsSomeOtherContentTab(m)) return false;
    if (FYI_DISCUSS_SUPPRESSED_TABS.includes(tabKey)) return false;
  }
  switch (tabKey) {
    case 'all':
      // Allocated (m.who set) emails show here too (by request, Dec
      // 2026 -- reversing an earlier "All never shows Allocated" rule).
      return true;
    case 'new':
      return (!m.categories || m.categories.length === 0) && m.flagStatus === 'notFlagged' && !m.who;
    case 'fromClient':
      return !!m.isFromClient;
    case 'fromVendor':
      return !!m.isFromVendor;
    case 'hasTicket':
      return !!m.hasTicket;
    case 'monitoring':
      return !!m.isMonitoring;
    case 'critical':
      // isUrgentCategory (Dec 2026) -- the real "URGENT" category applied
      // by hand always surfaces here too, not just isCritical's own
      // keyword/importance/learned-rule heuristic.
      return !!m.isCritical || !!m.isUrgentCategory;
    case 'fyiDiscuss':
      return !!m.isFyiDiscuss;
    case 'toDelete':
      return !!m.isMarkedForDeletion;
    case 'allocated':
      return !!m.who;
    case 'fromInternal':
      return !!m.isFromInternal;
    case 'other':
      // Catches whatever every OTHER CONTENT-classification tab doesn't --
      // by request ("don't show the email in Other if it appears on any
      // tab other than All"), checked dynamically against HDM_TABS rather
      // than a hardcoded list of flags, so adding a new content tab later
      // can't silently leave Other stale again. Workflow tabs (New,
      // Allocated) are deliberately excluded from this check -- see their
      // own `workflow: true` comment above.
      return !HDM_TABS.some((t) => !t.workflow && t.key !== 'all' && t.key !== 'other' && messageMatchesTab(m, t.key));
    default:
      return true;
  }
}

// Whichever mount() is CURRENTLY on screen registers its own renderResults
// here -- fixes the same "a stale mount's in-flight fetch writes into
// detached DOM" bug class documented in packages-received/client.js.
let activeRenderResults = null;

// Subject hover popup's full-body cache -- module-scope (survives a
// navigate-away-and-back, same convention as lastMessages), keyed on
// Graph's own message id. A message is only ever fetched once per
// session; the "Who"-style re-key-on-move concern doesn't apply here
// since this cache only needs to last as long as the message stays
// visible in one load anyway.
const bodyPreviewCache = new Map();

// Create Ticket's own config (presets, fallback company/queue/source ids)
// and real Autotask dropdown labels -- both module-scope, fetched once
// per session, same "doesn't change within a session" reasoning as
// destinationsCache below.
let ticketConfigCache = null;
let ticketFieldOptionsCache = null;
let assignableResourcesCache = null;
async function ensureTicketConfig() {
  if (!ticketConfigCache) {
    const res = await fetch('/api/helpdesk-mailbox/ticket-config');
    ticketConfigCache = await res.json();
  }
  return ticketConfigCache;
}
let mailboxConfigCache = null;
async function ensureMailboxConfig() {
  if (!mailboxConfigCache) {
    const res = await fetch('/api/helpdesk-mailbox/mailbox-config');
    mailboxConfigCache = await res.json();
  }
  return mailboxConfigCache;
}
// "Allocate to Me" / assigned-resource dropdown (by request, Dec 2026) --
// same module-scope, fetch-once-per-session caching as the config/field-
// options above.
async function ensureAssignableResources() {
  if (!assignableResourcesCache) {
    const res = await fetch('/api/helpdesk-mailbox/assignable-resources');
    assignableResourcesCache = await res.json();
  }
  return assignableResourcesCache;
}
async function ensureTicketFieldOptions() {
  if (!ticketFieldOptionsCache) {
    const res = await fetch('/api/helpdesk-mailbox/ticket-field-options');
    ticketFieldOptionsCache = await res.json();
  }
  return ticketFieldOptionsCache;
}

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
// Lowercase-keyed shadow of categoryColoursCache above, for case-
// insensitive lookups (see lookupCategoryColour()) -- a real message's
// own category string from Graph is matched against OUR config, which
// Amber types by hand, so a casing slip shouldn't silently lose the
// colour.
let categoryColoursCacheLower = null;

// The full known category list (server.js's own /categories, same live-
// else-env source as categoryColoursCache above) -- fetched once and
// cached module-scope, feeds the "Set Categories" popup's checklist.
let allCategoriesCache = null;

// Which categories "require action" (server.js's own /action-categories,
// HELPDESK_ACTION_CATEGORIES) -- these get a toned-down background fill
// on the main table's category pills, by request (Dec 2026). A plain
// Set of real category names, fetched once and cached module-scope.
let actionCategoriesCache = null;
// Lowercase shadow of actionCategoriesCache above, same case-insensitive
// reasoning as categoryColoursCacheLower (see isActionCategory()).
let actionCategoriesCacheLower = null;

// Icon-only, not text labels -- by request. High/Low mirror Outlook's own
// importance icons in spirit (a red "!" for High); Low uses an inverted
// exclamation mark (an upside-down "!") in blue rather than Outlook's own
// downward-arrow glyph, since that's what was asked for specifically.
const IMPORTANCE_GLYPH = { high: '!', low: '¡' }; // '!' / '¡' = '¡'
// Single-click 3-stage cycle (by request, Dec 2026): "turn the flag on,
// Complete, and clear" -- notFlagged -> flagged -> complete -> notFlagged.
// notFlagged now gets its own (outline) glyph too, not blank, so there's
// something to click to start the cycle.
const FLAG_GLYPH = { notFlagged: '⚐', flagged: '⚑', complete: '✓' };
const FLAG_TITLES = { notFlagged: 'Click to flag', flagged: 'Flagged -- click to mark complete', complete: 'Complete -- click to clear' };
const FLAG_NEXT = { notFlagged: 'flagged', flagged: 'complete', complete: 'notFlagged' };

// Short button text + colour per destination key, by request -- purely a
// display choice for the Move column's buttons, separate from the real
// folder label (still used in the confirm dialog, so what gets confirmed
// is always the real folder name, never the short button text). Keyed by
// server.js's own slugified destination key; a destination not listed
// here (a future addition to HELPDESK_MOVE_TO_FOLDERS) still renders as a
// plain default-styled button using its real label, nothing breaks.
const MOVE_BUTTON_STYLE = {
  actioned: { text: 'DONE', className: 'hdm-move-btn--green' },
  'no-action': { text: 'NO Act', className: 'hdm-move-btn--grey' },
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
// `buttonLabel` (by request, Dec 2026 -- added for Filing's own "Send to
// Ticket" confirmation, which isn't a move at all) defaults to "Move" so
// every existing call site above is unaffected.
function showMoveConfirmPopup(anchorEl, messageHtml, colorClassName, onConfirm, buttonLabel) {
  closeMoveConfirmPopup();

  const popup = document.createElement('div');
  popup.className = 'hdm-move-confirm-popup';
  popup.innerHTML = `
    <span class="hdm-move-confirm-text">${messageHtml}</span>
    <button type="button" class="hdm-move-confirm-btn ${colorClassName || 'hdm-move-btn--green'}">${escapeHtml(buttonLabel || 'Move')}</button>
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

// Same popup shell as showMoveConfirmPopup() above, just with TWO
// action buttons instead of one -- Junk Mail's own "Block" button (by
// request, Dec 2026: "one Block button where there's then a choice of
// sender or domain") needs to ask WHICH before acting, not just confirm
// a single predetermined action.
function showTwoChoicePopup(anchorEl, messageHtml, choices) {
  closeMoveConfirmPopup();

  const popup = document.createElement('div');
  popup.className = 'hdm-move-confirm-popup';
  popup.innerHTML = `
    <span class="hdm-move-confirm-text">${messageHtml}</span>
    ${choices
      .map(
        (c, i) =>
          `<button type="button" class="hdm-move-confirm-btn ${c.colorClassName || 'hdm-move-btn--green'}" data-choice="${i}">${escapeHtml(c.label)}</button>`
      )
      .join('')}
  `;
  document.body.appendChild(popup);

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
  popup.querySelectorAll('.hdm-move-confirm-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      close();
      choices[Number(btn.dataset.choice)].onConfirm();
    });
  });
  setTimeout(() => {
    document.addEventListener('click', onDismiss);
    document.addEventListener('scroll', onDismiss, true);
    document.addEventListener('keydown', onKeydown);
  }, 0);

  openMoveConfirmPopup = close;
}

// Best-effort split of a plain-text reply/forward trail into one chunk
// per quoted email (by request, Dec 2026 -- "a really obvious coloured
// line between when each different email starts"). Plain-text quoting
// has no single standard format, so this matches the handful of markers
// real mail clients actually generate: an underscore divider line
// (Outlook), a "From: ...@..." header line, a "-----Original
// Message-----" line, or a "On ... wrote:" attribution (Gmail/Apple
// Mail/Thunderbird). The 3-line cooldown after a split stops Outlook's
// own underscore-line-then-From-line pair (the real example this was
// built against) from counting as two separate boundaries instead of one.
function splitEmailTrail(text) {
  const BOUNDARY_PATTERNS = [/^_{5,}$/, /^From:\s*.+@.+/i, /^On .+\bwrote:\s*$/i, /^-{3,}\s*Original Message\s*-{3,}$/i];
  const lines = (text || '').split('\n');
  const blocks = [];
  let current = [];
  let linesSinceSplit = Infinity;
  for (const line of lines) {
    const trimmed = line.trim();
    const isBoundary = BOUNDARY_PATTERNS.some((re) => re.test(trimmed));
    if (isBoundary && current.length > 0 && linesSinceSplit > 3) {
      blocks.push(current.join('\n'));
      current = [line];
      linesSinceSplit = 0;
    } else {
      current.push(line);
      linesSinceSplit++;
    }
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  return blocks;
}

// Bolds a "From:" line (blue) and a "Sent:" line (by request, Dec 2026)
// within one block -- still line-by-line textContent/createTextNode,
// never innerHTML, since this is untrusted external content; only the
// WRAPPING element differs per line, nothing is ever parsed as markup.
function appendStyledBlock(container, blockText) {
  const lines = blockText.split('\n');
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    let el = null;
    if (/^From:/i.test(trimmed)) {
      el = document.createElement('span');
      el.className = 'hdm-body-from-line';
    } else if (/^Sent:/i.test(trimmed)) {
      el = document.createElement('span');
      el.className = 'hdm-body-sent-line';
    }
    if (el) {
      el.textContent = line;
      container.appendChild(el);
    } else {
      container.appendChild(document.createTextNode(line));
    }
    if (i < lines.length - 1) container.appendChild(document.createTextNode('\n'));
  });
}

// Hover-anchored, not click-anchored -- dismisses on leaving BOTH the
// cell and the popup itself (with a short delay, so moving the mouse
// diagonally from one to the other doesn't flicker-close it), rather
// than on an outside click. Text only, via textContent -- NEVER
// innerHTML -- since the body is untrusted external content; that's also
// why graph-client.js asks Graph for plain text rather than HTML.
let openBodyPreviewPopup = null;
function closeBodyPreviewPopup() {
  if (openBodyPreviewPopup) openBodyPreviewPopup();
}
function showBodyPreviewPopup(anchorEl, bodyText) {
  closeBodyPreviewPopup();

  const popup = document.createElement('div');
  popup.className = 'hdm-body-preview-popup';
  const blocks = splitEmailTrail(bodyText || '(No content)');
  blocks.forEach((block, i) => {
    if (i > 0) {
      const divider = document.createElement('div');
      divider.className = 'hdm-body-trail-divider';
      popup.appendChild(divider);
    }
    const blockEl = document.createElement('div');
    blockEl.className = 'hdm-body-preview-text';
    appendStyledBlock(blockEl, block);
    popup.appendChild(blockEl);
  });
  document.body.appendChild(popup);

  const rect = anchorEl.getBoundingClientRect();
  const popupRect = popup.getBoundingClientRect();
  const left = Math.min(Math.max(8, rect.left), window.innerWidth - popupRect.width - 8);
  const top = Math.min(rect.bottom + 4, window.innerHeight - popupRect.height - 8);
  popup.style.left = `${Math.max(8, left)}px`;
  popup.style.top = `${Math.max(8, top)}px`;

  let closeTimer = null;
  const scheduleClose = () => {
    closeTimer = setTimeout(close, 200);
  };
  const cancelClose = () => {
    if (closeTimer) clearTimeout(closeTimer);
  };
  const close = () => {
    cancelClose();
    popup.remove();
    anchorEl.removeEventListener('mouseleave', scheduleClose);
    anchorEl.removeEventListener('mouseenter', cancelClose);
    popup.removeEventListener('mouseleave', scheduleClose);
    popup.removeEventListener('mouseenter', cancelClose);
    document.removeEventListener('scroll', onDocumentScroll, true);
    document.removeEventListener('keydown', onKeydown);
    openBodyPreviewPopup = null;
  };
  const onKeydown = (e) => {
    if (e.key === 'Escape') close();
  };
  // Scrolling the PAGE invalidates the popup's fixed position, so that
  // should dismiss it -- but scrolling INSIDE the popup itself (it's a
  // long email, the box is scrollable) also fires a 'scroll' event that
  // bubbles up to this same capture-phase listener. Without this check
  // the popup closed itself the instant you tried to scroll it (caught
  // live, Dec 2026).
  const onDocumentScroll = (e) => {
    if (popup.contains(e.target)) return;
    close();
  };
  anchorEl.addEventListener('mouseleave', scheduleClose);
  anchorEl.addEventListener('mouseenter', cancelClose);
  popup.addEventListener('mouseleave', scheduleClose);
  popup.addEventListener('mouseenter', cancelClose);
  document.addEventListener('scroll', onDocumentScroll, true);
  document.addEventListener('keydown', onKeydown);

  openBodyPreviewPopup = close;
}

// Shared by learnedBadgeHtml()/ruleIconHtml() (both inside mount()) AND
// showLearnedInfoPopup() below (module-scope, NOT inside mount()) --
// module-scope so every caller can reach it regardless of which side of
// mount()'s closure it's on (a real bug, caught live, Dec 2026: this was
// originally nested inside mount(), which made showLearnedInfoPopup's
// own call to it throw "targetTabLabel is not defined" on every hover --
// silently, since it's an event handler -- which killed the whole popup,
// reported as "you got rid of the hover entirely").
function targetTabLabel(targetTab) {
  if (targetTab === 'critical') return 'Critical/Urgent';
  if (targetTab === 'delete') return 'To Delete';
  if (targetTab === 'actionHelper') return 'Action Helper';
  return 'Monitoring';
}

// Learned badge hover (by request, Dec 2026 -- "make the hover more
// helpful ... the hover is also too hard to read in it's small text
// over dark background. Make the Note and the Probable action clear
// and separated") -- a native title="..." tooltip can't be restyled at
// all (that's the OS's own small-text-on-dark-background rendering,
// not something CSS here can fix), so this is a custom popup instead,
// same hover-anchored show/hide mechanics as showBodyPreviewPopup above
// (just synchronous, no fetch/cache needed -- the rule's fields are
// already in memory on the message).
let openLearnedInfoPopup = null;
function closeLearnedInfoPopup() {
  if (openLearnedInfoPopup) openLearnedInfoPopup();
}
function showLearnedInfoPopup(anchorEl, { targetTab, outcome, note, probableAction }) {
  closeLearnedInfoPopup();

  const popup = document.createElement('div');
  popup.className = 'hdm-learned-info-popup';
  const headingParts = [targetTabLabel(targetTab)];
  if (outcome) headingParts.push(outcome.charAt(0).toUpperCase() + outcome.slice(1));
  const sections = [];
  sections.push(`<div class="hdm-learned-info-heading">${escapeHtml(headingParts.join(' — '))}</div>`);
  sections.push(`
    <div class="hdm-learned-info-section">
      <div class="hdm-learned-info-label">Note</div>
      <div class="hdm-learned-info-text">${note ? escapeHtml(note) : '<span class="hdm-learned-info-empty">(none)</span>'}</div>
    </div>
  `);
  sections.push(`
    <div class="hdm-learned-info-section">
      <div class="hdm-learned-info-label">Probable action</div>
      <div class="hdm-learned-info-text">${probableAction ? escapeHtml(probableAction) : '<span class="hdm-learned-info-empty">(none set)</span>'}</div>
    </div>
  `);
  popup.innerHTML = sections.join('');
  document.body.appendChild(popup);

  const rect = anchorEl.getBoundingClientRect();
  const popupRect = popup.getBoundingClientRect();
  const left = Math.min(Math.max(8, rect.left), window.innerWidth - popupRect.width - 8);
  const top = Math.min(rect.bottom + 4, window.innerHeight - popupRect.height - 8);
  popup.style.left = `${Math.max(8, left)}px`;
  popup.style.top = `${Math.max(8, top)}px`;

  let closeTimer = null;
  const scheduleClose = () => {
    closeTimer = setTimeout(close, 200);
  };
  const cancelClose = () => {
    if (closeTimer) clearTimeout(closeTimer);
  };
  const close = () => {
    cancelClose();
    popup.remove();
    anchorEl.removeEventListener('mouseleave', scheduleClose);
    anchorEl.removeEventListener('mouseenter', cancelClose);
    popup.removeEventListener('mouseleave', scheduleClose);
    popup.removeEventListener('mouseenter', cancelClose);
    document.removeEventListener('scroll', onDocumentScroll, true);
    document.removeEventListener('keydown', onKeydown);
    openLearnedInfoPopup = null;
  };
  const onKeydown = (e) => {
    if (e.key === 'Escape') close();
  };
  const onDocumentScroll = (e) => {
    if (popup.contains(e.target)) return;
    close();
  };
  anchorEl.addEventListener('mouseleave', scheduleClose);
  anchorEl.addEventListener('mouseenter', cancelClose);
  popup.addEventListener('mouseleave', scheduleClose);
  popup.addEventListener('mouseenter', cancelClose);
  document.addEventListener('scroll', onDocumentScroll, true);
  document.addEventListener('keydown', onKeydown);

  openLearnedInfoPopup = close;
}

// Same single-open-instance/click-anchored/dismiss-on-outside-click-or-
// Escape mechanics as showMoveConfirmPopup() above, but with a text
// input and three actions instead of a message and one -- by request, a
// native prompt() was tried first and dropped once it was clear a
// native prompt can only ever have OK/Cancel, no way to add "Clear" to
// it. `onSave(who)` runs with the typed value for Save, or `''` for
// Clear; Cancel/dismiss runs nothing.
let openWhoPopup = null;
function closeWhoPopup() {
  if (openWhoPopup) openWhoPopup();
}
function showWhoPopup(anchorEl, currentWho, onSave) {
  closeWhoPopup();

  const popup = document.createElement('div');
  popup.className = 'hdm-who-popup';
  popup.innerHTML = `
    <input type="text" class="hdm-who-popup-input" placeholder="Who is handling this email?" value="${escapeHtml(currentWho)}" />
    <div class="hdm-who-popup-actions">
      <button type="button" class="hdm-who-popup-me">Me</button>
      <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-who-popup-save">Save</button>
      <button type="button" class="hdm-who-popup-clear">Clear</button>
      <button type="button" class="hdm-who-popup-cancel">Cancel</button>
    </div>
  `;
  document.body.appendChild(popup);

  const rect = anchorEl.getBoundingClientRect();
  const popupRect = popup.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - popupRect.width - 8));
  popup.style.left = `${left}px`;
  popup.style.top = `${rect.bottom + 4}px`;

  const input = popup.querySelector('.hdm-who-popup-input');
  input.focus();
  input.select();

  const close = () => {
    popup.remove();
    document.removeEventListener('click', onDismiss);
    document.removeEventListener('scroll', onDismiss, true);
    document.removeEventListener('keydown', onKeydown);
    openWhoPopup = null;
  };
  const onDismiss = (e) => {
    if (popup.contains(e.target)) return;
    close();
  };
  const onKeydown = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') {
      close();
      onSave(input.value);
    }
  };
  popup.querySelector('.hdm-who-popup-me').addEventListener('click', (e) => {
    e.stopPropagation();
    // One click, by request -- fills AND saves/closes immediately, same
    // as Clear, rather than leaving it for a separate Save press.
    close();
    onSave(currentUserFirstName);
  });
  popup.querySelector('.hdm-who-popup-save').addEventListener('click', (e) => {
    e.stopPropagation();
    close();
    onSave(input.value);
  });
  popup.querySelector('.hdm-who-popup-clear').addEventListener('click', (e) => {
    e.stopPropagation();
    close();
    onSave('');
  });
  popup.querySelector('.hdm-who-popup-cancel').addEventListener('click', (e) => {
    e.stopPropagation();
    close();
  });
  setTimeout(() => {
    document.addEventListener('click', onDismiss);
    document.addEventListener('scroll', onDismiss, true);
    document.addEventListener('keydown', onKeydown);
  }, 0);

  openWhoPopup = close;
}

export function mount(container) {
  container.innerHTML = `
    <div class="hdm-page">
      <header class="page-header">
        <div class="date-form date-form--stacked hdm-controls">
          <div class="date-form-row">
            <button type="button" id="hdm-refresh-button" class="refresh-button--emphasis">Refresh</button>
            <button type="button" id="hdm-learned-rules-button" class="button-link button-link--small">Learned Rules</button>
            <button type="button" id="hdm-activity-log-button" class="button-link button-link--small">Activity Log</button>
          </div>
        </div>
      </header>

      <div id="hdm-tabs" class="rmmf-tabs" hidden></div>
      <p id="hdm-status" class="status">Loading...</p>
      <div id="hdm-results"></div>
    </div>
  `;

  const statusEl = container.querySelector('#hdm-status');
  const resultsEl = container.querySelector('#hdm-results');
  const refreshButton = container.querySelector('#hdm-refresh-button');
  const learnedRulesButton = container.querySelector('#hdm-learned-rules-button');
  const activityLogButton = container.querySelector('#hdm-activity-log-button');
  const tabsEl = container.querySelector('#hdm-tabs');

  refreshButton.addEventListener('click', () => loadMessages());
  learnedRulesButton.addEventListener('click', () => openRulesManagementModal());
  activityLogButton.addEventListener('click', () => openActivityLogWindow());

  fetch('/api/me')
    .then((res) => res.json())
    .then((data) => {
      currentUserFirstName = data.user?.name ? data.user.name.split(' ')[0] : '';
    })
    .catch(() => {
      // Non-essential -- the Who popup's "Me" button just stays a no-op if
      // this fails, same "degrade quietly" treatment Contract Checks' own
      // /api/me call gets for its admin-gate check.
    });

  function renderTabs(messages) {
    tabsEl.hidden = false;
    const tabsHtml = HDM_TABS.map((t) => {
      const count = messages.filter((m) => messageMatchesTab(m, t.key)).length;
      const isActive = t.key === activeTab;
      // Hidden when empty, EXCEPT a tab listed in HELPDESK_TABS_NEVER_HIDE
      // (server.js env var, Dec 2026 -- generalises what used to be a
      // hardcoded "All never hides" exception), whichever tab is
      // currently active -- never hide the tab the technician is actually
      // looking at out from under them just because its own count dropped
      // to 0 on a refresh -- or when the "Show all tabs" checkbox is
      // ticked. Shown tabs always render in their full colour now (by
      // request, Dec 2026 -- removed the earlier grey-out-when-empty
      // treatment).
      if (count === 0 && !neverHideTabLabels.includes(t.label) && !isActive && !showAllTabsChecked) return '';
      // HELPDESK_TABS_HIDER (server.js env var, Dec 2026) -- same active-
      // tab/"Show all tabs" exceptions as the empty-tab rule above, so a
      // hidden tab still reappears the moment it's switched to or "Show
      // all tabs" is ticked.
      if (hiddenTabLabels.includes(t.label) && !isActive && !showAllTabsChecked) return '';
      const activeClass = isActive ? ' rmmf-tab--active' : '';
      const colorClass = t.colorClass ? ` ${t.colorClass}` : '';
      return `<button type="button" class="rmmf-tab${activeClass}${colorClass}" data-tab-key="${t.key}">${escapeHtml(t.label)} (${count})</button>`;
    }).join('');
    // Filing (AUTO_ATTACH_MAILBOX, Dec 2026) -- rendered last, outside
    // HDM_TABS since it's a separate mailbox's own queue, not a content
    // classification of `messages` like every other tab here, but
    // otherwise follows the exact same "hide when empty" rule as those
    // (by request, Dec 2026 -- previously always shown regardless of
    // count).
    const filingCount = lastFilingMessages ? lastFilingMessages.length : 0;
    const filingActiveClass = activeTab === 'filing' ? ' rmmf-tab--active' : '';
    const filingHiddenByConfig = hiddenTabLabels.includes('Filing');
    const filingNeverHide = neverHideTabLabels.includes('Filing');
    const filingTabHtml =
      ((filingCount === 0 && !filingNeverHide) || filingHiddenByConfig) && activeTab !== 'filing' && !showAllTabsChecked
        ? ''
        : `<button type="button" class="rmmf-tab${filingActiveClass} hdm-tab--filing" data-tab-key="filing">Filing (${filingCount})</button>`;
    // My Mail (Dec 2026) -- rendered right after Filing, by request. Same
    // hide-when-empty rule as every other tab (HELPDESK_TABS_NEVER_HIDE
    // included) -- "My Mail" just stays always-visible once added there.
    // An error (lastMyMailMessages === null) is NEVER treated as "empty"
    // here -- it shows "(!)" and is never auto-hidden, so a broken folder
    // lookup stays visibly wrong instead of silently reading as "(0)".
    const myMailErrored = lastMyMailMessages === null;
    const myMailCount = lastMyMailMessages ? lastMyMailMessages.length : 0;
    const myMailActiveClass = activeTab === 'myMail' ? ' rmmf-tab--active' : '';
    const myMailHiddenByConfig = hiddenTabLabels.includes('My Mail');
    const myMailNeverHide = neverHideTabLabels.includes('My Mail');
    const myMailTabHtml =
      !myMailErrored && (myMailCount === 0 && !myMailNeverHide || myMailHiddenByConfig) && activeTab !== 'myMail' && !showAllTabsChecked
        ? ''
        : `<button type="button" class="rmmf-tab${myMailActiveClass} hdm-tab--mymail" data-tab-key="myMail">My Mail (${myMailErrored ? '!' : myMailCount})</button>`;
    // Junk Mail (by request, Dec 2026) -- same "separate dataset entirely,
    // same hide-when-empty rule" shape as Filing/My Mail above.
    const junkErrored = lastJunkMessages === null;
    const junkCount = lastJunkMessages ? lastJunkMessages.length : 0;
    const junkActiveClass = activeTab === 'junk' ? ' rmmf-tab--active' : '';
    const junkHiddenByConfig = hiddenTabLabels.includes('Junk');
    const junkNeverHide = neverHideTabLabels.includes('Junk');
    const junkTabHtml =
      !junkErrored && (junkCount === 0 && !junkNeverHide || junkHiddenByConfig) && activeTab !== 'junk' && !showAllTabsChecked
        ? ''
        : `<button type="button" class="rmmf-tab${junkActiveClass} hdm-tab--junk" data-tab-key="junk">Junk (${junkErrored ? '!' : junkCount})</button>`;
    tabsEl.innerHTML = `${tabsHtml}<label class="hdm-tabs-show-all"><input type="checkbox" id="hdm-show-all-tabs"${showAllTabsChecked ? ' checked' : ''}> Show all tabs</label>${filingTabHtml}${myMailTabHtml}${junkTabHtml}`;
    tabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tabKey;
        renderResults(lastMessages, lastMailbox);
        if (activeTab === 'filing' || activeTab === 'myMail' || activeTab === 'junk') return;
        // Also pull fresh Who/Categories/Flag/Ticket for the tab just
        // switched to, rather than waiting for the next scheduled quick-
        // refresh tick (by request, Dec 2026 -- "or on a tab that a user
        // moves to"). Fire-and-forget: renderResults above already shows
        // the (possibly slightly stale) cached data immediately: this
        // re-renders again once the fresh pull lands.
        quickRefreshFields();
      });
    });
    tabsEl.querySelector('#hdm-show-all-tabs').addEventListener('change', (e) => {
      showAllTabsChecked = e.target.checked;
      renderTabs(messages);
    });
  }

  // Filing tab's own data source (AUTO_ATTACH_MAILBOX) -- a separate
  // fetch from the main Inbox's /messages, called alongside it from
  // loadMessages() below. Throws on failure; the caller decides what
  // that means for the rest of the page (never blocks the main Inbox).
  async function loadFilingMessages() {
    const res = await fetch('/api/helpdesk-mailbox/filing-messages');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    lastFilingMessages = data.messages;
    lastFilingMailbox = data.mailboxes;
    lastFilingError = null;
  }

  // Filing's own "Send to Ticket", automatically, for anything that
  // already has a validly-formatted ticket number (by request, Dec 2026:
  // "on a refresh, can we do a quick check of the Filing tab and
  // automatically 'Send to Ticket' for any item with a valid ticket on
  // that tab (in that mailbox) ONLY") -- scoped to Filing's own messages
  // only, same as the manual button; the main Inbox/My Mail tabs are
  // untouched. A ticket number that LOOKS validly formatted but doesn't
  // match a real Autotask ticket is rejected server-side (404, same as
  // the manual button) -- left in place, logged, not alerted (nobody's
  // watching a button for this one). Run sequentially, not in parallel --
  // same "never fire several Autotask calls at once" reasoning the rest
  // of this app follows; each send-to-ticket call already makes several
  // Autotask calls of its own (ticket lookup, note create, attachment
  // uploads). Off unless server.js's own AUTO_ATTACH_AUTO_FILING=ON (by
  // request, Dec 2026) -- checked via /mailbox-config, same cached-once
  // call the auto-refresh interval below already uses; server.js also
  // rejects `auto: true` on its own if this is off, so a stale page can't
  // run it behind that setting's back either.
  async function autoFileValidFilingTickets() {
    const cfg = await ensureMailboxConfig().catch(() => null);
    if (!cfg?.autoFilingEnabled) return;
    const candidates = (lastFilingMessages || []).filter((m) => isValidTicketNumber(m.ticket));
    for (const m of candidates) {
      try {
        const res = await fetch(`/api/helpdesk-mailbox/filing-messages/${encodeURIComponent(m.id)}/send-to-ticket`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketNumber: m.ticket,
            internetMessageId: m.internetMessageId || null,
            subject: m.subject || null,
            fromAddress: m.fromAddress || null,
            auto: true,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          console.error(`Helpdesk Inbound: Filing -- auto Send to Ticket skipped for "${m.subject}" (${m.ticket}): ${data.error || res.status}`);
          continue;
        }
        lastFilingMessages = (lastFilingMessages || []).filter((x) => x.id !== m.id);
        if (data.attachments?.failed?.length || !data.moved) {
          console.error(`Helpdesk Inbound: Filing -- auto-filed "${m.subject}" to ticket ${data.ticketNumber}, but with issues:`, data.attachments?.failed, data.moved);
        }
        // at.close, non-internal sender (Dec 2026) -- fell back to
        // add-only rather than closing; the ticket note already says so,
        // but this is worth a console flag too since it's a silent
        // behavioural downgrade from what the row implied it would do.
        if (data.closeSkippedReason === 'external_sender') {
          console.error(`Helpdesk Inbound: Filing -- "${m.subject}" was NOT auto-closed (sent via at.close but not from an internal sender). Added to ticket ${data.ticketNumber} only -- review manually.`);
        }
      } catch (err) {
        console.error(`Helpdesk Inbound: Filing -- auto Send to Ticket failed for "${m.subject}" (${m.ticket}):`, err.message);
      }
    }
  }

  // My Mail tab's own data source (the signed-in technician's own
  // mailbox) -- same "separate fetch, throws on failure, caller decides"
  // shape as loadFilingMessages() above.
  async function loadMyMailMessages() {
    const res = await fetch('/api/helpdesk-mailbox/my-mail-messages');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    lastMyMailMessages = data.messages;
    lastMyMailError = null;
    lastMyMailFolderInfo = {
      folderName: data.folderName,
      folderTotalItemCount: data.folderTotalItemCount,
      folderUnreadItemCount: data.folderUnreadItemCount,
    };
  }

  // Junk Mail tab's own data source -- same "separate fetch, throws on
  // failure, caller decides" shape as loadFilingMessages()/
  // loadMyMailMessages() above.
  async function loadJunkMessages() {
    const res = await fetch('/api/helpdesk-mailbox/junk-messages');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    lastJunkMessages = data.messages;
    lastJunkError = null;
  }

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
          console.error('Helpdesk Inbound: failed to load destinations:', err);
          return null;
        }),
        // Also best-effort -- categories just render in the neutral pill
        // style if this fails.
        ensureCategoryColours().catch((err) => {
          console.error('Helpdesk Inbound: failed to load category colours:', err);
          return null;
        }),
        // Also best-effort -- the "Set Categories" popup just shows
        // nothing until this loads if it fails first try (clicking the
        // cell re-fetches, see openSetCategoriesModal()).
        ensureAllCategories().catch((err) => {
          console.error('Helpdesk Inbound: failed to load the category list:', err);
          return null;
        }),
        // Also best-effort -- a category just stays outline-only (never
        // wrong, just less emphasised) if this fails.
        ensureActionCategories().catch((err) => {
          console.error('Helpdesk Inbound: failed to load the action-required category list:', err);
          return null;
        }),
        // Filing tab (AUTO_ATTACH_MAILBOX, Dec 2026) -- loaded/refreshed
        // alongside the main Inbox every time, by request ("when a load
        // or refresh of the Helpdesk Inbound page occurs"). Best-effort,
        // same reasoning as the others above: if this mailbox isn't
        // configured/reachable yet, the main Inbox still loads fine --
        // the Filing tab just shows an error instead of a list.
        loadFilingMessages()
          .then(() => autoFileValidFilingTickets())
          .catch((err) => {
            console.error('Helpdesk Inbound: failed to load Filing messages:', err);
            lastFilingMessages = null;
            lastFilingError = err.message;
          }),
        // My Mail tab (Dec 2026) -- same "load alongside the main Inbox,
        // best-effort" reasoning as Filing above.
        loadMyMailMessages().catch((err) => {
          console.error('Helpdesk Inbound: failed to load My Mail messages:', err);
          lastMyMailMessages = null;
          lastMyMailError = err.message;
        }),
        // Junk Mail tab -- same "load alongside the main Inbox, best-
        // effort" reasoning as Filing/My Mail above.
        loadJunkMessages().catch((err) => {
          console.error('Helpdesk Inbound: failed to load Junk Mail messages:', err);
          lastJunkMessages = null;
          lastJunkError = err.message;
        }),
        // HELPDESK_TABS_HIDER/HELPDESK_TABS_NEVER_HIDE (server.js) -- also
        // best-effort: a tab just keeps its default hide-when-empty
        // behaviour if this fails.
        ensureMailboxConfig()
          .then((cfg) => {
            hiddenTabLabels = Array.isArray(cfg?.hiddenTabLabels) ? cfg.hiddenTabLabels : [];
            neverHideTabLabels = Array.isArray(cfg?.neverHideTabLabels) ? cfg.neverHideTabLabels : [];
          })
          .catch((err) => {
            console.error('Helpdesk Inbound: failed to load mailbox config:', err);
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

  // Sort/filter (by request, Dec 2026) -- a filter-row text input keeps
  // its focus/cursor across a re-render via this tiny restore, same
  // reasoning as not splitting thead/tbody rendering below: a FULL
  // rebuild on every keystroke is simplest and safest (no risk of
  // accumulating duplicate listeners the way a partial tbody-only patch
  // would need careful bookkeeping to avoid), debounced so rapid typing
  // doesn't thrash the DOM, with focus explicitly restored afterward.
  let hdmFocusedFilterKey = null;
  let hdmFocusedSelectionStart = null;
  function hdmDebounce(fn, ms) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }
  const hdmRerenderDebounced = hdmDebounce(() => renderResults(lastMessages, lastMailbox), 250);

  function renderResults(messages, mailbox) {
    // No separate message-count text any more -- the "All" tab's own
    // "(N)" label covers it now that tabs have counts (by request).
    renderTabs(messages);
    resultsEl.innerHTML = '';
    // Filing (AUTO_ATTACH_MAILBOX) is a separate dataset entirely --
    // never goes through messageMatchesTab()/hdmFilterMessages() below,
    // those all operate on the main Inbox's own `messages`.
    if (activeTab === 'filing') {
      renderFilingResults();
      return;
    }
    // My Mail -- same "separate dataset entirely" reasoning as Filing
    // above.
    if (activeTab === 'myMail') {
      renderMyMailResults();
      return;
    }
    // Junk Mail -- same "separate dataset entirely" reasoning as Filing/
    // My Mail above.
    if (activeTab === 'junk') {
      renderJunkResults();
      return;
    }
    if (messages.length === 0) {
      resultsEl.innerHTML = '<p class="status">Inbox is empty.</p>';
      return;
    }
    const tabVisible = messages.filter((m) => messageMatchesTab(m, activeTab));
    if (tabVisible.length === 0) {
      resultsEl.innerHTML = '<p class="status">No messages on this tab.</p>';
      return;
    }
    const visible = hdmSortMessages(hdmFilterMessages(tabVisible));
    const tableGroup = buildTableGroup(visible, tabVisible.length);
    resultsEl.appendChild(tableGroup);
    wireSelectionAndMoves(tableGroup, visible);
    wireSortAndFilters(tableGroup);
    if (hdmFocusedFilterKey) {
      const input = tableGroup.querySelector(`[data-filter-key="${hdmFocusedFilterKey}"]`);
      if (input && input.tagName !== 'SELECT') {
        input.focus();
        if (hdmFocusedSelectionStart != null) input.setSelectionRange(hdmFocusedSelectionStart, hdmFocusedSelectionStart);
      }
    }
  }

  // Filing tab (AUTO_ATTACH_MAILBOX, Dec 2026) -- own columns (Received,
  // From, Who, Ticket, Subject, Send to Ticket), own selection/send
  // wiring, deliberately much simpler than the main table above (no
  // sort/filter row, no Move column, no Categories/Flag/Learned/Files --
  // none of that applies to a separate mailbox that's only ever passed
  // through here on its way to a ticket).
  function renderFilingResults() {
    if (lastFilingMessages === null) {
      resultsEl.innerHTML = `<p class="status error">Error: ${escapeHtml(lastFilingError || 'Failed to load the Filing mailbox.')}</p>`;
      return;
    }
    if (lastFilingMessages.length === 0) {
      resultsEl.innerHTML = '<p class="status">No emails in the Filing mailbox.</p>';
      return;
    }
    const visible = filingWhoFilter
      ? lastFilingMessages.filter((m) => (m.who || '').toLowerCase().includes(filingWhoFilter.toLowerCase()))
      : lastFilingMessages;
    if (visible.length === 0) {
      resultsEl.innerHTML = '<p class="status">No emails match the Who filter.</p>';
      return;
    }
    const tableGroup = buildFilingTableGroup(visible);
    resultsEl.appendChild(tableGroup);
    wireFilingSelectionAndSend(tableGroup, visible);
  }

  // Mailbox badge (Dec 2026, "we are going to need to know which emails
  // are from which mailbox") -- every row, regardless of whether a
  // ticket number is present yet, so a tech working an unmatched
  // at.close email sees its close intent before clicking anything.
  function filingMailboxBadgeHtml(m) {
    const modifier = m.isCloseSource ? ' hdm-filing-mailbox-badge--close' : '';
    // Drop a leading "AT " (by request, Dec 2026) -- just the pill text,
    // server-side labels used in ticket notes/errors keep the full name.
    const text = (m.mailboxLabel || m.mailbox || '').replace(/^AT\s+/i, '');
    return `<span class="hdm-filing-mailbox-badge${modifier}">${escapeHtml(text)}</span>`;
  }

  function filingMessageRowHtml(m) {
    const createBtnLabel = m.isCloseSource ? '+ Close' : '+';
    const sendBtnLabel = m.isCloseSource ? 'Send & Close' : 'Send to Ticket';
    return `
      <tr>
        <td class="hdm-nowrap">${escapeHtml(formatReceived(m.receivedDateTime))}</td>
        <td>${filingMailboxBadgeHtml(m)}</td>
        <td>${fromHtml(m)}</td>
        <td>${toHtml(m)}</td>
        <td>${escapeHtml(m.client?.companyName) || '—'}</td>
        <td class="hdm-col-center">${whoButtonHtml(m)}</td>
        <td class="hdm-ticket-cell">
          <input type="text" class="hdm-ticket-input hdm-filing-ticket-input" data-id="${escapeHtml(m.id)}" value="${escapeHtml(m.ticket || '')}" placeholder="—" />
          <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-filing-create-ticket-btn" data-id="${escapeHtml(m.id)}" title="Create/Add to Ticket">${escapeHtml(createBtnLabel)}</button>
          <button type="button" class="button-link button-link--small hdm-open-ticket-btn" data-id="${escapeHtml(m.id)}" title="Open Ticket in Autotask"${isValidTicketNumber(m.ticket) ? '' : ' hidden'}>&#8599;</button>
        </td>
        <td class="hdm-col-subject hdm-subject-cell" data-id="${escapeHtml(m.id)}">${escapeHtml(m.subject) || '—'}</td>
        <td class="hdm-col-center"><input type="checkbox" class="hdm-filing-row-select" data-id="${escapeHtml(m.id)}"${filingBulkSelectEligible(m.ticket, m.client) ? '' : ' disabled'} /></td>
        <td class="hdm-col-center">
          <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-send-to-ticket-btn" data-id="${escapeHtml(m.id)}"${isValidTicketNumber(m.ticket) ? '' : ' hidden'}>${escapeHtml(sendBtnLabel)}</button>
        </td>
        <td class="hdm-col-center hdm-nowrap">${filingActionsHtml(m)}</td>
      </tr>`;
  }

  // Filing/My Mail's own small Actions cell (by request, Dec 2026 --
  // "The Filing and My Mail tabs need these buttons": No Action (moves
  // the email to Deleted Items -- see server.js's own /filing-messages/
  // :id/delete and /my-mail-messages/:id/delete, Filing resolving to
  // whichever of its two source mailboxes the row is actually in) and
  // Open Email (downloads the real .eml, same convention as the main
  // Inbox tab's own downloadEmlButtonHtml()/.hdm-download-eml-btn, just
  // against each tab's own /eml route). Deliberately NOT the main tab's
  // full DONE/NO Act/OK/Invoice set -- confirmed first ("oh yeah ... that
  // was silly of me"): neither Filing's two source mailboxes nor any
  // individual technician's own mailbox (My Mail) has those folders, so
  // only this one destination (a well-known Graph folder id, no lookup
  // needed) was actually asked for.
  function filingActionsHtml(m) {
    const emlUrl = `/api/helpdesk-mailbox/filing-messages/${encodeURIComponent(m.id)}/eml?subject=${encodeURIComponent(m.subject || '')}`;
    return `
      <button type="button" class="hdm-move-btn hdm-move-btn--grey hdm-filing-no-action-btn" data-id="${escapeHtml(m.id)}" title="Move to Deleted Items">No Action</button>
      <a class="hdm-learn-btn hdm-download-eml-btn" href="${escapeHtml(emlUrl)}" title="Download this email (.eml) to open in your mail app">✉️</a>
    `;
  }

  function buildFilingTableGroup(messages) {
    const group = document.createElement('div');
    group.className = 'resource-group hdm-table-wrap';
    const rowsHtml = messages.map(filingMessageRowHtml).join('');
    group.innerHTML = `
      <table class="hdm-table">
        <thead>
          <tr class="hdm-bulk-row">
            <th colspan="9" class="hdm-bulk-bar-count">No messages selected</th>
            <th class="hdm-col-center"><button type="button" class="button-link button-link--small refresh-button--emphasis hdm-filing-bulk-send-btn" disabled>Send to Ticket</button></th>
            <th></th>
          </tr>
          <tr class="shaded-row">
            <th>Received</th>
            <th>Mailbox</th>
            <th>From</th>
            <th>To</th>
            <th>Client</th>
            <th class="hdm-col-center hdm-nowrap">Who <button type="button" class="hdm-who-popup-me hdm-who-header-me-btn hdm-filing-who-header-me-btn" title="Filter Who to my own first name">Me</button></th>
            <th>Ticket</th>
            <th>Subject</th>
            <th class="hdm-col-center"><input type="checkbox" class="hdm-filing-select-all" title="Select all" /></th>
            <th></th>
            <th class="hdm-col-center">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    `;
    return group;
  }

  // My Mail tab (Dec 2026) -- the signed-in technician's own Inbox. No
  // Who/Categories/Flag/manual-Move concepts (none of those apply to
  // someone's own personal mail here), but Ticket/Create+Append/Ticket
  // Link/Files ARE supported (by request, Dec 2026 -- "Add columns for
  // TO, Ticket, Ticket Create and Append, Ticket Link, Files"), reusing
  // the exact same Create/Append Ticket modal, Ticket column persistence
  // (keyed on internetMessageId, mailbox-agnostic) and Open Ticket button
  // the main Inbox table already has -- just pointed at this message's
  // own /me mailbox via My Mail's own routes (see openCreateTicketModal's
  // own `opts` and getMyMailBodyPreviewText above). Create/Append Ticket
  // ALSO moves the email afterward, within the technician's own mailbox
  // (settled Dec 2026, after a cross-mailbox copy+delete attempt into the
  // shared Helpdesk mailbox proved unworkable -- Graph's MIME-import
  // always creates a Draft, with no reliable way to clear that flag):
  // Source Inbox/<HELPDESK_MY_MAIL_FOLDER>, Destination that same name
  // plus "-Filed" (auto-created, no separate env var). Only real
  // simplification vs. the main Inbox: no category tagging after a
  // ticket action (there's no Categories column here to reflect it).
  // Subject is ALSO a direct link to the real message in Outlook on the
  // web (webLink, from Graph).
  // Junk Mail tab (by request, Dec 2026: "let's see if we can display the
  // Junk Mail on a new Tab"), with its own action buttons (Dec 2026):
  // Not Junk, Block Sender, Block Domain. "Never Block" was dropped --
  // Graph has no Safe/Blocked Senders API at all (confirmed live
  // research), so there was nothing real to build there. Block Sender/
  // Block Domain also delete the current message (by request), so a
  // successful click removes the row same as the other tabs' actions.
  function renderJunkResults() {
    if (lastJunkMessages === null) {
      resultsEl.innerHTML = `<p class="status error">Error: ${escapeHtml(lastJunkError || 'Failed to load the Junk Mail folder.')}</p>`;
      return;
    }
    if (lastJunkMessages.length === 0) {
      resultsEl.innerHTML = '<p class="status">No emails in the Junk Mail folder.</p>';
      return;
    }
    const group = document.createElement('div');
    group.className = 'resource-group hdm-table-wrap';
    const rowsHtml = lastJunkMessages.map(junkMessageRowHtml).join('');
    group.innerHTML = `
      <table class="hdm-table">
        <thead>
          <tr class="hdm-bulk-row">
            <th colspan="5" class="hdm-bulk-bar-count">No messages selected</th>
            <th class="hdm-col-center"><button type="button" class="button-link button-link--small hdm-junk-bulk-delete-btn" disabled>Delete Selected</button></th>
          </tr>
          <tr class="shaded-row">
            <th>Received</th>
            <th>From</th>
            <th>To</th>
            <th>Subject</th>
            <th class="hdm-col-center"><input type="checkbox" class="hdm-junk-select-all" title="Select all" /></th>
            <th class="hdm-col-center">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    `;
    resultsEl.appendChild(group);
    wireJunkRowActions(group);
  }

  function junkMessageRowHtml(m) {
    return `
      <tr>
        <td class="hdm-nowrap">${escapeHtml(formatReceived(m.receivedDateTime))}</td>
        <td>${fromHtml(m)}</td>
        <td>${toHtml(m)}</td>
        <td class="hdm-col-subject hdm-subject-cell">${escapeHtml(m.subject) || '—'}${m.hasAttachments ? ' &#128206;' : ''}</td>
        <td class="hdm-col-center"><input type="checkbox" class="hdm-junk-row-select" data-id="${escapeHtml(m.id)}" /></td>
        <td class="hdm-col-center hdm-nowrap">
          <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-junk-not-junk-btn" data-id="${escapeHtml(m.id)}">Not Junk</button>
          <button type="button" class="button-link button-link--small hdm-junk-block-btn" data-id="${escapeHtml(m.id)}">Block</button>
        </td>
      </tr>`;
  }

  // Junk Mail's own action wiring -- same showMoveConfirmPopup()
  // confirm-before-acting convention Filing's Send to Ticket uses, and
  // the same "remove the row on success" treatment Filing's sendOne()
  // uses, since all three actions here either move or delete the
  // message server-side.
  function wireJunkRowActions(group) {
    const rowCheckboxes = () => [...group.querySelectorAll('.hdm-junk-row-select')];
    const selectAllBox = group.querySelector('.hdm-junk-select-all');
    const bulkDeleteBtn = group.querySelector('.hdm-junk-bulk-delete-btn');
    const bulkCountText = group.querySelector('.hdm-bulk-bar-count');

    function updateJunkSelectionState() {
      const boxes = rowCheckboxes();
      const checked = boxes.filter((cb) => cb.checked);
      if (bulkCountText) {
        bulkCountText.textContent = checked.length === 0 ? 'No messages selected' : `${checked.length} selected`;
      }
      if (bulkDeleteBtn) bulkDeleteBtn.disabled = checked.length === 0;
      if (selectAllBox) {
        selectAllBox.checked = boxes.length > 0 && checked.length === boxes.length;
        selectAllBox.indeterminate = checked.length > 0 && checked.length < boxes.length;
      }
    }

    selectAllBox?.addEventListener('change', () => {
      rowCheckboxes().forEach((cb) => (cb.checked = selectAllBox.checked));
      updateJunkSelectionState();
    });
    rowCheckboxes().forEach((cb) => cb.addEventListener('change', updateJunkSelectionState));

    async function runJunkAction(btn, m, path, body, successNote, runningLabel) {
      const row = btn.closest('tr');
      const originalLabel = btn.textContent;
      row.querySelectorAll('button').forEach((el) => (el.disabled = true));
      btn.textContent = runningLabel || 'Working...';
      try {
        const res = await fetch(`/api/helpdesk-mailbox/junk-messages/${encodeURIComponent(m.id)}/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        lastJunkMessages = (lastJunkMessages || []).filter((x) => x.id !== m.id);
        row.remove();
        updateJunkSelectionState();
        if (successNote) alert(successNote(data));
        if ((lastJunkMessages || []).length === 0) renderResults(lastMessages, lastMailbox);
      } catch (err) {
        row.querySelectorAll('button').forEach((el) => (el.disabled = false));
        btn.textContent = originalLabel;
        alert(`Error: ${err.message}`);
      }
    }
    group.querySelectorAll('.hdm-junk-not-junk-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = (lastJunkMessages || []).find((x) => x.id === btn.dataset.id);
        if (!m) return;
        runJunkAction(btn, m, 'not-junk', null, null, 'Marking...');
      });
    });
    // One "Block" button (by request, Dec 2026 -- "one Block button
    // where there's then a choice of sender or domain") -- the popup
    // itself asks which, rather than two separate buttons each
    // confirming one predetermined choice.
    group.querySelectorAll('.hdm-junk-block-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = (lastJunkMessages || []).find((x) => x.id === btn.dataset.id);
        if (!m || !m.fromAddress) return;
        const domain = m.fromAddress.split('@')[1] || m.fromAddress;
        showTwoChoicePopup(btn, `Block this message's <strong>${escapeHtml(m.fromAddress)}</strong> -- by sender or by whole domain? Future matching email will be routed straight to Junk, and this message will be deleted.`, [
          {
            label: 'Block Sender',
            colorClassName: 'hdm-move-btn--yellow',
            onConfirm: () => runJunkAction(btn, m, 'block-sender', { fromAddress: m.fromAddress }, null, 'Blocking...'),
          },
          {
            label: 'Block Domain',
            colorClassName: 'hdm-move-btn--yellow',
            onConfirm: () => runJunkAction(btn, m, 'block-domain', { fromAddress: m.fromAddress }, (data) => `Blocked domain ${data.domain || domain}.`, 'Blocking...'),
          },
        ]);
      });
    });

    // Bulk delete (by request, Dec 2026 -- "multi-select and delete") --
    // same /delete route Block Sender/Block Domain already use on the
    // CURRENT message, just exposed on its own so a batch can be cleared
    // out without blocking anyone. Run one at a time, not in parallel --
    // this is still against the one shared app-only Graph credential
    // every other call in this file already shares, same reasoning as
    // the Autotask thread-threshold rule elsewhere on this dashboard.
    bulkDeleteBtn?.addEventListener('click', () => {
      const ids = rowCheckboxes()
        .filter((cb) => cb.checked)
        .map((cb) => cb.dataset.id);
      if (ids.length === 0) return;
      showMoveConfirmPopup(
        bulkDeleteBtn,
        `Delete ${ids.length} selected message${ids.length === 1 ? '' : 's'}?`,
        'hdm-move-btn--yellow',
        async () => {
          bulkDeleteBtn.disabled = true;
          const originalLabel = bulkDeleteBtn.textContent;
          let failed = 0;
          for (const id of ids) {
            bulkDeleteBtn.textContent = `Deleting... (${ids.indexOf(id) + 1}/${ids.length})`;
            try {
              const res = await fetch(`/api/helpdesk-mailbox/junk-messages/${encodeURIComponent(id)}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
              lastJunkMessages = (lastJunkMessages || []).filter((x) => x.id !== id);
              group.querySelector(`.hdm-junk-row-select[data-id="${CSS.escape(id)}"]`)?.closest('tr')?.remove();
            } catch (err) {
              failed += 1;
              console.error(`Helpdesk Inbound: failed to delete Junk message ${id}:`, err.message);
            }
          }
          bulkDeleteBtn.textContent = originalLabel;
          updateJunkSelectionState();
          if (failed > 0) alert(`Deleted ${ids.length - failed} of ${ids.length}. ${failed} failed -- see the browser console for details.`);
          if ((lastJunkMessages || []).length === 0) renderResults(lastMessages, lastMailbox);
        },
        'Delete'
      );
    });
  }

  function renderMyMailResults() {
    if (lastMyMailMessages === null) {
      resultsEl.innerHTML = `<p class="status error">Error: ${escapeHtml(lastMyMailError || 'Failed to load your mailbox.')}</p>`;
      return;
    }
    if (lastMyMailMessages.length === 0) {
      const info = lastMyMailFolderInfo;
      // Graph itself says the matched folder has items, yet the message
      // list came back empty -- a real mismatch worth surfacing plainly
      // (e.g. the matched "Dashboard" isn't the one actually holding mail),
      // rather than reading as a plain "nothing here".
      if (info && info.folderTotalItemCount > 0) {
        resultsEl.innerHTML = `<p class="status error">Mismatch: Graph reports ${info.folderTotalItemCount} item(s) (${info.folderUnreadItemCount} unread) in the "${escapeHtml(info.folderName)}" folder it matched, but the message list itself came back empty. This folder may not be the one you're looking at in Outlook -- check for more than one folder with this name, or that it's a direct child of Inbox.</p>`;
        return;
      }
      resultsEl.innerHTML = `<p class="status">Your inbox is empty${info?.folderName ? ` (folder: "${escapeHtml(info.folderName)}")` : ''}.</p>`;
      return;
    }
    const group = document.createElement('div');
    group.className = 'resource-group hdm-table-wrap';
    const rowsHtml = lastMyMailMessages.map(myMailMessageRowHtml).join('');
    group.innerHTML = `
      <table class="hdm-table">
        <thead>
          <tr class="hdm-bulk-row">
            <th colspan="7" class="hdm-bulk-bar-count">
              <span class="hdm-mymail-bulk-count-text">No messages selected</span>
              <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-mymail-bulk-append-btn" disabled>Append to Ticket</button>
            </th>
            <th></th>
          </tr>
          <tr class="shaded-row">
            <th>Received</th>
            <th>From</th>
            <th>To</th>
            <th>Client</th>
            <th><input type="checkbox" class="hdm-mymail-select-all" title="Select all" /> Ticket</th>
            <th>Subject</th>
            <th class="hdm-col-center">Files</th>
            <th class="hdm-col-center">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    `;
    resultsEl.appendChild(group);
    wireMyMailRowActions(group);
  }

  function myMailMessageRowHtml(m) {
    const subjectText = escapeHtml(m.subject) || '(no subject)';
    const subjectHtml = m.webLink
      ? `<a href="${escapeHtml(m.webLink)}" target="_blank" rel="noopener noreferrer">${subjectText}</a>`
      : subjectText;
    return `
      <tr${m.isRead ? '' : ' class="hdm-mymail-unread"'}>
        <td class="hdm-nowrap">${escapeHtml(formatReceived(m.receivedDateTime))}</td>
        <td>${escapeHtml(m.fromName || m.fromAddress) || '—'}</td>
        <td>${toHtml(m)}</td>
        <td>${escapeHtml(m.client?.companyName) || '—'}</td>
        <td class="hdm-ticket-cell">
          <input type="text" class="hdm-ticket-input hdm-mymail-ticket-input" data-id="${escapeHtml(m.id)}" value="${escapeHtml(m.ticket || '')}" placeholder="—" />
          <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-mymail-create-ticket-btn" data-id="${escapeHtml(m.id)}" title="Create/Add to Ticket">+</button>
          <button type="button" class="button-link button-link--small hdm-open-ticket-btn" data-id="${escapeHtml(m.id)}" title="Open Ticket in Autotask"${isValidTicketNumber(m.ticket) ? '' : ' hidden'}>&#8599;</button>
          <input type="checkbox" class="hdm-mymail-bulk-checkbox" data-id="${escapeHtml(m.id)}" title="Select for bulk Append to Ticket"${isValidTicketNumber(m.ticket) ? '' : ' hidden'} />
        </td>
        <td class="hdm-col-subject hdm-subject-cell" data-id="${escapeHtml(m.id)}">${subjectHtml}${m.hasAttachments ? ' &#128206;' : ''}</td>
        <td class="hdm-col-center">${attachmentsHtml(m.attachmentNames)}</td>
        <td class="hdm-col-center hdm-nowrap">${myMailActionsHtml(m)}</td>
      </tr>`;
  }

  // My Mail's own Actions cell -- same No Action (Deleted Items)/Open
  // Email pair as Filing's own filingActionsHtml() above, just against
  // /my-mail-messages' own routes (the signed-in technician's own
  // mailbox, via /me).
  function myMailActionsHtml(m) {
    const emlUrl = `/api/helpdesk-mailbox/my-mail-messages/${encodeURIComponent(m.id)}/eml?subject=${encodeURIComponent(m.subject || '')}`;
    return `
      <button type="button" class="hdm-move-btn hdm-move-btn--grey hdm-mymail-no-action-btn" data-id="${escapeHtml(m.id)}" title="Move to Deleted Items">No Action</button>
      <a class="hdm-learn-btn hdm-download-eml-btn" href="${escapeHtml(emlUrl)}" title="Download this email (.eml) to open in your mail app">✉️</a>
    `;
  }

  // My Mail's own Ticket column/Create+Append/Open Ticket wiring --
  // mirrors wireSelectionAndMoves()'s own ticket-input/open-ticket-button
  // handling (same save-on-blur-or-Enter, same live validity toggle for
  // the Open button), kept separate since it looks messages up in
  // lastMyMailMessages, not the main Inbox's own `messages` array, and
  // opens the Create/Append modal pointed at My Mail's own routes.
  function wireMyMailRowActions(group) {
    group.querySelectorAll('.hdm-mymail-ticket-input').forEach((input) => {
      const row = input.closest('tr');
      const openBtn = row?.querySelector('.hdm-open-ticket-btn');
      const bulkBox = row?.querySelector('.hdm-mymail-bulk-checkbox');
      // The bulk checkbox tracks the same live/saved validity the Open
      // button already does -- a ticket number typed in but not yet
      // valid (or cleared) can't be bulk-appended to, same reasoning as
      // Open not showing for it. Unchecking+updating when it's hidden
      // mid-edit stops a stale selection surviving an edit that made the
      // row no longer eligible.
      const syncBulkBox = (valid) => {
        if (!bulkBox) return;
        bulkBox.hidden = !valid;
        if (!valid && bulkBox.checked) {
          bulkBox.checked = false;
          bulkBox.dispatchEvent(new Event('change'));
        }
      };
      input.addEventListener('input', () => {
        const valid = isValidTicketNumber(input.value);
        if (openBtn) openBtn.hidden = !valid;
        syncBulkBox(valid);
      });
      const saveTicket = async () => {
        const m = lastMyMailMessages.find((x) => x.id === input.dataset.id);
        if (!m) return;
        const value = input.value.trim();
        if (value === (m.ticket || '')) return;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/ticket`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket: value, internetMessageId: m.internetMessageId || null }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          m.ticket = data.ticket;
          input.value = data.ticket;
          const valid = isValidTicketNumber(data.ticket);
          if (openBtn) openBtn.hidden = !valid;
          syncBulkBox(valid);
        } catch (err) {
          alert(`Error saving ticket: ${err.message}`);
          input.value = m.ticket || '';
          const valid = isValidTicketNumber(m.ticket);
          if (openBtn) openBtn.hidden = !valid;
          syncBulkBox(valid);
        }
      };
      input.addEventListener('blur', saveTicket);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
      });
    });

    group.querySelectorAll('.hdm-open-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const row = btn.closest('tr');
        const input = row?.querySelector('.hdm-mymail-ticket-input');
        const number = input?.value.trim();
        if (!isValidTicketNumber(number)) return;
        btn.disabled = true;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/ticket-url?number=${encodeURIComponent(number)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          window.open(data.url, '_blank', 'noopener,width=1200,height=900');
        } catch (err) {
          alert(`Error opening ticket: ${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });
    });

    group.querySelectorAll('.hdm-mymail-create-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = lastMyMailMessages.find((x) => x.id === btn.dataset.id);
        if (m) {
          openCreateTicketModal(m, {
            routePrefix: '/api/helpdesk-mailbox/my-mail-messages',
            getBodyPreview: getMyMailBodyPreviewText,
          });
        }
      });
    });

    // Subject hover -- same behaviour as the main Inbox/Filing tabs' own
    // .hdm-subject-cell wiring, just via getMyMailBodyPreviewText() since
    // My Mail messages live in the signed-in technician's own /me mailbox.
    group.querySelectorAll('.hdm-subject-cell').forEach((cell) => {
      let hoverTimer = null;
      let isHovering = false;
      cell.addEventListener('mouseenter', () => {
        isHovering = true;
        hoverTimer = setTimeout(async () => {
          if (!isHovering) return;
          const m = lastMyMailMessages.find((x) => x.id === cell.dataset.id);
          if (!m) return;
          if (bodyPreviewCache.has(m.id)) {
            showBodyPreviewPopup(cell, bodyPreviewCache.get(m.id));
            return;
          }
          showBodyPreviewPopup(cell, 'Loading email...');
          try {
            const fullText = await getMyMailBodyPreviewText(m);
            if (isHovering) showBodyPreviewPopup(cell, fullText);
          } catch (err) {
            if (isHovering) showBodyPreviewPopup(cell, `Error loading email: ${err.message}`);
          }
        }, 350);
      });
      cell.addEventListener('mouseleave', () => {
        isHovering = false;
        if (hoverTimer) clearTimeout(hoverTimer);
      });
    });

    // Bulk Append to Ticket (by request, Dec 2026) -- a checkbox only
    // ever shows on a row whose Ticket column already holds a validly
    // formatted number (syncBulkBox() above keeps that true live, not
    // just on initial render), since "Append" only makes sense against
    // an existing ticket -- there's no bulk Create here, every row
    // targets its OWN already-set ticket number, not one shared
    // destination like the main Inbox's bulk Move row.
    const bulkCheckboxes = () => [...group.querySelectorAll('.hdm-mymail-bulk-checkbox:not([hidden])')];
    const selectAllBox = group.querySelector('.hdm-mymail-select-all');
    const bulkAppendBtn = group.querySelector('.hdm-mymail-bulk-append-btn');
    const bulkCountText = group.querySelector('.hdm-mymail-bulk-count-text');

    function updateMyMailSelectionState() {
      const boxes = bulkCheckboxes();
      const checked = boxes.filter((cb) => cb.checked);
      if (bulkCountText) {
        bulkCountText.textContent = checked.length === 0 ? 'No messages selected' : `${checked.length} selected`;
      }
      if (bulkAppendBtn) bulkAppendBtn.disabled = checked.length === 0;
      if (selectAllBox) {
        selectAllBox.checked = boxes.length > 0 && checked.length === boxes.length;
        selectAllBox.indeterminate = checked.length > 0 && checked.length < boxes.length;
      }
    }

    selectAllBox?.addEventListener('change', () => {
      bulkCheckboxes().forEach((cb) => (cb.checked = selectAllBox.checked));
      updateMyMailSelectionState();
    });
    bulkCheckboxes().forEach((cb) => cb.addEventListener('change', updateMyMailSelectionState));

    // Appends ONE message to whatever ticket number is already sitting in
    // its own row (never a shared destination), using the exact same
    // "no change unless explicitly set" defaults the Add to Ticket modal
    // itself opens with before anyone touches a preset or field -- there's
    // no per-message modal in a bulk run to ask about any of that, so
    // every selected email just gets its body added as a note, nothing
    // else on the ticket touched. `silent` mirrors moveOne()'s own
    // convention above: the bulk caller reports one combined failure
    // count instead of one alert per message.
    async function appendOneToTicket(messageId, silent) {
      const m = lastMyMailMessages.find((x) => x.id === messageId);
      if (!m || !isValidTicketNumber(m.ticket)) return false;
      try {
        const note = await getMyMailBodyPreviewText(m).catch((err) => `(Could not load email body: ${err.message})`);
        const res = await fetch(`/api/helpdesk-mailbox/my-mail-messages/${encodeURIComponent(m.id)}/add-to-ticket`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketNumber: m.ticket,
            note,
            additionalNote: '',
            includeAdditionalNoteInDescription: false,
            includeAdditionalNoteInResolution: false,
            status: null,
            priority: null,
            assignedResourceId: null,
            dueDate: null,
            includeAttachments: true,
            presetUsed: null,
            internetMessageId: m.internetMessageId || null,
            subject: m.subject || null,
            fromAddress: m.fromAddress || null,
            categories: m.categories || [],
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return true;
      } catch (err) {
        if (silent) console.error(`Helpdesk Inbound: bulk append failed for message ${messageId}:`, err.message);
        else alert(`Error appending to ticket: ${err.message}`);
        return false;
      }
    }

    bulkAppendBtn?.addEventListener('click', () => {
      const checked = bulkCheckboxes().filter((cb) => cb.checked);
      if (checked.length === 0) return;
      const count = checked.length;
      showMoveConfirmPopup(
        bulkAppendBtn,
        `Append ${count} email${count === 1 ? '' : 's'} to ${count === 1 ? 'its own ticket' : 'their own tickets'}?`,
        'hdm-move-btn--green',
        async () => {
          bulkAppendBtn.disabled = true;
          bulkCheckboxes().forEach((cb) => (cb.disabled = true));
          let failed = 0;
          for (const cb of checked) {
            const ok = await appendOneToTicket(cb.dataset.id, /* silent */ true);
            if (!ok) failed++;
          }
          bulkCheckboxes().forEach((cb) => (cb.disabled = false));
          updateMyMailSelectionState();
          if (failed > 0) {
            alert(`${failed} of ${count} selected email${count === 1 ? '' : 's'} failed to append -- check the console, or try again.`);
          }
        },
        'Append'
      );
    });

    // No Action -- moves to Deleted Items (by request, Dec 2026). Same
    // "remove the row from the list on success" treatment as Filing's
    // own equivalent above.
    group.querySelectorAll('.hdm-mymail-no-action-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('tr');
        const m = lastMyMailMessages.find((x) => x.id === btn.dataset.id);
        if (!m) return;
        showMoveConfirmPopup(btn, 'Move to <strong>Deleted Items</strong>?', 'hdm-move-btn--grey', async () => {
          row.querySelectorAll('button, input, a').forEach((el) => (el.disabled = true));
          try {
            const res = await fetch(`/api/helpdesk-mailbox/my-mail-messages/${encodeURIComponent(m.id)}/delete`, { method: 'POST' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            lastMyMailMessages = lastMyMailMessages.filter((x) => x.id !== m.id);
            row.remove();
            updateMyMailSelectionState();
          } catch (err) {
            row.querySelectorAll('button, input, a').forEach((el) => (el.disabled = false));
            alert(`Error: ${err.message}`);
          }
        });
      });
    });
  }

  // Mirrors wireSelectionAndMoves()'s own checkbox/Who/Ticket wiring
  // (same classes renamed hdm-filing-*, same saveWho()/saveTicket()
  // shape) plus the Send to Ticket action itself, single-row and bulk.
  // Kept separate from wireSelectionAndMoves() rather than merged in --
  // the two tables are never on screen at the same time (activeTab
  // picks one), and Filing has no Move/Categories/Flag/Learned concepts
  // to share.
  function wireFilingSelectionAndSend(group, messages) {
    const selectAll = group.querySelector('.hdm-filing-select-all');
    const rowCheckboxes = () => [...group.querySelectorAll('.hdm-filing-row-select')];
    // "Select All" only ever acts on rows filingBulkSelectEligible()
    // above allows -- the rest are greyed out precisely so they can't
    // be bulk-selected. "Resolved Client" means resolveClientForMessages()
    // on the server found a match off this row's own To/From address or
    // domain (m.client non-null) -- never the ticket-creation cascade's
    // own "previous email in the trail" step, which Filing's Client
    // column doesn't use at all (see that function's own comment in
    // server.js).
    const eligibleCheckboxes = () => rowCheckboxes().filter((cb) => !cb.disabled);
    const bulkSendBtn = group.querySelector('.hdm-filing-bulk-send-btn');

    // A row's own eligibility, ignoring mode-lock below -- read LIVE off
    // its Ticket input (not m.ticket, which is only the last-SAVED
    // value) so this stays correct while someone's mid-edit, same as
    // syncRowControls already relied on before this was factored out.
    function rowBaseEligible(row, m) {
      const ticketValue = row?.querySelector('.hdm-filing-ticket-input')?.value.trim();
      return filingBulkSelectEligible(ticketValue, m?.client);
    }

    // Keeps a single bulk action scoped to ONE Filing mailbox at a time
    // (by request, Dec 2026 -- "if a TICKET item is chosen/ticked first
    // then the CLOSE items checkboxes are disabled and vice-versa"): at.
    // close rows auto-close, at.ticket rows never do, and mixing the two
    // in one bulk batch would make that easy to get wrong. Whichever
    // type gets ticked FIRST locks the other type's (still-unchecked)
    // boxes out until everything's unticked again. Select All stays
    // disabled the whole time nothing's ticked ("The top Select all box
    // is disabled until at least one TICKET or CLOSE row is ticked"),
    // for the same reason it can't yet know which of the two groups it
    // would be selecting.
    function applyModeLock() {
      const boxes = rowCheckboxes();
      const checkedBoxes = boxes.filter((cb) => cb.checked);
      const mode = checkedBoxes.length > 0 ? Boolean(messages.find((x) => x.id === checkedBoxes[0].dataset.id)?.isCloseSource) : null;
      boxes.forEach((cb) => {
        if (cb.checked) return; // never disable a box out from under an already-made selection
        const row = cb.closest('tr');
        const m = messages.find((x) => x.id === cb.dataset.id);
        const modeBlocked = mode !== null && Boolean(m?.isCloseSource) !== mode;
        cb.disabled = !rowBaseEligible(row, m) || modeBlocked;
      });
      if (selectAll) selectAll.disabled = mode === null;
    }

    function updateSelectionState() {
      applyModeLock();
      const boxes = eligibleCheckboxes();
      const checked = boxes.filter((cb) => cb.checked);
      group.querySelector('.hdm-bulk-bar-count').textContent =
        checked.length === 0 ? 'No messages selected' : `${checked.length} selected`;
      if (bulkSendBtn) bulkSendBtn.disabled = checked.length === 0;
      if (selectAll) {
        selectAll.checked = boxes.length > 0 && checked.length === boxes.length;
        selectAll.indeterminate = checked.length > 0 && checked.length < boxes.length;
      }
    }

    selectAll?.addEventListener('change', () => {
      eligibleCheckboxes().forEach((cb) => (cb.checked = selectAll.checked));
      updateSelectionState();
    });
    rowCheckboxes().forEach((cb) => cb.addEventListener('change', updateSelectionState));

    // "Me" button in Filing's own Who column header (by request, Dec
    // 2026 -- "needs to work like the other tabs") -- same toggle-on/
    // toggle-off-on-a-second-click semantics as the main table's own
    // .hdm-who-header-me-btn, just against filingWhoFilter instead of
    // hdmFilters.who.
    group.querySelectorAll('.hdm-filing-who-header-me-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        filingWhoFilter = filingWhoFilter === currentUserFirstName ? '' : currentUserFirstName;
        renderResults(lastMessages, lastMailbox);
      });
    });

    // Who -- identical shape to wireSelectionAndMoves()'s own version
    // (same /messages/:id/who route, mailbox-agnostic -- see server.js's
    // own comment on that route, including the Activity Log row it now
    // writes).
    async function saveWho(button, messageId, m, who) {
      button.disabled = true;
      try {
        const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(messageId)}/who`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            who,
            internetMessageId: m?.internetMessageId || null,
            beforeWho: m?.who || '',
            subject: m?.subject || null,
            fromAddress: m?.fromAddress || null,
            categories: m?.categories || [],
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        if (m) m.who = data.who;
        button.innerHTML = whoButtonContentHtml(data.who);
        button.classList.toggle('hdm-who-btn--unset', !data.who);
      } catch (err) {
        alert(`Error saving who: ${err.message}`);
      } finally {
        button.disabled = false;
      }
    }
    group.querySelectorAll('.hdm-who-btn').forEach((button) => {
      button.addEventListener('click', () => {
        const messageId = button.dataset.id;
        const m = messages.find((x) => x.id === messageId);
        showWhoPopup(button, m?.who || '', (who) => saveWho(button, messageId, m, who));
      });
    });

    // Ticket -- same save-on-blur/Enter shape as the main table's own
    // .hdm-ticket-input, except toggling THIS table's own Send to Ticket
    // button (live, as-you-type) instead of an Open-ticket link. The row
    // checkbox (by request, Dec 2026 -- "grey out ... when there's no
    // Ticket number") greys out the same way, for both at.ticket and
    // at.close rows, and un-checks itself if it was selected when the
    // ticket number stopped being valid -- the bulk loop below already
    // skips an invalid row on its own, but leaving it checked and
    // counted in the bulk bar would be confusing.
    group.querySelectorAll('.hdm-filing-ticket-input').forEach((input) => {
      const row = input.closest('tr');
      const sendBtn = row?.querySelector('.hdm-send-to-ticket-btn');
      const openBtn = row?.querySelector('.hdm-open-ticket-btn');
      const selectBox = row?.querySelector('.hdm-filing-row-select');
      const m = messages.find((x) => x.id === input.dataset.id);
      const syncRowControls = (value) => {
        const valid = isValidTicketNumber(value);
        if (sendBtn) sendBtn.hidden = !valid;
        if (openBtn) openBtn.hidden = !valid;
        // Same filingBulkSelectEligible() rule as the initial render --
        // a blank ticket number stays bulk-selectable (it'll create a
        // new ticket) as long as m.client is resolved; retyping a
        // non-blank-but-not-yet-valid number disables it either way.
        // Un-check first if it just stopped being eligible; the actual
        // `.disabled` flag (base eligibility AND mode-lock below) is set
        // by updateSelectionState()'s own applyModeLock(), called here
        // and on every row's own checkbox change alike, so the two can
        // never drift apart.
        if (selectBox?.checked && !filingBulkSelectEligible(value, m?.client)) selectBox.checked = false;
        updateSelectionState();
      };
      input.addEventListener('input', () => syncRowControls(input.value));
      const saveTicket = async () => {
        const m = messages.find((x) => x.id === input.dataset.id);
        if (!m) return;
        const value = input.value.trim();
        if (value === (m.ticket || '')) return;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/ticket`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket: value, internetMessageId: m.internetMessageId || null }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          m.ticket = data.ticket;
          input.value = data.ticket;
          syncRowControls(data.ticket);
        } catch (err) {
          alert(`Error saving ticket: ${err.message}`);
          input.value = m.ticket || '';
          syncRowControls(m.ticket);
        }
      };
      input.addEventListener('blur', saveTicket);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
      });
    });

    // Create/Add to Ticket "+" (by request -- Filing's own Send to Ticket
    // above only ever attaches to an ALREADY-typed, already-existing
    // ticket number; this opens the same Create/Append Ticket window the
    // main Inbox/My Mail tabs use, so a brand-new ticket can be created
    // straight from Filing too. routePrefix points it at Filing's own
    // create-ticket/add-to-ticket routes (server.js), which attach
    // against AUTO_ATTACH_MAILBOX and move the email the same way
    // Send to Ticket above does.
    group.querySelectorAll('.hdm-filing-create-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = messages.find((x) => x.id === btn.dataset.id);
        if (m) {
          openCreateTicketModal(m, {
            routePrefix: '/api/helpdesk-mailbox/filing-messages',
            getBodyPreview: getFilingBodyPreviewText,
          });
        }
      });
    });

    // Open Ticket -- identical shape to the main Inbox tab's own
    // .hdm-open-ticket-btn wiring (resolve the real Autotask URL, open
    // in a real window).
    group.querySelectorAll('.hdm-open-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const row = btn.closest('tr');
        const input = row?.querySelector('.hdm-filing-ticket-input');
        const number = input?.value.trim();
        if (!isValidTicketNumber(number)) return;
        btn.disabled = true;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/ticket-url?number=${encodeURIComponent(number)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          window.open(data.url, '_blank', 'noopener,width=1200,height=900');
        } catch (err) {
          alert(`Error opening ticket: ${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Subject hover -- same behaviour as the main Inbox tab's own
    // .hdm-subject-cell wiring above (debounced, cached), just via
    // getFilingBodyPreviewText() since Filing messages live in a
    // different mailbox (Dec 2026, by request: "show the email content
    // on hover like on the other tabs").
    group.querySelectorAll('.hdm-subject-cell').forEach((cell) => {
      let hoverTimer = null;
      let isHovering = false;
      cell.addEventListener('mouseenter', () => {
        isHovering = true;
        hoverTimer = setTimeout(async () => {
          if (!isHovering) return;
          const m = messages.find((x) => x.id === cell.dataset.id);
          if (!m) return;
          if (bodyPreviewCache.has(m.id)) {
            showBodyPreviewPopup(cell, bodyPreviewCache.get(m.id));
            return;
          }
          showBodyPreviewPopup(cell, 'Loading email...');
          try {
            const fullText = await getFilingBodyPreviewText(m);
            if (isHovering) showBodyPreviewPopup(cell, fullText);
          } catch (err) {
            if (isHovering) showBodyPreviewPopup(cell, `Error loading email: ${err.message}`);
          }
        }, 350);
      });
      cell.addEventListener('mouseleave', () => {
        isHovering = false;
        if (hoverTimer) clearTimeout(hoverTimer);
      });
    });

    // Send to Ticket -- one email, filed to WHATEVER ticket number is
    // currently in that row's own Ticket input (not a shared destination
    // like Move's bulk row, since every row can target a different
    // ticket). On success: remove the row from view (the email moved to
    // AUTO_ATTACH_MOVE_AFTER_SEND server-side, so it won't be in the
    // list on the next refresh either) and show the real ticket number
    // with a link, same "prominent confirmation" convention Create
    // Ticket's own modal uses.
    async function sendOne(row, m) {
      const ticketNumber = row.querySelector('.hdm-filing-ticket-input')?.value.trim();
      if (!isValidTicketNumber(ticketNumber)) return false;
      row.querySelectorAll('button, input').forEach((el) => (el.disabled = true));
      try {
        const res = await fetch(`/api/helpdesk-mailbox/filing-messages/${encodeURIComponent(m.id)}/send-to-ticket`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticketNumber,
            internetMessageId: m.internetMessageId || null,
            subject: m.subject || null,
            fromAddress: m.fromAddress || null,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        lastFilingMessages = lastFilingMessages.filter((x) => x.id !== m.id);
        row.remove();
        updateSelectionState();
        renderTabs(lastMessages || []);
        // No "Open the ticket now?" prompt (by request, Dec 2026) -- the
        // row vanishing is confirmation enough on the happy path; only a
        // real problem (a failed attachment or failed move) still
        // interrupts with an alert.
        if (data.attachments?.failed?.length || !data.moved || data.closeSkippedReason === 'external_sender') {
          let note = `Filed to ticket ${data.ticketNumber}.`;
          if (data.attachments?.failed?.length) {
            note += ` ${data.attachments.failed.length} attachment(s) failed to upload -- check the console.`;
          }
          if (!data.moved) note += ' (Could not move the email to the Filed folder -- check the console.)';
          // at.close, non-internal sender (Dec 2026) -- added to the
          // ticket but NOT closed (see FILING_SOURCES' own server-side
          // comment). The ticket note already says so too.
          if (data.closeSkippedReason === 'external_sender') note += ' NOT auto-closed -- not from an internal sender. Review and close manually if appropriate.';
          alert(note);
        }
        return true;
      } catch (err) {
        row.querySelectorAll('button, input').forEach((el) => (el.disabled = false));
        alert(`Error sending to ticket: ${err.message}`);
        return false;
      }
    }

    // Create-and-send -- a bulk-only counterpart to sendOne() above, for
    // a row with NO ticket number yet but a resolved Client (by request,
    // Dec 2026 -- "a ticket can be created under that client"). There's
    // no single-row button for this (the Ticket column's own Send to
    // Ticket/Open buttons stay hidden without a ticket number, unchanged)
    // -- only the bulk loop below ever calls this, since it's meant for
    // clearing a whole batch of never-ticketed rows at once, not a
    // one-off action. Server-side close eligibility (at.close + internal
    // sender only -- at.ticket NEVER closes) is unchanged from Send to
    // Ticket; see create-and-send-to-ticket's own comment in server.js.
    async function createAndSendOne(row, m) {
      if (!m.client) return false;
      row.querySelectorAll('button, input').forEach((el) => (el.disabled = true));
      try {
        const res = await fetch(`/api/helpdesk-mailbox/filing-messages/${encodeURIComponent(m.id)}/create-and-send-to-ticket`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            internetMessageId: m.internetMessageId || null,
            subject: m.subject || null,
            fromAddress: m.fromAddress || null,
            companyId: m.client.companyId,
            // Same "exact address match only" rule as sendOne() above.
            contactId: m.client.contactId || null,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        lastFilingMessages = lastFilingMessages.filter((x) => x.id !== m.id);
        row.remove();
        updateSelectionState();
        renderTabs(lastMessages || []);
        if (data.attachments?.failed?.length || !data.moved || data.closeSkippedReason === 'external_sender') {
          let note = `Created ticket ${data.ticketNumber}.`;
          if (data.attachments?.failed?.length) {
            note += ` ${data.attachments.failed.length} attachment(s) failed to upload -- check the console.`;
          }
          if (!data.moved) note += ' (Could not move the email to the Filed folder -- check the console.)';
          if (data.closeSkippedReason === 'external_sender') note += ' NOT auto-closed -- not from an internal sender. Review and close manually if appropriate.';
          alert(note);
        }
        return true;
      } catch (err) {
        row.querySelectorAll('button, input').forEach((el) => (el.disabled = false));
        alert(`Error creating ticket: ${err.message}`);
        return false;
      }
    }

    group.querySelectorAll('.hdm-send-to-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('tr');
        const m = messages.find((x) => x.id === btn.dataset.id);
        if (!m) return;
        const ticketNumber = row.querySelector('.hdm-filing-ticket-input')?.value.trim();
        showMoveConfirmPopup(
          btn,
          `Send this email to ticket <strong>${escapeHtml(ticketNumber)}</strong>?`,
          null,
          () => sendOne(row, m),
          'Send to Ticket'
        );
      });
    });

    // No Action -- moves to Deleted Items (by request, Dec 2026). Same
    // "remove the row from the list on success" treatment as
    // sendOne()/createAndSendOne() above and Junk Mail's own
    // runJunkAction(), since this is also a one-way action that takes
    // the message out of this list for good.
    group.querySelectorAll('.hdm-filing-no-action-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('tr');
        const m = messages.find((x) => x.id === btn.dataset.id);
        if (!m) return;
        showMoveConfirmPopup(btn, 'Move to <strong>Deleted Items</strong>?', 'hdm-move-btn--grey', async () => {
          row.querySelectorAll('button, input, a').forEach((el) => (el.disabled = true));
          try {
            const res = await fetch(`/api/helpdesk-mailbox/filing-messages/${encodeURIComponent(m.id)}/delete`, { method: 'POST' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            lastFilingMessages = lastFilingMessages.filter((x) => x.id !== m.id);
            row.remove();
            updateSelectionState();
            renderTabs(lastMessages || []);
          } catch (err) {
            row.querySelectorAll('button, input, a').forEach((el) => (el.disabled = false));
            alert(`Error: ${err.message}`);
          }
        });
      });
    });

    bulkSendBtn?.addEventListener('click', () => {
      const checked = rowCheckboxes().filter((cb) => cb.checked);
      if (checked.length === 0) return;
      const count = checked.length;
      // A checked row with a blank Ticket input will CREATE a new ticket
      // (createAndSendOne below); one with a valid ticket number attaches
      // to that EXISTING ticket (sendOne) -- split the count so the
      // confirm wording is accurate either way (by request, Dec 2026:
      // "strongly remind the user that XX tickets will be created").
      const toCreateCount = checked.filter((cb) => !(cb.closest('tr')?.querySelector('.hdm-filing-ticket-input')?.value.trim())).length;
      const toUpdateCount = count - toCreateCount;
      const parts = [];
      if (toCreateCount > 0) parts.push(`<strong>${toCreateCount}</strong> new ticket${toCreateCount === 1 ? '' : 's'} will be created`);
      if (toUpdateCount > 0) parts.push(`<strong>${toUpdateCount}</strong> existing ticket${toUpdateCount === 1 ? '' : 's'} will be updated`);
      // Strong reminder + explicit "did you check" question, by request
      // (Dec 2026) -- a bulk send touches this many different clients'
      // tickets at once off the auto-resolved Client column, so this is
      // the one place worth stopping someone to double check it, unlike
      // the single-row Send to Ticket's own plain confirm above.
      showMoveConfirmPopup(
        bulkSendBtn,
        `This will send ${count} email${count === 1 ? '' : 's'} to ${count === 1 ? 'its' : 'their'} own ticket -- ${parts.join(' and ')}.<br><br><strong>Did you check all of the proposed client names?</strong>`,
        null,
        async () => {
          bulkSendBtn.disabled = true;
          let sent = 0;
          let skipped = 0;
          let failed = 0;
          for (const cb of checked) {
            const row = cb.closest('tr');
            const m = messages.find((x) => x.id === cb.dataset.id);
            if (!m) {
              skipped++;
              continue;
            }
            const ticketNumber = row?.querySelector('.hdm-filing-ticket-input')?.value.trim();
            let ok;
            if (isValidTicketNumber(ticketNumber)) {
              ok = await sendOne(row, m);
            } else if (!ticketNumber && m.client) {
              ok = await createAndSendOne(row, m);
            } else {
              skipped++;
              continue;
            }
            if (ok) sent++;
            else failed++;
          }
          updateSelectionState();
          if (skipped > 0 || failed > 0) {
            alert(`Sent ${sent} of ${count}. ${skipped} skipped (no valid ticket number and no resolved client), ${failed} failed -- check the console, or try again.`);
          }
        },
        'Send to Ticket'
      );
    });

    updateSelectionState();
  }

  function wireSortAndFilters(group) {
    group.querySelectorAll('.hdm-sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sortKey;
        if (hdmSort.column === key) {
          hdmSort.direction = hdmSort.direction === 'asc' ? 'desc' : 'asc';
        } else {
          hdmSort = { column: key, direction: 'asc' };
        }
        renderResults(lastMessages, lastMailbox);
      });
    });
    group.querySelectorAll('.hdm-filter-input').forEach((input) => {
      input.addEventListener('input', (e) => {
        hdmFilters[e.target.dataset.filterKey] = e.target.value;
        hdmFocusedFilterKey = e.target.dataset.filterKey;
        hdmFocusedSelectionStart = e.target.selectionStart;
        hdmRerenderDebounced();
      });
    });
    group.querySelectorAll('.hdm-filter-select').forEach((select) => {
      select.addEventListener('change', (e) => {
        hdmFilters[e.target.dataset.filterKey] = e.target.value;
        renderResults(lastMessages, lastMailbox);
      });
    });
    group.querySelectorAll('.hdm-clear-filters-btn').forEach((clearBtn) => {
      clearBtn.addEventListener('click', () => {
        hdmFilters = { receivedDateTime: '', fromName: '', who: '', categories: '', subject: '', learnedBadge: '' };
        hdmSort = { column: null, direction: 'asc' };
        hdmFocusedFilterKey = null;
        renderResults(lastMessages, lastMailbox);
      });
    });
    // "Me" button in the Who column header (by request) -- sits inside
    // the same <th> as the sortable "Who" label/arrow, so its click needs
    // stopPropagation() or it would also toggle that column's sort.
    // Fills the Who column's own filter field with the signed-in user's
    // first name, same value the Who popup's own "Me" button
    // (showWhoPopup() above, currentUserFirstName) fills a message's Who
    // value with. Toggles back to clear (by request) when the filter
    // already holds exactly that value, so the same button both sets and
    // clears instead of needing the separate filter input to clear it.
    group.querySelectorAll('.hdm-who-header-me-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        hdmFilters.who = hdmFilters.who === currentUserFirstName ? '' : currentUserFirstName;
        hdmFocusedFilterKey = 'who';
        renderResults(lastMessages, lastMailbox);
      });
    });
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
  const HDM_LEARNED_FILTER_OPTIONS = [
    { value: '', label: 'All' },
    { value: 'delete', label: 'To Delete' },
    { value: 'critical', label: 'Critical/Urgent' },
    { value: 'monitoring:success', label: 'Monitoring: Success' },
    { value: 'monitoring:failure', label: 'Monitoring: Failure' },
    { value: 'monitoring:informational', label: 'Monitoring: Informational' },
    { value: 'monitoring:resolution', label: 'Monitoring: Resolution' },
    { value: 'monitoring:none', label: 'Monitoring: (no outcome)' },
    { value: 'actionHelper', label: 'Action Helper' },
    { value: 'none', label: 'No learned match' },
  ];
  const HDM_FILTER_ACTIVE = () => Object.values(hdmFilters).some((v) => v) || !!hdmSort.column;

  function buildTableGroup(messages, tabTotal) {
    const group = document.createElement('div');
    group.className = 'resource-group hdm-table-wrap';
    const bulkButtons = destinationsCache ? destinationsCache.map((d) => destinationButtonHtml(d, 'data-bulk="true"')).join('') : '';
    const rowsHtml =
      messages.length > 0
        ? messageRowsWithDateDividers(messages)
        : `<tr><td colspan="12" class="status">No messages match the current filters (${tabTotal} on this tab). <button type="button" class="button-link button-link--small hdm-clear-filters-btn">Clear filters</button></td></tr>`;
    group.innerHTML = `
      <table class="hdm-table">
        <thead>
          <tr class="hdm-bulk-row">
            <th colspan="11" class="hdm-bulk-bar-count">
              No messages selected
              ${HDM_FILTER_ACTIVE() ? '<button type="button" class="button-link button-link--small hdm-clear-filters-btn">Clear sort/filters</button>' : ''}
            </th>
            <th class="hdm-col-move"><div class="hdm-move-buttons">${bulkButtons}</div></th>
          </tr>
          <tr class="shaded-row">
            <th></th>
            <th class="hdm-sortable" data-sort-key="receivedDateTime">Received${hdmSortArrowHtml('receivedDateTime')}</th>
            <th class="hdm-sortable" data-sort-key="fromName">From${hdmSortArrowHtml('fromName')}</th>
            <th class="hdm-col-center hdm-sortable hdm-nowrap" data-sort-key="who">Who${hdmSortArrowHtml('who')} <button type="button" class="hdm-who-popup-me hdm-who-header-me-btn" title="Filter Who to my own first name">Me</button></th>
            <th class="hdm-sortable" data-sort-key="categories">Categories${hdmSortArrowHtml('categories')}</th>
            <th>Flag</th>
            <th>Ticket</th>
            <th class="hdm-col-center hdm-sortable" data-sort-key="learnedBadge">Learned${hdmSortArrowHtml('learnedBadge')}</th>
            <th class="hdm-sortable" data-sort-key="subject">Subject${hdmSortArrowHtml('subject')}</th>
            <th class="hdm-col-center">Files</th>
            <th class="hdm-col-center"><input type="checkbox" class="hdm-select-all" title="Select all" /></th>
            <th>Move</th>
          </tr>
          <tr class="hdm-filter-row">
            <th></th>
            <th><input type="text" class="hdm-filter-input" data-filter-key="receivedDateTime" placeholder="Filter..." value="${escapeHtml(hdmFilters.receivedDateTime)}" /></th>
            <th><input type="text" class="hdm-filter-input" data-filter-key="fromName" placeholder="Filter..." value="${escapeHtml(hdmFilters.fromName)}" /></th>
            <th><input type="text" class="hdm-filter-input" data-filter-key="who" placeholder="Filter..." value="${escapeHtml(hdmFilters.who)}" /></th>
            <th><input type="text" class="hdm-filter-input" data-filter-key="categories" placeholder="Filter..." value="${escapeHtml(hdmFilters.categories)}" /></th>
            <th></th>
            <th></th>
            <th>
              <select class="hdm-filter-select" data-filter-key="learnedBadge">
                ${HDM_LEARNED_FILTER_OPTIONS.map((o) => `<option value="${o.value}"${hdmFilters.learnedBadge === o.value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
              </select>
            </th>
            <th><input type="text" class="hdm-filter-input" data-filter-key="subject" placeholder="Filter..." value="${escapeHtml(hdmFilters.subject)}" /></th>
            <th></th>
            <th></th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    `;
    group.querySelectorAll('.hdm-bulk-row .hdm-move-btn').forEach((b) => (b.disabled = true));
    return group;
  }

  // Shared by the Learned-column badge AND the under-Subject hint below
  // (by request, Dec 2026 -- medium skin tone, "a more skin coloured
  // version rather than yellow" than the plain 👉's default cartoon-
  // yellow rendering). A brown pin SVG was tried next (CSS-colourable,
  // unlike a stock emoji) but reverted -- "let's just keep the nice
  // brown hand".
  const ACTION_HELPER_HAND = '👉🏽';

  // Learned-rule badge (by request, Dec 2026 -- "recognise monitoring
  // items as success notifications ... how we might colour or flag the
  // item"): shown next to the Subject, never replaces/hides anything --
  // hovering it opens showLearnedInfoPopup() (module-scope, above),
  // which explains WHY this one was flagged. Monitoring takes
  // precedence over Critical for display if a message somehow matched
  // both (same precedence the tabs themselves don't enforce -- a
  // message can appear on both tabs either way, this is purely which
  // badge glyph wins when only one can be shown).
  function learnedGlyphFor(targetTab, outcome) {
    // Outcome drives the glyph regardless of target (by request, Dec
    // 2026 -- "why do these failure and resolution have the same
    // icon": a Critical rule can carry a real outcome too, e.g. "Datto
    // RMM Server Down" (failure) vs its own "- AutoResolution" (resolution)
    // counterpart, and those need to read as different at a glance, not
    // just as "both urgent"). Only when NO outcome is set does it fall
    // back to a target-specific default glyph -- ⚠️ for Critical/Urgent,
    // ❓ for Monitoring (a deliberate "this needs attention" look, by
    // request, Dec 2026, after 📡 didn't render well -- also a genuinely
    // useful nudge, since a missing Outcome is itself worth noticing,
    // same as the real rule #11 gap this page already caught once). The
    // red-bar/bigger-size styling (see .hdm-learned-badge--critical in
    // styles.css) is what still marks something as Critical, independent
    // of which glyph is shown.
    // "delete" ignores outcome entirely -- classification-only (by
    // request, Dec 2026: "just mark an email to be deleted"), it never
    // actually deletes anything itself, so there's no success/failure
    // concept here, just one consistent "marked for review/deletion"
    // glyph.
    if (targetTab === 'delete') return '🗑️';
    // Action Helper (by request, Dec 2026) -- label-only, no outcome
    // concept (same reasoning as To Delete), one consistent "a rule
    // fired here, hover for its Probable Action" glyph. A pointing hand,
    // medium skin tone -- same codepoint actionHelperHintHtml() below
    // uses, so the two always match.
    if (targetTab === 'actionHelper') return ACTION_HELPER_HAND;
    if (outcome === 'success') return '✅';
    if (outcome === 'failure') return '❌';
    if (outcome === 'resolution') return '✔️';
    if (outcome === 'informational') return 'ℹ️';
    return targetTab === 'critical' ? '⚠️' : '❓';
  }
  // Which CSS modifier (left-bar colour/size) a target gets -- shared by
  // both the real message badge and the Rules list's own icon preview,
  // so the two can never drift apart.
  function learnedBadgeClassFor(targetTab) {
    if (targetTab === 'critical') return ' hdm-learned-badge--critical';
    if (targetTab === 'delete') return ' hdm-learned-badge--delete';
    if (targetTab === 'actionHelper') return ' hdm-learned-badge--action-helper';
    return '';
  }
  function learnedBadgeHtml(m) {
    // Delete takes top precedence (by request, Dec 2026) -- if something's
    // been marked for deletion, that's the most actionable thing to show,
    // ahead of whatever else it might also match.
    if (m.deleteRule) {
      const glyph = learnedGlyphFor('delete', m.deleteRule.outcome);
      return `<span class="hdm-learned-badge${learnedBadgeClassFor('delete')}">${glyph}</span> `;
    }
    if (m.monitoringRule) {
      const glyph = learnedGlyphFor('monitoring', m.monitoringRule.outcome);
      return `<span class="hdm-learned-badge">${glyph}</span> `;
    }
    if (m.criticalRule) {
      const glyph = learnedGlyphFor('critical', m.criticalRule.outcome);
      return `<span class="hdm-learned-badge${learnedBadgeClassFor('critical')}">${glyph}</span> `;
    }
    // Lowest precedence (by request, Dec 2026) -- Action Helper has no
    // tab of its own, but still needs SOMEWHERE to show its Probable
    // Action note ("Action Helper rules with no default categories set
    // will have nowhere to show their Probable action note -- no tab,
    // no badge, nothing to hover over"), so it gets a badge too, just
    // last in line behind the 3 tab-bearing types.
    if (m.actionHelperRule) {
      const glyph = learnedGlyphFor('actionHelper', null);
      return `<span class="hdm-learned-badge${learnedBadgeClassFor('actionHelper')}">${glyph}</span> `;
    }
    return '';
  }
  // Whichever rule actually matched this message -- same precedence
  // order learnedBadgeHtml above uses, so the hover popup always
  // describes the SAME rule the badge glyph itself is showing.
  function matchedLearnedRule(m) {
    if (m.deleteRule) return { targetTab: 'delete', ...m.deleteRule };
    if (m.monitoringRule) return { targetTab: 'monitoring', ...m.monitoringRule };
    if (m.criticalRule) return { targetTab: 'critical', ...m.criticalRule };
    if (m.actionHelperRule) return { targetTab: 'actionHelper', ...m.actionHelperRule };
    return null;
  }
  function ruleIconHtml(rule) {
    const glyph = learnedGlyphFor(rule.targetTab, rule.outcome);
    return `<span class="hdm-learned-badge${learnedBadgeClassFor(rule.targetTab)}">${glyph}</span>`;
  }
  // More visible than the small Learned-column badge alone (by request,
  // Dec 2026 -- "Need something more visible for Action Helper"): an
  // inline hint right under the Subject whenever an Action Helper rule
  // matched AND actually carries a Probable Action note -- there's
  // nothing useful to show inline for a rule that doesn't set one (the
  // badge + hover popup still covers that case). Toned down from the
  // reference screenshot's bright gold ("not so bright"), same muted-
  // amber family as a few other "needs a look, not urgent" cues already
  // in this dashboard's wider colour vocabulary.
  // Show the Probable Action hint for WHICHEVER matched rule has one (by
  // request, Dec 2026 -- "show the Probable action text and hand icon
  // below the subject for all cases, even when the classify is a
  // different icon"), not just an actionHelper-classified rule -- same
  // delete > monitoring > critical > actionHelper precedence
  // learnedBadgeHtml() above already uses for which badge glyph to show,
  // so the hint lines up with whichever rule the Learned column itself
  // is reflecting.
  function actionHelperHintHtml(m) {
    const rule = m.deleteRule || m.monitoringRule || m.criticalRule || m.actionHelperRule;
    if (!rule || !rule.probableAction) return '';
    // By request, Dec 2026: lead with the rule's Note up to and including
    // its first colon (e.g. "Vendor invoice:" from a Note of "Vendor
    // invoice: forward to accounts"), then the Probable action text. A
    // Note with no colon contributes nothing here.
    const colonIndex = rule.note ? rule.note.indexOf(':') : -1;
    const notePrefix = colonIndex === -1 ? '' : `${rule.note.slice(0, colonIndex + 1)} `;
    return `<div class="hdm-action-helper-hint">${ACTION_HELPER_HAND} ${escapeHtmlNl2br(notePrefix)}${escapeHtmlNl2br(rule.probableAction)}</div>`;
  }
  // Same as escapeHtml, but preserves line breaks (as <br>) instead of
  // collapsing them -- used for the Probable Action hint under the
  // Subject, by request, Dec 2026.
  function escapeHtmlNl2br(str) {
    return escapeHtml(str).replace(/\r\n|\r|\n/g, '<br>');
  }

  // SaaS Alerts' own SMS gateway number (by request, Dec 2026) --
  // confirmed live, every one of SaaS Alerts' own real SMS samples
  // (opt-in confirmation, rule-triggered, Respond action taken,
  // Remediation Status -- all 4 kinds seen so far) came from this exact
  // number. Display-only: swaps the raw, meaningless "SMS Received From
  // 19107658953 -  - <date> <time>" subject for a plain "SMS From SaaS
  // Alerts (19107658953)" -- the date/time is already its own column,
  // so it isn't repeated here. Separate from m.smsInfo.isSaasAlerts
  // (which reads the BODY and drives the text colour) -- this is purely
  // about this one specific, confirmed sender number.
  const SAAS_ALERTS_SMS_NUMBER = '19107658953';
  function smsDisplaySubject(m) {
    const match = /^SMS Received From (\d+)/i.exec(m.subject || '');
    if (match && match[1] === SAAS_ALERTS_SMS_NUMBER) return `SMS From SaaS Alerts (${SAAS_ALERTS_SMS_NUMBER})`;
    return m.subject;
  }
  // SMS-via-email Subject text (by request, Dec 2026) -- just the "SMS
  // Received From <number> ..." text itself, blue by default, red
  // instead when the body was a SaaS Alerts notification (see
  // server.js's own enrichSmsMessages() header comment for how that's
  // detected). Text colour only -- never the row/cell background.
  function smsSubjectHtml(m) {
    const text = escapeHtml(smsDisplaySubject(m)) || '—';
    if (m.smsInfo && m.smsInfo.isSaasAlerts) return `<span class="hdm-sms-subject hdm-sms-subject--alert">${text}</span>`;
    if (m.isSms) return `<span class="hdm-sms-subject">${text}</span>`;
    return text;
  }
  // The client name/affected account SaaS Alerts' own SMS text named
  // (if either was found -- see server.js's own SMS_CLIENT_RE/
  // SMS_ACCOUNT_RE), shown above the raw "SMS Received From ..." subject
  // so a technician sees who's affected without opening the message.
  // Only for the red (SaaS Alerts) case -- a plain blue SMS has nothing
  // extracted to show here.
  function smsExtractedInfoHtml(m) {
    if (!m.smsInfo || !m.smsInfo.isSaasAlerts) return '';
    const parts = [m.smsInfo.clientName, m.smsInfo.accountEmail].filter(Boolean);
    if (parts.length === 0) return '';
    return `<div class="hdm-sms-extracted-info">${parts.map(escapeHtml).join(' — ')}</div>`;
  }

  function messageRowHtml(m) {
    return `
      <tr>
        <td class="hdm-col-center">${importanceHtml(m.importance)}</td>
        <td class="hdm-nowrap">${escapeHtml(formatReceived(m.receivedDateTime))}</td>
        <td>${fromHtml(m)}</td>
        <td class="hdm-col-center">${whoButtonHtml(m)}</td>
        <td class="hdm-categories-cell" data-id="${escapeHtml(m.id)}" title="Click to set categories">${categoriesHtml(m.categories)}</td>
        <td class="hdm-col-center hdm-flag-cell" data-id="${escapeHtml(m.id)}">${flagHtml(m.flagStatus)}</td>
        <td class="hdm-ticket-cell">
          <input type="text" class="hdm-ticket-input" data-id="${escapeHtml(m.id)}" value="${escapeHtml(m.ticket || '')}" placeholder="—" />
          <button type="button" class="button-link button-link--small refresh-button--emphasis hdm-create-ticket-btn" data-id="${escapeHtml(m.id)}" title="Create/Add to Ticket">+</button>
          <button type="button" class="button-link button-link--small hdm-open-ticket-btn" data-id="${escapeHtml(m.id)}" title="Open Ticket in Autotask"${isValidTicketNumber(m.ticket) ? '' : ' hidden'}>&#8599;</button>
        </td>
        <td class="hdm-col-center hdm-learned-cell" data-id="${escapeHtml(m.id)}">${learnedBadgeHtml(m)}</td>
        <td class="hdm-col-subject hdm-subject-cell" data-id="${escapeHtml(m.id)}">${smsExtractedInfoHtml(m)}${smsSubjectHtml(m)}${actionHelperHintHtml(m)}</td>
        <td class="hdm-col-center">${attachmentsHtml(m.attachmentNames)}</td>
        <td class="hdm-col-center"><input type="checkbox" class="hdm-row-select" data-id="${escapeHtml(m.id)}" /></td>
        <td class="hdm-col-move">${moveButtonsHtml(m)}</td>
      </tr>`;
  }

  // A distinct line below today's emails, and another below the last 7
  // days' (by request, Dec 2026) -- purely a visual grouping over
  // whatever order the table is currently in (relies on same-group rows
  // being contiguous, true for the common case of sorting by Received).
  function messageRowsWithDateDividers(messages) {
    let lastGroup = null;
    const parts = [];
    messages.forEach((m) => {
      const group = hdmDateGroup(m.receivedDateTime);
      if (lastGroup !== null && group !== lastGroup) {
        parts.push('<tr class="hdm-date-divider"><td colspan="12"></td></tr>');
      }
      lastGroup = group;
      parts.push(messageRowHtml(m));
    });
    return parts.join('');
  }

  function destinationButtonHtml(d, extraAttrs) {
    const style = MOVE_BUTTON_STYLE[d.key];
    const text = style ? style.text : d.label;
    const className = style ? style.className : '';
    return `<button type="button" class="hdm-move-btn ${className}" data-key="${escapeHtml(d.key)}" ${extraAttrs} title="Move to ${escapeHtml(d.label)}">${escapeHtml(text)}</button>`;
  }

  // Learn Rule button (by request, Dec 2026) -- lives in the Move
  // section but is NOT one of the move-destination buttons (doesn't
  // move the email anywhere) and is deliberately NOT in the bulk/
  // multiselect row above ("does not need to be in the multiselect
  // functions ... make sure the other buttons still line up"): appended
  // at the END of each per-row .hdm-move-buttons div only, never added
  // to the bulk row's own copy. The browser sizes the whole Move column
  // to its widest cell either way, so the bulk row's (shorter) buttons
  // still land directly under the first N buttons of every data row --
  // only the trailing Learn button has no bulk-row counterpart.
  function learnButtonHtml(m) {
    return `<button type="button" class="hdm-learn-btn" data-id="${escapeHtml(m.id)}" title="Learn: mark as Monitoring/Critical and teach this pattern">💡</button>`;
  }

  // Download the real .eml (by request, Dec 2026 -- "I'd like to be
  // able to answer an email from here ... open the email (.eml file) in
  // Outlook"). A plain anchor with Content-Disposition: attachment on
  // the server side, not a JS-wired button -- clicking it just triggers
  // a normal browser download, nothing to wire up. Windows hands the
  // downloaded file to whatever's the default .eml app; this dashboard
  // has no way to know or target a specific one (the simplest, most
  // reliable option, by request, over a deep-link into a specific
  // Outlook client that may not even be what's installed).
  function downloadEmlButtonHtml(m) {
    const url = `/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/eml?subject=${encodeURIComponent(m.subject || '')}`;
    return `<a class="hdm-learn-btn hdm-download-eml-btn" href="${escapeHtml(url)}" title="Download this email (.eml) to open in your mail app">✉️</a>`;
  }

  function moveButtonsHtml(m) {
    const buttons = destinationsCache ? destinationsCache.map((d) => destinationButtonHtml(d, `data-id="${escapeHtml(m.id)}"`)).join('') : '';
    return `<div class="hdm-move-buttons">${buttons}${learnButtonHtml(m)}${downloadEmlButtonHtml(m)}</div>`;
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

    // Learn Rule (by request, Dec 2026) -- opens the "teach a pattern"
    // modal prefilled from this one message; never moves/acts on the
    // email itself (see openLearnRuleModal()'s own header comment).
    group.querySelectorAll('.hdm-learn-btn[data-id]').forEach((button) => {
      button.addEventListener('click', () => {
        const m = messages.find((x) => x.id === button.dataset.id);
        if (m) openLearnRuleModal(m);
      });
    });

    // Ticket column (by request, Dec 2026) -- inline-editable, initially
    // showing whatever ticket number server.js auto-detected in the
    // subject. Saves on blur or Enter, only if the value actually
    // changed (an unmodified field shouldn't fire a save on every blur).
    group.querySelectorAll('.hdm-ticket-input').forEach((input) => {
      const row = input.closest('tr');
      const openBtn = row?.querySelector('.hdm-open-ticket-btn');
      // Live, as-you-type -- the Open button only ever shows for a
      // cleanly-formatted ticket number, by request ("for any ticket
      // with a validly formatted ticket number in the box"), so it has
      // to react to every keystroke, not just a saved value.
      input.addEventListener('input', () => {
        if (openBtn) openBtn.hidden = !isValidTicketNumber(input.value);
      });
      const saveTicket = async () => {
        const m = messages.find((x) => x.id === input.dataset.id);
        if (!m) return;
        const value = input.value.trim();
        if (value === (m.ticket || '')) return;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/ticket`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket: value, internetMessageId: m.internetMessageId || null }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          m.ticket = data.ticket;
          input.value = data.ticket;
          if (openBtn) openBtn.hidden = !isValidTicketNumber(data.ticket);
        } catch (err) {
          alert(`Error saving ticket: ${err.message}`);
          input.value = m.ticket || '';
          if (openBtn) openBtn.hidden = !isValidTicketNumber(m.ticket);
        }
      };
      input.addEventListener('blur', saveTicket);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
      });
    });

    // Open Ticket button -- only ever shown for a validly-formatted
    // ticket number (toggled live above); resolves it to the real
    // Autotask URL and opens it in a new tab.
    group.querySelectorAll('.hdm-open-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const row = btn.closest('tr');
        const input = row?.querySelector('.hdm-ticket-input');
        const number = input?.value.trim();
        if (!isValidTicketNumber(number)) return;
        btn.disabled = true;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/ticket-url?number=${encodeURIComponent(number)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          // A features string with real window-sizing properties (not
          // just "noopener" alone) is what makes browsers actually open
          // a separate WINDOW instead of a new tab, by request.
          window.open(data.url, '_blank', 'noopener,width=1200,height=900');
        } catch (err) {
          alert(`Error opening ticket: ${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Click the Categories cell to open the "Set Categories" popup, by
    // request (Dec 2026).
    group.querySelectorAll('.hdm-categories-cell').forEach((cell) => {
      cell.addEventListener('click', () => {
        const m = messages.find((x) => x.id === cell.dataset.id);
        if (m) openSetCategoriesModal(cell, m);
      });
    });

    // Flag cell -- single click cycles the 3 real Graph flag states in
    // order (by request, Dec 2026: "turn the flag on, Complete, and
    // clear"). Updates the cell's own content in place on success -- same
    // "no full re-render needed for a one-field change" convention the
    // Who button already uses below.
    group.querySelectorAll('.hdm-flag-cell').forEach((cell) => {
      cell.addEventListener('click', async () => {
        const m = messages.find((x) => x.id === cell.dataset.id);
        if (!m) return;
        const next = FLAG_NEXT[m.flagStatus] || 'flagged';
        try {
          const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/flag`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              flagStatus: next,
              beforeFlagStatus: m.flagStatus,
              subject: m.subject || null,
              fromAddress: m.fromAddress || null,
              internetMessageId: m.internetMessageId || null,
              categories: m.categories || [],
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          m.flagStatus = next;
          cell.innerHTML = flagHtml(next);
        } catch (err) {
          alert(`Error updating flag: ${err.message}`);
        }
      });
    });

    // Subject hover -- full plain-text body, debounced (350ms) so a quick
    // mouse pass over several rows doesn't fire a fetch per row, and
    // cached per message id (bodyPreviewCache, via getBodyPreviewText())
    // so hovering the SAME message again never re-fetches. Create
    // Ticket's own description field reuses the exact same cache/fetch.
    group.querySelectorAll('.hdm-subject-cell').forEach((cell) => {
      let hoverTimer = null;
      let isHovering = false;
      cell.addEventListener('mouseenter', () => {
        isHovering = true;
        hoverTimer = setTimeout(async () => {
          if (!isHovering) return;
          const m = messages.find((x) => x.id === cell.dataset.id);
          if (!m) return;
          if (bodyPreviewCache.has(m.id)) {
            showBodyPreviewPopup(cell, bodyPreviewCache.get(m.id));
            return;
          }
          showBodyPreviewPopup(cell, 'Loading email...');
          try {
            const fullText = await getBodyPreviewText(m);
            if (isHovering) showBodyPreviewPopup(cell, fullText);
          } catch (err) {
            if (isHovering) showBodyPreviewPopup(cell, `Error loading email: ${err.message}`);
          }
        }, 350);
      });
      cell.addEventListener('mouseleave', () => {
        isHovering = false;
        if (hoverTimer) clearTimeout(hoverTimer);
      });
    });

    // Learned badge hover (by request, Dec 2026) -- synchronous, the
    // rule's own fields are already on the message object, no fetch
    // needed.
    group.querySelectorAll('.hdm-learned-cell').forEach((cell) => {
      cell.addEventListener('mouseenter', () => {
        const m = messages.find((x) => x.id === cell.dataset.id);
        const rule = m && matchedLearnedRule(m);
        if (!rule) return;
        // showLearnedInfoPopup wires its own mouseleave (with a short
        // delay, so moving the mouse diagonally into the popup itself
        // doesn't flicker-close it) -- nothing extra needed here.
        showLearnedInfoPopup(cell, rule);
      });
    });

    // Create Ticket button, next to the Ticket column's own input (by
    // request, Dec 2026).
    group.querySelectorAll('.hdm-create-ticket-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = messages.find((x) => x.id === btn.dataset.id);
        if (m) openCreateTicketModal(m);
      });
    });

    // "Who" is handling this email -- a small popup with a text field
    // plus Save/Clear/Cancel (a native prompt() was tried first, by
    // request, but a native prompt only ever has OK/Cancel -- there's no
    // way to add a third button to it, so a "Clear" button needs this
    // instead). Updates the button's own content/class in place on
    // success -- no row/table re-render needed for a one-field change.
    group.querySelectorAll('.hdm-who-btn').forEach((button) => {
      button.addEventListener('click', () => {
        const messageId = button.dataset.id;
        const m = messages.find((x) => x.id === messageId);
        showWhoPopup(button, m?.who || '', (who) => saveWho(button, messageId, m, who));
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
          body: JSON.stringify({
            destinationKey: key,
            subject: m?.subject || null,
            fromAddress: m?.fromAddress || null,
            internetMessageId: m?.internetMessageId || null,
            categories: m?.categories || [],
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        row?.remove();
        if (lastMessages) lastMessages = lastMessages.filter((x) => x.id !== messageId);
        return true;
      } catch (err) {
        if (silent) {
          console.error(`Helpdesk Inbound: failed to move message ${messageId}:`, err.message);
        } else {
          alert(`Error moving message: ${err.message}`);
        }
        row?.querySelectorAll('.hdm-move-btn, .hdm-row-select').forEach((el) => (el.disabled = false));
        return false;
      }
    }

    // Shared by showWhoPopup()'s own Save and Clear actions -- `who` is
    // '' for Clear, the typed value for Save; db.setWho() (server-side)
    // treats a blank the same way either way, so there's no separate
    // "clear" request shape needed here. subject/fromAddress/categories/
    // beforeWho are sent purely for the Activity Log row server.js now
    // writes (by request, Dec 2026 -- "can we log that") -- same "never
    // trusted for the actual save, only for the caller's own audit row"
    // reasoning the move/categories/flag routes already use.
    async function saveWho(button, messageId, m, who) {
      button.disabled = true;
      try {
        const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(messageId)}/who`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            who,
            internetMessageId: m?.internetMessageId || null,
            beforeWho: m?.who || '',
            subject: m?.subject || null,
            fromAddress: m?.fromAddress || null,
            categories: m?.categories || [],
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        if (m) m.who = data.who;
        button.innerHTML = whoButtonContentHtml(data.who);
        button.classList.toggle('hdm-who-btn--unset', !data.who);
      } catch (err) {
        alert(`Error saving who: ${err.message}`);
      } finally {
        button.disabled = false;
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
    // Case-insensitive shadow map (Dec 2026, "can we ignore case in
    // category names?") -- a real message's own category string (from
    // Graph) is matched against this, lowercased, rather than
    // categoryColoursCache directly, so a casing difference between
    // HELPDESK_CATEGORY_COLOURS and the mailbox's real category name
    // still finds its colour.
    categoryColoursCacheLower = {};
    for (const [name, colour] of Object.entries(categoryColoursCache)) {
      categoryColoursCacheLower[name.toLowerCase()] = colour;
    }
    return categoryColoursCache;
  }

  function lookupCategoryColour(name) {
    return categoryColoursCache?.[name] || categoryColoursCacheLower?.[(name || '').toLowerCase()] || null;
  }

  async function ensureAllCategories() {
    if (allCategoriesCache) return allCategoriesCache;
    const res = await fetch('/api/helpdesk-mailbox/categories');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    allCategoriesCache = data.categories || [];
    return allCategoriesCache;
  }

  async function ensureActionCategories() {
    if (actionCategoriesCache) return actionCategoriesCache;
    const res = await fetch('/api/helpdesk-mailbox/action-categories');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    actionCategoriesCache = new Set(data.categories || []);
    // Same case-insensitive reasoning as categoryColoursCacheLower above.
    actionCategoriesCacheLower = new Set([...actionCategoriesCache].map((s) => s.toLowerCase()));
    return actionCategoriesCache;
  }

  function isActionCategory(name) {
    return !!(actionCategoriesCache?.has(name) || actionCategoriesCacheLower?.has((name || '').toLowerCase()));
  }

  // Shared rule create/edit form (by request, Dec 2026) -- used both by
  // "Learn Rule" (prefilled from one real email, POSTs a new rule) and
  // by Edit from the Learned Rules management list (prefilled from an
  // existing rule, PUTs it). Every field is a plain text input the
  // technician GENERALISES by hand (replacing the part that varies with
  // `*`, e.g. "Bootable Screenshot for * SUCCEEDED") -- deliberately NOT
  // an auto-detected template (that would need several similar examples
  // to diff against each other to find the common skeleton; with one
  // starting example, a human editing the obvious variable part is both
  // simpler and more trustworthy). `onSaved` runs after a successful
  // save (close + refresh), driven by the caller since Learn Rule
  // refreshes the Inbox and the rules list refreshes itself instead.
  function openRuleFormModal({ title, initial, submit, onSaved, doc }) {
    const d = doc || document;
    const overlay = d.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel hdm-ticket-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="hdm-ticket-field-label">Classify matching emails as</label>
          <select class="hdm-learn-target-select">
            <option value="monitoring"${initial.targetTab === 'critical' || initial.targetTab === 'delete' || initial.targetTab === 'actionHelper' ? '' : ' selected'}>Monitoring</option>
            <option value="critical"${initial.targetTab === 'critical' ? ' selected' : ''}>Critical / Urgent</option>
            <option value="delete"${initial.targetTab === 'delete' ? ' selected' : ''}>To Delete</option>
            <option value="actionHelper"${initial.targetTab === 'actionHelper' ? ' selected' : ''}>Action Helper</option>
          </select>
          <div class="hdm-learn-outcome-row"${initial.targetTab === 'delete' || initial.targetTab === 'actionHelper' ? ' hidden' : ''}>
            <label class="hdm-ticket-field-label">Outcome <span class="hdm-ticket-optional-hint">(Monitoring only)</span></label>
            <select class="hdm-learn-outcome-select">
              <option value=""${initial.outcome ? '' : ' selected'}>(none)</option>
              <option value="success"${initial.outcome === 'success' ? ' selected' : ''}>Success</option>
              <option value="failure"${initial.outcome === 'failure' ? ' selected' : ''}>Failure</option>
              <option value="informational"${initial.outcome === 'informational' ? ' selected' : ''}>Informational</option>
              <option value="resolution"${initial.outcome === 'resolution' ? ' selected' : ''}>Resolution</option>
            </select>
          </div>
          <p class="hdm-ticket-optional-hint hdm-learn-delete-hint"${initial.targetTab === 'delete' ? '' : ' hidden'}>"To Delete" is classification-only -- it never deletes anything itself, it just tags matching emails on the new "To Delete" tab so a technician can review and delete them.</p>
          <p class="hdm-ticket-optional-hint hdm-learn-action-helper-hint"${initial.targetTab === 'actionHelper' ? '' : ' hidden'}>"Action Helper" has no tab of its own -- it's for a rule that exists mainly to apply Default Categories below and/or carry a Probable Action note, without implying this needs monitoring/urgent/deletion attention. It still shows a badge in the Learned column so its note isn't stranded with nowhere to hover.</p>
          <p class="hdm-ticket-optional-hint">Edit any field below to generalise it -- use * for the part that varies between emails of this kind, e.g. "Bootable Screenshot for * SUCCEEDED". Leave a field blank to not match on it at all.</p>
          <label class="hdm-ticket-field-label">Sender name</label>
          <input type="text" class="hdm-learn-sendername-input" value="${escapeHtml(initial.senderNamePattern || '')}" />
          <label class="hdm-ticket-field-label">Sender address</label>
          <input type="text" class="hdm-learn-senderaddress-input" value="${escapeHtml(initial.senderAddressPattern || '')}" />
          <label class="hdm-ticket-field-label">Recipient <span class="hdm-ticket-optional-hint">(costs one extra lookup per email when set)</span></label>
          <input type="text" class="hdm-learn-recipient-input" value="${escapeHtml(initial.recipientPattern || '')}" />
          <label class="hdm-ticket-field-label">Subject</label>
          <input type="text" class="hdm-learn-subject-input" value="${escapeHtml(initial.subjectPattern || '')}" />
          <label class="hdm-ticket-field-label">Body contains <span class="hdm-ticket-optional-hint">(costs one extra lookup per email when set)</span></label>
          <input type="text" class="hdm-learn-body-input" value="${escapeHtml(initial.bodyPattern || '')}" />
          <label class="hdm-ticket-field-label">Note <span class="hdm-ticket-optional-hint">(why does this rule exist?)</span></label>
          <textarea class="hdm-learn-note-input" rows="2">${escapeHtml(initial.note || '')}</textarea>
          <label class="hdm-ticket-field-label">Probable action <span class="hdm-ticket-optional-hint">(what should a technician DO with this email?)</span></label>
          <textarea class="hdm-learn-probable-action-input" rows="2">${escapeHtml(initial.probableAction || '')}</textarea>
          <label class="hdm-ticket-field-label">Default categories <span class="hdm-ticket-optional-hint">(applied automatically -- only if nobody has already set Category, Who or Ticket on that email)</span></label>
          <div class="hdm-learn-categories-grid"><p class="status">Loading categories...</p></div>
          <label class="hdm-ticket-checkbox-label">
            <input type="checkbox" class="hdm-learn-active-input"${initial.active === false ? '' : ' checked'} /> Active
          </label>
          <p class="status error hdm-learn-error" hidden></p>
          <div class="hdm-category-modal-actions">
            <button type="button" class="button-link refresh-button--emphasis hdm-learn-save-btn">Save Rule</button>
            <button type="button" class="hdm-category-cancel-btn">Cancel</button>
          </div>
        </div>
      </div>
    `;
    d.body.appendChild(overlay);
    const close = () => {
      overlay.remove();
      d.removeEventListener('keydown', onKeydown);
    };
    function onKeydown(e) {
      if (e.key === 'Escape') close();
    }
    d.addEventListener('keydown', onKeydown);
    overlay.querySelector('.history-modal-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    overlay.querySelector('.hdm-category-cancel-btn').addEventListener('click', close);
    overlay.querySelector('.hdm-learn-target-select').addEventListener('change', (e) => {
      const isDelete = e.target.value === 'delete';
      const isActionHelper = e.target.value === 'actionHelper';
      overlay.querySelector('.hdm-learn-outcome-row').hidden = isDelete || isActionHelper;
      overlay.querySelector('.hdm-learn-delete-hint').hidden = !isDelete;
      overlay.querySelector('.hdm-learn-action-helper-hint').hidden = !isActionHelper;
      if (isDelete || isActionHelper) overlay.querySelector('.hdm-learn-outcome-select').value = '';
    });
    // Default Categories grid (by request, Dec 2026) -- fetched async so
    // the rest of the form appears immediately; same checklist shell as
    // the Set Categories popup (openSetCategoriesModal), pre-ticked for
    // whichever categories this rule already applies.
    (async () => {
      const gridEl = overlay.querySelector('.hdm-learn-categories-grid');
      try {
        const [categories] = await Promise.all([ensureAllCategories(), ensureCategoryColours()]);
        const current = new Set(initial.defaultCategories || []);
        gridEl.innerHTML = categories
          .map((c) => {
            const colour = categoryColoursCache?.[c] || null;
            const style = colour ? ` style="--hdm-category-colour:${escapeHtml(colour)}"` : '';
            return `<label class="hdm-category-option"${style}>
                <input type="checkbox" value="${escapeHtml(c)}"${current.has(c) ? ' checked' : ''} />
                <span class="hdm-category-pill">${escapeHtml(stripCategoryOrderPrefix(c))}</span>
              </label>`;
          })
          .join('');
        gridEl.classList.add('hdm-category-grid');
      } catch (err) {
        gridEl.innerHTML = `<p class="status error">Error loading categories: ${escapeHtml(err.message)}</p>`;
      }
    })();
    overlay.querySelector('.hdm-learn-save-btn').addEventListener('click', async (e) => {
      const saveBtn = e.currentTarget;
      const errorEl = overlay.querySelector('.hdm-learn-error');
      errorEl.hidden = true;
      const fields = {
        targetTab: overlay.querySelector('.hdm-learn-target-select').value,
        outcome: overlay.querySelector('.hdm-learn-outcome-select').value || null,
        senderNamePattern: overlay.querySelector('.hdm-learn-sendername-input').value.trim() || null,
        senderAddressPattern: overlay.querySelector('.hdm-learn-senderaddress-input').value.trim() || null,
        recipientPattern: overlay.querySelector('.hdm-learn-recipient-input').value.trim() || null,
        subjectPattern: overlay.querySelector('.hdm-learn-subject-input').value.trim() || null,
        bodyPattern: overlay.querySelector('.hdm-learn-body-input').value.trim() || null,
        note: overlay.querySelector('.hdm-learn-note-input').value.trim() || null,
        probableAction: overlay.querySelector('.hdm-learn-probable-action-input').value.trim() || null,
        defaultCategories: [...overlay.querySelectorAll('.hdm-learn-categories-grid .hdm-category-option input:checked')].map((el) => el.value),
        active: overlay.querySelector('.hdm-learn-active-input').checked,
      };
      saveBtn.disabled = true;
      try {
        await submit(fields);
        close();
        onSaved();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
        saveBtn.disabled = false;
      }
    });
  }

  async function postJson(url, method, fields) {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // "Learn Rule" (by request, Dec 2026) -- teaches a new, reusable
  // pattern from one real email (see openRuleFormModal()'s own header
  // comment for why it's a human-edited template, not auto-detected).
  // Matching happens on the NEXT Inbox load via the server's own
  // matchLearnedRulesForTab(), not instantly on this one message (kept
  // simple: a refresh is one click away, and avoids a special-cased
  // "also patch this one row" code path).
  async function openLearnRuleModal(m) {
    // If a Learned Rule ALREADY matched this message (any of the four
    // classify maps server.js's own GET / attaches), by request: open
    // THAT rule's own Edit form instead of "teach a new one" -- clicking
    // the lightbulb on an email a rule already recognises almost always
    // means "let me adjust that rule", not "create a redundant duplicate
    // of it".
    const existingRuleId = m.monitoringRule?.ruleId || m.criticalRule?.ruleId || m.deleteRule?.ruleId || m.actionHelperRule?.ruleId || null;
    if (existingRuleId) {
      try {
        const res = await fetch(`/api/helpdesk-mailbox/learned-rules/${encodeURIComponent(existingRuleId)}`);
        const data = await res.json();
        if (res.ok && data.rule) {
          openRuleEditModal(data.rule, () => loadMessages());
          return;
        }
      } catch {
        // Falls through to "teach a new one" below -- a failed lookup is
        // never worse than this feature not existing at all.
      }
    }
    openRuleFormModal({
      title: 'Learn This Email',
      initial: { targetTab: 'monitoring', senderNamePattern: m.fromName, senderAddressPattern: m.fromAddress, subjectPattern: m.subject },
      submit: (fields) => postJson('/api/helpdesk-mailbox/learned-rules', 'POST', fields),
      onSaved: () => loadMessages(),
    });
  }

  function openRuleEditModal(rule, onSaved, doc) {
    openRuleFormModal({
      title: `Edit Rule #${rule.id}`,
      initial: rule,
      submit: (fields) => postJson(`/api/helpdesk-mailbox/learned-rules/${encodeURIComponent(rule.id)}`, 'PUT', fields),
      onSaved,
      doc,
    });
  }

  // One line per rule summarising which (non-blank) fields it matches
  // on -- the management list's own "what does this actually do" column,
  // same idea as the Ticket Presets tab's own "Label (code)" resolved
  // summaries elsewhere on this dashboard.
  function ruleMatchSummary(rule) {
    const parts = [];
    if (rule.senderNamePattern) parts.push(`Sender name: "${rule.senderNamePattern}"`);
    if (rule.senderAddressPattern) parts.push(`Sender address: "${rule.senderAddressPattern}"`);
    if (rule.recipientPattern) parts.push(`Recipient: "${rule.recipientPattern}"`);
    if (rule.subjectPattern) parts.push(`Subject: "${rule.subjectPattern}"`);
    if (rule.bodyPattern) parts.push(`Body: "${rule.bodyPattern}"`);
    return parts.join('; ') || '(no match fields)';
  }

  // Display-only variant of ruleMatchSummary() (by request, Dec 2026 --
  // "separate rows for each entry, bold the label") -- one line per
  // match field instead of one semicolon-joined string, label bolded.
  // ruleMatchSummary() itself stays plain text, unchanged, for
  // filtering/sorting -- this is purely how the Matches on CELL renders.
  function ruleMatchSummaryHtml(rule) {
    const parts = [];
    if (rule.senderNamePattern) parts.push(`<strong>Sender name:</strong> "${escapeHtml(rule.senderNamePattern)}"`);
    if (rule.senderAddressPattern) parts.push(`<strong>Sender address:</strong> "${escapeHtml(rule.senderAddressPattern)}"`);
    if (rule.recipientPattern) parts.push(`<strong>Recipient:</strong> "${escapeHtml(rule.recipientPattern)}"`);
    if (rule.subjectPattern) parts.push(`<strong>Subject:</strong> "${escapeHtml(rule.subjectPattern)}"`);
    if (rule.bodyPattern) parts.push(`<strong>Body:</strong> "${escapeHtml(rule.bodyPattern)}"`);
    if (parts.length === 0) return '(no match fields)';
    return parts.map((p) => `<div>${p}</div>`).join('');
  }

  function openRuleHistoryModal(ruleId, doc) {
    const d = doc || document;
    const overlay = d.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>History -- Rule #${ruleId}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body"><p class="status">Loading...</p></div>
      </div>
    `;
    d.body.appendChild(overlay);
    const close = () => {
      overlay.remove();
      d.removeEventListener('keydown', onKeydown);
    };
    function onKeydown(e) {
      if (e.key === 'Escape') close();
    }
    d.addEventListener('keydown', onKeydown);
    overlay.querySelector('.history-modal-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    const body = overlay.querySelector('.history-modal-body');
    fetch(`/api/helpdesk-mailbox/learned-rules/${encodeURIComponent(ruleId)}/history`)
      .then((r) => r.json())
      .then((data) => {
        const history = data.history || [];
        body.innerHTML =
          history.length === 0
            ? '<p class="status">No history.</p>'
            : `<ul class="hdm-rule-history-list">
                ${history
                  .map(
                    (h) => `
                  <li>
                    <strong>${escapeHtml(h.action)}</strong> by ${escapeHtml(h.user_name || h.user_email)} -- ${escapeHtml(formatFullSent(h.at))}
                    <div class="hdm-ticket-optional-hint">${escapeHtml(h.summary)}</div>
                  </li>`
                  )
                  .join('')}
              </ul>`;
      })
      .catch((err) => {
        body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
      });
  }

  // Learned Rules management (by request, Dec 2026 -- "a lookup button
  // at the top of the page to delete, edit, and duplicate these rules";
  // later, "make this a real window instead of a modal form over the
  // top ... easier to use that way") -- a real browser window (its own
  // native chrome: move/resize/minimise, no backdrop to click through)
  // instead of an overlay stacked on the main page. Same styling as
  // every other modal here (same stylesheet, same theme) since it's
  // still just a same-origin window with its own document -- just
  // `winDoc`/`win` in place of `document`/the overlay element
  // everywhere below. Edit/History, opened FROM this list, render
  // inside this SAME popup window (winDoc threaded through), not a
  // second overlay back on the main page -- but Learn Rule (opened from
  // an Inbox row, nothing to do with this list) still opens its usual
  // overlay on the main page; openRuleFormModal/openRuleHistoryModal's
  // own `doc` parameter defaults to the main `document` for that case.
  function openRulesManagementModal() {
    const win = window.open('', 'hdmLearnedRulesWindow', 'width=1200,height=800,resizable=yes,scrollbars=yes');
    if (!win) {
      alert('Could not open the Learned Rules window -- check your browser is not blocking popups for this site.');
      return;
    }
    const winDoc = win.document;
    winDoc.title = 'Learned Rules';
    const link = winDoc.createElement('link');
    link.rel = 'stylesheet';
    // Resolved against THIS window's own location, not left as a bare
    // "/styles.css" -- a blank window.open() target's base URI for
    // resolving an absolute path isn't reliably the opener's origin in
    // every browser, so this computes the real absolute URL up front.
    link.href = new URL('/styles.css', window.location.href).href;
    winDoc.head.appendChild(link);
    winDoc.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') || '');
    winDoc.body.style.margin = '0';
    winDoc.body.innerHTML = `
      <div class="hdm-rules-window-header">
        <h1>Learned Rules</h1>
        <button type="button" class="button-link button-link--small" id="hdm-verify-rules-btn">Verify Rules</button>
      </div>
      <div class="hdm-rules-verify-panel" id="hdm-rules-verify-panel" hidden></div>
      <div class="hdm-rules-window-body"><p class="status">Loading...</p></div>
    `;

    const body = winDoc.querySelector('.hdm-rules-window-body');

    // Verify Rules (by request, Dec 2026 -- "a little process to verify
    // the Learned Rules checking for overlaps and errors and messages
    // containing data that should probably be *") -- a separate sibling
    // panel, not rendered inside `body` itself, since every sort/filter/
    // search re-render above replaces `body.innerHTML` wholesale and
    // would otherwise wipe these results out on the very next click.
    const verifyPanel = winDoc.querySelector('#hdm-rules-verify-panel');
    const verifyButton = winDoc.querySelector('#hdm-verify-rules-btn');
    const VERIFY_BADGE_LABELS = { error: 'Error', overlap: 'Possible Overlap', suggestion: 'Worth Checking' };
    verifyButton.addEventListener('click', async () => {
      verifyButton.disabled = true;
      verifyButton.textContent = 'Checking...';
      try {
        const res = await fetch('/api/helpdesk-mailbox/learned-rules/verify');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        const issues = data.issues || [];
        verifyPanel.hidden = false;
        verifyPanel.innerHTML = `
          <div class="hdm-rules-verify-panel-header">
            <span>${issues.length === 0 ? 'No issues found' : `${issues.length} issue${issues.length === 1 ? '' : 's'} found`}</span>
            <button type="button" class="button-link button-link--small" id="hdm-verify-rules-dismiss">Dismiss</button>
          </div>
          ${
            issues.length === 0
              ? ''
              : `<ul class="hdm-rules-verify-list">${issues
                  .map(
                    (issue) => `
                <li>
                  <span class="hdm-rules-verify-badge hdm-rules-verify-badge--${issue.severity}">${VERIFY_BADGE_LABELS[issue.severity] || issue.severity}</span>
                  <span>${escapeHtml(issue.message)}</span>
                </li>`
                  )
                  .join('')}</ul>`
          }
        `;
        verifyPanel.querySelector('#hdm-verify-rules-dismiss').addEventListener('click', () => {
          verifyPanel.hidden = true;
        });
      } catch (err) {
        verifyPanel.hidden = false;
        verifyPanel.innerHTML = `<div class="hdm-rules-verify-panel-header"><span class="status error">Error: ${escapeHtml(err.message)}</span></div>`;
      } finally {
        verifyButton.disabled = false;
        verifyButton.textContent = 'Verify Rules';
      }
    });

    // Sort/filter (by request, Dec 2026) -- local to this one modal
    // instance (resets on next open, same as every other filter-on-a-
    // list on this dashboard that isn't the main Inbox table itself).
    let allRules = [];
    let rulesFilterText = '';
    let rulesSort = { column: null, direction: 'asc' };
    const RULES_SORT_GETTERS = {
      id: (r) => r.id,
      targetTab: (r) => targetTabLabel(r.targetTab),
      matches: (r) => ruleMatchSummary(r),
      note: (r) => r.note || '',
      probableAction: (r) => r.probableAction || '',
      active: (r) => (r.active ? 1 : 0),
      createdBy: (r) => r.createdByName || r.createdByEmail || '',
    };
    function rulesSortArrow(column) {
      if (rulesSort.column !== column) return '';
      return rulesSort.direction === 'asc' ? ' ▲' : ' ▼';
    }
    function applyRulesFilterSort(rules) {
      let list = rules;
      const needle = rulesFilterText.trim().toLowerCase();
      if (needle) {
        list = list.filter((r) =>
          [`#${r.id}`, r.targetTab, r.outcome, ruleMatchSummary(r), r.note, r.probableAction, r.createdByName, r.createdByEmail].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle))
        );
      }
      if (rulesSort.column) {
        const getter = RULES_SORT_GETTERS[rulesSort.column];
        list = [...list].sort((a, b) => {
          const av = getter(a);
          const bv = getter(b);
          if (av < bv) return -1;
          if (av > bv) return 1;
          return 0;
        });
        if (rulesSort.direction === 'desc') list.reverse();
      }
      return list;
    }

    async function refresh() {
      body.innerHTML = '<p class="status">Loading...</p>';
      try {
        const [res] = await Promise.all([fetch('/api/helpdesk-mailbox/learned-rules'), ensureCategoryColours()]);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        allRules = data.rules || [];
        render();
      } catch (err) {
        body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
      }
    }

    function render() {
      if (allRules.length === 0) {
        body.innerHTML = '<p class="status">No learned rules yet -- use the 💡 button in the Move column to teach one from a real email.</p>';
        return;
      }
      const rules = applyRulesFilterSort(allRules);
      body.innerHTML = `
        <p class="status error hdm-rules-error" hidden></p>
        <div class="hdm-rules-filter-row">
          <input type="text" class="hdm-rules-filter-input" placeholder="Filter rules (target, outcome, match fields, note, created by)..." value="${escapeHtml(rulesFilterText)}" />
        </div>
        <table class="hdm-rules-table">
          <thead>
            <tr class="shaded-row">
              <th class="hdm-sortable" data-sort-key="id">ID${rulesSortArrow('id')}</th>
              <th class="hdm-col-center">Icon</th>
              <th class="hdm-sortable" data-sort-key="targetTab">Target${rulesSortArrow('targetTab')}</th>
              <th class="hdm-sortable" data-sort-key="matches">Matches on${rulesSortArrow('matches')}</th>
              <th class="hdm-sortable" data-sort-key="note">Note${rulesSortArrow('note')}</th>
              <th>Categories</th>
              <th class="hdm-sortable" data-sort-key="probableAction">Probable action${rulesSortArrow('probableAction')}</th>
              <th class="hdm-col-center hdm-sortable" data-sort-key="active">Active?${rulesSortArrow('active')}</th>
              <th class="hdm-sortable" data-sort-key="createdBy">Created by${rulesSortArrow('createdBy')}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${
              rules.length === 0
                ? `<tr><td colspan="10" class="status">No rules match "${escapeHtml(rulesFilterText)}".</td></tr>`
                : rules
                    .map(
                      (r) => `
              <tr data-rule-id="${r.id}"${r.active ? '' : ' class="at-status-inactive-row"'}>
                <td>#${r.id}</td>
                <td class="hdm-col-center">${ruleIconHtml(r)}</td>
                <td>${targetTabLabel(r.targetTab)}${r.outcome ? `<div class="hdm-rule-outcome-sub">${escapeHtml(r.outcome)}</div>` : ''}</td>
                <td>${ruleMatchSummaryHtml(r)}</td>
                <td>${escapeHtml(r.note || '—')}</td>
                <td>${categoriesHtml(r.defaultCategories)}</td>
                <td>${escapeHtml(r.probableAction || '—')}</td>
                <td class="hdm-col-center">${r.active ? 'Yes' : 'No'}</td>
                <td>${escapeHtml(r.createdByName || r.createdByEmail)}</td>
                <td class="hdm-rule-actions">
                  <button type="button" class="hdm-rule-icon-btn hdm-rule-edit-btn" title="Edit">✏️</button>
                  <button type="button" class="hdm-rule-icon-btn hdm-rule-duplicate-btn" title="Duplicate"><span class="hdm-duplicate-pages"><span>📄</span><span>📄</span></span></button>
                  <button type="button" class="hdm-rule-icon-btn hdm-rule-history-btn" title="History">🕘</button>
                  <button type="button" class="hdm-rule-icon-btn hdm-rule-delete-btn" title="Delete">🗑️</button>
                </td>
              </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      `;
      body.querySelectorAll('.hdm-sortable').forEach((th) => {
        th.addEventListener('click', () => {
          const key = th.dataset.sortKey;
          if (rulesSort.column === key) {
            rulesSort.direction = rulesSort.direction === 'asc' ? 'desc' : 'asc';
          } else {
            rulesSort = { column: key, direction: 'asc' };
          }
          render();
        });
      });
      const filterInput = body.querySelector('.hdm-rules-filter-input');
      filterInput.addEventListener('input', (e) => {
        rulesFilterText = e.target.value;
        const selectionStart = e.target.selectionStart;
        render();
        const newInput = body.querySelector('.hdm-rules-filter-input');
        newInput.focus();
        newInput.setSelectionRange(selectionStart, selectionStart);
      });
      const errorEl = body.querySelector('.hdm-rules-error');
      function showError(err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
      }
      body.querySelectorAll('tr[data-rule-id]').forEach((row) => {
        const ruleId = Number(row.dataset.ruleId);
        const rule = rules.find((r) => r.id === ruleId);
        row.querySelector('.hdm-rule-edit-btn').addEventListener('click', () => openRuleEditModal(rule, refresh, winDoc));
        row.querySelector('.hdm-rule-duplicate-btn').addEventListener('click', async () => {
          try {
            await postJson(`/api/helpdesk-mailbox/learned-rules/${encodeURIComponent(ruleId)}/duplicate`, 'POST', {});
            refresh();
          } catch (err) {
            showError(err);
          }
        });
        row.querySelector('.hdm-rule-history-btn').addEventListener('click', () => openRuleHistoryModal(ruleId, winDoc));
        // Inline two-step confirm (not a native confirm() popup, same
        // "no browser-native dialogs" convention as the rest of this
        // dashboard's own showMoveConfirmPopup()) -- first click swaps
        // the button to "Really delete?", a second click actually does it.
        const deleteBtn = row.querySelector('.hdm-rule-delete-btn');
        let confirming = false;
        deleteBtn.addEventListener('click', async () => {
          if (!confirming) {
            confirming = true;
            deleteBtn.textContent = 'Really delete?';
            deleteBtn.classList.add('hdm-rule-delete-btn--confirm');
            return;
          }
          deleteBtn.disabled = true;
          try {
            const res = await fetch(`/api/helpdesk-mailbox/learned-rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            refresh();
          } catch (err) {
            showError(err);
            deleteBtn.disabled = false;
          }
        });
      });
    }

    refresh();
  }

  // Activity Log (by request, Dec 2026 -- "do we have any tracking on
  // who did what with emails ... yes please do both ... I'd like to view
  // the create and append to ticket changes too") -- a single combined
  // view of everything server.js's own GET /activity-log merges
  // (move/categories/flag/create-ticket/add-to-ticket), newest first.
  // Same modal/sort/filter shell as Learned Rules above, deliberately
  // NOT reused as a shared helper (different columns, different action
  // set) -- consistent with every other list-in-a-modal on this page
  // having its own small local copy rather than one do-everything table.
  const ACTIVITY_ACTION_LABELS = {
    move: 'Moved',
    categories: 'Categories',
    flag: 'Flag',
    who: 'Who',
    'create-ticket': 'Created Ticket',
    'add-to-ticket': 'Added to Ticket',
    'send-to-ticket': 'Filed to Ticket',
  };
  // Autofiled's own label names which mailbox it came from (by request,
  // Dec 2026 -- "Autofiled via AT.Close"/"Autofiled via AT.Ticket")
  // instead of one generic label, read off the composite Filing id's own
  // "source::rawId" prefix already stored in e.messageId. A pre-multi-
  // mailbox log row has no "::" (it predates at.close entirely) --
  // defaults to AT.Ticket, since that was the only Filing mailbox then.
  function activityActionLabel(e) {
    if (e.action === 'auto-send-to-ticket') {
      const sep = (e.messageId || '').indexOf('::');
      const sourceKey = sep === -1 ? 'at.ticket' : e.messageId.slice(0, sep);
      return sourceKey === 'at.close' ? 'Autofiled via AT.Close' : 'Autofiled via AT.Ticket';
    }
    // "Created Ticket" only gets a mailbox-specific label for AT.Close
    // (by request, Dec 2026) -- every other create-ticket (AT.Ticket,
    // main Inbox, My Mail) keeps the plain label as-is.
    if (e.action === 'create-ticket' && (e.messageId || '').startsWith('at.close::')) {
      return 'Created Ticket via AT.Close';
    }
    return ACTIVITY_ACTION_LABELS[e.action] || e.action;
  }
  // Which of the merged log's own `action` values count as "Tickets" for
  // the Tickets/Filing/Other Activities tab split below -- the same two
  // values server.js's own create-ticket/add-to-ticket routes write via
  // db.recordTicketAction, nothing else ever uses them.
  const ACTIVITY_TICKET_ACTIONS = new Set(['create-ticket', 'add-to-ticket']);
  // Filing tab's own send-to-ticket action (server.js's own
  // POST /filing-messages/:id/send-to-ticket) -- a genuinely different
  // action/mailbox from the main Inbox's create-ticket/add-to-ticket
  // above, so it gets its own Activity Log tab (by request, Dec 2026)
  // rather than being folded into "Tickets".
  const ACTIVITY_FILING_ACTIONS = new Set(['send-to-ticket', 'auto-send-to-ticket']);
  const ACTIVITY_TABS = [
    { key: 'all', label: 'All Activity' },
    { key: 'tickets', label: 'Tickets' },
    { key: 'other', label: 'Other Activities' },
    { key: 'filing', label: 'Filing' },
  ];
  function entriesForActivityTab(tabKey, list) {
    if (tabKey === 'tickets') return list.filter((e) => ACTIVITY_TICKET_ACTIONS.has(e.action));
    if (tabKey === 'filing') return list.filter((e) => ACTIVITY_FILING_ACTIONS.has(e.action));
    if (tabKey === 'other') return list.filter((e) => !ACTIVITY_TICKET_ACTIONS.has(e.action) && !ACTIVITY_FILING_ACTIONS.has(e.action));
    return list;
  }
  // Tickets tab's own condensed Detail column (by request, Dec 2026) --
  // just the entry's own first two non-blank lines (for both create-
  // ticket and add-to-ticket, that's always "<Action> by <name>
  // (<email>)." then "Preset used: ..." -- see server.js's own
  // summaryLines/lines arrays), with a Show more button revealing the
  // rest (the Fields set/Fields breakdown underneath). Full detail,
  // untouched, on every other tab.
  function activityDetailCellHtml(e, condensed) {
    const full = e.detail || '';
    if (!condensed) return `<pre class="hdm-activity-detail">${escapeHtml(full)}</pre>`;
    const lines = full.split('\n').filter(Boolean);
    const summary = lines.slice(0, 2).join('\n');
    const rest = lines.slice(2).join('\n');
    if (!rest) return `<pre class="hdm-activity-detail">${escapeHtml(summary)}</pre>`;
    return `
      <pre class="hdm-activity-detail">${escapeHtml(summary)}</pre>
      <button type="button" class="button-link button-link--small hdm-activity-detail-toggle">Show more</button>
      <pre class="hdm-activity-detail" hidden>${escapeHtml(rest)}</pre>
    `;
  }

  // Activity Log, as a real separate window (by request, Dec 2026 -- "on
  // the Activity log popup modal window into an actual window") -- same
  // window.open('', name, features) + injected stylesheet + copied
  // data-theme boilerplate as openRulesManagementModal() above, just
  // `winDoc`/`win` in place of `document`/the overlay element everywhere
  // below.
  function openActivityLogWindow() {
    const win = window.open('', 'hdmActivityLogWindow', 'width=1400,height=900,resizable=yes,scrollbars=yes');
    if (!win) {
      alert('Could not open the Activity Log window -- check your browser is not blocking popups for this site.');
      return;
    }
    const winDoc = win.document;
    winDoc.title = 'Activity Log';
    const link = winDoc.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('/styles.css', window.location.href).href;
    winDoc.head.appendChild(link);
    winDoc.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') || '');
    winDoc.body.style.margin = '0';
    winDoc.body.innerHTML = `
      <div class="hdm-rules-window-header"><h1>Activity Log</h1></div>
      <div class="hdm-rules-window-body"><p class="status">Loading...</p></div>
    `;

    const body = winDoc.querySelector('.hdm-rules-window-body');

    let allEntries = [];
    // Find box + per-column filters + sort are all shared across the 3
    // tabs below (by request, Dec 2026 -- "The search at the top should
    // search and perform all tabs at once") -- a single state, applied
    // to the full entry list; which tab is active only decides which
    // action-type subset of that already-filtered/sorted list renders.
    let filterText = '';
    let columnFilters = { at: '', who: '', from: '', detail: '', categories: '' };
    let sort = { column: 'at', direction: 'desc' };
    let activeTab = 'all';
    const SORT_GETTERS = {
      at: (e) => e.at,
      who: (e) => e.userName || e.userEmail || '',
      action: (e) => activityActionLabel(e),
      subject: (e) => e.subject || '',
      from: (e) => e.fromAddress || '',
      detail: (e) => e.detail || '',
      categories: (e) => (e.categories || []).join(', '),
    };
    // What each column filter box actually searches -- "Who/Action" and
    // "From/Subject" are two concepts packed into one column visually,
    // so their filter searches both.
    const COLUMN_FILTER_VALUES = {
      at: (e) => formatReceived(e.at),
      who: (e) => [e.userName, e.userEmail, activityActionLabel(e), e.ticketNumber].filter(Boolean).join(' '),
      from: (e) => [e.fromAddress, e.subject].filter(Boolean).join(' '),
      detail: (e) => e.detail || '',
      categories: (e) => (e.categories || []).join(', '),
    };
    function sortArrow(column) {
      if (sort.column !== column) return '';
      return sort.direction === 'asc' ? ' ▲' : ' ▼';
    }
    function applyFilterSort(entries) {
      let list = entries;
      const needle = filterText.trim().toLowerCase();
      if (needle) {
        list = list.filter((e) =>
          [e.userName, e.userEmail, activityActionLabel(e), e.subject, e.fromAddress, e.detail, e.ticketNumber, ...(e.categories || [])]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(needle))
        );
      }
      for (const [key, filterValue] of Object.entries(columnFilters)) {
        const columnNeedle = filterValue.trim().toLowerCase();
        if (!columnNeedle) continue;
        const getValue = COLUMN_FILTER_VALUES[key];
        list = list.filter((e) => getValue(e).toLowerCase().includes(columnNeedle));
      }
      const getter = SORT_GETTERS[sort.column];
      list = [...list].sort((a, b) => {
        const av = getter(a);
        const bv = getter(b);
        if (av < bv) return -1;
        if (av > bv) return 1;
        return 0;
      });
      if (sort.direction === 'desc') list.reverse();
      return list;
    }

    async function refresh() {
      body.innerHTML = '<p class="status">Loading...</p>';
      try {
        const [res] = await Promise.all([fetch('/api/helpdesk-mailbox/activity-log'), ensureCategoryColours().catch(() => {}), ensureActionCategories().catch(() => {})]);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        allEntries = data.entries || [];
        render();
      } catch (err) {
        body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
      }
    }

    function render() {
      if (allEntries.length === 0) {
        body.innerHTML = '<p class="status">No activity recorded yet.</p>';
        return;
      }
      const filtered = applyFilterSort(allEntries);
      const tabEntries = entriesForActivityTab(activeTab, filtered);
      const condensed = activeTab === 'tickets' || activeTab === 'filing' || activeTab === 'all';
      const tabsHtml = ACTIVITY_TABS.map((t) => {
        const activeClass = t.key === activeTab ? ' rmmf-tab--active' : '';
        const count = entriesForActivityTab(t.key, filtered).length;
        return `<button type="button" class="rmmf-tab${activeClass}" data-tab-key="${t.key}">${escapeHtml(t.label)} (${count})</button>`;
      }).join('');
      body.innerHTML = `
        <div class="hdm-rules-filter-row">
          <input type="text" class="hdm-rules-filter-input" placeholder="Find (who, action, subject, from, detail, ticket, categories) -- applies across all 3 tabs..." value="${escapeHtml(filterText)}" />
        </div>
        <div class="rmmf-tabs">${tabsHtml}</div>
        <table class="hdm-rules-table">
          <thead>
            <tr class="shaded-row">
              <th class="hdm-sortable" data-sort-key="at">When${sortArrow('at')}</th>
              <th class="hdm-sortable hdm-nowrap" data-sort-key="who">Who / Action${sortArrow('who')}</th>
              <th class="hdm-sortable" data-sort-key="from">From / Subject${sortArrow('from')}</th>
              <th class="hdm-sortable" data-sort-key="detail">Detail${sortArrow('detail')}</th>
              <th class="hdm-sortable" data-sort-key="categories">Categories${sortArrow('categories')}</th>
            </tr>
            <tr class="hdm-filter-row">
              <th><input type="text" class="hdm-filter-input" data-filter-key="at" placeholder="Filter..." value="${escapeHtml(columnFilters.at)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="who" placeholder="Filter..." value="${escapeHtml(columnFilters.who)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="from" placeholder="Filter..." value="${escapeHtml(columnFilters.from)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="detail" placeholder="Filter..." value="${escapeHtml(columnFilters.detail)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="categories" placeholder="Filter..." value="${escapeHtml(columnFilters.categories)}" /></th>
            </tr>
          </thead>
          <tbody>
            ${
              tabEntries.length === 0
                ? `<tr><td colspan="5" class="status">No activity matches the current filters.</td></tr>`
                : tabEntries
                    .map(
                      (e) => `
              <tr>
                <td class="hdm-nowrap">${escapeHtml(formatReceived(e.at))}</td>
                <td class="hdm-nowrap">
                  <strong>${escapeHtml(e.userName || e.userEmail || '—')}</strong>
                  <div class="hdm-activity-action hdm-activity-action--${escapeHtml(e.action)}">${escapeHtml(activityActionLabel(e))}</div>
                  ${
                    e.ticketNumber
                      ? `<div class="hdm-activity-ticket">${escapeHtml(e.ticketNumber)} <button type="button" class="button-link button-link--small hdm-activity-open-ticket-btn" data-ticket="${escapeHtml(e.ticketNumber)}" title="Open Ticket in Autotask">&#8599;</button></div>`
                      : ''
                  }
                  ${
                    e.internetMessageId && e.restoreDestinationKey
                      ? `<div class="hdm-activity-restore"><button type="button" class="button-link button-link--small hdm-activity-restore-btn" data-internet-message-id="${escapeHtml(e.internetMessageId)}" data-destination-key="${escapeHtml(e.restoreDestinationKey)}" data-subject="${escapeHtml(e.subject || '')}" data-from-address="${escapeHtml(e.fromAddress || '')}" title="Fetch this email back from &quot;${escapeHtml(e.restoreDestinationLabel || '')}&quot; and put it in the Inbox">&#8617; Restore to Inbox</button></div>`
                      : ''
                  }
                </td>
                <td>
                  <strong>${escapeHtml(e.fromAddress || '—')}</strong>
                  <div>
                    ${escapeHtml(e.subject || '—')}
                    ${
                      e.internetMessageId
                        ? `<button type="button" class="button-link button-link--small hdm-activity-open-email-btn" data-internet-message-id="${escapeHtml(e.internetMessageId)}" data-destination-key="${escapeHtml(e.restoreDestinationKey || '')}" title="Open Email">&#8599;</button>`
                        : ''
                    }
                  </div>
                </td>
                <td>${activityDetailCellHtml(e, condensed)}</td>
                <td>${categoriesHtml(e.categories)}</td>
              </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      `;
      body.querySelectorAll('.rmmf-tab').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeTab = btn.dataset.tabKey;
          render();
        });
      });
      body.querySelectorAll('.hdm-activity-detail-toggle').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pre = btn.nextElementSibling;
          pre.hidden = !pre.hidden;
          btn.textContent = pre.hidden ? 'Show more' : 'Show less';
        });
      });
      body.querySelectorAll('.hdm-sortable').forEach((th) => {
        th.addEventListener('click', () => {
          const key = th.dataset.sortKey;
          if (sort.column === key) {
            sort.direction = sort.direction === 'asc' ? 'desc' : 'asc';
          } else {
            sort = { column: key, direction: 'asc' };
          }
          render();
        });
      });
      const filterInput = body.querySelector('.hdm-rules-filter-input');
      filterInput.addEventListener('input', (e) => {
        filterText = e.target.value;
        const selectionStart = e.target.selectionStart;
        render();
        const newInput = body.querySelector('.hdm-rules-filter-input');
        newInput.focus();
        newInput.setSelectionRange(selectionStart, selectionStart);
      });
      // Per-column filters (by request, Dec 2026) -- same re-focus/
      // restore-cursor-position dance as the Find box above, same
      // convention the main Inbox table's own per-column filters use.
      body.querySelectorAll('.hdm-filter-input').forEach((input) => {
        input.addEventListener('input', (e) => {
          const key = input.dataset.filterKey;
          columnFilters[key] = e.target.value;
          const selectionStart = e.target.selectionStart;
          render();
          const newInput = body.querySelector(`.hdm-filter-input[data-filter-key="${key}"]`);
          newInput.focus();
          newInput.setSelectionRange(selectionStart, selectionStart);
        });
      });
      // Open Ticket (by request, Dec 2026 -- "do we have the ticket
      // number that could be written into here") -- same /ticket-url
      // resolve-by-number + real-window-features pattern the main
      // Inbox table's own Open Ticket button already uses.
      body.querySelectorAll('.hdm-activity-open-ticket-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const number = btn.dataset.ticket;
          btn.disabled = true;
          try {
            const res = await fetch(`/api/helpdesk-mailbox/ticket-url?number=${encodeURIComponent(number)}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            window.open(data.url, '_blank', 'noopener,width=1200,height=900');
          } catch (err) {
            alert(`Error opening ticket: ${err.message}`);
          } finally {
            btn.disabled = false;
          }
        });
      });
      // Open Email (by request, Dec 2026 -- "put an open email link on
      // the Activity popup page") -- resolves the message's current
      // webLink server-side (it's folder-scoped, and this row's own
      // destinationKey, or the Inbox when there isn't one, is where the
      // email should still be) and opens it the same way the main Inbox
      // table's own Subject link already does.
      body.querySelectorAll('.hdm-activity-open-email-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const params = new URLSearchParams({ internetMessageId: btn.dataset.internetMessageId });
            if (btn.dataset.destinationKey) params.set('destinationKey', btn.dataset.destinationKey);
            const res = await fetch(`/api/helpdesk-mailbox/activity-log/email-link?${params.toString()}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            window.open(data.webLink, '_blank', 'noopener');
          } catch (err) {
            alert(`Error opening email: ${err.message}`);
          } finally {
            btn.disabled = false;
          }
        });
      });
      // Restore to Inbox (by request, Dec 2026 -- "a button to fetch the
      // email from the [destination] folder and put it back in the
      // inbox", for any moved-to folder, not just Dashboard to Autotask).
      body.querySelectorAll('.hdm-activity-restore-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const res = await fetch('/api/helpdesk-mailbox/activity-log/restore', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                internetMessageId: btn.dataset.internetMessageId,
                destinationKey: btn.dataset.destinationKey,
                subject: btn.dataset.subject || null,
                fromAddress: btn.dataset.fromAddress || null,
              }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            btn.textContent = 'Restored ✓';
          } catch (err) {
            alert(`Error restoring to Inbox: ${err.message}`);
            btn.disabled = false;
          }
        });
      });
    }

    refresh();
  }

  // A checklist of every known category (by request: "a popup with all
  // the choices... in about 3 x 4"), pre-ticked for whichever ones are
  // already on this message. Graph has no add/remove endpoint for
  // categories, only replace-the-whole-array (see server.js's own
  // comment on POST .../categories), so Save always sends back the
  // complete set of ticked boxes, never a delta. Same .history-modal-*
  // shell as the IT Glue Domains modal on Client Summary.
  async function openSetCategoriesModal(cell, m) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>Set Categories</span>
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

    const body = overlay.querySelector('.history-modal-body');
    try {
      const categories = await ensureAllCategories();
      const current = new Set(m.categories || []);
      body.innerHTML = `
        <div class="hdm-category-grid">
          ${categories
            .map((c) => {
              // Styled like the same coloured pills the table itself
              // uses (by request) -- an unchecked option is an outline in
              // that colour, a checked one fills solid, via the plain
              // CSS input:checked + sibling selector (styles.css), no JS
              // re-render needed to reflect the toggle.
              const colour = categoryColoursCache?.[c] || null;
              const style = colour ? ` style="--hdm-category-colour:${escapeHtml(colour)}"` : '';
              return `<label class="hdm-category-option"${style}>
                  <input type="checkbox" value="${escapeHtml(c)}"${current.has(c) ? ' checked' : ''} />
                  <span class="hdm-category-pill">${escapeHtml(stripCategoryOrderPrefix(c))}</span>
                </label>`;
            })
            .join('')}
        </div>
        <p class="status error hdm-category-error" hidden></p>
        <div class="hdm-category-modal-actions">
          <button type="button" class="button-link hdm-category-save-btn">Save</button>
          <button type="button" class="hdm-category-cancel-btn">Cancel</button>
        </div>
      `;
      body.querySelector('.hdm-category-cancel-btn').addEventListener('click', close);
      body.querySelector('.hdm-category-save-btn').addEventListener('click', async (e) => {
        const saveBtn = e.currentTarget;
        const errorEl = body.querySelector('.hdm-category-error');
        errorEl.hidden = true;
        const checked = [...body.querySelectorAll('.hdm-category-option input:checked')].map((el) => el.value);
        saveBtn.disabled = true;
        try {
          const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/categories`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              categories: checked,
              beforeCategories: m.categories || [],
              subject: m.subject || null,
              fromAddress: m.fromAddress || null,
              internetMessageId: m.internetMessageId || null,
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          m.categories = checked;
          cell.innerHTML = categoriesHtml(checked);
          close();
        } catch (err) {
          errorEl.hidden = false;
          errorEl.textContent = `Error: ${err.message}`;
          saveBtn.disabled = false;
        }
      });
    } catch (err) {
      body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  // Create Ticket (by request, Dec 2026) -- presets pre-fill the shared
  // form, every field stays editable, company/contact resolve from the
  // sender automatically when known or via a search sub-view when not
  // (falling back to HELPDESK_TICKET_FALLBACK_COMPANY_ID if skipped --
  // server.js's own job, not this function's). Same .history-modal-*
  // shell as openSetCategoriesModal above.
  // `opts` (Dec 2026, added for My Mail's own Create/Append Ticket) --
  // `routePrefix` picks which mailbox's create-ticket/add-to-ticket
  // routes this submits to, `getBodyPreview` picks which mailbox's body-
  // fetch supplies the description text. Both default to the original
  // shared-mailbox versions, so every existing call site (the main Inbox
  // table) needs no changes.
  // Pulls To:/Cc: addresses out of the quoted reply history Outlook
  // inserts into a message's own body on every reply (by request, Dec
  // 2026 -- "just the content of the current email when there's old
  // emails below", not a new Graph lookup). Matches the quoted header
  // block's own "To: ..."/"Cc: ..." lines, same labels regardless of
  // date-format locale.
  function extractQuotedHeaderAddresses(bodyText) {
    if (!bodyText) return [];
    const addresses = [];
    for (const line of bodyText.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:To|Cc)\s*:\s*(.+)$/i);
      if (!m) continue;
      const found = m[1].match(/[\w.+-]+@[\w-]+\.[\w.-]+/g);
      if (found) addresses.push(...found.map((a) => a.toLowerCase()));
    }
    return [...new Set(addresses)];
  }

  async function openCreateTicketModal(m, opts = {}) {
    const routePrefix = opts.routePrefix || '/api/helpdesk-mailbox/messages';
    const getBodyPreview = opts.getBodyPreview || getBodyPreviewText;
    // Computed up front (not down with the rest of state) so the window's
    // own header can reflect it immediately, by request ("Create/Append
    // to Ticket..." rather than always just "Create Ticket" when a
    // ticket number's already present).
    const hasExistingTicket = isValidTicketNumber(m.ticket);
    // A real separate window now, not a modal overlay (by request, Dec
    // 2026 -- "it closes when you move the mouse away") -- same
    // window.open() boilerplate as openRulesManagementModal()/
    // openActivityLogWindow() above. A dedicated named window re-focuses
    // on repeat clicks instead of stacking duplicates, and since there's
    // no backdrop and no mouseleave handler, nothing about where the
    // mouse is can ever close it -- only the close button, Escape, or the
    // window's own native close control.
    const win = window.open('', 'hdmCreateTicketWindow', 'width=760,height=900,resizable=yes,scrollbars=yes');
    if (!win) {
      alert('Could not open the Create Ticket window -- check your browser is not blocking popups for this site.');
      return;
    }
    const winDoc = win.document;
    winDoc.title = hasExistingTicket ? 'Create/Append to Ticket ...' : 'Create Ticket';
    const link = winDoc.createElement('link');
    link.rel = 'stylesheet';
    // Resolved against THIS window's own location, not left as a bare
    // "/styles.css" -- a blank window.open() target's base URI for
    // resolving an absolute path isn't reliably the opener's origin in
    // every browser, so this computes the real absolute URL up front.
    link.href = new URL('/styles.css', window.location.href).href;
    winDoc.head.appendChild(link);
    winDoc.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') || '');
    winDoc.body.style.margin = '0';
    // Same .history-modal-panel-header/.history-modal-close/.history-modal-body
    // classes the modal used before -- none of their styling (padding,
    // sticky header, close button) actually depended on the overlay/panel
    // wrapper, only .history-modal-panel itself did (width/max-height/
    // box-shadow for centering over a backdrop), so that's the only piece
    // dropped here.
    winDoc.body.innerHTML = `
      <div class="history-modal-panel-header">
        <span>${hasExistingTicket ? 'Create/Append to Ticket ...' : 'Create Ticket'}</span>
        <button type="button" class="history-modal-close" aria-label="Close">✕</button>
      </div>
      <div class="history-modal-body"><p class="status">Loading...</p></div>
    `;
    const close = () => {
      winDoc.removeEventListener('keydown', onKeydown);
      win.close();
    };
    function onKeydown(e) {
      if (e.key === 'Escape') close();
    }
    winDoc.addEventListener('keydown', onKeydown);
    winDoc.querySelector('.history-modal-close').addEventListener('click', close);

    const body = winDoc.querySelector('.history-modal-body');

    // "Add to Existing Ticket" (by request, Dec 2026) -- only ever
    // available when the Ticket column's CURRENT value is a cleanly
    // formatted ticket number (no separate search step), defaulting to
    // that mode when one's present, since a reply in an already-ticketed
    // thread is the more likely reason a ticket number's already there.
    // (hasExistingTicket itself is computed above, before the header.)
    const state = {
      mode: hasExistingTicket ? 'addToExisting' : 'createNew',
      companyId: null,
      companyName: null,
      contactId: null,
      contactName: null,
      title: (m.subject || '').slice(0, 255),
      // Add to Existing's own Title field (by request, Dec 2026 -- "like
      // the Create Ticket has") -- the EXISTING ticket's real title, not
      // the email's subject above, so this starts blank until the
      // ticket-status lookup below resolves it.
      appendTitle: '',
      note: '',
      priority: null,
      status: null,
      queue: null,
      source: null,
      category: null,
      // Operator audit trail (by request, Dec 2026 -- "the person
      // operating the dashboard ... needs to be recorded in a note on
      // the ticket ... which preset was used, which fields were
      // updated"). Tracks whichever preset button was last clicked, sent
      // along so the server can record it even though the fields it set
      // are just plain state by the time of submit -- NOT reset on a
      // later manual field edit, since "which preset this started from"
      // is still true even if it was then tweaked.
      presetUsed: null,
      appendPresetUsed: null,
      // Issue Type Presets (by request, Dec 2026 -- "a second set of
      // Presets under the existing Ticket Presets ... Issue Type
      // Presets") -- a SEPARATE preset system from the status/priority
      // ones above: these two fields are view-only, by request, and only
      // ever change via one of these preset buttons (never a free
      // dropdown/typed value anywhere on this page). null means "not
      // set" -- never sent to the server unless a preset button has
      // actually been clicked.
      issueTypeId: null,
      issueTypeLabel: null,
      subIssueTypeId: null,
      subIssueTypeLabel: null,
      issuePresetUsed: null,
      appendIssueTypeId: null,
      appendIssueTypeLabel: null,
      appendSubIssueTypeId: null,
      appendSubIssueTypeLabel: null,
      appendIssuePresetUsed: null,
      // "Allocate to Me"/dropdown (by request, Dec 2026). null means
      // unassigned for Create New, or "no change" for Add to Existing --
      // same semantics as appendStatus/appendPriority below.
      assignedResourceId: null,
      dueDate: '',
      includeAttachments: true,
      // Additional Note (by request, Dec 2026 -- separate from `note`
      // above, which is the email itself and always becomes its own
      // ticket note with no Description/Resolution tie-in). This is a
      // SECOND, optional, technician-typed note, created right after the
      // email note so it reads later in the ticket's note history -- and
      // THIS is the one the two checkboxes apply to. Blank/unchecked by
      // default in both modes; nothing changes unless the technician
      // actually types one.
      additionalNote: '',
      includeAdditionalNoteInDescription: false,
      includeAdditionalNoteInResolution: false,
      // Append presets (by request, Dec 2026) -- Add to Existing's own
      // optional status/priority/due date change, separate from Create
      // New's state.priority/status/dueDate above. null/'' means "no
      // change" -- never sent unless a preset or dropdown actually sets
      // one, since an existing ticket's own values shouldn't move just
      // because this modal was opened.
      appendStatus: null,
      appendPriority: null,
      appendDueDate: '',
      // "Ticket Current Status = ..." (by request, Dec 2026) -- fetched
      // up front alongside everything else, only when there's actually
      // an existing ticket to report on. null while loading/unavailable;
      // the mode switcher just doesn't show a status line in that case.
      currentStatus: null,
    };

    let config;
    let fieldOptions;
    let assignableResources;
    try {
      const [cfg, opts, resourcesRes, resolveRes, bodyText, statusRes] = await Promise.all([
        ensureTicketConfig(),
        ensureTicketFieldOptions(),
        ensureAssignableResources(),
        // Skipped entirely once there's already a ticket number (Add to
        // Existing mode) -- that ticket's company is already fixed, so
        // there's nothing for this lookup to decide (by request, Dec
        // 2026: "When a ticket number is specified, the client lookup
        // is not required at all").
        hasExistingTicket
          ? Promise.resolve({ resolved: null })
          : fetch(
              `/api/helpdesk-mailbox/resolve-contact?address=${encodeURIComponent(m.fromAddress || '')}${(m.toRecipients || [])
                .filter((r) => r.address)
                .map((r) => `&to=${encodeURIComponent(r.address)}`)
                .join('')}`
            ).then((r) => r.json()),
        getBodyPreview(m).catch((err) => `(Could not load email body: ${err.message})`),
        hasExistingTicket
          ? fetch(`/api/helpdesk-mailbox/ticket-status?number=${encodeURIComponent(m.ticket)}`)
              .then((r) => r.json())
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      config = cfg;
      fieldOptions = opts;
      assignableResources = resourcesRes.resources || [];
      state.note = bodyText;
      if (statusRes && !statusRes.error) {
        state.currentStatus = statusRes;
        state.appendTitle = statusRes.title || '';
      }
      const standardPreset = config.presets[0];
      state.priority = Number(standardPreset?.fields.priority) || fieldOptions.priorities[0]?.value || null;
      state.status = Number(standardPreset?.fields.status) || fieldOptions.statuses[0]?.value || null;
      state.queue = config.queueId;
      state.source = config.sourceId;
      let resolved = resolveRes.resolved;
      // "Old emails below" fallback (see extractQuotedHeaderAddresses
      // above) -- From, then To (both just above), then a previous
      // email in the trail, on every tab now (by request, Dec 2026 --
      // previously Filing-only), only when the From/To check above
      // found nothing and there's no existing ticket to fall back to.
      if (!resolved && !hasExistingTicket) {
        const quotedAddresses = extractQuotedHeaderAddresses(bodyText);
        if (quotedAddresses.length > 0) {
          const fallbackRes = await fetch(`/api/helpdesk-mailbox/resolve-contact?${quotedAddresses.map((a) => `to=${encodeURIComponent(a)}`).join('&')}`)
            .then((r) => r.json())
            .catch(() => null);
          resolved = fallbackRes?.resolved || null;
        }
      }
      // Never auto-resolve to the MSP's own internal company (by request,
      // Dec 2026, after a real email auto-resolved to a real "Helpdesk IT
      // Ambient IT" contact under Ambient IT itself) -- every OTHER auto-
      // resolve is fine as-is. Leaving state.companyId/contactId unset
      // here means the same company-choice prompt an unresolved sender
      // already gets (fallback / Ambient iT / search) shows instead of
      // silently pre-filling the internal company.
      if (resolved && resolved.companyId !== config.internalCompanyId) {
        state.companyId = resolved.companyId;
        state.companyName = resolved.companyName;
        state.contactId = resolved.contactId;
        state.contactName = resolved.contactName;
      }
      renderForm();
    } catch (err) {
      body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
      return;
    }

    // Snapshot of the preset-affected fields as they stood right when
    // this modal opened (by request, Dec 2026) -- applyPreset/
    // applyAppendPreset below revert to this FIRST, before layering the
    // clicked preset's own fields on top, so switching presets never
    // leaves behind a field the PREVIOUS preset set but this one
    // doesn't mention.
    const initialState = {
      priority: state.priority,
      status: state.status,
      queue: state.queue,
      category: state.category,
      dueDate: state.dueDate,
      appendStatus: state.appendStatus,
      appendPriority: state.appendPriority,
      appendDueDate: state.appendDueDate,
    };

    // A preset field value of exactly 0 means "leave as is -- don't
    // touch this field" (by request, Dec 2026), e.g. an Add to Existing
    // Ticket preset that should only bump priority without forcing
    // status back to some default. No real Autotask priority/status/
    // queue/ticketCategory id is ever 0, so this can never collide with
    // a genuine value.
    function presetFieldOrNoChange(raw) {
      if (!raw) return null;
      const n = Number(raw);
      return n === 0 ? null : n;
    }

    // Alphabetical by label, for the Priority dropdown in both Create
    // Ticket and Add to Existing Ticket (by request, Dec 2026) -- a
    // sorted COPY, so the Standard preset's own "first priority"
    // fallback default above keeps using Autotask's own tenant order.
    function sortedPriorityOptions() {
      return [...fieldOptions.priorities].sort((a, b) => a.label.localeCompare(b.label));
    }

    function applyPreset(preset) {
      // Revert to the form's opened-with values FIRST (see initialState
      // above), then layer this preset's own fields on top.
      state.priority = initialState.priority;
      state.status = initialState.status;
      state.queue = initialState.queue;
      state.category = initialState.category;
      state.dueDate = initialState.dueDate;
      const f = preset.fields;
      const priority = presetFieldOrNoChange(f.priority);
      if (priority !== null) state.priority = priority;
      const status = presetFieldOrNoChange(f.status);
      if (status !== null) state.status = status;
      const queue = presetFieldOrNoChange(f.queue);
      if (queue !== null) state.queue = queue;
      const category = presetFieldOrNoChange(f.category);
      if (category !== null) state.category = category;
      if (f.dueDate === 'today') state.dueDate = new Date().toISOString().slice(0, 10);
      state.presetUsed = preset.name;
      renderForm();
    }

    function applyAppendPreset(preset) {
      // Revert to the form's opened-with values FIRST (see initialState
      // above), then layer this preset's own fields on top.
      state.appendStatus = initialState.appendStatus;
      state.appendPriority = initialState.appendPriority;
      state.appendDueDate = initialState.appendDueDate;
      const f = preset.fields;
      const status = presetFieldOrNoChange(f.status);
      if (status !== null) state.appendStatus = status;
      const priority = presetFieldOrNoChange(f.priority);
      if (priority !== null) state.appendPriority = priority;
      if (f.dueDate === 'today') state.appendDueDate = new Date().toISOString().slice(0, 10);
      state.appendPresetUsed = preset.name;
      renderForm();
    }

    // Issue Type Presets (by request, Dec 2026) -- a separate, simpler
    // preset system from applyPreset()/applyAppendPreset() above: there's
    // no dropdown these two fields could otherwise hold (view-only, by
    // request), so there's nothing to "revert to" first -- clicking a
    // preset just sets both ids/labels directly, straight from the
    // already-resolved config.issuePresets entry (server-resolved against
    // the live Autotask picklist -- see ticket-config's own comment).
    // Disabled/unresolved presets (preset.error) never reach here --
    // their buttons carry no data-preset and are rendered `disabled`.
    function applyIssuePreset(preset) {
      state.issueTypeId = preset.issueTypeId;
      state.issueTypeLabel = preset.issueTypeLabel;
      state.subIssueTypeId = preset.subIssueTypeId;
      state.subIssueTypeLabel = preset.subIssueTypeLabel;
      state.issuePresetUsed = preset.name;
      renderForm();
    }
    function applyAppendIssuePreset(preset) {
      state.appendIssueTypeId = preset.issueTypeId;
      state.appendIssueTypeLabel = preset.issueTypeLabel;
      state.appendSubIssueTypeId = preset.subIssueTypeId;
      state.appendSubIssueTypeLabel = preset.subIssueTypeLabel;
      state.appendIssuePresetUsed = preset.name;
      renderForm();
    }

    // Shared markup for the Issue Type Presets row, used by both
    // renderCreateNewForm() and renderAddToExistingForm() below (by
    // request, "a second set of Presets under the existing Ticket
    // Presets" -- ONE shared list, same buttons either way). A preset
    // the server couldn't resolve against the live Autotask picklist
    // (preset.error -- see getResolvedIssuePresets() server-side) renders
    // disabled with its error as a tooltip, instead of silently doing
    // nothing or guessing -- it carries no data-preset, so the click
    // wiring below can never apply it even if a browser somehow fires a
    // click on a disabled button.
    function issuePresetButtonsHtml(presets, btnClass) {
      if (!presets || presets.length === 0) return '';
      return `<div class="hdm-ticket-presets hdm-ticket-issue-presets">
                <span class="hdm-ticket-presets-label">Issue Type Presets:</span>
                <div class="hdm-ticket-presets-buttons">
                  ${presets
                    .map((p) => {
                      if (p.error) {
                        return `<button type="button" class="button-link button-link--small ${btnClass}" disabled title="${escapeHtml(p.error)}">${escapeHtml(p.name)}</button>`;
                      }
                      const style = p.color ? ` style="background:color-mix(in srgb, ${escapeHtml(p.color)} 15%, transparent);color:${escapeHtml(p.color)}"` : '';
                      return `<button type="button" class="button-link button-link--small ${btnClass}" data-preset="${escapeHtml(p.name)}"${style}>${escapeHtml(p.name)}</button>`;
                    })
                    .join('')}
                </div>
              </div>`;
    }

    // "Allocate to Me" (by request, Dec 2026) -- one click sets the
    // dropdown to the logged-in user's own Autotask Resource (resolved by
    // email, same shared helper @dashboard/about-me's own resource picker
    // uses). Shared by both forms -- same state.assignedResourceId field,
    // same "null means unassigned/no-change" semantics either way.
    function allocateToMe() {
      if (!config.myResourceId) return;
      state.assignedResourceId = config.myResourceId;
      renderForm();
    }

    // Shown above EITHER form, only when the Ticket box already holds a
    // valid number -- lets the technician switch either direction
    // (e.g. a reply that should actually start a fresh ticket instead).
    function modeSwitcherHtml() {
      if (!hasExistingTicket) return '';
      // Shown to the right of the two buttons, by request -- green for
      // Complete, blue for Billing - Contract, orange for any other
      // status, matched against the real status LABEL text
      // (case-insensitively) -- every status gets a colour now, not just
      // HELPDESK_TICKET_WARNING_STATUS_IDS' own two.
      const statusColourClass = (() => {
        const s = (state.currentStatus?.status || '').trim().toLowerCase();
        if (s === 'complete') return 'hdm-ticket-current-status--complete';
        if (s === 'billing - contract') return 'hdm-ticket-current-status--billing';
        return 'hdm-ticket-current-status--other';
      })();
      const statusHtml = state.currentStatus
        ? `<span class="hdm-ticket-current-status ${statusColourClass}">Ticket Current Status = <strong>${escapeHtml(state.currentStatus.status)}</strong></span>`
        : '';
      return `
        <div class="hdm-ticket-mode-switcher">
          <button type="button" class="button-link button-link--small hdm-open-ticket-btn" data-ticket="${escapeHtml(m.ticket)}" title="Open Ticket in Autotask">&#8599;</button>
          <div class="hdm-ticket-mode-toggle">
            <button type="button" class="hdm-ticket-mode-btn${state.mode === 'addToExisting' ? ' hdm-ticket-mode-btn--active' : ''}" data-mode="addToExisting">Add to Ticket #${escapeHtml(m.ticket)}</button>
            <button type="button" class="hdm-ticket-mode-btn${state.mode === 'createNew' ? ' hdm-ticket-mode-btn--active' : ''}" data-mode="createNew">Create New Ticket</button>
          </div>
          ${statusHtml}
        </div>
      `;
    }
    function wireModeSwitcher() {
      body.querySelectorAll('.hdm-ticket-mode-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (btn.dataset.mode === state.mode) return;
          state.mode = btn.dataset.mode;
          renderForm();
        });
      });
      // Open Ticket (by request, Dec 2026 -- same icon/button as the main
      // Inbox table's own .hdm-open-ticket-btn; couldn't sit visually
      // BETWEEN the two mode buttons without breaking their joined
      // segmented-control look, so it sits right before them instead,
      // per request) -- same /ticket-url resolve-by-number + real-window-
      // features pattern every other Open Ticket control on this page
      // uses.
      const openBtn = body.querySelector('.hdm-ticket-mode-switcher .hdm-open-ticket-btn');
      if (openBtn) {
        openBtn.addEventListener('click', async () => {
          const number = openBtn.dataset.ticket;
          openBtn.disabled = true;
          try {
            const res = await fetch(`/api/helpdesk-mailbox/ticket-url?number=${encodeURIComponent(number)}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            window.open(data.url, '_blank', 'noopener,width=1200,height=900');
          } catch (err) {
            alert(`Error opening ticket: ${err.message}`);
          } finally {
            openBtn.disabled = false;
          }
        });
      }
    }

    function renderForm() {
      if (state.mode === 'addToExisting') {
        renderAddToExistingForm();
      } else {
        renderCreateNewForm();
      }
    }

    function renderAddToExistingForm() {
      body.innerHTML = `
        ${modeSwitcherHtml()}
        ${
          config.appendPresets.length
            ? `<div class="hdm-ticket-presets">
                <span class="hdm-ticket-presets-label">Ticket Presets:</span>
                <div class="hdm-ticket-presets-buttons">
                  ${config.appendPresets
                    .map((p) => {
                      const style = p.color ? ` style="background:color-mix(in srgb, ${escapeHtml(p.color)} 15%, transparent);color:${escapeHtml(p.color)}"` : '';
                      return `<button type="button" class="button-link button-link--small hdm-ticket-append-preset-btn" data-preset="${escapeHtml(p.name)}"${style}>${escapeHtml(p.name)}</button>`;
                    })
                    .join('')}
                  <span class="hdm-ticket-presets-hint">... You can still edit the details below</span>
                </div>
              </div>`
            : ''
        }
        ${issuePresetButtonsHtml(config.issuePresets, 'hdm-ticket-append-issue-preset-btn')}
        ${
          state.currentStatus && (state.currentStatus.companyName || state.currentStatus.contactName)
            ? `<p class="hdm-ticket-search-context">Client: <strong>${escapeHtml(state.currentStatus.companyName || 'Unknown')}</strong>${
                state.currentStatus.contactName ? ` &middot; Contact: <strong>${escapeHtml(state.currentStatus.contactName)}</strong>` : ''
              }</p>`
            : ''
        }
        <p class="hdm-ticket-search-context">Adding this email as a note (plus the original email and its attachments) to <strong>Ticket #${escapeHtml(m.ticket)}</strong>.</p>
        <input type="text" class="hdm-ticket-title-input hdm-ticket-append-title-input" value="${escapeHtml(state.appendTitle)}" maxlength="255" />
        <label class="hdm-ticket-field-label">Note</label>
        <textarea class="hdm-ticket-description-input" rows="10">${escapeHtml(state.note)}</textarea>
        <div class="hdm-ticket-field-grid">
          <label>Status <span class="hdm-ticket-optional-hint">(currently: ${escapeHtml(state.currentStatus?.status || 'unknown')})</span>
            <select class="hdm-ticket-append-status-select">
              <option value=""${state.appendStatus ? '' : ' selected'}>(no change)</option>
              ${fieldOptions.statuses.map((o) => `<option value="${o.value}"${o.value === state.appendStatus ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
            </select>
          </label>
          <label>Priority <span class="hdm-ticket-optional-hint">(currently: ${escapeHtml(state.currentStatus?.priority || 'unknown')})</span>
            <select class="hdm-ticket-append-priority-select">
              <option value=""${state.appendPriority ? '' : ' selected'}>(no change)</option>
              ${sortedPriorityOptions().map((o) => `<option value="${o.value}"${o.value === state.appendPriority ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
            </select>
          </label>
          <label>Due Date <span class="hdm-ticket-optional-hint">(currently: ${escapeHtml(formatDueDateOnly(state.currentStatus?.dueDateTime))})</span>
            <input type="date" class="hdm-ticket-append-duedate-input" value="${escapeHtml(state.appendDueDate)}" />
          </label>
          <label>Assigned To <span class="hdm-ticket-optional-hint">(currently: ${escapeHtml(state.currentStatus?.assignedResourceName || 'unassigned')})</span>
            <div class="hdm-ticket-assign-row">
              <select class="hdm-ticket-append-assigned-select">
                <option value=""${state.assignedResourceId ? '' : ' selected'}>(no change)</option>
                ${assignableResources.map((r) => `<option value="${r.id}"${r.id === state.assignedResourceId ? ' selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}
              </select>
              <button type="button" class="button-link button-link--small hdm-ticket-allocate-me-btn"${config.myResourceId ? '' : ' disabled title="Your account isn\'t linked to an Autotask Resource"'}>Allocate to Me</button>
            </div>
          </label>
          <label>Issue Type/Sub-Type: <span class="hdm-ticket-optional-hint">(currently: ${escapeHtml(state.currentStatus?.issueType || 'unknown')} + ${escapeHtml(state.currentStatus?.subIssueType || 'unknown')}; set via preset above)</span>
            <span class="hdm-ticket-readonly-field">${
              state.appendIssueTypeLabel ? `${escapeHtml(state.appendIssueTypeLabel)} + ${escapeHtml(state.appendSubIssueTypeLabel || '(none)')}` : '(no change)'
            }</span>
          </label>
        </div>
        <label class="hdm-ticket-field-label">Additional Note <span class="hdm-ticket-optional-hint">(optional -- added after the note above)</span></label>
        <textarea class="hdm-ticket-additional-note-input" rows="4">${escapeHtml(state.additionalNote)}</textarea>
        <div class="hdm-ticket-note-checkboxes">
          <label class="hdm-ticket-checkbox-label">
            <input type="checkbox" class="hdm-ticket-note-in-description"${state.includeAdditionalNoteInDescription ? ' checked' : ''} /> Also add to top of Description
          </label>
          <label class="hdm-ticket-checkbox-label">
            <input type="checkbox" class="hdm-ticket-note-in-resolution"${state.includeAdditionalNoteInResolution ? ' checked' : ''} /> Also add to top of Resolution
          </label>
        </div>
        <p class="status error hdm-ticket-error" hidden></p>
        <div class="hdm-ticket-actions-row">
          <label class="hdm-ticket-checkbox-label">
            <input type="checkbox" class="hdm-ticket-include-attachments"${state.includeAttachments ? ' checked' : ''} /> Include attachments
          </label>
          <div class="hdm-category-modal-actions">
            <button type="button" class="button-link refresh-button--emphasis hdm-ticket-create-btn">Add to Ticket</button>
            <button type="button" class="hdm-category-cancel-btn">Cancel</button>
          </div>
        </div>
      `;
      wireModeSwitcher();
      body.querySelectorAll('.hdm-ticket-append-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const preset = config.appendPresets.find((p) => p.name === btn.dataset.preset);
          if (preset) applyAppendPreset(preset);
        });
      });
      body.querySelectorAll('.hdm-ticket-append-issue-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const preset = config.issuePresets.find((p) => p.name === btn.dataset.preset);
          if (preset) applyAppendIssuePreset(preset);
        });
      });
      body.querySelector('.hdm-category-cancel-btn').addEventListener('click', close);
      body.querySelector('.hdm-ticket-append-title-input').addEventListener('input', (e) => {
        state.appendTitle = e.target.value;
      });
      body.querySelector('.hdm-ticket-description-input').addEventListener('input', (e) => {
        state.note = e.target.value;
      });
      body.querySelector('.hdm-ticket-append-status-select').addEventListener('change', (e) => {
        state.appendStatus = e.target.value ? Number(e.target.value) : null;
      });
      body.querySelector('.hdm-ticket-append-priority-select').addEventListener('change', (e) => {
        state.appendPriority = e.target.value ? Number(e.target.value) : null;
      });
      body.querySelector('.hdm-ticket-append-duedate-input').addEventListener('change', (e) => {
        state.appendDueDate = e.target.value;
      });
      body.querySelector('.hdm-ticket-append-assigned-select').addEventListener('change', (e) => {
        state.assignedResourceId = e.target.value ? Number(e.target.value) : null;
      });
      body.querySelector('.hdm-ticket-allocate-me-btn').addEventListener('click', allocateToMe);
      body.querySelector('.hdm-ticket-additional-note-input').addEventListener('input', (e) => {
        state.additionalNote = e.target.value;
      });
      body.querySelector('.hdm-ticket-note-in-description').addEventListener('change', (e) => {
        state.includeAdditionalNoteInDescription = e.target.checked;
      });
      body.querySelector('.hdm-ticket-note-in-resolution').addEventListener('change', (e) => {
        state.includeAdditionalNoteInResolution = e.target.checked;
      });
      body.querySelector('.hdm-ticket-include-attachments').addEventListener('change', (e) => {
        state.includeAttachments = e.target.checked;
      });
      body.querySelector('.hdm-ticket-create-btn').addEventListener('click', submitTicket);
    }

    // Before resorting to the fallback company (by request, Dec 2026 --
    // "prompt the user for whether to create the ticket under .FIX
    // CLIENT or Ambient iT or Enter a Client name") -- shown only when
    // the sender genuinely didn't resolve to a known contact (state.
    // companyId is null, never 0 -- 0 is a real company, "Ambient IT"
    // itself, same company-id-0 bug fixed server-side today), so an
    // unresolved sender can never silently fall through to the fallback
    // company without a technician actively choosing it.
    function renderCompanyChoicePrompt() {
      body.innerHTML = `
        ${modeSwitcherHtml()}
        <p class="hdm-ticket-search-context">This sender didn't resolve to a known contact. Which company should this ticket be created under?</p>
        <div class="hdm-category-modal-actions">
          <button type="button" class="button-link button-link--small hdm-ticket-choice-fallback-btn">${escapeHtml(config.fallbackCompanyName || `Company #${config.fallbackCompanyId}`)}</button>
          <button type="button" class="button-link button-link--small hdm-ticket-choice-internal-btn"${config.internalCompanyId === null ? ' disabled title="HELPDESK_TICKET_INTERNAL_COMPANY_ID is not configured"' : ''}>${escapeHtml(config.internalCompanyName || 'Internal company')}</button>
          <button type="button" class="button-link button-link--small hdm-ticket-choice-search-btn">Go back to enter a Client Name</button>
        </div>
      `;
      body.querySelector('.hdm-ticket-choice-fallback-btn').addEventListener('click', () => {
        state.companyId = config.fallbackCompanyId;
        state.companyName = config.fallbackCompanyName;
        renderForm();
      });
      const internalBtn = body.querySelector('.hdm-ticket-choice-internal-btn');
      if (config.internalCompanyId !== null) {
        internalBtn.addEventListener('click', () => {
          state.companyId = config.internalCompanyId;
          state.companyName = config.internalCompanyName;
          renderForm();
        });
      }
      body.querySelector('.hdm-ticket-choice-search-btn').addEventListener('click', () => renderCompanySearch());
    }

    // AT.Close's own stripped-down Create Ticket form (by request, Dec
    // 2026: "doesn't need any of the Presets (either type). Allow the
    // Title change and the Note... and all other fields below that can
    // go" -- Company/Contact and their Search buttons stay, "below that"
    // means below Note: priority/status/queue/source/category/due date/
    // assigned resource/issue type/additional note all go). Those still
    // get SENT on submit using whatever was already auto-resolved or
    // defaulted when the modal opened (submitTicket() reads state.*,
    // never these fields' own inputs) -- there's just no UI here for a
    // technician to fuss with them for this source.
    function renderCreateNewFormForClose() {
      const companyLine = state.companyId !== null
        ? `Resolved: <strong>${escapeHtml(state.companyName || `Company #${state.companyId}`)}</strong>`
        : `<span class="hdm-ticket-unresolved">Not resolved -- you'll be asked to pick a company when you create the ticket.</span>`;
      const contactLine = state.contactId
        ? `Contact: <strong>${escapeHtml(state.contactName || `Contact #${state.contactId}`)}</strong>`
        : `<span class="hdm-ticket-unresolved">No contact selected.</span>`;
      body.innerHTML = `
        ${modeSwitcherHtml()}
        <div class="hdm-ticket-form">
          <div class="hdm-ticket-form-row">
            <span class="hdm-ticket-company-line">${companyLine}</span>
            <button type="button" class="button-link button-link--small hdm-ticket-search-company-btn">Search company...</button>
          </div>
          <div class="hdm-ticket-form-row">
            <span class="hdm-ticket-contact-line">${contactLine}</span>
            <button type="button" class="button-link button-link--small hdm-ticket-search-contact-btn"${state.companyId ? '' : ' disabled'}>Search contact...</button>
          </div>
          <label class="hdm-ticket-field-label hdm-ticket-title-label">Write a Better Title here ... </label>
          <input type="text" class="hdm-ticket-title-input" value="${escapeHtml(state.title)}" maxlength="255" />
          <label class="hdm-ticket-field-label">Note</label>
          <textarea class="hdm-ticket-description-input" rows="8">${escapeHtml(state.note)}</textarea>
          <label class="hdm-ticket-field-label">Additional Note <span class="hdm-ticket-optional-hint">(optional -- added after the note above)</span></label>
          <textarea class="hdm-ticket-additional-note-input" rows="4">${escapeHtml(state.additionalNote)}</textarea>
          <div class="hdm-ticket-note-checkboxes">
            <label class="hdm-ticket-checkbox-label">
              <input type="checkbox" class="hdm-ticket-note-in-description"${state.includeAdditionalNoteInDescription ? ' checked' : ''} /> Also add to top of Description
            </label>
            <label class="hdm-ticket-checkbox-label">
              <input type="checkbox" class="hdm-ticket-note-in-resolution"${state.includeAdditionalNoteInResolution ? ' checked' : ''} /> Also add to top of Resolution
            </label>
          </div>
        </div>
        <p class="status error hdm-ticket-error" hidden></p>
        <div class="hdm-category-modal-actions hdm-category-modal-actions--end">
          <button type="button" class="button-link refresh-button--emphasis hdm-ticket-create-btn">Create Ticket</button>
          <button type="button" class="hdm-category-cancel-btn">Cancel</button>
        </div>
      `;
      wireModeSwitcher();
      body.querySelector('.hdm-category-cancel-btn').addEventListener('click', close);
      body.querySelector('.hdm-ticket-title-input').addEventListener('input', (e) => {
        state.title = e.target.value;
      });
      body.querySelector('.hdm-ticket-description-input').addEventListener('input', (e) => {
        state.note = e.target.value;
      });
      body.querySelector('.hdm-ticket-additional-note-input').addEventListener('input', (e) => {
        state.additionalNote = e.target.value;
      });
      body.querySelector('.hdm-ticket-note-in-description').addEventListener('change', (e) => {
        state.includeAdditionalNoteInDescription = e.target.checked;
      });
      body.querySelector('.hdm-ticket-note-in-resolution').addEventListener('change', (e) => {
        state.includeAdditionalNoteInResolution = e.target.checked;
      });
      body.querySelector('.hdm-ticket-search-company-btn').addEventListener('click', () => renderCompanySearch());
      body.querySelector('.hdm-ticket-search-contact-btn').addEventListener('click', () => {
        if (state.companyId) renderContactSearch();
      });
      body.querySelector('.hdm-ticket-create-btn').addEventListener('click', submitTicket);
    }

    function renderCreateNewForm() {
      if (m.isCloseSource) {
        renderCreateNewFormForClose();
        return;
      }
      const companyLine = state.companyId !== null
        ? `Resolved: <strong>${escapeHtml(state.companyName || `Company #${state.companyId}`)}</strong>`
        : `<span class="hdm-ticket-unresolved">Not resolved -- you'll be asked to pick a company when you create the ticket.</span>`;
      const contactLine = state.contactId
        ? `Contact: <strong>${escapeHtml(state.contactName || `Contact #${state.contactId}`)}</strong>`
        : `<span class="hdm-ticket-unresolved">No contact selected.</span>`;

      body.innerHTML = `
        ${modeSwitcherHtml()}
        ${
          config.presets.length
            ? `<div class="hdm-ticket-presets">
                <span class="hdm-ticket-presets-label">Ticket Presets:</span>
                <div class="hdm-ticket-presets-buttons">
                  ${config.presets
                    .map((p) => {
                      // The real dashboard-wide "faded pill" convention (by
                      // request -- these looked like the Move buttons' solid
                      // fill before, not like Contract Checks' own buttons):
                      // color-mix 15% tint as background, the colour itself as
                      // text -- the exact formula .cc-subs-expiring-btn--alert
                      // and every other .text-highlight-* pill on this dashboard
                      // already uses, not a fresh one-off look.
                      const style = p.color ? ` style="background:color-mix(in srgb, ${escapeHtml(p.color)} 15%, transparent);color:${escapeHtml(p.color)}"` : '';
                      return `<button type="button" class="button-link button-link--small hdm-ticket-preset-btn" data-preset="${escapeHtml(p.name)}"${style}>${escapeHtml(p.name)}</button>`;
                    })
                    .join('')}
                  <span class="hdm-ticket-presets-hint">... You can still edit the details below</span>
                </div>
              </div>`
            : ''
        }
        ${issuePresetButtonsHtml(config.issuePresets, 'hdm-ticket-issue-preset-btn')}
        <div class="hdm-ticket-form">
          <div class="hdm-ticket-form-row">
            <span class="hdm-ticket-company-line">${companyLine}</span>
            <button type="button" class="button-link button-link--small hdm-ticket-search-company-btn">Search company...</button>
          </div>
          <div class="hdm-ticket-form-row">
            <span class="hdm-ticket-contact-line">${contactLine}</span>
            <button type="button" class="button-link button-link--small hdm-ticket-search-contact-btn"${state.companyId ? '' : ' disabled'}>Search contact...</button>
          </div>
          <label class="hdm-ticket-field-label hdm-ticket-title-label">Write a Better Title here ... </label>
          <input type="text" class="hdm-ticket-title-input" value="${escapeHtml(state.title)}" maxlength="255" />
          <label class="hdm-ticket-field-label">Note</label>
          <textarea class="hdm-ticket-description-input" rows="8">${escapeHtml(state.note)}</textarea>
          <div class="hdm-ticket-field-grid">
            <label>Priority
              <select class="hdm-ticket-priority-select">
                ${sortedPriorityOptions().map((o) => `<option value="${o.value}"${o.value === state.priority ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
              </select>
            </label>
            <label>Status
              <select class="hdm-ticket-status-select">
                ${fieldOptions.statuses.map((o) => `<option value="${o.value}"${o.value === state.status ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
              </select>
            </label>
            <label>Queue
              <select class="hdm-ticket-queue-select">
                ${fieldOptions.queues.map((o) => `<option value="${o.value}"${o.value === state.queue ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
              </select>
            </label>
            <label>Source
              <select class="hdm-ticket-source-select">
                ${fieldOptions.sources.map((o) => `<option value="${o.value}"${o.value === state.source ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
              </select>
            </label>
            <label>Category
              <select class="hdm-ticket-category-select">
                <option value=""${state.category ? '' : ' selected'}>(none)</option>
                ${fieldOptions.categories.map((o) => `<option value="${o.value}"${o.value === state.category ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
              </select>
            </label>
            <label>Due Date
              <input type="date" class="hdm-ticket-duedate-input" value="${escapeHtml(state.dueDate)}" />
            </label>
            <label>Assigned To
              <div class="hdm-ticket-assign-row">
                <select class="hdm-ticket-assigned-select">
                  <option value=""${state.assignedResourceId ? '' : ' selected'}>(unassigned)</option>
                  ${assignableResources.map((r) => `<option value="${r.id}"${r.id === state.assignedResourceId ? ' selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}
                </select>
                <button type="button" class="button-link button-link--small hdm-ticket-allocate-me-btn"${config.myResourceId ? '' : ' disabled title="Your account isn\'t linked to an Autotask Resource"'}>Allocate to Me</button>
              </div>
            </label>
            <label class="hdm-ticket-checkbox-label">
              <input type="checkbox" class="hdm-ticket-include-attachments"${state.includeAttachments ? ' checked' : ''} /> Include attachments
            </label>
            <label>Issue Type/Sub-Type: <span class="hdm-ticket-optional-hint">(set via preset above)</span>
              <span class="hdm-ticket-readonly-field">${
                state.issueTypeLabel ? `${escapeHtml(state.issueTypeLabel)} + ${escapeHtml(state.subIssueTypeLabel || '(none)')}` : '(none)'
              }</span>
            </label>
          </div>
          <label class="hdm-ticket-field-label">Additional Note <span class="hdm-ticket-optional-hint">(optional -- added after the note above)</span></label>
          <textarea class="hdm-ticket-additional-note-input" rows="4">${escapeHtml(state.additionalNote)}</textarea>
          <div class="hdm-ticket-note-checkboxes">
            <label class="hdm-ticket-checkbox-label">
              <input type="checkbox" class="hdm-ticket-note-in-description"${state.includeAdditionalNoteInDescription ? ' checked' : ''} /> Also add to top of Description
            </label>
            <label class="hdm-ticket-checkbox-label">
              <input type="checkbox" class="hdm-ticket-note-in-resolution"${state.includeAdditionalNoteInResolution ? ' checked' : ''} /> Also add to top of Resolution
            </label>
          </div>
        </div>
        <p class="status error hdm-ticket-error" hidden></p>
        <div class="hdm-category-modal-actions hdm-category-modal-actions--end">
          <button type="button" class="button-link refresh-button--emphasis hdm-ticket-create-btn">Create Ticket</button>
          <button type="button" class="hdm-category-cancel-btn">Cancel</button>
        </div>
      `;

      wireModeSwitcher();
      body.querySelector('.hdm-category-cancel-btn').addEventListener('click', close);
      body.querySelectorAll('.hdm-ticket-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const preset = config.presets.find((p) => p.name === btn.dataset.preset);
          if (preset) applyPreset(preset);
        });
      });
      body.querySelectorAll('.hdm-ticket-issue-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const preset = config.issuePresets.find((p) => p.name === btn.dataset.preset);
          if (preset) applyIssuePreset(preset);
        });
      });
      body.querySelector('.hdm-ticket-title-input').addEventListener('input', (e) => {
        state.title = e.target.value;
      });
      body.querySelector('.hdm-ticket-description-input').addEventListener('input', (e) => {
        state.note = e.target.value;
      });
      body.querySelector('.hdm-ticket-additional-note-input').addEventListener('input', (e) => {
        state.additionalNote = e.target.value;
      });
      body.querySelector('.hdm-ticket-note-in-description').addEventListener('change', (e) => {
        state.includeAdditionalNoteInDescription = e.target.checked;
      });
      body.querySelector('.hdm-ticket-note-in-resolution').addEventListener('change', (e) => {
        state.includeAdditionalNoteInResolution = e.target.checked;
      });
      body.querySelector('.hdm-ticket-priority-select').addEventListener('change', (e) => {
        state.priority = Number(e.target.value);
      });
      body.querySelector('.hdm-ticket-status-select').addEventListener('change', (e) => {
        state.status = Number(e.target.value);
      });
      body.querySelector('.hdm-ticket-queue-select').addEventListener('change', (e) => {
        state.queue = Number(e.target.value);
      });
      body.querySelector('.hdm-ticket-source-select').addEventListener('change', (e) => {
        state.source = Number(e.target.value);
      });
      body.querySelector('.hdm-ticket-category-select').addEventListener('change', (e) => {
        state.category = e.target.value ? Number(e.target.value) : null;
      });
      body.querySelector('.hdm-ticket-duedate-input').addEventListener('change', (e) => {
        state.dueDate = e.target.value;
      });
      body.querySelector('.hdm-ticket-assigned-select').addEventListener('change', (e) => {
        state.assignedResourceId = e.target.value ? Number(e.target.value) : null;
      });
      body.querySelector('.hdm-ticket-allocate-me-btn').addEventListener('click', allocateToMe);
      body.querySelector('.hdm-ticket-include-attachments').addEventListener('change', (e) => {
        state.includeAttachments = e.target.checked;
      });
      body.querySelector('.hdm-ticket-search-company-btn').addEventListener('click', () => renderCompanySearch());
      body.querySelector('.hdm-ticket-search-contact-btn').addEventListener('click', () => {
        if (state.companyId) renderContactSearch();
      });
      body.querySelector('.hdm-ticket-create-btn').addEventListener('click', submitTicket);
    }

    function renderCompanySearch() {
      body.innerHTML = `
        <div class="hdm-ticket-search-row">
          <input type="text" class="hdm-ticket-search-input" placeholder="Company name..." />
          <button type="button" class="button-link button-link--small hdm-ticket-search-go-btn">Search</button>
        </div>
        <div class="hdm-ticket-search-results"></div>
        <div class="hdm-category-modal-actions">
          <button type="button" class="hdm-ticket-search-back-btn">Back</button>
        </div>
      `;
      const input = body.querySelector('.hdm-ticket-search-input');
      const resultsEl = body.querySelector('.hdm-ticket-search-results');
      body.querySelector('.hdm-ticket-search-back-btn').addEventListener('click', () => renderForm());

      function pickCompany(id, name) {
        state.companyId = id;
        state.companyName = name;
        state.contactId = null;
        state.contactName = null;
        renderForm();
      }
      async function doSearch() {
        const q = input.value.trim();
        if (!q) return;
        resultsEl.innerHTML = '<p class="status">Searching...</p>';
        try {
          const res = await fetch(`/api/helpdesk-mailbox/companies/search?q=${encodeURIComponent(q)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          if (data.status === 'not-found') {
            resultsEl.innerHTML = '<p class="status">No matching company.</p>';
          } else if (data.status === 'ambiguous') {
            resultsEl.innerHTML = `<ul class="hdm-ticket-search-list">${data.matches
              .map(
                (c) =>
                  `<li><button type="button" class="hdm-ticket-pick-company-btn" data-id="${c.id}" data-name="${escapeHtml(c.companyName)}">${escapeHtml(c.companyName)}${c.classification ? ` (${escapeHtml(c.classification)})` : ''}${c.isActive ? '' : ' -- Inactive'}</button></li>`
              )
              .join('')}</ul>`;
            resultsEl.querySelectorAll('.hdm-ticket-pick-company-btn').forEach((btn) => {
              btn.addEventListener('click', () => pickCompany(Number(btn.dataset.id), btn.dataset.name));
            });
          } else {
            pickCompany(data.company.id, data.company.companyName);
          }
        } catch (err) {
          resultsEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
        }
      }
      body.querySelector('.hdm-ticket-search-go-btn').addEventListener('click', doSearch);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') doSearch();
      });
      input.focus();
    }

    function renderContactSearch() {
      body.innerHTML = `
        <p class="hdm-ticket-search-context">Searching contacts in <strong>${escapeHtml(state.companyName || `Company #${state.companyId}`)}</strong></p>
        <div class="hdm-ticket-search-row">
          <input type="text" class="hdm-ticket-search-input" placeholder="Contact name (blank = everyone)..." />
          <button type="button" class="button-link button-link--small hdm-ticket-search-go-btn">Search</button>
        </div>
        <div class="hdm-ticket-search-results"></div>
        <div class="hdm-category-modal-actions">
          <button type="button" class="hdm-ticket-skip-contact-btn">No Contact</button>
          <button type="button" class="hdm-ticket-search-back-btn">Back</button>
        </div>
      `;
      const input = body.querySelector('.hdm-ticket-search-input');
      const resultsEl = body.querySelector('.hdm-ticket-search-results');
      body.querySelector('.hdm-ticket-search-back-btn').addEventListener('click', () => renderForm());
      body.querySelector('.hdm-ticket-skip-contact-btn').addEventListener('click', () => {
        state.contactId = null;
        state.contactName = null;
        renderForm();
      });
      async function doSearch() {
        const q = input.value.trim();
        resultsEl.innerHTML = '<p class="status">Searching...</p>';
        try {
          const res = await fetch(`/api/helpdesk-mailbox/companies/${state.companyId}/contacts/search?q=${encodeURIComponent(q)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          if (!data.contacts || data.contacts.length === 0) {
            resultsEl.innerHTML = '<p class="status">No matching contacts.</p>';
            return;
          }
          resultsEl.innerHTML = `<ul class="hdm-ticket-search-list">${data.contacts
            .map(
              (c) =>
                `<li><button type="button" class="hdm-ticket-pick-contact-btn" data-id="${c.id}" data-name="${escapeHtml(c.name)}">${escapeHtml(c.name)}${c.email ? ` -- ${escapeHtml(c.email)}` : ''}${c.isActive ? '' : ' -- Inactive'}</button></li>`
            )
            .join('')}</ul>`;
          resultsEl.querySelectorAll('.hdm-ticket-pick-contact-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
              state.contactId = Number(btn.dataset.id);
              state.contactName = btn.dataset.name;
              renderForm();
            });
          });
        } catch (err) {
          resultsEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
        }
      }
      body.querySelector('.hdm-ticket-search-go-btn').addEventListener('click', doSearch);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') doSearch();
      });
      doSearch(); // blank search lists everyone in the company up front
    }

    async function submitTicket() {
      const errorEl = body.querySelector('.hdm-ticket-error');
      const createBtn = body.querySelector('.hdm-ticket-create-btn');
      errorEl.hidden = true;
      const isAddToExisting = state.mode === 'addToExisting';
      if (!isAddToExisting && !state.title.trim()) {
        errorEl.hidden = false;
        errorEl.textContent = 'Title is required.';
        return;
      }
      // The company-choice prompt now happens here, on save (by request,
      // Dec 2026 -- "I'd like this to occur on save, not at the
      // beginning"), not by blocking the form the moment it opens for an
      // unresolved sender. Picking a choice there calls renderForm(),
      // which shows the normal (now-resolved) form again -- Create
      // Ticket needs clicking again to actually submit.
      if (!isAddToExisting && state.companyId === null) {
        renderCompanyChoicePrompt();
        return;
      }
      createBtn.disabled = true;
      createBtn.textContent = isAddToExisting ? 'Adding...' : 'Creating...';
      try {
        const endpoint = isAddToExisting
          ? `${routePrefix}/${encodeURIComponent(m.id)}/add-to-ticket`
          : `${routePrefix}/${encodeURIComponent(m.id)}/create-ticket`;
        const requestBody = isAddToExisting
          ? {
              ticketNumber: m.ticket,
              title: state.appendTitle,
              note: state.note,
              additionalNote: state.additionalNote,
              includeAdditionalNoteInDescription: state.includeAdditionalNoteInDescription,
              includeAdditionalNoteInResolution: state.includeAdditionalNoteInResolution,
              status: state.appendStatus,
              priority: state.appendPriority,
              assignedResourceId: state.assignedResourceId,
              dueDate: state.appendDueDate || null,
              includeAttachments: state.includeAttachments,
              presetUsed: state.appendPresetUsed,
              issueTypeId: state.appendIssueTypeId,
              subIssueTypeId: state.appendSubIssueTypeId,
              issuePresetUsed: state.appendIssuePresetUsed,
              internetMessageId: m.internetMessageId || null,
              subject: m.subject || null,
              fromAddress: m.fromAddress || null,
              categories: m.categories || [],
            }
          : {
              companyId: state.companyId,
              contactId: state.contactId,
              title: state.title,
              note: state.note,
              additionalNote: state.additionalNote,
              includeAdditionalNoteInDescription: state.includeAdditionalNoteInDescription,
              includeAdditionalNoteInResolution: state.includeAdditionalNoteInResolution,
              priority: state.priority,
              status: state.status,
              queue: state.queue,
              source: state.source,
              category: state.category,
              assignedResourceId: state.assignedResourceId,
              dueDate: state.dueDate || null,
              includeAttachments: state.includeAttachments,
              presetUsed: state.presetUsed,
              issueTypeId: state.issueTypeId,
              subIssueTypeId: state.subIssueTypeId,
              issuePresetUsed: state.issuePresetUsed,
              internetMessageId: m.internetMessageId || null,
              subject: m.subject || null,
              fromAddress: m.fromAddress || null,
              categories: m.categories || [],
            };
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        m.ticket = data.ticketNumber || '';
        const ticketInput = document.querySelector(`.hdm-ticket-input[data-id="${CSS.escape(m.id)}"]`);
        if (ticketInput) {
          ticketInput.value = m.ticket;
          const openBtn = ticketInput.closest('tr')?.querySelector('.hdm-open-ticket-btn');
          if (openBtn) openBtn.hidden = !isValidTicketNumber(m.ticket);
        }
        // No success popup, by request -- the ticket number landing in
        // the Ticket column (plus its own Open button) IS the
        // confirmation. A PARTIAL issue (an attachment or the folder
        // move failing) still isn't silently hidden, though -- the
        // ticket itself was created fine either way, but those are real
        // things worth knowing about.
        const failedCount = data.attachments?.failed?.length || 0;
        if (failedCount > 0 || data.moved === false || data.fieldUpdateError || data.statusCorrectionError) {
          renderPartialIssues(data);
        } else {
          close();
        }
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
        createBtn.disabled = false;
        createBtn.textContent = isAddToExisting ? 'Add to Ticket' : 'Create Ticket';
      }
    }

    function renderPartialIssues(data) {
      const failedCount = data.attachments?.failed?.length || 0;
      const uploadedCount = data.attachments?.uploaded || 0;
      const verb = state.mode === 'addToExisting' ? 'Added to' : 'Created';
      body.innerHTML = `
        <p class="hdm-ticket-success-line">${verb} ticket <strong>${escapeHtml(data.ticketNumber || `#${data.ticketId}`)}</strong>, but something needs a look:</p>
        ${data.ticketUrl ? `<p><a href="${escapeHtml(data.ticketUrl)}" target="_blank" rel="noopener">Open in Autotask &rarr;</a></p>` : ''}
        ${failedCount ? `<p class="hdm-ticket-success-detail">${uploadedCount} attachment${uploadedCount === 1 ? '' : 's'} uploaded, ${failedCount} failed.</p>` : ''}
        ${failedCount ? `<ul class="hdm-ticket-search-list">${data.attachments.failed.map((f) => `<li>${escapeHtml(f.name)}: ${escapeHtml(f.error)}</li>`).join('')}</ul>` : ''}
        ${
          data.fieldUpdateError
            ? `<p class="status error">The note was added, but Status/Priority/Assigned To/Due Date/Description/Resolution changes did NOT apply -- Autotask is currently rejecting ticket update requests. The email was left in the Inbox (not moved) so it isn't lost track of -- make these changes directly in Autotask, then move it yourself. (${escapeHtml(data.fieldUpdateError)})</p>`
            : data.statusCorrectionError
              ? `<p class="status error">The ticket was created, but could NOT be set to the status you chose -- it's currently at a safe interim status instead. The email was left in the Inbox (not moved) so it isn't lost track of -- set the status directly in Autotask, then move it yourself. (${escapeHtml(data.statusCorrectionError)})</p>`
              : data.moved === false
                ? '<p class="status error">The email could not be moved -- move it manually.</p>'
                : ''
        }
        <div class="hdm-category-modal-actions">
          ${data.fieldUpdateError ? '<button type="button" class="button-link refresh-button--emphasis hdm-ticket-back-btn">Back to form</button>' : ''}
          <button type="button" class="button-link hdm-ticket-done-btn">Done</button>
        </div>
      `;
      body.querySelector('.hdm-ticket-done-btn').addEventListener('click', close);
      // By request, Dec 2026 ("The modal form did not stay open") -- a
      // failed field update used to leave only a "Done" (close-only)
      // screen, forcing a close-and-reopen (losing anything typed) just
      // to retry the status/priority/etc. change. The note itself can't
      // be un-added, but everything else in state (title, additional
      // note, preset choices) is still intact -- this just goes back to
      // the live, editable form instead of discarding it.
      const backBtn = body.querySelector('.hdm-ticket-back-btn');
      if (backBtn) backBtn.addEventListener('click', () => renderForm());
    }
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

  // Filing tab's own To column (Dec 2026) -- same display convention as
  // fromHtml() above (name, falling back to address, full address list
  // in the title on hover), just joined across every recipient rather
  // than a single From.
  function toHtml(m) {
    const recipients = m.toRecipients || [];
    if (recipients.length === 0) return '—';
    const display = recipients.map((r) => r.name || r.address || '').filter(Boolean).join(', ');
    const title = recipientListText(recipients);
    return `<span title="${escapeHtml(title)}">${escapeHtml(display || '—')}</span>`;
  }

  function whoButtonHtml(m) {
    const unsetClass = m.who ? '' : ' hdm-who-btn--unset';
    return `<button type="button" class="hdm-who-btn${unsetClass}" data-id="${escapeHtml(m.id)}">${whoButtonContentHtml(m.who)}</button>`;
  }

  // The unset state is just "+" (by request -- "just have the +", not
  // "+ Who" stacked, which was tried first and was wrong) -- a set name
  // stays plain text.
  function whoButtonContentHtml(who) {
    if (who) return escapeHtml(who);
    return '+';
  }

  function attachmentsHtml(names) {
    if (!names || names.length === 0) return '';
    return `<span class="hdm-attachments" title="${escapeHtml(names.join('\n'))}">${names.length}</span>`;
  }

  // A small, known exception list for colours too light for white text to
  // read on, same "hardcode the handful of real exceptions" approach
  // MOVE_BUTTON_STYLE's own yellow button already uses, rather than real
  // colour-science (computing perceived lightness generically for both
  // hex values and arbitrary CSS colour names is a lot of machinery for
  // a handful of known values).
  const CATEGORY_LIGHT_TEXT_COLOURS = new Set(['gold', 'yellow', 'lightsalmon', '#fff100', '#fde047']);
  function categoryTextColourFor(colour) {
    return CATEGORY_LIGHT_TEXT_COLOURS.has(colour.toLowerCase()) ? '#1a1a1a' : 'white';
  }

  // Styled like the Move buttons now, by request ("I like the Move tags
  // better than the category tags... try something like that",
  // "Particularly the smallerness") -- solid-filled, rounded pills
  // instead of outline-only (see .hdm-category in styles.css for the
  // matching shape/size change). Action-required categories keep
  // standing out from the rest, just via fill STRENGTH now instead of
  // "has a fill at all": full-strength solid fill for them, a lighter
  // tint for everything else.
  function categoriesHtml(categories) {
    if (!categories || categories.length === 0) return '—';
    return categories
      .map((c) => {
        // Colour lookup matches the REAL category name (HELPDESK_CATEGORY_COLOURS'
        // own keys) -- only the displayed text drops the leading "N. "
        // ordering prefix, by request ("they were only for forcing order").
        // Case-insensitive (Dec 2026, "can we ignore case in category
        // names?") -- `c` is the real category string straight from
        // Graph, so this is exactly where a casing slip in our own env
        // config vs. the mailbox's real spelling would otherwise lose the
        // colour/action-styling silently.
        const colour = lookupCategoryColour(c);
        let style = '';
        if (colour) {
          style = isActionCategory(c)
            ? `background:${colour};color:${categoryTextColourFor(colour)}`
            : `background:color-mix(in srgb, ${colour} 22%, var(--bg));color:${colour}`;
        }
        return `<span class="hdm-category"${style ? ` style="${escapeHtml(style)}"` : ''}>${escapeHtml(stripCategoryOrderPrefix(c))}</span>`;
      })
      .join(' ');
  }

  function stripCategoryOrderPrefix(name) {
    return name.replace(/^\d+\.\s*/, '');
  }

  function flagHtml(flagStatus) {
    const status = FLAG_GLYPH[flagStatus] ? flagStatus : 'notFlagged';
    return `<span class="hdm-flag hdm-flag-${escapeHtml(status)}" title="${escapeHtml(FLAG_TITLES[status])}">${FLAG_GLYPH[status]}</span>`;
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

  // Light field-only refresh (by request, Dec 2026, HELPDESK_MAILBOX_
  // AUTO_REFRESH_SECS_LOCALFIELDS in .env -- "so users see each other's
  // changes" to Who/Categories/Flag/Ticket between technicians sharing
  // this same Inbox, on a much faster cadence than the full reload below
  // since it skips re-paging the whole Inbox, the From Client/From
  // Internal Autotask lookups, and the Learned Rules re-evaluation).
  // Scoped to the currently active tab's own rows (messageMatchesTab is
  // the same predicate renderResults' own tab filtering uses) -- "the
  // rows already on screen", not the whole mailbox.
  async function quickRefreshFields() {
    if (!lastMessages || !lastMessages.length) return;
    const onScreen = lastMessages.filter((m) => messageMatchesTab(m, activeTab));
    if (!onScreen.length) return;
    try {
      const res = await fetch('/api/helpdesk-mailbox/messages/refresh-fields', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: onScreen.map((m) => ({ id: m.id, internetMessageId: m.internetMessageId })) }),
      });
      const data = await res.json();
      const fields = data.fields || {};
      // Updates each changed field's own cell/control in place (same
      // "no full re-render for a one-field change" convention the Flag
      // cell and saveWho() already use elsewhere) -- by request, Dec
      // 2026: a full renderResults() re-render here was wiping out the
      // bulk row-select checkboxes mid-click, since every row -- ticked
      // boxes included -- gets rebuilt from scratch on every tick.
      onScreen.forEach((m) => {
        const f = fields[m.id];
        if (!f) return;
        if ('categories' in f) {
          m.categories = f.categories;
          const cell = document.querySelector(`.hdm-categories-cell[data-id="${CSS.escape(m.id)}"]`);
          if (cell) cell.innerHTML = categoriesHtml(f.categories);
        }
        if ('flagStatus' in f) {
          m.flagStatus = f.flagStatus;
          const cell = document.querySelector(`.hdm-flag-cell[data-id="${CSS.escape(m.id)}"]`);
          if (cell) cell.innerHTML = flagHtml(f.flagStatus);
        }
        if ('who' in f) {
          m.who = f.who;
          const button = document.querySelector(`.hdm-who-btn[data-id="${CSS.escape(m.id)}"]`);
          if (button) {
            button.innerHTML = whoButtonContentHtml(f.who);
            button.classList.toggle('hdm-who-btn--unset', !f.who);
          }
        }
        if ('ticket' in f) {
          m.ticket = f.ticket;
          const ticketInput = document.querySelector(`.hdm-ticket-input[data-id="${CSS.escape(m.id)}"]`);
          if (ticketInput) {
            ticketInput.value = f.ticket || '';
            const openBtn = ticketInput.closest('tr')?.querySelector('.hdm-open-ticket-btn');
            if (openBtn) openBtn.hidden = !isValidTicketNumber(f.ticket);
          }
        }
      });
    } catch (err) {
      console.error('Helpdesk Inbound: quick refresh failed:', err);
    }
  }

  // Auto-refresh (by request, Dec 2026, HELPDESK_MAILBOX_AUTO_REFRESH_MINS
  // in .env) -- self-cleaning the same way What's On's own clock tick is
  // (checks container.isConnected and clears itself), since this
  // dashboard's page lifecycle has no explicit unmount hook.
  ensureMailboxConfig()
    .then((cfg) => {
      const minutes = Number(cfg?.autoRefreshMinutes) || 0;
      if (minutes > 0) {
        const autoRefreshInterval = setInterval(() => {
          if (!container.isConnected) {
            clearInterval(autoRefreshInterval);
            return;
          }
          loadMessages();
        }, minutes * 60 * 1000);
      }
      const quickSeconds = Number(cfg?.quickRefreshSeconds) || 0;
      if (quickSeconds > 0) {
        const quickRefreshInterval = setInterval(() => {
          if (!container.isConnected) {
            clearInterval(quickRefreshInterval);
            return;
          }
          quickRefreshFields();
        }, quickSeconds * 1000);
      }
    })
    .catch((err) => console.error('Helpdesk Inbound: failed to load mailbox config:', err));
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

// A distinct line below today's emails, and another below the last 7
// days' (by request, Dec 2026) -- same Brisbane/AEST day boundary
// formatReceived() already uses, so "today" lines up with what the
// Received column itself displays. Purely a visual grouping over
// whatever order the table is currently in (relies on same-group rows
// being contiguous, true for the common case of sorting by Received).
function hdmDateGroup(iso) {
  const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Australia/Brisbane' });
  const todayKey = dayKey(Date.now());
  const msgKey = dayKey(iso);
  if (msgKey === todayKey) return 'today';
  const daysAgo = Math.round((new Date(`${todayKey}T00:00:00`) - new Date(`${msgKey}T00:00:00`)) / 86400000);
  return daysAgo <= 7 ? 'last7' : 'older';
}

// Same fixed-AEST convention as formatReceived() above -- date-only, for
// showing an existing ticket's current Due Date next to the Append
// form's own (blank-by-default) Due Date field (by request, Dec 2026:
// "it would be helpful to know what ... Due Date currently are otherwise
// we don't know whether we need to change them").
function formatDueDateOnly(iso) {
  if (!iso) return 'none set';
  return new Date(iso).toLocaleDateString('en-AU', {
    timeZone: 'Australia/Brisbane',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

// Same fixed-AEST convention as formatReceived() above, just the fuller
// Outlook-style "Sent:" format ("Tuesday, December 1, 2026 9:56 AM")
// instead of that function's compact table-cell form.
function formatFullSent(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-AU', {
    timeZone: 'Australia/Brisbane',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function recipientListText(recipients) {
  return (recipients || [])
    .map((r) => (r.name ? `${r.name} <${r.address || ''}>` : r.address || ''))
    .filter(Boolean)
    .join('; ');
}

// Synthesizes a From/Sent/To/Cc/Subject header for the CURRENT email,
// matching the look of a real quoted header further down the trail (by
// request, Dec 2026) -- everything but To/Cc is already on the message
// object from the bulk /messages list; To/Cc come from the per-message
// body fetch (see graph-client.js's own comment on getMessageBody()).
function buildCurrentEmailHeader(m, toRecipients, ccRecipients) {
  const lines = [`From: ${m.fromName || ''} <${m.fromAddress || ''}>`, `Sent: ${formatFullSent(m.receivedDateTime)}`, `To: ${recipientListText(toRecipients)}`];
  const cc = recipientListText(ccRecipients);
  if (cc) lines.push(`Cc: ${cc}`);
  lines.push(`Subject: ${m.subject || ''}`);
  return lines.join('\n');
}

// Shared by the Subject hover popup AND Create Ticket's description field
// (by request, Dec 2026: "Use email body like we show in the Email
// preview") -- cached per message id (bodyPreviewCache), so whichever
// one fetches it first saves the other a round-trip.
async function getBodyPreviewText(m) {
  if (bodyPreviewCache.has(m.id)) return bodyPreviewCache.get(m.id);
  const res = await fetch(`/api/helpdesk-mailbox/messages/${encodeURIComponent(m.id)}/body`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  const fullText = `${buildCurrentEmailHeader(m, data.toRecipients, data.ccRecipients)}\n\n${data.body}`;
  bodyPreviewCache.set(m.id, fullText);
  return fullText;
}

// Same as getBodyPreviewText() above, just against the Filing tab's own
// AUTO_ATTACH_MAILBOX route (Dec 2026) -- Filing message ids live in a
// different mailbox, so the main /messages/:id/body route doesn't apply
// here. Shares the same bodyPreviewCache (ids are real Graph ids, never
// collide across mailboxes).
async function getFilingBodyPreviewText(m) {
  if (bodyPreviewCache.has(m.id)) return bodyPreviewCache.get(m.id);
  const res = await fetch(`/api/helpdesk-mailbox/filing-messages/${encodeURIComponent(m.id)}/body`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  const fullText = `${buildCurrentEmailHeader(m, data.toRecipients, data.ccRecipients)}\n\n${data.body}`;
  bodyPreviewCache.set(m.id, fullText);
  return fullText;
}

// Same as getFilingBodyPreviewText() above, just against My Mail's own
// /me route (Dec 2026, for its own Create/Append Ticket feature).
async function getMyMailBodyPreviewText(m) {
  if (bodyPreviewCache.has(m.id)) return bodyPreviewCache.get(m.id);
  const res = await fetch(`/api/helpdesk-mailbox/my-mail-messages/${encodeURIComponent(m.id)}/body`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  const fullText = `${buildCurrentEmailHeader(m, data.toRecipients, data.ccRecipients)}\n\n${data.body}`;
  bodyPreviewCache.set(m.id, fullText);
  return fullText;
}

// Matches server.js's own TICKET_NUMBER_EXACT_PATTERN -- the WHOLE value
// must cleanly be "TYYYYMMDD.NNNN", not just contain it somewhere (unlike
// the subject auto-detect, which scans a longer string).
function isValidTicketNumber(value) {
  return /^T\d{8}\.\d{4}$/.test((value || '').trim());
}

// Filing's own Bulk Select eligibility (Dec 2026, by request) -- EITHER
// a currently-valid ticket number (attach to that existing ticket) OR no
// ticket number at all yet but a resolved Client (create a brand-new one
// under that client instead) -- a non-blank but not-yet-valid ticket
// number (still being typed, or just wrong) counts as neither, same as
// before this change. Shared by the initial row render and the live
// as-you-type sync below so the two can never drift apart.
function filingBulkSelectEligible(ticketValue, client) {
  const value = (ticketValue || '').trim();
  return (value === '' || isValidTicketNumber(value)) && !!client;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
