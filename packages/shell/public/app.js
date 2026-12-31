import { pages as registeredPages } from './pages-registry.js';

// Every page's client.js calls plain fetch() for its /api/* calls -- rather
// than teaching each one to handle an expired session, wrap fetch once here:
// a 401 (session expired/signed out server-side) bounces the whole page to
// Microsoft sign-in instead of surfacing as a confusing "Error: Not signed
// in." inside whatever page happened to be open.
const nativeFetch = window.fetch.bind(window);

// Staff activity tracking -- by request (Nov 2026): for every real page
// visit, when it was opened, whether and when its own data actually
// loaded, and when it was left. "I only wanted to know if they loaded the
// page data. Some pages don't immediately load the data" -- a page_view
// with no matching page_data_loaded IS that case, so detection has to be
// generic (watching fetch calls here) rather than each page's own code
// opting in. One visitId ties the three events together (packages/
// shell/activity-log-db.js's own listVisits() pivots them back into one
// row). Login events are recorded server-side (auth.js), never from here.
let currentVisitId = null;
// Named distinctly from the existing currentPageId() function further
// down this file (reads the URL hash) -- this is a plain stored value,
// the page this visit's own data-load detection applies to, not an
// accessor.
let activeVisitPageId = null;
let currentVisitDataLoaded = false;

// Deliberately uses nativeFetch, not the patched window.fetch below -- a
// background tracking call must never redirect the whole page to login
// just because a session happened to lapse; it should just silently fail,
// same as any other best-effort telemetry. Never awaited by a caller.
function trackActivity(eventType, pageId, visitId) {
  nativeFetch('/api/activity-log/track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventType, pageId, visitId }),
  }).catch(() => {
    // Best-effort only -- a dropped tracking call is never worth
    // surfacing to whoever's using the dashboard right now.
  });
}

// A tab/window closing is the one navigation loadPage() below never sees
// -- sendBeacon (not fetch) is what actually survives unload. pagehide,
// not beforeunload/unload -- the modern, bfcache-safe event for "the
// page is going away right now".
window.addEventListener('pagehide', () => {
  if (!currentVisitId) return;
  try {
    navigator.sendBeacon(
      '/api/activity-log/track',
      new Blob([JSON.stringify({ eventType: 'page_leave', pageId: activeVisitPageId, visitId: currentVisitId })], {
        type: 'application/json',
      })
    );
  } catch {
    // Best-effort, same reasoning as trackActivity() above.
  }
});

window.fetch = async (...args) => {
  const res = await nativeFetch(...args);
  if (res.status === 401) {
    // Real bug, confirmed live: a page's own route can return a 401 for a
    // reason narrower than "the dashboard session itself is dead" (e.g.
    // helpdesk-mailbox's Filing/My Mail tabs, when only THEIR OWN
    // delegated Microsoft token has expired -- their own routes' 401
    // bodies carry no sessionExpired flag, by design, specifically so a
    // failure there "never blocks the main Inbox", per loadFilingMessages()'s
    // own comment). Only requireAuth()'s OWN 401 (auth.js) sets
    // sessionExpired: true -- that's the one case a full re-login
    // redirect is actually correct for. Everything else is left for the
    // calling page's own error handling, same as any other non-401
    // failure already was.
    let sessionExpired = true; // a 401 with a body that isn't parseable JSON is treated as a real session expiry -- the only 401 body this dashboard ever sends without a flag either way is requireAuth()'s own, and that one is always sessionExpired: true
    try {
      sessionExpired = (await res.clone().json())?.sessionExpired === true;
    } catch {
      // non-JSON 401 body -- fall back to the safe default above
    }
    if (sessionExpired) {
      window.location.href = '/auth/login';
    }
  } else if (res.ok && currentVisitId && !currentVisitDataLoaded) {
    // The FIRST successful call to the CURRENT page's own API namespace
    // since it was opened counts as "its data loaded" -- every page's
    // own routes are mounted at /api/<pageId>/* (registry.js's
    // mountPageRouter()), so this is reliable across every page with no
    // page-specific wiring.
    const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
    if (activeVisitPageId && url.startsWith(`/api/${activeVisitPageId}/`)) {
      currentVisitDataLoaded = true;
      trackActivity('page_data_loaded', activeVisitPageId, currentVisitId);
    }
  }
  return res;
};

// Same "teach it once here instead of every page" reasoning as the fetch
// wrap above -- every page's own ticket/company/PO#/etc links open a
// real separate window via a plain window.open(url, target, features)
// call (mostly as an inline onclick="..." HTML attribute string, which
// always runs in this global scope regardless of which page's own
// client.js built it -- a page's own local closure function isn't
// reachable from there, which is exactly why every one of these calls
// window.open() directly rather than a shared helper). Almost none of
// them specify left/top in their own features string, leaving the new
// window's on-screen position entirely up to the browser's own default
// placement -- confirmed a real problem on a multi-monitor setup, by
// request: that default can land the new window on a DIFFERENT monitor
// than the one this browser window is actually on. Wrapped once here
// rather than touching every individual window.open() call site across
// ~25 page packages (and every one written from now on, automatically) --
// if a features string specifies a width/height but no left/top already
// (Contract Checks'/Check Client's own openInNewWindow() helper already
// computes its own, deliberately, and is left alone here via the
// left-already-present check), inject a left/top computed from THIS
// window's own on-screen position (screenX/screenY, outerWidth/
// outerHeight), centering the new window within it -- same math those
// two pages' own helper already uses. A features string with no width/
// height at all (a plain new TAB, not a sized window, or no features
// string at all) is left completely untouched -- there's no window
// dimension to center against in that case.
const nativeWindowOpen = window.open.bind(window);
window.open = (url, target, features) => {
  if (typeof features === 'string' && !/(?:^|,)\s*left\s*=/i.test(features)) {
    const widthMatch = features.match(/(?:^|,)\s*width\s*=\s*(\d+)/i);
    const heightMatch = features.match(/(?:^|,)\s*height\s*=\s*(\d+)/i);
    if (widthMatch && heightMatch) {
      const width = Number(widthMatch[1]);
      const height = Number(heightMatch[1]);
      const left = window.screenX + Math.round((window.outerWidth - width) / 2);
      const top = window.screenY + Math.round((window.outerHeight - height) / 2);
      features = `${features},left=${left},top=${top}`;
    }
  }
  return nativeWindowOpen(url, target, features);
};

const navList = document.getElementById('nav-list');
const content = document.getElementById('page-content');

// Sidebar search -- filters the already-rendered nav DOM in place (see
// applyNavSearchFilter() near renderNav()) rather than re-rendering the
// whole tree on every keystroke, so it works the same way whether the
// matching pages sit at root, inside a category, or inside Rotate/
// Favourites. Per-browser only, like expandedCategories/theme/pin below --
// never written to nav-layout.json, nothing here is shared or admin-gated.
const navSearchInput = document.getElementById('nav-search-input');
let navSearchQuery = '';
navSearchInput.addEventListener('input', () => {
  navSearchQuery = navSearchInput.value;
  applyNavSearchFilter();
});
const userInfoEl = document.getElementById('user-info');
const serverHostnameEl = document.getElementById('server-hostname');

// Light/dark toggle -- per-browser (localStorage), like expanded-categories
// above, not the shared server-side nav layout. No stored preference means
// "follow the OS setting" (styles.css's prefers-color-scheme media query),
// same as before this button existed; picking a theme here stores an
// explicit override that wins regardless of the OS setting from then on. The
// actual attribute for a RETURNING visit is applied by the inline script in
// index.html's <head>, before this module even runs, to avoid a flash of the
// wrong theme -- this only needs to handle the click itself and set the
// button's own label/icon to match on load.
const THEME_KEY = 'dashboard.theme';
const themeToggle = document.getElementById('theme-toggle');

function effectiveTheme() {
  const stored = document.documentElement.getAttribute('data-theme');
  if (stored === 'light' || stored === 'dark') return stored;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function renderThemeToggle() {
  const isDark = effectiveTheme() === 'dark';
  themeToggle.textContent = isDark ? '☀️ Light Mode' : '🌙 Dark Mode';
  themeToggle.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
}

themeToggle.addEventListener('click', () => {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // localStorage unavailable -- the choice still applies for this page load, just won't persist.
  }
  renderThemeToggle();
});

renderThemeToggle();

// Collapse the sidebar down to a slim rail -- per-browser (localStorage),
// same "personal viewing preference, not the shared server-side nav tree"
// reasoning as expandedCategories below, and the same flash-avoidance
// pattern as the theme toggle above: the actual attribute for a RETURNING
// visit is applied by the inline script in index.html's <head>, before this
// module even runs; this only handles the click itself and the button's own
// icon/label to match on load. The collapsed state hides the logo/nav
// list/user info/theme toggle via CSS (html[data-sidebar-collapsed="true"]
// rules in styles.css) -- this button stays visible either way, it's the
// only way back out of the collapsed state.
const SIDEBAR_COLLAPSED_KEY = 'dashboard.sidebarCollapsed';
const sidebarToggle = document.getElementById('sidebar-toggle');

function isSidebarCollapsed() {
  return document.documentElement.getAttribute('data-sidebar-collapsed') === 'true';
}

function renderSidebarToggle() {
  const collapsed = isSidebarCollapsed();
  sidebarToggle.textContent = collapsed ? '»' : '«';
  sidebarToggle.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
  sidebarToggle.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
}

// Shared by the toggle button's own click below AND the auto-minimize-on
// nav-click behaviour (see renderPageItem()) -- pulled out to one place so
// both go through the exact same persist/attribute/re-render steps.
function setSidebarCollapsed(next) {
  if (next) document.documentElement.setAttribute('data-sidebar-collapsed', 'true');
  else document.documentElement.removeAttribute('data-sidebar-collapsed');
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next));
  } catch {
    // localStorage unavailable -- the choice still applies for this page load, just won't persist.
  }
  renderSidebarToggle();
}

sidebarToggle.addEventListener('click', () => setSidebarCollapsed(!isSidebarCollapsed()));

renderSidebarToggle();

// Pin -- by request, clicking a nav item auto-collapses the sidebar (see
// renderPageItem() below) unless pinned open. Persisted per-browser
// (localStorage), same "personal viewing preference" reasoning as
// sidebarCollapsed/theme above -- no flash-avoidance head-script needed
// for this one, though, since the only thing it affects on load is this
// one button's own active-look, not a page layout that could visibly
// jump/flash.
const SIDEBAR_PINNED_KEY = 'dashboard.sidebarPinned';
const sidebarPinToggle = document.getElementById('sidebar-pin-toggle');

function isSidebarPinned() {
  return document.documentElement.getAttribute('data-sidebar-pinned') === 'true';
}

function renderSidebarPinToggle() {
  const pinned = isSidebarPinned();
  sidebarPinToggle.classList.toggle('sidebar-pin-toggle--active', pinned);
  sidebarPinToggle.setAttribute('aria-label', pinned ? 'Unpin sidebar (auto-minimize on click)' : 'Pin sidebar open (disable auto-minimize on click)');
  sidebarPinToggle.title = sidebarPinToggle.getAttribute('aria-label');
}

// Shared by the toggle button's own click below AND the rotation engine
// (startRotation()/stopRotation() further down, which unpins for the
// duration of a rotation and restores whatever it was afterward) -- pulled
// out to one place so both go through the exact same persist/attribute/
// re-render steps, same reasoning setSidebarCollapsed() above already uses.
function setSidebarPinned(next) {
  if (next) document.documentElement.setAttribute('data-sidebar-pinned', 'true');
  else document.documentElement.removeAttribute('data-sidebar-pinned');
  try {
    localStorage.setItem(SIDEBAR_PINNED_KEY, String(next));
  } catch {
    // localStorage unavailable -- the choice still applies for this page load, just won't persist.
  }
  renderSidebarPinToggle();
}

sidebarPinToggle.addEventListener('click', () => setSidebarPinned(!isSidebarPinned()));

// Restore a saved pin from a previous visit -- read directly here (unlike
// theme/sidebar-collapsed, this doesn't need the synchronous head-script
// trick, see the comment above).
try {
  if (localStorage.getItem(SIDEBAR_PINNED_KEY) === 'true') {
    document.documentElement.setAttribute('data-sidebar-pinned', 'true');
  }
} catch {
  // localStorage unavailable -- falls back to unpinned.
}
renderSidebarPinToggle();

// Preview as a regular user -- admin-only, by request. Hidden by default
// (index.html sets `hidden` on the button itself); shown/wired up from
// init() below once loadTree() has confirmed this is actually an
// admin's own session (`editable`), same "reveal only once the server
// has actually confirmed admin" timing as the rest of the admin-only UI
// in this file. See isAdminView() (near the top of this file) for what
// this flag actually gates everywhere else.
const previewUserToggle = document.getElementById('preview-user-toggle');

function renderPreviewUserToggle() {
  previewUserToggle.classList.toggle('preview-user-toggle--active', previewAsUser);
  previewUserToggle.setAttribute('aria-label', previewAsUser ? 'Exit user preview (show admin view again)' : 'Preview as a regular user');
  previewUserToggle.title = previewUserToggle.getAttribute('aria-label');
}

previewUserToggle.addEventListener('click', () => {
  previewAsUser = !previewAsUser;
  try {
    localStorage.setItem(PREVIEW_AS_USER_KEY, String(previewAsUser));
  } catch {
    // localStorage unavailable -- the choice still applies for this page load, just won't persist.
  }
  renderPreviewUserToggle();
  renderNav(currentPageId());
});

// Refresh the whole dashboard, by request -- next to the pin button. A
// real full browser reload (not an SPA-internal re-fetch of just the
// current page), by design: this app has no single "refresh everything"
// entry point of its own -- every page manages its own cached state
// (lastData/lastJobs/etc module-scope variables, each page's own
// server-side report caches) independently, so reaching into every one of
// them individually would be significantly more code for the same
// end result a plain reload already gives for free -- nav layout,
// current page's data, and every one of those caches all start fresh.
document.getElementById('sidebar-refresh').addEventListener('click', () => {
  window.location.reload();
});

// Full screen / focus mode -- hides the sidebar entirely so the current
// page fills the whole window, by request. Deliberately NOT persisted
// to localStorage (unlike theme/sidebar-collapsed above) -- this reads
// as a temporary presentation mode you step in and out of during a
// session, not a lasting preference, so a real page reload always comes
// back up in the normal layout. Esc exits from anywhere (not just via
// the floating focus-exit button), since typing Esc to "get out of
// something full-screen" is a near-universal expectation.
const focusToggle = document.getElementById('focus-toggle');
const focusExitBtn = document.getElementById('focus-exit');
// Present on every page, bottom of the screen, while a Rotate cycle is
// running -- specifically so it's still reachable in Full Screen mode,
// where the sidebar's own play/pause/skip controls (on the Rotate
// category header/entries) are hidden along with the rest of the
// sidebar. See renderRotateControls() further down (defined alongside
// the rotation engine itself) for how the group's visibility -- and the
// Pause/Play button's own icon/colour -- is actually driven. Back/Forward
// skip immediately WITHOUT stopping rotation -- see skipRotation()'s own
// comment. Pause only stops the auto-advance TIMER (rotation stays "on"
// -- full screen, unpinned sidebar, this whole row all stay as they are)
// -- see pauseRotation()/resumeRotation(). Stop is the real exit, same as
// this row's own button always was before Pause existed.
const rotateControlsEl = document.getElementById('rotate-controls');
const rotateBackBtn = document.getElementById('rotate-back-btn');
const rotatePauseBtn = document.getElementById('rotate-pause-btn');
const rotateStopBtn = document.getElementById('rotate-stop-btn');
const rotateForwardBtn = document.getElementById('rotate-forward-btn');
rotateBackBtn.addEventListener('click', () => skipRotation(-1));
rotatePauseBtn.addEventListener('click', () => (rotationPaused ? resumeRotation() : pauseRotation()));
rotateStopBtn.addEventListener('click', () => stopRotation());
rotateForwardBtn.addEventListener('click', () => skipRotation(1));

function isFocusMode() {
  return document.documentElement.getAttribute('data-focus-mode') === 'true';
}

function setFocusMode(next) {
  if (next) document.documentElement.setAttribute('data-focus-mode', 'true');
  else document.documentElement.removeAttribute('data-focus-mode');
}

focusToggle.addEventListener('click', () => setFocusMode(true));
// Exiting full screen while a rotation is running -- either via this
// button or Escape below -- goes through stopRotation() instead of a bare
// setFocusMode(false): rotation entered full screen (and unpinned the
// sidebar) FOR you on start (see startRotation() further down), so
// deliberately leaving it is the same "I want out of this" signal a
// manual page navigation already is elsewhere -- stopRotation() itself
// restores focus mode/the pin to how they were before, not just focus
// mode alone.
focusExitBtn.addEventListener('click', () => {
  if (rotationActive) stopRotation();
  else setFocusMode(false);
});

// Dashboard-wide Help button (index.html's #help-btn) -- opens a popup for
// whichever page is currently showing, with a permission-gated "Show
// README" button inside it (show-readme-permissions.js's
// SHOW_README_IN_HELP, checked server-side too -- see /api/help/readme/
// :pageId in server.js). The allowed/not-allowed check can't change
// mid-session (a real change needs a real .env edit + a server restart
// anyway), so it's fetched once and cached rather than re-checked per click.
let canShowReadmeCache = null;
async function canShowReadme() {
  if (canShowReadmeCache !== null) return canShowReadmeCache;
  try {
    const res = await fetch('/api/help/can-show-readme');
    const data = await res.json();
    canShowReadmeCache = !!data.allowed;
  } catch {
    canShowReadmeCache = false;
  }
  return canShowReadmeCache;
}

document.getElementById('help-btn').addEventListener('click', () => openHelpModal());

// Same rich-text toolbar tab-page-client.js's own HELP_TOOLBAR_COMMANDS
// uses for the six "-tabs" pages' own Help-tab notes editor -- duplicated
// here rather than imported (no shared-helpers module exists between
// app.js and tab-page-client.js, and this dashboard's own established
// convention elsewhere is each module keeps its own small copy of shared
// boilerplate rather than adding one). Keep both in sync if this ever
// needs to change.
const HELP_TOOLBAR_COMMANDS = [
  { label: 'B', title: 'Bold', command: 'bold', style: 'font-weight:700;' },
  { label: 'I', title: 'Italic', command: 'italic', style: 'font-style:italic;' },
  { label: '• List', title: 'Bulleted list', command: 'insertUnorderedList' },
  { label: '1. List', title: 'Numbered list', command: 'insertOrderedList' },
  { label: '🔗 Link', title: 'Link', command: 'createLink', promptForUrl: true },
];

// True once stripped of tags/whitespace -- same reasoning tab-page-
// client.js's own isHelpTextBlank() already documents (contenteditable's
// own habit of leaving an empty `<div><br></div>` behind after the last
// character is deleted would otherwise still count as "has notes").
function isHelpTextBlank(html) {
  if (!html) return true;
  const probe = document.createElement('div');
  probe.innerHTML = html;
  return probe.textContent.trim() === '';
}

// Dashboard-wide Help popup -- by request, TWO separate things stacked in
// one popup: an admin-editable, END-USER-VISIBLE "help text" section (the
// SAME editing capability Amber already has for the six "-tabs" pages' own
// Help tab -- see tab-page-client.js's renderHelpTab(), this is that same
// idea extended to every other page via registry.js's readPageHelpText()/
// writePageHelpText()), and, below it, the SHOW_README_IN_HELP-gated
// "Show README" section for technical detail (unchanged from before).
async function openHelpModal() {
  // NOT currentPageId() directly -- on a "-tabs" wrapper page that would
  // give the WRAPPER's own id (e.g. "ticket-info-tabs"), not whichever
  // real tab is actually showing right now. #page-content's own
  // data-help-page-id is kept in sync by loadPage() below and, for a
  // tabbed page, tab-page-client.js's own selectTab() -- see either's
  // comment for the full reasoning.
  const pageId = content.dataset.helpPageId || currentPageId();
  const page = pagesById.get(pageId);
  const title = page ? page.label : pageId;

  // Same .history-modal-overlay/.history-modal-panel shell + open/close/
  // Escape/click-outside wiring every other popup on this dashboard uses
  // (openInfoModal() in contract-checks/client.js is the direct model) --
  // reused here even though this lives in the shared shell, not a page's
  // own client.js, since it's the exact same convention either way.
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel help-modal-panel">
      <div class="history-modal-panel-header">
        <span>Help -- ${escapeHtml(title)}</span>
        <button type="button" class="history-modal-close" aria-label="Close">✕</button>
      </div>
      <div class="history-modal-body help-modal-body">
        <p class="status">Loading...</p>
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

  const bodyEl = overlay.querySelector('.help-modal-body');
  let helpText = '';
  let helpEditable = false;
  let readmeAllowed = false;
  let editing = false;

  try {
    const [helpRes, allowed] = await Promise.all([fetch(`/api/help/text/${encodeURIComponent(pageId)}`), canShowReadme()]);
    const helpData = await helpRes.json();
    helpText = helpData.text || '';
    helpEditable = !!helpData.editable;
    readmeAllowed = allowed;
  } catch {
    // Best-effort -- renders with whatever defaults it has (blank/
    // not-editable/not-allowed) if either fetch fails, same "don't break
    // the whole popup over one non-essential fetch" reasoning as
    // renderUserInfo() elsewhere in this file.
  }
  renderHelpBody();

  function renderHelpBody() {
    if (editing) {
      const toolbarHtml = HELP_TOOLBAR_COMMANDS.map(
        (c) =>
          `<button type="button" class="button-link button-link--small" data-help-command="${c.command}" data-help-prompt="${!!c.promptForUrl}" title="${escapeHtml(c.title)}" style="${c.style || ''}">${c.label}</button>`
      ).join(' ');
      bodyEl.innerHTML = `
        <div style="margin-bottom:0.4rem;">${toolbarHtml}</div>
        <div id="help-modal-text-input" contenteditable="true" style="display:block; width:100%; min-height:8rem; font:inherit; box-sizing:border-box; border:1px solid var(--border); border-radius:6px; padding:0.5rem 0.75rem; background:var(--bg);">${helpText}</div>
        <div class="date-form" style="margin-top:0.5rem;">
          <button type="button" class="help-modal-save-btn">Save</button>
          <button type="button" class="help-modal-cancel-btn">Cancel</button>
        </div>
      `;
      const editableEl = bodyEl.querySelector('#help-modal-text-input');
      // preventDefault on mousedown (not click) -- same reasoning tab-page-
      // client.js's own toolbar wiring documents: keeps the contenteditable's
      // current text selection alive for execCommand to act on, rather than
      // losing it to the button's own focus/blur first.
      bodyEl.querySelectorAll('[data-help-command]').forEach((btn) => {
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        btn.addEventListener('click', () => {
          const command = btn.dataset.helpCommand;
          if (btn.dataset.helpPrompt === 'true') {
            const url = prompt('Link URL:', 'https://');
            if (!url) return;
            document.execCommand(command, false, url);
          } else {
            document.execCommand(command, false, null);
          }
          editableEl.focus();
        });
      });
      bodyEl.querySelector('.help-modal-cancel-btn').addEventListener('click', () => {
        editing = false;
        renderHelpBody();
      });
      bodyEl.querySelector('.help-modal-save-btn').addEventListener('click', async () => {
        const text = editableEl.innerHTML;
        try {
          const res = await fetch(`/api/help/text/${encodeURIComponent(pageId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          helpText = text;
          editing = false;
          renderHelpBody();
        } catch (err) {
          alert(`Error: ${err.message}`);
        }
      });
      return;
    }

    const hasHelp = !isHelpTextBlank(helpText);
    // customHelpText/helpText holds real admin-authored HTML (a
    // contenteditable div's own innerHTML), not plain text -- rendered
    // directly, not escaped, same "server/admin-supplied HTML is trusted"
    // model tab-page-client.js's own renderHelpTab() already uses (and the
    // PUT route is admin-gated server-side too, so this isn't reachable by
    // anyone else regardless).
    const helpSectionHtml = hasHelp
      ? `<div style="margin-bottom: 0.75rem;">${helpText}</div>`
      : helpEditable
        ? ''
        : '<p class="status">No help added yet for this page.</p>';
    const editButtonHtml = helpEditable
      ? `<button type="button" class="button-link button-link--small help-modal-edit-btn" style="margin-bottom:0.75rem;">${hasHelp ? 'Edit Help' : 'Add Help'}</button>`
      : '';
    const readmeSectionHtml = readmeAllowed
      ? `<div style="margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border);">
           <button type="button" class="button-link button-link--small help-readme-toggle">Show README</button>
           <div class="help-readme-text" hidden></div>
         </div>`
      : '';
    bodyEl.innerHTML = `${helpSectionHtml}${editButtonHtml}${readmeSectionHtml}`;

    if (helpEditable) {
      bodyEl.querySelector('.help-modal-edit-btn').addEventListener('click', () => {
        editing = true;
        renderHelpBody();
      });
    }
    if (readmeAllowed) {
      const toggle = bodyEl.querySelector('.help-readme-toggle');
      const textEl = bodyEl.querySelector('.help-readme-text');
      let loaded = false;
      toggle.addEventListener('click', async () => {
        if (!loaded) {
          toggle.disabled = true;
          toggle.textContent = 'Loading...';
          try {
            const res = await fetch(`/api/help/readme/${encodeURIComponent(pageId)}`);
            const data = await res.json();
            textEl.textContent = res.ok ? data.text : `Error: ${data.error || 'Request failed'}`;
            loaded = true;
          } catch (err) {
            textEl.textContent = `Error: ${err.message}`;
          }
          toggle.disabled = false;
        }
        textEl.hidden = !textEl.hidden;
        toggle.textContent = textEl.hidden ? 'Show README' : 'Hide README';
      });
    }
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !isFocusMode()) return;
  // Defer to a currently-open modal's own Escape-to-close (e.g.
  // Workshop's/TC Elite Rollout's history modal, .history-modal-overlay)
  // -- one Escape should close that first, not close it AND exit focus
  // mode at the same time. A second Escape (nothing left open) exits
  // focus mode as normal.
  if (document.querySelector('.history-modal-overlay')) return;
  if (rotationActive) stopRotation();
  else setFocusMode(false);
});

async function renderUserInfo() {
  try {
    const res = await nativeFetch('/api/me');
    const data = await res.json();
    // Set regardless of sign-in state (unlike the user-info block below,
    // which needs a real signed-in user) -- by request, small text under
    // the logo showing which real machine is currently serving the data,
    // useful even while troubleshooting sign-in itself. NOT usable to
    // identify which physical board kiosk is BROWSING this dashboard --
    // this dashboard runs off one shared/central server, so every board
    // (and every other browser) sees the exact same value here regardless
    // of which physical PC it's actually running on. See
    // checkBoardAutoRestartRotation()'s own comment below for why that
    // matters (a real board's own auto-restart flag is a URL param
    // instead, not this).
    if (data.hostname && serverHostnameEl) serverHostnameEl.textContent = data.hostname;
    if (!data.user) return;
    userInfoEl.innerHTML = `
      <div class="user-name">${escapeHtml(data.user.name || data.user.email)}</div>
      <a href="/auth/logout" class="user-signout">Sign out</a>
    `;
  } catch {
    // Non-essential UI -- if this fails, the sidebar just shows no user info.
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Material "open_in_new" glyph -- see renderPageItem()'s own comment for
// where/why this is used.
const EXTERNAL_PAGE_ICON_SVG =
  '<svg class="nav-external-icon" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7zM5 5h5V3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2v-5h-2v5H5V5z"/></svg>';

// Sidebar nav is a two-level tree: top-level entries are either a page or a
// category, and a category holds pages (not further categories -- one level
// of grouping is all that's asked for). Shape:
//   { type: 'page', id: <pageId> }
//   { type: 'category', id: <categoryId>, label: <string>, children: [{type:'page', id}, ...] }
//
// The whole tree is a SHARED, server-side setting (GET/PUT /api/nav-layout)
// -- not per-browser localStorage -- because the point is that everyone
// hitting the real dashboard URL sees the same arrangement. Only editable
// (drag-and-drop reorder, right-click hide/unhide) when the server says so,
// which it decides from the signed-in account -- one specific email
// (isNavAdmin() in server.js), not a hostname check. `editable` here just
// mirrors what the server already enforces -- hiding the drag handles/
// right-click menu is a UX nicety, the server rejects a save from anyone
// else regardless of what this value says.
let editable = false;

// "Preview as a regular user" -- admin-only, by request: lets Amber see
// the sidebar exactly as anyone else would (hidden items gone entirely,
// no drag/hide/rename affordances) without signing in as anyone else.
// Per-browser (localStorage), same "personal viewing preference"
// reasoning as sidebarCollapsed/theme -- it's just a rendering choice on
// top of an already-editable session, not a real permission change (the
// server enforces the real one regardless of this). Only ever matters
// when `editable` is also true -- see isAdminView() below, which is what
// every admin-only rendering/interaction decision in this file now goes
// through instead of the raw `editable` flag.
const PREVIEW_AS_USER_KEY = 'dashboard.previewAsUser';
let previewAsUser = false;
try {
  previewAsUser = localStorage.getItem(PREVIEW_AS_USER_KEY) === 'true';
} catch {
  // localStorage unavailable -- falls back to the normal admin view.
}
function isAdminView() {
  return editable && !previewAsUser;
}

const pagesById = new Map(registeredPages.map((p) => [p.id, p]));

function defaultTree() {
  // Seeded with the requested categories, empty -- pages start ungrouped at
  // the top level and get dragged in by hand, rather than guessing which
  // page belongs in which category.
  return [
    { type: 'category', id: 'client-info', label: 'Client Info', children: [] },
    { type: 'category', id: 'ticket-info', label: 'Ticket Info', children: [] },
    { type: 'category', id: 'financials', label: 'Client Financials', children: [] },
    { type: 'category', id: 'licensing', label: 'Licensing', children: [] },
    ...registeredPages.map((p) => ({ type: 'page', id: p.id })),
  ];
}

// Drops any page id no longer registered (a page package that got removed)
// and appends any registered page id missing from the tree entirely (a
// newly added page package) at the top level, in registeredPages order --
// keeps the saved layout in sync with whatever pages actually exist without
// losing the existing categorization/ordering of the rest.
function reconcileTree(rawTree) {
  const seen = new Set();
  const result = [];
  for (const node of rawTree) {
    if (node.type === 'page') {
      if (pagesById.has(node.id) && !seen.has(node.id)) {
        seen.add(node.id);
        result.push(node);
      }
    } else if (node.type === 'category') {
      const children = node.children.filter((c) => pagesById.has(c.id) && !seen.has(c.id));
      children.forEach((c) => seen.add(c.id));
      result.push({ ...node, children });
    }
  }
  // Admin-only, by request -- this fallback exists so a brand-new,
  // never-placed page still surfaces for the ADMIN to notice and drag
  // into a category; a non-admin has no ability to reorder/place
  // anything regardless, so there's nothing for them to gain from seeing
  // an orphaned page. Confirmed the hard way this was a real bug, not
  // just a theoretical one: for a NON-admin, `rawTree` here is the
  // server's own stripHidden() result (server.js), which removes a
  // hidden category (and every child under it) from the tree entirely
  // BEFORE this function ever runs -- so every one of those children was
  // never marked `seen` above, and this loop (unconditional before this
  // fix) silently re-added every single one of them as a loose top-level
  // page, undoing the hide entirely for anyone but the admin. Gated on
  // the real `editable` flag (server-authoritative), not the "preview as
  // user" toggle's own isAdminView() -- the real admin should still see
  // this fallback regardless of whether they're currently previewing,
  // since preview is just a rendering choice, not a change to what
  // they're actually able to fetch/edit.
  if (editable) {
    for (const p of registeredPages) {
      if (!seen.has(p.id)) result.push({ type: 'page', id: p.id });
    }
  }
  return result;
}

// Mirrors server.js's own stripHidden() (which is what a non-admin's
// browser actually receives) -- used client-side only while an admin has
// "preview as user" switched on, so the sidebar they're looking at is a
// true rendering of what everyone else sees, not just a dimmed version
// of the admin's own tree.
function stripHiddenForPreview(rawTree) {
  const result = [];
  for (const node of rawTree) {
    if (node.hidden) continue;
    if (node.type === 'category') {
      result.push({ ...node, children: node.children.filter((c) => !c.hidden) });
    } else {
      result.push(node);
    }
  }
  return result;
}

async function loadTree() {
  try {
    const res = await nativeFetch('/api/nav-layout');
    const data = await res.json();
    editable = !!data.editable;
    if (data.tree) return reconcileTree(data.tree);
  } catch {
    // fall through to default -- e.g. offline, or the endpoint erroring
  }
  return defaultTree();
}

async function saveTree() {
  if (!editable) return; // shouldn't be reachable -- drag is only wired up when editable -- but guard anyway
  try {
    await nativeFetch('/api/nav-layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tree }),
    });
  } catch {
    // Best-effort -- the in-memory tree still reflects the move for the rest
    // of this session even if the save itself failed to persist.
  }
}

// Populated by init() before first render; mutated in place by
// drag-and-drop, so it stays a stable reference for currentPageId()/
// loadPage() rather than needing re-fetching.
let tree = [];

function flattenPageIds() {
  const ids = [];
  for (const node of tree) {
    if (node.type === 'page') ids.push(node.id);
    else ids.push(...node.children.map((c) => c.id));
  }
  return ids;
}

function findCategory(categoryId) {
  return tree.find((n) => n.type === 'category' && n.id === categoryId);
}

// Location descriptors address where a page node currently sits:
//   { kind: 'root', index }                    -- top level of the tree
//   { kind: 'category', categoryId, index }     -- inside a category's children
function listForLocation(loc) {
  return loc.kind === 'root' ? tree : findCategory(loc.categoryId).children;
}

function removeAt(loc) {
  return listForLocation(loc).splice(loc.index, 1)[0];
}

function insertAt(node, loc) {
  listForLocation(loc).splice(loc.index, 0, node);
}

function sameList(a, b) {
  return a.kind === 'root' ? b.kind === 'root' : b.kind === 'category' && a.categoryId === b.categoryId;
}

// Which categories are expanded -- purely a per-browser viewing preference,
// deliberately separate from the shared/server-side nav tree above: everyone
// sees the same categories and pages (admin-controlled), but whether YOU
// currently have a given category open is personal and doesn't need admin
// access to change. Defaults to nothing expanded (minimized) -- a category
// only opens because you clicked it, or because it contains the page
// you're currently on (see renderCategory()).
const EXPANDED_KEY = 'dashboard.expandedCategories';
function loadExpanded() {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) || '[]'));
  } catch {
    return new Set();
  }
}
function saveExpanded() {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expandedCategories]));
  } catch {
    // localStorage unavailable (private browsing, storage full, etc.) -- expand/collapse state just won't persist.
  }
}
let expandedCategories = loadExpanded();

// "Rotate" -- a personal shortcuts category, by request: ANY user (not
// just the nav admin) can right-click a page anywhere in the sidebar to
// add it here, and right-click it again inside Rotate to remove it.
// Per-browser (localStorage), same "personal viewing preference, not the
// shared server-side nav tree" reasoning as expandedCategories/theme/
// sidebarCollapsed above -- this never touches nav-layout.json at all, so
// it can't collide with (or be overwritten by) the admin's own shared
// layout, and works identically for every signed-in user regardless of
// `editable`. A plain array in storage (Set only in memory), same
// JSON<->Set idiom loadExpanded()/saveExpanded() already use.
const ROTATE_KEY = 'dashboard.rotatePageIds';
// A synthetic category id, never a real one from nav-layout.json -- reused
// as this category's own key into expandedCategories (see
// renderRotateCategory() below), sharing that same Set/localStorage entry
// rather than needing a second one just for this.
const ROTATE_CATEGORY_ID = '__rotate__';
function loadRotateIds() {
  try {
    return new Set(JSON.parse(localStorage.getItem(ROTATE_KEY) || '[]'));
  } catch {
    return new Set();
  }
}
function saveRotateIds() {
  try {
    localStorage.setItem(ROTATE_KEY, JSON.stringify([...rotateIds]));
  } catch {
    // localStorage unavailable (private browsing, storage full, etc.) -- Rotate just won't persist.
  }
}
let rotateIds = loadRotateIds();

function toggleRotate(pageId) {
  if (rotateIds.has(pageId)) rotateIds.delete(pageId);
  else rotateIds.add(pageId);
  saveRotateIds();
  // If the page just REMOVED from Rotate happens to be the one currently
  // playing, advanceRotation() (below) already tolerates a stale/missing
  // current-page entry (falls back to index 0), so no special-casing
  // needed here beyond the normal re-render.
  renderNav(currentPageId());
}

// Same id list every render needs (renderRotateCategory() below, and the
// rotation engine's own advanceRotation()) -- pulled out to one place
// rather than repeating the same filter/spread in both. Order is
// insertion order (Set preserves it), i.e. the order pages were added to
// Rotate -- also what the engine cycles through.
function orderedRotatePageIds() {
  return [...rotateIds].filter((id) => pagesById.has(id));
}

// "My Favourites" -- same right-click-anywhere-to-add idea as Rotate
// above, but SERVER-side (packages/shell/favorites-db.js), keyed by the
// signed-in user's own email, by request: persists across sessions,
// devices, and browsers for the same person, unlike Rotate's deliberately
// per-browser localStorage. Kept as its own separate list/category rather
// than merged into Rotate -- a cycling kiosk list and a personal bookmark
// shelf serve different purposes, and nothing requires they overlap.
const FAVORITES_CATEGORY_ID = '__favorites__';
let favoritePageIds = []; // ordered, as the server returns them -- loaded once in init(), refreshed after every toggle
async function loadFavorites() {
  try {
    const res = await fetch('/api/favorites');
    const data = await res.json();
    favoritePageIds = Array.isArray(data.pageIds) ? data.pageIds : [];
  } catch {
    // Best-effort, same as Announcements' own popup fetch -- a failed load
    // just means the Favourites category doesn't show this session, not a
    // broken dashboard.
  }
}
async function toggleFavorite(pageId) {
  const isFavorite = favoritePageIds.includes(pageId);
  try {
    const res = await fetch(`/api/favorites/${encodeURIComponent(pageId)}`, { method: isFavorite ? 'DELETE' : 'POST' });
    // Only update local state once the server confirms it -- otherwise a
    // failed request (e.g. the 400 the server returns for an unknown page
    // id) would still show the page as favourited/un-favourited here even
    // though nothing was actually persisted.
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    favoritePageIds = isFavorite ? favoritePageIds.filter((id) => id !== pageId) : [...favoritePageIds, pageId];
  } catch (err) {
    alert(`Error: ${err.message}`);
    return;
  }
  renderNav(currentPageId());
}
// Same "only ever real, currently-visible pages" filter orderedRotatePageIds()
// above applies -- a favourited page whose package got removed, or that's
// since become invisible to this user (pagesById only ever contains pages
// pageVisibleTo() currently allows -- see server.js's /pages-registry.js),
// simply drops out of the rendered list rather than erroring.
function orderedFavoritePageIds() {
  return favoritePageIds.filter((id) => pagesById.has(id));
}

// Exposed on window so a TABBED page's own right-click-a-tab menu (a
// separate ES module, tab-page-client.js -- loaded after app.js, same as
// window.openAnnouncementsPopup's own reasoning above) can offer "Add to
// Favourites"/"Remove from Favourites" for the real page a tab represents,
// by request -- same "teach it once here, expose via window" convention
// this file's own top-of-file fetch-wrap comment documents, rather than
// duplicating the fetch/state logic over there.
window.toggleFavorite = toggleFavorite;
window.isPageFavorited = (pageId) => favoritePageIds.includes(pageId);

// ---- Rotation timing -- default 20s, right-click override per page, by
// request. Per-browser (localStorage), same reasoning as rotateIds itself.
// A plain {pageId: seconds} object holding ONLY actual overrides (a page
// left at the default has no entry at all) -- getRotateSeconds() below is
// the one place that ever needs to know the effective value either way. ----
const ROTATE_TIMES_KEY = 'dashboard.rotateTimes';
const DEFAULT_ROTATE_SECONDS = 20;
function loadRotateTimes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(ROTATE_TIMES_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function saveRotateTimes() {
  try {
    localStorage.setItem(ROTATE_TIMES_KEY, JSON.stringify(rotateTimes));
  } catch {
    // localStorage unavailable -- overrides just won't persist.
  }
}
let rotateTimes = loadRotateTimes();

// Dashboard-wide floor/ceiling on rotation time, by request -- .env's
// ENFORCE_ROTATE_LIMIT_LOWER/_UPPER (packages/shell/rotate-limits.js),
// resolved server-side and fetched here. Applied inside getRotateSeconds()
// itself, not just when an override is first set -- so a limit change takes
// effect immediately for every page, including ones whose override was
// saved before the limit existed, without needing to be re-set. Cached in a
// plain module-level object rather than a Promise -- getRotateSeconds() is
// called synchronously from many places (scheduleNextRotation(), the
// watchdog, auto-restart), so it can't itself be async. Starts at
// {lower:null, upper:null} (no enforcement) until the fetch resolves -- the
// same brief "not yet known" window canShowReadmeCache's own first real use
// already tolerates elsewhere in this file -- and stays there on a failed
// fetch rather than breaking rotation.
let rotateLimitsCache = { lower: null, upper: null };
(async () => {
  try {
    const res = await fetch('/api/rotate-limits');
    const data = await res.json();
    rotateLimitsCache = {
      lower: Number.isFinite(data.lower) ? data.lower : null,
      upper: Number.isFinite(data.upper) ? data.upper : null,
    };
  } catch {
    // Leave it at {lower:null, upper:null} -- no enforcement rather than a broken page.
  }
})();
function clampToRotateLimits(seconds) {
  const { lower, upper } = rotateLimitsCache;
  let result = seconds;
  if (lower !== null) result = Math.max(result, lower);
  if (upper !== null) result = Math.min(result, upper);
  return result;
}
function getRotateSeconds(pageId) {
  const override = rotateTimes[pageId];
  const base = Number.isFinite(override) && override > 0 ? override : DEFAULT_ROTATE_SECONDS;
  return clampToRotateLimits(base);
}

// Right-click action, Rotate entries only (see the contextmenu wiring in
// renderPageItem() below) -- a plain prompt() is the simplest reliable
// input for a transient popup menu action, same reasoning the tabbed
// pages' own Rename already uses this for. Blank input resets to the
// default (removes the override rather than storing 20 explicitly) --
// entering the default's own value (20) does the same, so there's always
// exactly one way an unmodified page is represented in storage. Whatever
// number is entered is saved as-is, even outside the enforced lower/upper
// limit -- by request, no warning/rejection here for an out-of-range entry
// (or for the limit itself, if it's tightened later); getRotateSeconds()
// above silently clamps it wherever it's actually used instead. A plainly
// unusable entry (not a number, zero, or negative) is still ignored -- there's
// no sensible duration to clamp FROM there -- just without the alert this
// used to show.
function setRotateTime(pageId) {
  const current = getRotateSeconds(pageId);
  const input = prompt('Rotation time in seconds for this page (blank resets to the default):', String(current));
  if (input === null) return; // cancelled
  const trimmed = input.trim();
  if (trimmed === '') {
    delete rotateTimes[pageId];
  } else {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const rounded = Math.round(seconds);
    if (rounded === DEFAULT_ROTATE_SECONDS) delete rotateTimes[pageId];
    else rotateTimes[pageId] = rounded;
  }
  saveRotateTimes();
  // Re-arms the timer immediately when the change is for whichever page is
  // CURRENTLY showing while actively rotating -- otherwise the new value
  // wouldn't take effect until this page comes around again on some LATER
  // cycle, by which point the stale duration would already be running.
  if (rotationActive && pageId === currentPageId()) scheduleNextRotation();
}

// ---- Rotation engine -- cycles through Rotate's own pages, each for its
// own getRotateSeconds() duration, looping back to the first after the
// last. Deliberately NOT persisted to localStorage/across a reload -- same
// "temporary presentation mode you step in and out of during a session"
// reasoning Full Screen/focus mode above already uses, not a lasting
// preference. Started/stopped via the play/pause button on the Rotate
// category's own header (renderRotateCategory() below). ----
let rotationActive = false;
let rotationTimer = null;
// Set right before the engine ITSELF changes window.location.hash, and
// read (then cleared) the moment loadPage() sees the resulting navigation
// -- the one thing that lets loadPage() tell "this hashchange is the
// engine advancing to the next page" apart from "the user clicked
// somewhere else / used back-forward / typed a new hash", which stops
// rotation instead of hijacking wherever they just went (see loadPage()
// below).
let rotationNavInProgress = false;
// True while Pause is on -- distinct from rotationActive (which just
// means "a Rotate cycle is running at all, paused or not"). Only ever
// gates whether scheduleNextRotation() actually arms a timer -- everything
// else (full screen, unpinned sidebar, this whole control row, Back/
// Forward) stays exactly as rotationActive alone already left it. Always
// reset to false by both startRotation() and stopRotation(), so a fresh
// session never silently starts (or stays) paused from a previous one.
let rotationPaused = false;
// When Rotate last went (or has been, since this page loaded) NOT
// active -- read by checkBoardAutoRestartRotation() below, alongside
// stopRotation()'s own reset of it, to answer "how long has Rotate been
// off". Starts at the moment this script itself loads (not 0/undefined),
// so a board that opens with Rotate not yet running (no "?rotate=on", or
// a URL that has it but with nothing actually added to Rotate yet) still
// gets a real, correct "off since" time rather than looking like it's
// been off forever.
let rotationInactiveSinceAt = Date.now();

// Loads the NEXT page off-screen before switching to it, by request ("do
// the refresh and then switch") -- rather than switching first and letting
// that page's own mount() start fetching only once it's already visible
// (which is what a plain navigation does). Set by preloadAndAdvance()
// below right before it swaps a prewarmed page in; consumed (and cleared)
// by loadPage() the moment that swap's own hashchange arrives. `container`
// is a real, live DOM node with that page's module already mounted onto
// it -- moved into #page-content wholesale (not cloned), so its event
// listeners stay bound.
let pendingPrewarmedPage = null;
// How long a page gets to fetch/render off-screen before it's shown
// regardless, by request/trade-off -- there's no shared "I'm done
// loading" signal across this dashboard's ~40 independently-authored page
// modules to wait on instead, so this is a fixed timed guess: enough for
// most pages' own API calls to settle, not a guarantee for a slower one.
// Comes out of the NEXT page's own on-screen time as extra time added on
// top of its configured rotation duration, not carved out of it -- e.g. a
// page configured for 20s is actually on screen for roughly 20s + this.
const ROTATE_PRELOAD_BUFFER_MS = 1500;

// ---- Watchdog -- by request ("the rotate of the dashboards stops
// sometimes ... can we check for that and force a refresh and auto-restart
// the rotate"). Nothing conclusive was found to reproduce/pin down as THE
// one root cause -- this is a general safety net, not a fix for one
// specific bug: rotation only ever advances again once loadPage() (fired
// by the hashchange preloadAndAdvance() itself triggers) gets far enough
// to call scheduleNextRotation() -- if that chain is ever interrupted for
// ANY reason (an uncaught exception, a hashchange that doesn't fire, a
// throttled/suspended background timer, ...), rotationActive stays true
// forever with no timer ever re-armed, and nothing else here would ever
// notice. The watchdog below is an independent, periodic check for
// exactly that: has too long passed since the current page's own
// countdown was last (re)armed, given how long IT was configured to show
// for? If so, treat it as stalled and self-heal with a real page reload
// rather than trying to detect/repair whatever the specific stuck state
// is from the inside.
let lastRotationAdvanceAt = 0;
const ROTATE_WATCHDOG_INTERVAL_MS = 15000;
// Generous on top of the current page's own configured duration (+ the
// preload buffer already baked into every real advance) -- this needs to
// comfortably tolerate a normal slow page mount/fetch, not fire on
// anything short of a genuine stall.
const ROTATE_WATCHDOG_GRACE_MS = 30000;
// sessionStorage, deliberately NOT localStorage -- survives exactly the
// one reload this watchdog itself triggers (sessionStorage persists
// across a reload of the SAME tab), but is gone for a genuinely new
// session (new tab/window, browser restart). Rotation itself is still
// deliberately "not a lasting preference" (see the engine's own top
// comment, above) -- this is narrowly just "resume what a stall
// interrupted", not a general remember-rotation-across-visits feature; a
// plain manual refresh for any other reason never sets this, so it never
// force-restarts a rotation someone had genuinely stopped.
const ROTATE_RESUME_AFTER_RELOAD_KEY = 'dashboard.rotateResumeAfterReload';

function checkRotationWatchdog() {
  if (!rotationActive || rotationPaused) return;
  const expectedMs = getRotateSeconds(currentPageId()) * 1000 + ROTATE_PRELOAD_BUFFER_MS;
  const elapsed = Date.now() - lastRotationAdvanceAt;
  if (elapsed <= expectedMs + ROTATE_WATCHDOG_GRACE_MS) return;
  console.error(
    `Rotate: watchdog detected a stall (${Math.round(elapsed / 1000)}s since the last advance, expected ~${Math.round(
      expectedMs / 1000
    )}s) -- forcing a refresh and resuming rotation after it.`
  );
  try {
    sessionStorage.setItem(ROTATE_RESUME_AFTER_RELOAD_KEY, '1');
  } catch {
    // sessionStorage unavailable -- the reload below still happens
    // (unsticking a genuinely stalled rotation matters even if it can't
    // auto-resume afterward), it just won't self-resume.
  }
  window.location.reload();
}
setInterval(checkRotationWatchdog, ROTATE_WATCHDOG_INTERVAL_MS);

// ---- Auto-restart Rotate if it's not running, boards only -- by request
// ("make the Rotate automatically restart if not running after 5 minutes
// only on machines named BOARD-*"), revised after a real report it
// didn't work ("I am running it on a machine called Board-techroom ...
// not rotating"): the ORIGINAL version gated this on the real SERVER
// hostname (via /api/me's os.hostname()) -- but this dashboard runs off
// one shared/central server, so every browser pointed at it
// (Board-techroom included) sees that SAME one server name, never its
// own. There's also no browser API at all for reading the real Windows
// hostname of the PC a browser is actually running on (deliberately
// blocked, for privacy) -- so a real per-machine name was never
// reachable from here to begin with.
//
// "Which machines this applies to" instead just means: does THIS browser
// actually have any pages added to Rotate at all (orderedRotatePageIds(),
// same list Rotate itself cycles through)? A board kiosk always has real
// pages configured (that's the whole point of it); a normal admin/
// technician browser almost never does, so this naturally scopes the
// behaviour to real boards without needing any hostname, URL flag, or
// other manual per-machine setup at all.
//
// Distinct from checkRotationWatchdog() above -- that one only ever
// fires while Rotate IS active but stalled; this one covers Rotate not
// running AT ALL, by a later request ("the rotate stops quite often
// throughout the day and we have to press the play button again ... I
// want it to refresh and restart"). Does a real page reload, same
// self-healing shape checkRotationWatchdog() above already uses
// (ROTATE_RESUME_AFTER_RELOAD_KEY, picked back up by
// maybeResumeRotationAfterWatchdogReload() after the reload) rather than
// just calling startRotation() on the current, possibly already-broken
// page -- a real reload gives Rotate a genuinely clean slate to restart
// from, same reasoning the stall watchdog already has for doing the same
// thing.
const BOARD_AUTO_RESTART_CHECK_INTERVAL_MS = 15000; // same cadence as the stall watchdog above -- plenty fine-grained against a 5-minute threshold
const BOARD_AUTO_RESTART_AFTER_MS = 5 * 60 * 1000;

function checkBoardAutoRestartRotation() {
  if (rotationActive) return;
  if (orderedRotatePageIds().length === 0) return;
  if (Date.now() - rotationInactiveSinceAt < BOARD_AUTO_RESTART_AFTER_MS) return;
  console.error('Rotate: not running for 5+ minutes -- refreshing and restarting.');
  try {
    sessionStorage.setItem(ROTATE_RESUME_AFTER_RELOAD_KEY, '1');
  } catch {
    // sessionStorage unavailable -- the reload below still happens
    // (unsticking a genuinely stopped rotation matters even if it can't
    // auto-resume afterward), it just won't self-resume, same tradeoff
    // checkRotationWatchdog() above already accepts.
  }
  window.location.reload();
}
setInterval(checkBoardAutoRestartRotation, BOARD_AUTO_RESTART_CHECK_INTERVAL_MS);

function scheduleNextRotation() {
  clearTimeout(rotationTimer);
  rotationTimer = null;
  // Paused means specifically "don't auto-advance" -- a page arrived at
  // via Back/Forward (or the timer firing right before Pause was hit)
  // still calls this, and correctly leaves no timer armed rather than
  // silently un-pausing.
  if (!rotationActive || rotationPaused) return;
  rotationTimer = setTimeout(advanceRotation, getRotateSeconds(currentPageId()) * 1000);
  // Marks "the current page's own countdown just (re)armed successfully" --
  // read by checkRotationWatchdog() above to notice when this DIDN'T
  // happen again for far longer than it should have.
  lastRotationAdvanceAt = Date.now();
}

// Pause only stops the auto-advance timer -- rotation stays fully "on"
// (full screen, unpinned sidebar, the whole bottom control row) the
// entire time, by request. Resuming re-arms a FRESH timer for the
// CURRENT page's own full configured duration, not whatever time was
// left when paused -- simpler, and matches how this control row's other
// actions (Back/Forward) already treat "how long has been shown so far"
// as not worth tracking precisely.
function pauseRotation() {
  if (!rotationActive || rotationPaused) return;
  rotationPaused = true;
  clearTimeout(rotationTimer);
  rotationTimer = null;
  renderRotateControls();
}

function resumeRotation() {
  if (!rotationActive || !rotationPaused) return;
  rotationPaused = false;
  scheduleNextRotation();
  renderRotateControls();
}

// Mounts `pageId`'s module onto a real, detached-but-in-document DOM node
// positioned off-screen (not display:none/visibility:hidden -- some pages'
// own layout math, e.g. anything sizing a chart/canvas off its own
// clientWidth, can come out wrong for an element the browser never
// actually laid out) so it starts fetching immediately, exactly like a
// normal mount would, just not visible yet. Always resolves (a failed
// mount shows the same "Failed to load page" text a normal navigation's
// own try/catch already would) -- there's nothing left for a caller to
// meaningfully retry on error either way.
async function preloadPage(pageId) {
  const page = pagesById.get(pageId);
  const container = document.createElement('div');
  container.className = 'page-content'; // same base styling loadPage()'s real container gets
  container.style.cssText = 'position:absolute; left:-9999px; top:0; width:1px; height:1px; overflow:hidden;';
  document.body.appendChild(container);
  if (page) {
    try {
      const mod = await page.module();
      mod.mount(container);
      // Forces a genuinely fresh fetch, not just whatever mount() showed --
      // confirmed the hard way this actually mattered: most pages here
      // (Service Calls included) restore instantly from their own
      // module-scope last-fetched data on mount (a deliberate perf/UX
      // choice elsewhere on this dashboard -- no blank flash on a revisit
      // within the same session), which on its own means a rotated-to
      // page would show the EXACT SAME data it already had, not a
      // refreshed one -- "the refresh isn't working" was a completely
      // accurate report, not user error. #refresh-button is this
      // dashboard's own established convention for the force-refetch
      // button every page with one uses -- clicking it here, off-screen,
      // is the only generic hook available across independently-authored
      // page modules with no shared "refresh me" API of their own. A page
      // with no such button (mostly search/lookup pages, less likely
      // Rotate candidates anyway) just shows whatever mount() rendered,
      // same as before this change.
      //
      // `[id="refresh-button"]`, deliberately NOT the `#refresh-button`
      // CSS id-selector shorthand -- confirmed the hard way (a real,
      // reproducible bug caught before this ever shipped) that
      // querySelector('#id') is unreliable once the SAME id exists
      // anywhere else in the document, which is exactly the situation
      // here: the currently-VISIBLE page's own #refresh-button and this
      // off-screen container's #refresh-button coexist in the document at
      // the same time on every single rotation step. An id-indexed lookup
      // some engines use as a #id-selector optimization assumes document-
      // wide uniqueness and silently returns nothing once that's
      // violated, even when queried from an element whose own subtree
      // genuinely contains a match. The plain attribute-selector form
      // isn't affected by that shortcut and correctly stays scoped to
      // this container's own subtree regardless of what else exists
      // elsewhere in the document.
      const refreshButton = container.querySelector('[id="refresh-button"]');
      if (refreshButton && !refreshButton.disabled) refreshButton.click();
    } catch (err) {
      container.innerHTML = `<p class="status error">Failed to load page: ${err.message}</p>`;
    }
  }
  return { id: pageId, container };
}

// The actual "preload, then switch" sequencing -- used both by
// advanceRotation() below (mid-rotation) and startRotation() (the very
// first page a rotation switches to), so both go through the identical
// preload-buffer-swap steps.
async function preloadAndAdvance(nextId) {
  const prewarmed = await preloadPage(nextId);
  await new Promise((resolve) => setTimeout(resolve, ROTATE_PRELOAD_BUFFER_MS));
  // Rotation may have been stopped (a manual navigation elsewhere, the
  // play/pause button, Escape/Exit Full Screen) while this was preloading
  // off-screen -- discard rather than swapping in a page nobody's
  // rotating to anymore.
  if (!rotationActive) {
    prewarmed.container.remove();
    return;
  }
  pendingPrewarmedPage = prewarmed;
  rotationNavInProgress = true;
  window.location.hash = `#${nextId}`;
  // loadPage() (fired via the hashchange listener below) picks up
  // pendingPrewarmedPage and swaps it straight in -- and calls
  // scheduleNextRotation() itself once it's showing, so the timer always
  // reflects the page just arrived AT, not the one just left.
}

function advanceRotation() {
  if (!rotationActive) return;
  const list = orderedRotatePageIds();
  if (list.length === 0) {
    stopRotation();
    return;
  }
  const curIndex = list.indexOf(currentPageId());
  const nextId = list[(curIndex + 1) % list.length] ?? list[0];
  if (nextId === currentPageId()) {
    // Only one page (or the current one, if it dropped out of the list
    // mid-rotation) to cycle through -- nothing to navigate to, but it
    // should still refresh on its own timed cycle the way any other
    // rotated-through page would, rather than just sitting on the same
    // stale data forever. Same generic force-refetch hook preloadPage()
    // uses for an off-screen page (click its own #refresh-button), just
    // on the actually-visible one -- `[id="refresh-button"]` scoped to
    // `content`, not the bare `#refresh-button` id-selector shorthand,
    // for the same confirmed-the-hard-way reason preloadPage()'s own
    // comment documents (an off-screen prewarmed container's own
    // #refresh-button can coexist in the document at the same time).
    const refreshButton = content.querySelector('[id="refresh-button"]');
    if (refreshButton && !refreshButton.disabled) refreshButton.click();
    scheduleNextRotation();
    return;
  }
  preloadAndAdvance(nextId);
}

// Back/Forward, by request -- jumps immediately to the previous/next
// Rotate page, skipping however much of the CURRENT page's own timer is
// left, WITHOUT stopping rotation: the arrived-at page still gets the
// same preload-then-switch treatment as a normal advance (see
// preloadAndAdvance()'s own comment), and loadPage() reschedules the
// timer for THAT page's own duration once it's showing, exactly as if
// the timer itself had fired there -- rotation just keeps going from the
// new spot. `offset` is +1 (forward) or -1 (back); wraps both directions
// (back from the first page reaches the last, same as forward wrapping
// past the last back to the first). Cancels whatever timer was already
// pending FIRST, so the old one can't also fire mid-skip and cause a
// second, unintended advance on top of this one.
function skipRotation(offset) {
  if (!rotationActive) return;
  const list = orderedRotatePageIds();
  if (list.length === 0) return;
  clearTimeout(rotationTimer);
  rotationTimer = null;
  const curIndex = list.indexOf(currentPageId());
  const targetId = list[(curIndex + offset + list.length) % list.length] ?? list[0];
  if (targetId === currentPageId()) return; // only one page -- nothing to skip to
  preloadAndAdvance(targetId);
}

// Remembers the sidebar pin state from right before rotation started, so
// stopping restores it exactly -- by request, rotation unpins (and enters
// full screen) for a clean, sidebar-free kiosk display while it runs, but
// someone who normally keeps the sidebar pinned open shouldn't find that
// preference silently overwritten once they stop.
let pinStateBeforeRotation = null;

function renderRotateControls() {
  rotateControlsEl.hidden = !rotationActive;
  // Pause (blue, the shared base .rotate-control-btn colour) flips to
  // Play/green while paused -- .rotate-control-btn--paused (styles.css)
  // overrides the background only, everything else (shape/padding/etc)
  // stays the same shared button look.
  rotatePauseBtn.textContent = rotationPaused ? '▶' : '⏸';
  rotatePauseBtn.title = rotationPaused ? 'Resume rotating' : 'Pause rotating';
  rotatePauseBtn.classList.toggle('rotate-control-btn--paused', rotationPaused);
  // The floating top-right Full Screen exit pill (.focus-exit-btn) is
  // otherwise shown any time Focus Mode is on -- redundant once Rotate is
  // running, since the Stop button in this same control row already does
  // the same job, by request. Reflected as an attribute (rather than a
  // plain .hidden toggle on the button itself) so the CSS override
  // (html[data-focus-mode="true"][data-rotate-active="true"] .focus-exit-btn)
  // can out-specificity the existing html[data-focus-mode="true"]
  // .focus-exit-btn { display: flex } rule -- same specificity pitfall
  // this session has hit before with plain [hidden].
  if (rotationActive) document.documentElement.setAttribute('data-rotate-active', 'true');
  else document.documentElement.removeAttribute('data-rotate-active');
  // A page can already read data-rotate-active at its own mount() time
  // (Workshop Board's own Rotation View checkbox does exactly that, see
  // its client.js) to pick up Rotate-specific defaults -- but that only
  // covers being ROTATED TO. The page that's already on screen the
  // moment Rotate is switched ON (e.g. clicking the sidebar's own
  // play button while sitting on Workshop already) never gets a fresh
  // mount() call at all (see startRotation() below -- the current page
  // is just refreshed in place, not remounted), so it would otherwise
  // never see this. This event is the generic hook for that case --
  // any page can listen for it (module scope, once, not inside mount(),
  // same reasoning every persisted module-scope value on this dashboard
  // already follows) and react live without needing a remount.
  document.dispatchEvent(new CustomEvent('dashboard-rotate-active-change', { detail: { active: rotationActive } }));
}

function startRotation() {
  // Already running -- a no-op, not a restart. Matters now that two
  // independent things can both try to start rotation on the same page
  // load (a "?rotate=on" kiosk URL AND checkRotationWatchdog()'s own
  // resume-after-reload both firing, e.g. if a kiosk's saved URL happens
  // to already be "?rotate=on" -- location.reload() preserves it, so a
  // watchdog-triggered reload lands right back on the same URL) -- without
  // this, the second call would redundantly re-run the whole start
  // sequence (re-request fullscreen, re-unpin the sidebar, and either
  // re-click refresh on the current page or kick off a second, overlapping
  // preloadAndAdvance()) on top of the first.
  if (rotationActive) return;
  const list = orderedRotatePageIds();
  if (list.length === 0) return;
  rotationActive = true;
  rotationPaused = false;
  // Marks "rotation activity just began" BEFORE any real timer is armed --
  // gives the very first page's own preload/mount a fair grace window
  // (checkRotationWatchdog(), above) rather than measuring from whatever
  // stale value this held from before rotation started (possibly 0, on a
  // fresh page load).
  lastRotationAdvanceAt = Date.now();
  renderRotateControls();
  // By request -- gets the sidebar fully out of the way for the duration:
  // unpinned (so it can't stay open) AND full screen (hides it outright,
  // same as the existing Full Screen button). Order matters here only in
  // that both must happen before the renderNav() below, which is what
  // actually reflects the unpinned state in the pin button's own look.
  pinStateBeforeRotation = isSidebarPinned();
  if (pinStateBeforeRotation) setSidebarPinned(false);
  setFocusMode(true);
  // Real browser fullscreen (F11-equivalent), by request -- on top of this
  // app's own Focus Mode above, which only hides the sidebar via CSS, not
  // the browser's own tab bar/address bar. Must be called synchronously
  // from this same click -- browsers reject requestFullscreen() called
  // from anywhere that isn't a direct, fresh user gesture (a timer, code
  // after an earlier await, etc). `?.()` guards a browser/context where
  // it doesn't exist at all; .catch() swallows a rejection (fullscreen
  // disabled by policy, e.g. inside an iframe with no
  // allow="fullscreen") rather than an unhandled rejection -- either way,
  // the rest of rotation still starts regardless.
  document.documentElement.requestFullscreen?.().catch(() => {});
  const startId = list.includes(currentPageId()) ? currentPageId() : list[0];
  if (startId === currentPageId()) {
    // Same "force a genuinely fresh fetch" reasoning preloadPage() uses
    // for every LATER page (see its own comment) -- this first one is
    // already live and visible rather than reached through the off-screen
    // preload dance, so refreshed in place instead. Same `[id="..."]`
    // attribute-selector form too, for the same reason -- no off-screen
    // container exists yet at this exact moment (this runs before any
    // preload begins), so a duplicate id isn't actually possible here
    // today, but staying consistent costs nothing and doesn't depend on
    // that staying true.
    const refreshButton = content.querySelector('[id="refresh-button"]');
    if (refreshButton && !refreshButton.disabled) refreshButton.click();
    scheduleNextRotation();
  } else {
    // Same preload-then-switch treatment as every later advance -- the
    // very first page a rotation switches to gets refreshed before it's
    // shown too, not just the ones after it.
    preloadAndAdvance(startId);
  }
  renderNav(currentPageId());
}

function stopRotation() {
  rotationActive = false;
  rotationPaused = false;
  // Starts the clock checkBoardAutoRestartRotation() (below) reads for
  // "how long has Rotate been off" -- every real way rotation stops runs
  // through this one function, so this is the single place that needs to
  // mark it.
  rotationInactiveSinceAt = Date.now();
  renderRotateControls();
  clearTimeout(rotationTimer);
  rotationTimer = null;
  // Restores exactly what startRotation() changed -- re-pins only if it
  // was ACTUALLY pinned before (never force-pins someone who runs
  // normally unpinned), and always exits full screen regardless, since
  // that's unconditionally entered on start.
  if (pinStateBeforeRotation) setSidebarPinned(true);
  pinStateBeforeRotation = null;
  setFocusMode(false);
  // Exits real browser fullscreen too, if actually in it right now --
  // guarded, since calling exitFullscreen() while NOT in fullscreen
  // throws (e.g. the user already exited it themselves via Escape/F11,
  // which is also independently caught by the fullscreenchange listener
  // below, so this guard also avoids a redundant no-op call in that
  // case).
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  renderNav(currentPageId());
}

// Any way real browser fullscreen ends OTHER than stopRotation() itself
// causing it (Escape, F11, clicking the browser's own "exit fullscreen"
// affordance) -- stops rotation to match, same "manual navigation/manual
// focus-mode-exit stops rotation" philosophy every other rotation-exit
// path already follows. Guarded on rotationActive so this is a no-op for
// someone using real fullscreen outside of rotation entirely. Never
// double-fires with stopRotation()'s own exitFullscreen() call above --
// that call already sets rotationActive = false FIRST, so by the time
// this listener's fullscreenchange event actually arrives, the condition
// below is already false.
document.addEventListener('fullscreenchange', () => {
  if (rotationActive && !document.fullscreenElement) stopRotation();
});

// Looks up the REAL tree node for a rotated page id, when there is one --
// so a Rotate entry shows the same label override/tabbed marker/hidden
// badge (renderPageItem() below) the page's real sidebar entry currently
// has, rather than always falling back to its plain default label. Falls
// back to a bare {type:'page', id} when the id isn't (or is no longer)
// anywhere in the real tree -- e.g. a page that was live when added to
// Rotate but has since been removed from nav-layout.json entirely; still
// renders fine as long as the page itself is still registered
// (pagesById), which is what actually gates whether it shows at all -- see
// renderRotateCategory().
function findTreeNodeForPage(pageId) {
  for (const n of tree) {
    if (n.type === 'page' && n.id === pageId) return n;
    if (n.type === 'category') {
      const found = n.children.find((c) => c.id === pageId);
      if (found) return found;
    }
  }
  return { type: 'page', id: pageId };
}

// Rendered just before "Daily Dashboards" in the real tree, by request --
// see renderNav() below for exactly where that insertion happens. Blue
// instead of every other category's usual green (.nav-category-header--
// favorites, styles.css). Returns null (renders nothing) when empty, same
// "don't show an empty category" reasoning renderRotateCategory() below
// uses, and the same reason this is its own function rather than a branch
// inside renderCategory(): Favourites entries never participate in the
// admin's own drag-to-reorder tree or right-click Hide/Rename (see
// renderPageItem()'s own isFavoriteLoc guards), so reusing that function
// would mean threading a handful of conditionals through code that
// otherwise has nothing to do with Favourites at all -- same reasoning
// renderRotateCategory() below already documents for itself.
function renderFavoritesCategory(activeId, admin) {
  const ids = orderedFavoritePageIds();
  if (ids.length === 0) return null;

  const li = document.createElement('li');
  li.className = 'nav-category';
  const isExpanded = expandedCategories.has(FAVORITES_CATEGORY_ID);
  const header = document.createElement('div');
  header.className = 'nav-category-header nav-category-header--favorites';
  header.innerHTML = `<span class="nav-category-toggle">${isExpanded ? '▾' : '▸'}</span>My Favourites`;
  header.addEventListener('click', () => {
    if (expandedCategories.has(FAVORITES_CATEGORY_ID)) expandedCategories.delete(FAVORITES_CATEGORY_ID);
    else expandedCategories.add(FAVORITES_CATEGORY_ID);
    saveExpanded();
    renderNav(activeId);
  });
  li.appendChild(header);

  const childList = document.createElement('ul');
  childList.className = 'nav-category-children';
  childList.hidden = !isExpanded;
  ids.forEach((pageId, index) => {
    childList.appendChild(renderPageItem(findTreeNodeForPage(pageId), { kind: 'favorite', index }, activeId, admin));
  });
  li.appendChild(childList);

  return li;
}

// Rendered last in the sidebar (see renderNav()), by request. Returns null
// (renders nothing) when empty, same "don't show an empty category"
// reasoning renderNav() already applies to a real one with zero visible
// children -- unlike that case, this never has anything ADMIN-only to
// reveal by staying visible regardless, so there's no exception to make
// here. Deliberately its own function, not a special-cased branch inside
// renderCategory() -- Rotate never participates in the admin's own
// drag-to-reorder tree (see renderPageItem()'s own isRotateLoc guards) or
// right-click Hide/Rename (those apply to the real shared node, not this
// synthetic copy of it), so reusing that function would mean threading a
// handful of conditionals through code that otherwise has nothing to do
// with Rotate at all.
function renderRotateCategory(activeId, admin) {
  const rotatePageIds = orderedRotatePageIds();
  if (rotatePageIds.length === 0) {
    // Nothing left to cycle through (e.g. every rotated page's package was
    // removed) -- stop a still-running engine rather than leaving it
    // ticking toward a list that no longer exists.
    if (rotationActive) stopRotation();
    return null;
  }

  const li = document.createElement('li');
  li.className = 'nav-category';
  const isExpanded = expandedCategories.has(ROTATE_CATEGORY_ID);
  const header = document.createElement('div');
  // .nav-category-header--rotate carries the play/pause button's own
  // layout (flex, space-between) -- scoped to just this header rather than
  // touching every other category's header, which has no button to lay
  // out (see styles.css).
  header.className = 'nav-category-header nav-category-header--rotate';
  header.innerHTML =
    `<span><span class="nav-category-toggle">${isExpanded ? '▾' : '▸'}</span>Rotate</span>` +
    `<button type="button" class="nav-rotate-play-btn" aria-label="${rotationActive ? 'Stop rotating' : 'Start rotating'}" title="${
      rotationActive ? 'Stop rotating' : 'Start rotating'
    }">${rotationActive ? '⏸' : '▶'}</button>`;
  header.addEventListener('click', (e) => {
    // The play/pause button has its own click handler below -- a click
    // that lands on it (or bubbles up from it) shouldn't ALSO toggle
    // expand/collapse in the same gesture.
    if (e.target.closest('.nav-rotate-play-btn')) return;
    if (expandedCategories.has(ROTATE_CATEGORY_ID)) expandedCategories.delete(ROTATE_CATEGORY_ID);
    else expandedCategories.add(ROTATE_CATEGORY_ID);
    saveExpanded();
    renderNav(activeId);
  });
  header.querySelector('.nav-rotate-play-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (rotationActive) stopRotation();
    else startRotation();
  });
  li.appendChild(header);

  const childList = document.createElement('ul');
  childList.className = 'nav-category-children';
  childList.hidden = !isExpanded;
  rotatePageIds.forEach((pageId, index) => {
    childList.appendChild(renderPageItem(findTreeNodeForPage(pageId), { kind: 'rotate', index }, activeId, admin));
  });
  li.appendChild(childList);

  return li;
}

// Drag state lives across the dragstart/drop event pair -- native HTML5 DnD
// doesn't hand you the source element in the drop event, only in dragstart.
let dragSrc = null; // a location descriptor, set on dragstart

function moveTo(targetLoc) {
  if (!dragSrc) return;
  const node = removeAt(dragSrc);
  // Categories AND tab pages never nest inside a category -- by request
  // ("dragging menu categories or tab pages should not allow nesting,
  // only repositioning at the top level"). Enforced HERE, centrally,
  // rather than at each individual drop handler that calls moveTo(). If
  // the node being moved is a category, or a page with dashboardPage.
  // tabbed set, and the target is "inside some category's children",
  // redirect to that category's own ROOT position instead (the same
  // effect dropping directly on its header already has). A PLAIN
  // (non-tabbed) page is unaffected -- filing an ordinary page into a
  // category is still completely normal. Confirmed the hard way that
  // guarding only the category header's own drop handler wasn't enough
  // for the category case: dropping on a PLAIN PAGE that lives inside a
  // DIFFERENT category went through renderPageItem()'s own drop handler
  // instead, which had no such check -- same nesting bug, different
  // call site. Centralizing it here means every current AND future
  // caller of moveTo() is covered, not just the ones this was tested
  // against.
  const isTabPage = node.type === 'page' && !!pagesById.get(node.id)?.tabbed;
  if ((node.type === 'category' || isTabPage) && targetLoc.kind === 'category') {
    const rootIndex = tree.findIndex((n) => n.id === targetLoc.categoryId);
    targetLoc = { kind: 'root', index: rootIndex === -1 ? tree.length : rootIndex };
  }
  // Removing the source shifts everything after it down by one -- if the
  // target is later in the SAME list, its index needs the same adjustment,
  // otherwise the dragged item lands one slot past where it was dropped.
  const insertIndex = sameList(dragSrc, targetLoc) && dragSrc.index < targetLoc.index ? targetLoc.index - 1 : targetLoc.index;
  insertAt(node, { ...targetLoc, index: insertIndex });
  dragSrc = null;
  saveTree();
}

// Right-click hide/unhide, by request -- same admin-only editing this
// sidebar's drag-and-drop reorder already is (see server.js's
// isDashboardAdmin, which now gates both). `node.hidden` rides along on
// the SAME shared nav-layout.json/saveTree() drag-and-drop already uses
// -- no separate save path. A non-admin's own tree never contains a
// hidden node in the first place (server.js strips them before sending),
// so this toggle and its dimmed rendering only ever matter in an
// editable session.
function toggleHidden(node) {
  if (node.hidden) delete node.hidden;
  else node.hidden = true;
  renderNav(currentPageId());
  saveTree();
}

// Rename a TABBED page's own sidebar label, by request -- admin-only,
// offered only for a page with dashboardPage.tabbed set (see
// renderPageItem() below). Stores the override directly on the page's own
// node in the shared tree (node.label, read by renderPageItem() ahead of
// the page's own default pagesById label) -- same "just another field on
// the node, saved through the exact same saveTree() drag-and-drop
// already uses" approach as node.hidden above, so this needed no new
// server route at all.
function renamePage(node, page) {
  const next = prompt('Rename this page:', node.label || page.label);
  if (next === null) return; // cancelled
  const trimmed = next.trim();
  if (!trimmed) return;
  node.label = trimmed;
  renderNav(currentPageId());
  saveTree();
}

// Deletes a tabbed page outright, by request -- admin-only, same gating
// as Rename/Hide, offered for the same pages (page.tabbed, see
// renderPageItem() below). The one real safety rule it was asked for
// ("only deletes when there's no tabs") is enforced SERVER-side (DELETE
// /api/<id>/, tab-page-server.js -- checks the page's own built-in AND
// permanent tabs, fails with a clear count otherwise) -- this is just
// the confirm prompt and the client-side bookkeeping once that succeeds:
// remove the node from the in-memory tree (same shape toggleHidden()/
// renamePage() already mutate directly, rather than a separate
// saveTree() round trip -- the DELETE route already persisted the
// updated nav-layout.json itself, same as Tab Page Builder's own POST
// /publish does for the opposite direction), and navigate away if this
// was the page currently open (its own URL hash now points at nothing).
function removeNodeFromTree(id) {
  const rootIndex = tree.findIndex((n) => n.id === id);
  if (rootIndex !== -1) {
    tree.splice(rootIndex, 1);
    return;
  }
  for (const node of tree) {
    if (node.type === 'category' && Array.isArray(node.children)) {
      const childIndex = node.children.findIndex((c) => c.id === id);
      if (childIndex !== -1) {
        node.children.splice(childIndex, 1);
        return;
      }
    }
  }
}
async function deletePage(node, page) {
  if (!confirm(`Delete "${node.label || page.label}"? This cannot be undone.`)) return;
  try {
    const res = await nativeFetch(`/api/${page.id}/`, { method: 'DELETE' });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    removeNodeFromTree(node.id);
    if (currentPageId() === node.id) {
      window.location.hash = `#${flattenPageIds()[0] || ''}`;
    }
    renderNav(currentPageId());
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
}

// Deletes a MENU CATEGORY outright, by request -- only ever a category
// with zero children (re-checked HERE, right before acting, not just
// when the menu item was shown -- a drag could have filed something
// into it in the few seconds between right-click and this click). No
// server route needed, unlike deletePage() above -- a category is
// purely a nav-layout.json entry, no package/files of its own to clean
// up, so this is just a plain tree mutation + the existing
// saveTree()/PUT /api/nav-layout round trip every other sidebar edit
// here already uses.
function deleteCategory(node) {
  if (node.children.length > 0) {
    alert(`"${node.label}" isn't empty any more -- move or remove its pages first.`);
    renderNav(currentPageId());
    return;
  }
  if (!confirm(`Delete the empty "${node.label}" category? This cannot be undone.`)) return;
  removeNodeFromTree(node.id);
  renderNav(currentPageId());
  saveTree();
}

// A small floating right-click menu -- a list of {label, onClick} actions
// (Hide/Unhide always; Rename too, for a tabbed page -- see
// renderPageItem() below for how that list is built). Exactly one open
// at a time; closeNavContextMenu() is the ONE place that tears down both
// the menu element and whichever dismiss listeners are currently
// attached, so however it closes (a button click, a click elsewhere,
// Escape, or scrolling) always leaves a clean slate for the next one --
// rather than leftover once-only listeners from an Escape-closed menu
// firing unexpectedly on a LATER menu's own first click.
let openContextMenu = null;
let contextMenuDismissListeners = null;
function closeNavContextMenu() {
  if (!openContextMenu) return;
  openContextMenu.remove();
  openContextMenu = null;
  if (contextMenuDismissListeners) {
    document.removeEventListener('click', contextMenuDismissListeners.onDismiss);
    document.removeEventListener('scroll', contextMenuDismissListeners.onDismiss, true);
    document.removeEventListener('keydown', contextMenuDismissListeners.onKeydown);
    contextMenuDismissListeners = null;
  }
}
// `actions` is [{label, onClick}, ...] -- rendered as one button per
// action, top to bottom, in the order given. `options.compact` (by
// request, Dec 2026 -- the Client Name "Autotask / IT Glue" choice
// wanted smaller/tighter than the sidebar's own right-click menu) adds
// a modifier class rather than changing .nav-context-menu's own base
// size, so the sidebar's Hide/Rename/Delete/Rotate/Favourites menu is
// untouched.
function showNavContextMenu(x, y, actions, options = {}) {
  closeNavContextMenu();

  const menu = document.createElement('div');
  menu.className = 'nav-context-menu' + (options.compact ? ' nav-context-menu--compact' : '');
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-context-menu-item';
    btn.textContent = action.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeNavContextMenu();
      action.onClick();
    });
    menu.appendChild(btn);
  }

  document.body.appendChild(menu);
  openContextMenu = menu;

  const onDismiss = () => closeNavContextMenu();
  const onKeydown = (e) => {
    if (e.key === 'Escape') closeNavContextMenu();
  };
  contextMenuDismissListeners = { onDismiss, onKeydown };
  // Deferred by one tick -- otherwise the same right-click that OPENED
  // this menu (contextmenu fires before any click) could immediately
  // trigger its own dismiss listener before the menu's even visible.
  setTimeout(() => {
    document.addEventListener('click', onDismiss);
    document.addEventListener('scroll', onDismiss, true);
    document.addEventListener('keydown', onKeydown);
  }, 0);
}
// Exposed on window (same convention window.openImageLightbox/
// window.openAnnouncementsPopup already use) so any page's own client.js
// can reuse this one menu implementation -- e.g. Client Summary's/Client
// Activity's own Client Name "Open in Autotask / Open in IT Glue" choice
// -- instead of building a second one. app.js is always loaded and
// evaluated before any page's own client.js module is mounted, so this
// is guaranteed to exist by the time a page calls it.
window.showNavContextMenu = showNavContextMenu;

// Auto-opens the category containing `activeId`, but only the first time a
// given page becomes active -- not on every re-render. Without that guard,
// clicking a category's header to collapse it while viewing one of its
// pages would immediately get overridden right back open on the next
// render (any drag-and-drop, or even just re-rendering after the click
// itself), since it'd still "contain the active page" -- this is what made
// collapsing not seem to work at all.
let lastAutoOpenedFor = null;
function autoOpenCategoryFor(activeId) {
  if (activeId === lastAutoOpenedFor) return;
  lastAutoOpenedFor = activeId;
  const owner = tree.find((n) => n.type === 'category' && n.children.some((c) => c.id === activeId));
  if (owner && !expandedCategories.has(owner.id)) {
    expandedCategories.add(owner.id);
    saveExpanded();
  }
}

// A tabbed page's own current tabs ({id,label}[]), keyed by that page's
// id -- a tab is really just another registered page folded INTO a tabbed
// page with no sidebar entry of its own (see tab-page-client.js), so this
// is the only way a sidebar search could ever find one by name. Loaded
// once at startup (loadTabbedPageTabs(), called from init()), not
// re-fetched per keystroke -- tabs change rarely, and only ever through an
// admin action elsewhere, same "loaded once, not re-checked live"
// tradeoff as e.g. canShowReadmeCache above.
let tabbedPageTabsById = new Map();
async function loadTabbedPageTabs() {
  const tabbedPages = registeredPages.filter((p) => p.tabbed);
  const results = await Promise.all(
    tabbedPages.map(async (p) => {
      try {
        const res = await nativeFetch(`/api/${p.id}/tabs`);
        const data = await res.json();
        return [p.id, Array.isArray(data.tabs) ? data.tabs : []];
      } catch {
        return [p.id, []]; // best-effort -- this page's own tabs just won't be searchable this load
      }
    })
  );
  tabbedPageTabsById = new Map(results);
}

// Text a search match is judged against -- the page's own label, plus (for
// a tabbed page) every one of its current tabs' labels too, so searching
// e.g. "accrued time" finds Time Reporting even though that's a tab
// inside it, not a sidebar entry of its own. Never the "(hidden)" badge or
// any icon markup that happens to share the <a>.
function navItemSearchText(li) {
  const label = li.querySelector('.nav-link-label');
  const own = (label ? label.textContent : li.textContent).toLowerCase();
  const tabs = tabbedPageTabsById.get(li.dataset.pageId);
  if (!tabs || tabs.length === 0) return own;
  return `${own} ${tabs.map((t) => t.label.toLowerCase()).join(' ')}`;
}

// Re-applied after every renderNav() (nothing to undo first -- that always
// just rebuilt navList from scratch) AND directly from the search box's own
// input handler (no re-render needed there -- show/hide is enough, and
// skipping the rebuild keeps typing cheap and leaves drag state alone).
// Matches wherever a page appears -- its real category, Rotate, Favourites
// -- since all three share the same .nav-item/.nav-category markup.
function applyNavSearchFilter() {
  const q = navSearchQuery.trim().toLowerCase();
  navList.querySelectorAll('.nav-item').forEach((li) => {
    li.hidden = !!q && !navItemSearchText(li).includes(q);
  });
  navList.querySelectorAll('.nav-category').forEach((li) => {
    if (!q) {
      li.hidden = false;
      return;
    }
    const hasMatch = [...li.querySelectorAll('.nav-item')].some((item) => !item.hidden);
    li.hidden = !hasMatch;
    if (!hasMatch) return;
    // Force this category open while a search is narrowing it down, without
    // touching expandedCategories/localStorage -- renderNav() re-derives the
    // real expanded/collapsed look from scratch next time it runs (e.g. once
    // the search box empties again), so there's nothing to restore here.
    const childList = li.querySelector(':scope > .nav-category-children');
    if (childList) childList.hidden = false;
    const toggle = li.querySelector(':scope > .nav-category-header .nav-category-toggle');
    if (toggle) toggle.textContent = '▾';
  });
}

// Hover preview of what's INSIDE a category (its pages) or a tabbed page
// (its tabs) -- by request. One shared floating element + delegated
// listener pair on navList itself (wired once below, not per-render --
// navList's own identity survives renderNav()'s innerHTML rebuilds, same
// reasoning the search box above gets away with not re-rendering on every
// keystroke), same show-after-a-short-delay/hide-after-a-short-delay shape
// rollout-tracker-client.js's own showCellTooltip() already uses elsewhere
// on this dashboard for a different per-cell tooltip.
let navTooltipEl = null;
function ensureNavTooltipEl() {
  if (navTooltipEl) return navTooltipEl;
  navTooltipEl = document.createElement('div');
  navTooltipEl.className = 'nav-hover-tooltip';
  navTooltipEl.hidden = true;
  document.body.appendChild(navTooltipEl);
  // Hovering the tooltip itself (e.g. to read a long list) counts as still
  // hovering the thing that opened it -- without this, moving the cursor
  // off the nav item and onto the tooltip's own box would immediately
  // start the hide timer.
  navTooltipEl.addEventListener('mouseover', cancelHideNavTooltip);
  navTooltipEl.addEventListener('mouseout', scheduleHideNavTooltip);
  return navTooltipEl;
}
let navTooltipShowTimer = null;
let navTooltipHideTimer = null;
function cancelShowNavTooltip() {
  clearTimeout(navTooltipShowTimer);
}
function cancelHideNavTooltip() {
  clearTimeout(navTooltipHideTimer);
}
function scheduleHideNavTooltip() {
  cancelHideNavTooltip();
  navTooltipHideTimer = setTimeout(() => {
    ensureNavTooltipEl().hidden = true;
  }, 300);
}
// Reads labels straight off the already-rendered DOM rather than the tree/
// tabbedPageTabsById-only data -- for a category this automatically
// matches exactly what THIS viewer can see (hidden-for-them pages already
// stripped before render, see renderNav()'s own comment), and keeps
// working even while a category is visually collapsed (childList.hidden
// only ever toggles display, the children are still real DOM nodes to
// read from). Returns null (show nothing) for a plain, non-tabbed page, or
// a category with nothing in it.
function navTooltipItemsFor(target) {
  const categoryHeader = target.closest('.nav-category-header');
  if (categoryHeader) {
    const childList = categoryHeader.closest('.nav-category')?.querySelector(':scope > .nav-category-children');
    const labels = childList ? [...childList.querySelectorAll('.nav-link-label')].map((el) => el.textContent) : [];
    return labels.length ? labels : null;
  }
  const navItem = target.closest('.nav-item');
  const tabs = navItem ? tabbedPageTabsById.get(navItem.dataset.pageId) : null;
  return tabs && tabs.length ? tabs.map((t) => t.label) : null;
}
// 500ms, not rollout-tracker's own 150ms -- by request: that short a delay
// still popped up on every nav item the cursor merely passed over on its
// way elsewhere. This is deliberately a real "did you pause here" hover-
// intent delay, not just a flicker guard.
const NAV_TOOLTIP_SHOW_DELAY_MS = 500;
function scheduleShowNavTooltip(target, pageX, pageY) {
  cancelShowNavTooltip();
  navTooltipShowTimer = setTimeout(() => {
    const items = navTooltipItemsFor(target);
    if (!items) return;
    const el = ensureNavTooltipEl();
    el.innerHTML = `<ul>${items.map((label) => `<li>${escapeHtml(label)}</li>`).join('')}</ul>`;
    el.style.left = `${pageX + 12}px`;
    el.style.top = `${pageY + 12}px`;
    el.hidden = false;
  }, NAV_TOOLTIP_SHOW_DELAY_MS);
}
navList.addEventListener('mouseover', (e) => {
  const target = e.target.closest('.nav-category-header, .nav-item');
  if (!target) return;
  cancelHideNavTooltip();
  scheduleShowNavTooltip(target, e.pageX, e.pageY);
});
navList.addEventListener('mouseout', (e) => {
  const target = e.target.closest('.nav-category-header, .nav-item');
  if (!target) return;
  cancelShowNavTooltip();
  scheduleHideNavTooltip();
});

function renderNav(activeId) {
  autoOpenCategoryFor(activeId);
  navList.innerHTML = '';
  // Every admin-only rendering/interaction decision below goes through
  // this one computed flag, not the raw `editable` -- see isAdminView()'s
  // own comment. While previewing as a user, the tree itself is also
  // stripped of hidden nodes first (stripHiddenForPreview), so what's
  // rendered is a true match for what a non-admin's own browser would
  // receive from the server, not just an admin tree with the affordances
  // switched off.
  const admin = isAdminView();
  const renderTree = admin ? tree : stripHiddenForPreview(tree);
  // "My Favourites" is inserted just before the real "daily-dashboards"
  // category node, by request -- computed once up front so the forEach
  // below can splice it in at the right spot the moment it reaches that
  // node, rather than rendering the whole tree first and trying to insert
  // after the fact. Falls back to appending it after the loop (still
  // somewhere, not silently dropped) on the unlikely chance that category
  // id isn't present in this tree at all.
  const favoritesEl = renderFavoritesCategory(activeId, admin);
  let favoritesInserted = !favoritesEl;
  renderTree.forEach((node, index) => {
    if (favoritesEl && !favoritesInserted && node.id === 'daily-dashboards') {
      navList.appendChild(favoritesEl);
      favoritesInserted = true;
    }
    if (node.type === 'category') {
      // A category with zero children isn't necessarily really empty -- it
      // can be a category whose every page is restrictedTo someone else
      // (see server.js's pageVisibleTo/reconcileTree above), in which case
      // showing an empty header would out its existence to a viewer who
      // isn't supposed to know it's there at all. Admin view is the one
      // exception -- the whole point there is to drag a page INTO an
      // otherwise-empty category, so keep it visible while editing.
      if (node.children.length === 0 && !admin) return;
      navList.appendChild(renderCategory(node, { kind: 'root', index }, activeId, admin));
    } else {
      navList.appendChild(renderPageItem(node, { kind: 'root', index }, activeId, admin));
    }
  });
  if (favoritesEl && !favoritesInserted) navList.appendChild(favoritesEl);
  // Rotate last, by request (originally rendered first) -- see
  // renderRotateCategory()'s own comment for why this is a dedicated
  // function rather than a branch inside renderCategory() above. Personal
  // (per-browser localStorage), so this renders identically here
  // regardless of `admin`/preview-as-user -- there's nothing about it the
  // real nav-layout.json tree or its own admin gating has any say over.
  const rotateEl = renderRotateCategory(activeId, admin);
  if (rotateEl) navList.appendChild(rotateEl);
  // Only meaningful as a drop target -- no point rendering it when nothing
  // on the page can be dragged.
  if (admin) navList.appendChild(renderRootDropZone());
  applyNavSearchFilter();
}

function renderPageItem(node, loc, activeId, admin) {
  const page = pagesById.get(node.id);
  // Rotate entries never participate in the admin's own shared-tree
  // drag-to-reorder (dragSrc/moveTo below have no idea what a 'rotate'
  // location even means -- listForLocation() only handles 'root'/
  // 'category') or the admin-only Hide/Rename context-menu actions further
  // down (both act on the REAL tree node; a Rotate entry is either that
  // same node, borrowed for display only, or a bare fallback -- see
  // findTreeNodeForPage() -- never something safe to hide/rename through).
  const isRotateLoc = loc.kind === 'rotate';
  // Same reasoning as isRotateLoc above, for Favourites entries -- see
  // renderFavoritesCategory()'s own comment.
  const isFavoriteLoc = loc.kind === 'favorite';
  // node.label, when present, is an admin-set rename override (see
  // renamePage() above) -- takes precedence over the page's own default
  // package.json label. Shared (rides along in the same tree everyone's
  // own GET /api/nav-layout returns), not a per-viewer thing.
  const displayLabel = node.label || page.label;
  const li = document.createElement('li');
  // Read back by applyNavSearchFilter() (see renderNav()) to look up this
  // page's own tabs, if it's a tabbed page -- a plain data attribute
  // rather than re-deriving the id from the <a href="#...">, since every
  // location this item can render in (root, inside a category, Rotate,
  // Favourites) already builds one of these for every page.
  li.dataset.pageId = node.id;
  li.className =
    'nav-item' +
    // Rotate/Favourites entries get the same nested/indented look as a real
    // category's own children -- they're rendered inside their own
    // <ul class="nav-category-children"> too (see renderRotateCategory()/
    // renderFavoritesCategory()).
    (loc.kind === 'category' || isRotateLoc || isFavoriteLoc ? ' nav-item--nested' : '') +
    (admin ? '' : ' nav-item--readonly') +
    // node.hidden only ever appears in an admin's own tree -- see
    // server.js's stripHidden(), which removes it before a non-admin's
    // browser ever receives it. A Rotate entry can only ever carry this
    // when it's the admin's OWN rotate list AND the underlying page is
    // currently hidden from everyone else -- accurate to show (it really
    // is hidden from the shared sidebar), and impossible for a non-admin
    // to have added in the first place, since they can never see/right-click
    // a hidden page to begin with.
    (node.hidden ? ' nav-item--hidden' : '');

  const a = document.createElement('a');
  a.href = `#${page.id}`;
  // A real <a href> is natively draggable by default in every browser
  // (that's what lets you drag a link to a new tab/the bookmarks bar).
  // Left alone, the browser can pick THIS element as the actual drag
  // source (it's the closest draggable ancestor-or-self to the
  // pointer-down target) instead of the parent <li> below -- meaning the
  // <li>'s own custom dragstart/dataTransfer payload never fires, and
  // what actually drags is the browser's own native link data (a URL/
  // plain text) instead, which no custom drop target (e.g. Ticket Info's
  // own tab bar) recognises. Prime suspect for "drag starts but nothing
  // will accept the drop" -- not independently confirmed against a live
  // browser (no browser access from here), but a real, well-documented
  // gotcha of nesting a draggable ancestor around a naturally-draggable
  // child. Explicitly turned off either way, since a plain nav link never
  // had any legitimate reason to keep its own native drag behaviour.
  a.draggable = false;
  // page.external (from that page's own package.json dashboardPage.external,
  // see registry.js) marks a page that's just a direct embed of an outside
  // site -- Automation Forms, Rewst Form Test, and anything published via
  // External Page Builder, by request. A small "opens an external site"
  // icon (Material "open_in_new" glyph, fill="currentColor" so it follows
  // the link's own colour/theme rather than a fixed one) after the label,
  // not before -- reads as "this page -> external" left-to-right. Wrapped
  // together with the label in one white-space:nowrap span (.nav-link-label,
  // see styles.css) -- without it, a plain adjacent inline SVG is a real
  // line-break opportunity in its own right, so a label right at the
  // sidebar's width limit could wrap with the icon left stranded alone on
  // its own line, by request that it never do that. The "(hidden)" badge
  // (admin-only, see above) sits OUTSIDE that nowrap span, as its own
  // separate sibling -- it's not part of the "never split from the icon"
  // constraint that span exists for.
  // A tabbed page gets a leading marker sized/spaced the same as a
  // category header's own toggle (.nav-tabbed-icon mirrors
  // .nav-category-toggle's own width/margin -- see styles.css), so its
  // label lines up with the category headings it sits next to instead of
  // starting flush left like a plain page link. A small square, not the
  // same triangle a category uses (▸/▾) -- by request, kept visually
  // distinct from that toggle since this one isn't expand/collapse-able,
  // it's a static marker. Empty span, not a "▪"/"■" character -- a
  // Unicode square glyph's own font metrics (left bearing, baseline)
  // don't reliably match the triangle glyph's, which is exactly what threw
  // the two out of alignment; the actual square is drawn in CSS instead
  // (.nav-tabbed-icon::before) so its size/position is pinned exactly,
  // not left to the font.
  a.innerHTML =
    (page.tabbed ? '<span class="nav-tabbed-icon"></span>' : '') +
    `<span class="nav-link-label">${escapeHtml(displayLabel)}${page.external ? EXTERNAL_PAGE_ICON_SVG : ''}</span>` +
    (node.hidden ? '<span class="nav-hidden-badge">(hidden)</span>' : '');
  // page.tabbed (dashboardPage.tabbed, see registry.js/tab-page-client.js)
  // marks a tabbed-layout page (Ticket Info, and anything built the same
  // way since) -- coloured blue/bold in the sidebar, by request, same
  // treatment for every tabbed page rather than one hardcoded href
  // selector per page.
  a.className = 'nav-link' + (page.id === activeId ? ' active' : '') + (page.tabbed ? ' nav-link--tabbed' : '');
  // Auto-minimize the sidebar on click, by request -- unless pinned open.
  // A plain click listener alongside the href navigation itself (not
  // something in loadPage()/hashchange), so this only fires for an actual
  // nav-item click -- not the initial page load, browser back/forward, or
  // any other programmatic hash change elsewhere on this dashboard.
  a.addEventListener('click', () => {
    if (!isSidebarPinned()) setSidebarCollapsed(true);
  });
  li.appendChild(a);

  // Draggable for EVERYONE now, not just the nav admin -- by request,
  // dragging a sidebar page out to drop it as a tab on a tabbed page (e.g.
  // Ticket Info) is a per-browser personal action anyone can do, unlike
  // actually REORDERING the shared sidebar itself, which stays admin-only
  // below (dragSrc, the thing that makes a sidebar-internal drop actually
  // move something, is still only ever set in admin view).
  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    // Read via the browser's own native drag-and-drop data channel by any
    // drop target a currently-mounted PAGE sets up for itself (e.g.
    // ticket-info-tabs/client.js's own tab bar) -- this works across
    // module boundaries with zero direct JS coupling between app.js and
    // whatever page happens to be mounted; the MIME-ish string itself is
    // just a convention shared by both sides (see that file's own
    // matching comment).
    e.dataTransfer.setData('application/x-dashboard-page-id', node.id);
    // 'copyMove', not a single fixed effect -- this one drag can end up
    // used for either purpose depending on where it's dropped (a sidebar
    // slot -> reorder, handled as 'move' below; a tabbed page's own drop
    // zone, e.g. Ticket Info -> add a tab, handled as 'copy' there), and
    // the source has no way to know which in advance. A drop target
    // requesting an effect NOT included in effectAllowed is silently
    // rejected by the browser itself (shown as the "not allowed" cursor)
    // regardless of that target's own preventDefault() -- confirmed the
    // hard way: 'move'-only here (this used to be admin-only 'move' vs.
    // everyone-else 'copy') was exactly why Ticket Info's own 'copy'
    // drop zone could never accept a drag from an admin's own account.
    e.dataTransfer.effectAllowed = 'copyMove';
    li.classList.add('dragging');
    // Never set from a Rotate or Favourites entry -- loc is {kind:'rotate'|
    // 'favorite', index} there, which moveTo()/listForLocation() below have
    // no notion of at all (only 'root'/'category'); setting it anyway
    // would crash the NEXT successful sidebar-internal drop, wherever that
    // lands, not this one.
    if (admin && !isRotateLoc && !isFavoriteLoc) dragSrc = loc;
  });
  li.addEventListener('dragend', () => li.classList.remove('dragging'));

  if (admin && !isRotateLoc && !isFavoriteLoc) {
    li.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      li.classList.add('drag-over');
    });
    li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      li.classList.remove('drag-over');
      if (!dragSrc) return;
      moveTo(loc);
      renderNav(activeId);
    });
  }

  // Right-click menu -- ALWAYS wired (not just admin), by request: any
  // signed-in user can right-click any page anywhere in the sidebar to add
  // it to their own Rotate shortcuts or Favourites, and remove it the same
  // way from inside either one. Hide/Rename stay admin-only AND excluded
  // for a Rotate/Favourites entry (isRotateLoc/isFavoriteLoc) -- see this
  // function's own comment on those flags -- so the menu differs by
  // context: admin sees Hide (+Rename for a tabbed page) here at the
  // page's real location, everyone sees Add/Remove Rotate and Add/Remove
  // Favourites everywhere, and a Rotate/Favourites entry itself only ever
  // offers its own Remove.
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const actions = [];
    if (admin && !isRotateLoc && !isFavoriteLoc) {
      actions.push({ label: node.hidden ? 'Unhide' : 'Hide', onClick: () => toggleHidden(node) });
      // Rename/Delete are offered only for a tabbed page (page.tabbed) --
      // by request, neither was asked for on any other kind of page, so
      // this stays scoped rather than generalised to every page. Delete
      // itself is always OFFERED here; whether it's actually ALLOWED
      // (only once every tab is gone) is enforced server-side at click
      // time, not pre-checked just to decide whether to show the menu
      // item -- see deletePage()/tab-page-server.js's own DELETE route.
      if (page.tabbed) {
        actions.push({ label: 'Rename', onClick: () => renamePage(node, page) });
        actions.push({ label: 'Delete', onClick: () => deletePage(node, page) });
      }
    }
    if (isRotateLoc) {
      // Set Rotation Time only makes sense from inside Rotate itself --
      // it's meaningless at the page's real (non-Rotate) location, by
      // request ("right click on the menu item [inside Rotate] to set a
      // changed time different for each page").
      actions.push({ label: 'Set Rotation Time', onClick: () => setRotateTime(node.id) });
      actions.push({ label: 'Remove from Rotate', onClick: () => toggleRotate(node.id) });
    } else if (isFavoriteLoc) {
      actions.push({ label: 'Remove from Favourites', onClick: () => toggleFavorite(node.id) });
    } else {
      // The SAME toggle either way -- whether right-clicked at the page's
      // real location or (in principle) from inside Rotate/Favourites
      // itself, the label just reflects whichever state is currently true.
      const inRotate = rotateIds.has(node.id);
      actions.push({ label: inRotate ? 'Remove from Rotate' : 'Add to Rotate', onClick: () => toggleRotate(node.id) });
      const inFavorites = favoritePageIds.includes(node.id);
      actions.push({ label: inFavorites ? 'Remove from Favourites' : 'Add to Favourites', onClick: () => toggleFavorite(node.id) });
    }
    showNavContextMenu(e.clientX, e.clientY, actions);
  });

  return li;
}

function renderCategory(node, loc, activeId, admin) {
  const li = document.createElement('li');
  li.className = 'nav-category';

  // Draggable as a whole unit -- by request ("drag on the Menu Category
  // should drag the category and all of its content"). Categories only
  // ever live at root (nav-layout.json never nests one inside another --
  // see loc's own comment up top), so `loc` here is always
  // {kind:'root', index}, same shape a root PAGE's own dragSrc already
  // uses. moveTo()/removeAt()/insertAt() are generic over node TYPE --
  // they just splice whatever object sits at that location, so moving a
  // category this way already carries its own node.children array along
  // for free; nothing extra needed for "and all of its content" beyond
  // making the category a drag source at all.
  //
  // The childList.contains(e.target) guard below is load-bearing, not
  // decorative -- a real bug confirmed live (reported as "categories and
  // pages vanishing when I move things"): the browser picking the nested
  // CHILD <li> as the native drag SOURCE (correct, closest-draggable-
  // wins) does NOT stop that child's own dragstart EVENT from then
  // bubbling up through this category's own <li>, which also has a
  // dragstart listener. Without this guard, dragging a page that lives
  // INSIDE a category fired the page's own (correct) handler first, then
  // this one second, silently OVERWRITING dragSrc to point at the whole
  // category instead of the page just dragged. FIRST attempt at this
  // guard checked `e.target !== li` instead -- wrong, and a worse bug:
  // e.target for a drag that starts on THIS category's own header is the
  // header <div> (or a span inside it), never the bare <li> itself, so
  // that version rejected EVERY category drag, not just bubbled ones
  // (confirmed live: "No Menu Categories can be moved"). childList is
  // declared further below but already captured by closure by the time
  // this ever actually fires (a later user interaction, long after this
  // whole function has returned and childList is fully assigned) --
  // checking "did this event originate from within MY OWN children
  // list" is the one distinction that actually matters, not element
  // identity against `li` itself.
  if (admin) {
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      if (childList.contains(e.target)) return;
      e.dataTransfer.effectAllowed = 'move'; // 'move' only -- a category is never draggable INTO a tabbed page's own tab strip, unlike a page
      li.classList.add('dragging');
      dragSrc = loc;
    });
    li.addEventListener('dragend', (e) => {
      if (childList.contains(e.target)) return;
      li.classList.remove('dragging');
    });
  }

  // Auto-opening for the active page is handled once, on navigation, by
  // autoOpenCategoryFor() (called from renderNav()) -- expandedCategories is
  // the sole source of truth here, so an explicit collapse click sticks even
  // while still viewing a page inside this category.
  const isExpanded = expandedCategories.has(node.id);

  const header = document.createElement('div');
  // node.hidden reaching a non-admin's own tree at all is normally
  // impossible -- server.js's stripHiddenForUser() removes it before
  // their browser ever receives it. The one exception: a category with
  // its own MENUCATEGORY_ access rule (registry.js's categoryAccessFor)
  // strips the flag off THAT category specifically once it's decided the
  // current viewer is allowed in, so this dimmed/"(hidden)" styling never
  // shows for someone who was actually just granted access to it.
  header.className = 'nav-category-header' + (node.hidden ? ' nav-category-header--hidden' : '');
  header.innerHTML =
    `<span class="nav-category-toggle">${isExpanded ? '▾' : '▸'}</span>${escapeHtml(node.label)}` +
    (node.hidden ? '<span class="nav-hidden-badge">(hidden)</span>' : '');
  header.addEventListener('click', () => {
    if (expandedCategories.has(node.id)) expandedCategories.delete(node.id);
    else expandedCategories.add(node.id);
    saveExpanded();
    renderNav(activeId);
  });

  if (admin) {
    // The header itself is the "drop into this category" target -- lands
    // the page at the end of this category's children, regardless of where
    // in the header you drop (there's no per-position meaning for a header drop).
    header.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      header.classList.add('drag-over');
    });
    header.addEventListener('dragleave', () => header.classList.remove('drag-over'));
    header.addEventListener('drop', (e) => {
      e.preventDefault();
      header.classList.remove('drag-over');
      if (!dragSrc) return;
      // Always asks for "insert into my children" -- moveTo() itself now
      // redirects this to a plain root-level reorder (landing right at
      // THIS category's own position, same categoryId) when the thing
      // being dragged is itself a category, so categories never actually
      // nest regardless of what's dropped here. See moveTo()'s own
      // comment for why that check lives there instead of here.
      moveTo({ kind: 'category', categoryId: node.id, index: node.children.length });
      // Open it afterward -- otherwise a page just dropped into a collapsed
      // category would silently disappear from view. Harmless no-op when
      // the drop above actually redirected to a root reorder instead.
      expandedCategories.add(node.id);
      saveExpanded();
      renderNav(activeId);
    });
    header.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const actions = [{ label: node.hidden ? 'Unhide' : 'Hide', onClick: () => toggleHidden(node) }];
      // Delete only offered for a genuinely EMPTY category, by request
      // ("remove an EMPTY menu category") -- checked fresh right here
      // (not cached from whenever the menu was last rendered), so a
      // category that picked up a child in between still correctly
      // doesn't offer this.
      if (node.children.length === 0) actions.push({ label: 'Delete', onClick: () => deleteCategory(node) });
      showNavContextMenu(e.clientX, e.clientY, actions);
    });
  }
  li.appendChild(header);

  const childList = document.createElement('ul');
  childList.className = 'nav-category-children';
  childList.hidden = !isExpanded;
  node.children.forEach((child, childIndex) => {
    childList.appendChild(renderPageItem(child, { kind: 'category', categoryId: node.id, index: childIndex }, activeId, admin));
  });
  li.appendChild(childList);

  return li;
}

// A thin strip below everything -- lets a page be dragged back out to the
// top level (out of any category) or moved to the very end of the root
// list, which no single top-level item's dragover target covers. Only
// rendered at all when editable (see renderNav()).
function renderRootDropZone() {
  const li = document.createElement('li');
  li.className = 'nav-root-dropzone';
  li.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    li.classList.add('drag-over');
  });
  li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    li.classList.remove('drag-over');
    if (!dragSrc) return;
    moveTo({ kind: 'root', index: tree.length });
    renderNav(currentPageId());
  });
  return li;
}

// A page's own URL directives (e.g. "?fullscreen") can ride along AFTER
// the hash ("#report?fullscreen"), not just before it the way ?rotate=on
// already does (that one reads window.location.search, which only ever
// covers the part BEFORE the hash) -- by request ("/#report?fullscreen").
// Splits "<pageId>?<query>" on the first "?"; a hash with no "?" at all
// (the normal case) just gets an empty query back.
function parseHashRoute() {
  const raw = window.location.hash.replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  if (qIndex === -1) return { pageId: raw, query: new URLSearchParams() };
  return { pageId: raw.slice(0, qIndex), query: new URLSearchParams(raw.slice(qIndex + 1)) };
}

function currentPageId() {
  const { pageId } = parseHashRoute();
  // Checked against EVERY real page this viewer can see (pagesById --
  // server-filtered already, see pages-registry.js), not just
  // flattenPageIds()'s narrower "placed somewhere in the shared sidebar
  // tree" list -- a page can be real and favouritable (any id
  // pagesById.has()) without being placed in the tree at all, e.g.
  // check-client and every other page bundled inside Client Info's own
  // tab strip. Real bug, confirmed live: favouriting one of those and
  // clicking it in the sidebar's own Favourites category correctly set
  // #check-client in the address bar (renderPageItem()'s plain <a
  // href="#...">, shared by every nav item including Favourites), but
  // this function couldn't find it in flattenPageIds() and silently fell
  // back to the first TREE page (What's On) -- which is also what ended
  // up loaded and highlighted, since both loadPage() and renderNav() are
  // driven entirely by this function's return value.
  if (pagesById.has(pageId)) return pageId;
  const ids = flattenPageIds();
  return ids[0];
}

// Auto-enters Full Screen (Focus Mode -- hides the sidebar, same as the
// button) on load, dashboard-wide (any page, same "not page-specific"
// scope ?rotate=on already has), by request. Bare presence is enough
// ("?fullscreen", no "=value" needed, matching the exact form asked for)
// -- checked in BOTH the query-before-hash form (?fullscreen#report,
// window.location.search, same convention ?rotate=on uses) and the
// query-after-hash form (#report?fullscreen, parseHashRoute()'s own
// query above) since either is a reasonable way to write this and
// there's no reason to force just one. Real browser Fullscreen (the
// F11-equivalent) has the exact same "can't be triggered without a user
// gesture" limitation maybeAutoStartRotation() already documents -- this
// only ever gets the sidebar-hidden half, same as that one does.
function maybeAutoEnterFullScreen() {
  const { query: hashQuery } = parseHashRoute();
  const searchQuery = new URLSearchParams(window.location.search);
  if (hashQuery.has('fullscreen') || searchQuery.has('fullscreen')) setFocusMode(true);
}

// Auto-enters Mobile View + Full Screen whenever a page that HAS a Mobile
// View checkbox is opened on a narrow screen, by request. Viewport width
// (not user-agent sniffing) -- reacts to actual available space, same
// breakpoint Workshop Board's own .wsp-bottom-panels responsive stacking
// already uses, rather than trying to label specific devices as "mobile"
// or not.
//
// Fully generic, not Workshop-specific: ANY page can opt in just by
// giving its own mobile-view checkbox a `data-auto-mobile-view` attribute
// -- no shell code changes needed per page. Workshop Board is the only
// page with one today (`#mobile-view-toggle` in its own client.js).
// Dispatches a real `change` event (not just flipping `.checked`) so the
// page's own existing change handler does the actual work exactly as if
// the checkbox had been clicked -- this function only decides WHEN to
// trigger it, never re-implements what checking it does.
//
// Runs on every navigation TO such a page while the viewport is narrow
// (not just once per session) -- simplest behavior matching "opening the
// page on a mobile phone", though that does mean it re-applies even after
// manually turning Mobile View or Full Screen back off and navigating
// away and back. Worth revisiting if that turns out to be annoying in
// practice.
const MOBILE_VIEWPORT_QUERY = '(max-width: 720px)';
function applyAutoMobileView() {
  const checkbox = content.querySelector('[data-auto-mobile-view]');
  if (!checkbox || !window.matchMedia(MOBILE_VIEWPORT_QUERY).matches) return;
  if (!checkbox.checked) {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  }
  setFocusMode(true);
}

// Also re-applies when the viewport BECOMES narrow without a fresh page
// navigation -- e.g. the page was already open on a desktop-width window
// (or a phone in landscape) and the window gets resized/rotated narrow
// afterward. loadPage() below only ever calls applyAutoMobileView() once,
// right after mounting a page -- confirmed the hard way (a real user
// report: "works if I click Mobile View" but not automatically) that this
// left a real gap, not just a theoretical one -- a MediaQueryList's own
// `change` event is the correct primitive for this (fires only when the
// query's boolean result actually flips, unlike a raw `resize` listener,
// which would fire on every pixel of drag). Deliberately does NOT undo
// anything when the query stops matching (narrow -> wide again) -- by the
// same "runs on every navigation, doesn't fight a manual toggle-back-off"
// reasoning applyAutoMobileView()'s own comment above already documents,
// this is additive only, same direction that comment already commits to.
window.matchMedia(MOBILE_VIEWPORT_QUERY).addEventListener('change', (e) => {
  if (e.matches) applyAutoMobileView();
});

async function loadPage(id) {
  const page = pagesById.get(id) || pagesById.get(flattenPageIds()[0]);
  if (!page) {
    content.innerHTML = '<p class="status">No dashboard pages configured.</p>';
    return;
  }
  // Captured BEFORE the rotation-bookkeeping block below consumes/resets
  // rotationNavInProgress -- staff activity tracking (by request, Nov
  // 2026) only logs a page view for a navigation a person actually drove
  // (a sidebar click, browser back/forward, a typed/followed hash), never
  // one the Rotate engine advanced to on its own -- an auto-rotating
  // kiosk/wall display isn't a staff member using that page, and counting
  // it as if it were would misrepresent real engagement.
  const isAutomatedRotationNav = rotationActive && rotationNavInProgress;
  // Rotation engine bookkeeping -- this is the ONE place every navigation
  // (a sidebar click, browser back/forward, a hashchange fired from
  // anywhere, and the engine's own advanceRotation()/startRotation())
  // eventually passes through, so it's the right spot to decide whether a
  // still-running rotation continues or gets cancelled. rotationNavInProgress
  // is only ever true when THIS navigation is the engine's own -- anything
  // else while rotating means the user (or something else) took over, so
  // stop rather than silently hijacking wherever they just went.
  if (rotationActive) {
    if (rotationNavInProgress) {
      rotationNavInProgress = false;
    } else {
      stopRotation();
    }
  }
  renderNav(page.id);
  // Close out whatever visit was open -- regardless of how THIS new
  // navigation arrived, a previous visit only exists here if its own
  // page_view was real (never set for an automated rotation arrival
  // below), so leaving it is real information either way.
  if (currentVisitId) trackActivity('page_leave', activeVisitPageId, currentVisitId);
  activeVisitPageId = page.id;
  currentVisitDataLoaded = false;
  // Never opens a new visit for an automated rotation arrival -- see
  // isAutomatedRotationNav's own comment above.
  currentVisitId = isAutomatedRotationNav ? null : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (currentVisitId) trackActivity('page_view', activeVisitPageId, currentVisitId);
  // Re-armed for THIS page's own duration, not the one just left -- always
  // after the rotationActive check/renderNav above, never before, so a
  // stopRotation() call just above (the "hijacked" branch) is correctly
  // reflected here rather than arming a timer for a rotation that no
  // longer exists.
  if (rotationActive) scheduleNextRotation();

  // Rotation's own pre-warmed container -- already mounted (and given its
  // buffer to fetch/render) off-screen by preloadAndAdvance() above, so
  // this navigation moves its already-rendered content straight into view
  // instead of mounting the SAME page again from scratch, which would
  // both waste that head start and show a blank flash while it
  // re-fetches. The actual child NODES are moved (not innerHTML copied
  // across, and not `content` itself replaced -- it's a `const` besides),
  // so whatever event listeners that mount() call already wired up stay
  // bound.
  if (pendingPrewarmedPage && pendingPrewarmedPage.id === page.id) {
    const prewarmed = pendingPrewarmedPage;
    pendingPrewarmedPage = null;
    content.innerHTML = '';
    while (prewarmed.container.firstChild) {
      content.appendChild(prewarmed.container.firstChild);
    }
    prewarmed.container.remove();
    // Moving child NODES (above) doesn't carry `content`'s own dataset
    // forward from the off-screen prewarmed container -- set explicitly
    // here too, same as the normal mount path below (see
    // openHelpModal()'s comment in this file for why this exists). Known
    // limitation: if this prewarmed page is itself a "-tabs" page, this
    // resolves to the WRAPPER's own id rather than its active tab's id,
    // since mount()/selectTab() aren't re-run at swap time -- narrow
    // enough (Rotate + tabbed page + clicking Help specifically) not to
    // be worth extra plumbing right now.
    content.dataset.helpPageId = page.id;
    applyAutoMobileView();
    return;
  }
  // Any OTHER stale pre-warmed container (e.g. rotation was stopped and
  // restarted, or the list changed, before this one's buffer finished)
  // never gets used for this navigation -- clean it up rather than
  // leaking it in the DOM.
  if (pendingPrewarmedPage) {
    pendingPrewarmedPage.container.remove();
    pendingPrewarmedPage = null;
  }

  content.innerHTML = '';
  // Default for the dashboard-wide Help button (openHelpModal() above) --
  // this plain page's own id. A tabbed page's own mount() immediately
  // overrides this with its active tab's real id (tab-page-client.js's
  // selectTab()), since that's the README that actually matters there,
  // not this wrapper page's own.
  content.dataset.helpPageId = page.id;
  try {
    const mod = await page.module();
    mod.mount(content);
    applyAutoMobileView();
  } catch (err) {
    content.innerHTML = `<p class="status error">${escapeHtml(friendlyPageLoadError(err))}</p>`;
  }
}

// The browser's own generic dynamic-import failure text ("Failed to fetch
// dynamically imported module...", Chrome/Edge; "error loading dynamically
// imported module...", Firefox -- both always mention "dynamically
// imported module") covers at least two genuinely different causes that
// look identical from here: a real permission block (pageVisibleTo() false
// -- see registry.js's own categoryAccessFor comment, and the real
// incident this was built from: DNS Check working for the admin but not
// everyone else), OR a session lost to a server restart (express-session's
// default in-memory store, wiped on every restart -- requireAuth then
// redirects this non-/api/ route to /auth/login, which dynamic import()
// can't follow the way app.js's own patched window.fetch normally would,
// since import() bypasses that wrapper entirely). A second probe fetch
// to tell them apart isn't reliable either -- /auth/login immediately
// redirects on to Microsoft's own cross-origin login page, which a fetch()
// probe would likely just fail to reach at all (CORS). So rather than
// guess, this leads with the cheap fix (refresh -- fixes the restart
// case outright) and only mentions the admin as a fallback. Shared with
// tab-page-client.js's own analogous catch block (a copy, not an import --
// that module has no reference to this one, same per-module-independence
// convention this dashboard already follows elsewhere). Any OTHER error (a
// real bug inside mount() itself) still shows its own real message,
// unchanged.
function friendlyPageLoadError(err) {
  if (/dynamically imported module/i.test(err.message)) {
    return 'This may be due to a recent update -- try refreshing the page. If it keeps happening, there may be a permission issue -- contact the administrator.';
  }
  return `Failed to load page: ${err.message}`;
}

// Lets a browser's own startup/home page URL boot straight into a
// running Rotate cycle, by request -- e.g. a kiosk/wall-display browser
// whose home page is set to ".../?rotate=on" (add a page hash too, e.g.
// "?rotate=on#workshop", to also choose which page it opens on first --
// the query string and the hash-based page routing don't interfere with
// each other at all). Accepts a few spellings of "yes" so a slightly
// different URL someone types by hand still works. Only ever STARTS a
// cycle -- there's no "?rotate=off" companion, since a normal visit
// never has one already running to turn off. Silently does nothing if
// this browser/computer has no pages actually added to Rotate yet (see
// startRotation()'s own early return) -- there'd be nothing to rotate
// through.
//
// One real limitation, unavoidable: real browser Fullscreen (the
// F11-equivalent startRotation() also requests) can only be entered from
// a genuine user gesture (a click/keypress) -- browsers block it from
// ever firing on page load, even here. Rotation itself, and this app's
// own Focus Mode (hides the sidebar via CSS), both still start normally
// regardless. For a true no-address-bar kiosk display, launch the
// browser itself in kiosk mode (e.g. Chrome's own --kiosk flag) rather
// than relying on this alone to cover that part too.
function maybeAutoStartRotation() {
  const value = (new URLSearchParams(window.location.search).get('rotate') || '').toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(value)) startRotation();
}

// The other half of checkRotationWatchdog() above -- picks up the flag it
// set right before its own self-healing reload, and resumes rotation.
// Cleared immediately either way, so this only ever fires for the ONE
// reload the watchdog itself triggered, never for a normal manual refresh
// afterward.
function maybeResumeRotationAfterWatchdogReload() {
  let shouldResume = false;
  try {
    shouldResume = sessionStorage.getItem(ROTATE_RESUME_AFTER_RELOAD_KEY) === '1';
    sessionStorage.removeItem(ROTATE_RESUME_AFTER_RELOAD_KEY);
  } catch {
    // sessionStorage unavailable -- nothing to resume from either way.
  }
  if (shouldResume) startRotation();
}

// Announcements pop-up (packages/announcements/), by request -- shown on
// every dashboard open/refresh (init() runs once per full page load, which
// is exactly that), filtered server-side to whatever currently applies to
// this signed-in user (time window/team targeting/not-yet-acknowledged --
// see that package's own db.js). Best-effort: a failed fetch here must
// never break the rest of page load, same convention openHelpModal()'s own
// fetch already follows for the exact same reason.
//
// showAnnouncementsPopup(announcements) is the actual overlay-building
// logic, pulled out so it's reusable: maybeShowAnnouncements() calls it on
// every page load (unchanged behaviour), and window.openAnnouncementsPopup
// below is the on-demand entry point for another page's own client.js (by
// request -- a green "Announcements" button on What's On) to trigger the
// exact same shared pop-up/ack flow without duplicating its markup.
function showAnnouncementsPopup(announcements) {
  // One shared .history-modal-overlay/.history-modal-panel shell (same
  // convention openHelpModal()/every page's own confirm dialogs use) with
  // every applicable announcement stacked inside -- the array already
  // comes back most-severe-first from the server.
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel ann-popup-modal-panel">
      <div class="history-modal-panel-header">
        <span>Announcements</span>
        <button type="button" class="history-modal-close" aria-label="Close">✕</button>
      </div>
      <div class="history-modal-body" id="ann-popup-body"></div>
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

  const bodyEl = overlay.querySelector('#ann-popup-body');
  function renderItems() {
    if (announcements.length === 0) {
      close();
      return;
    }
    bodyEl.innerHTML = announcements
      .map(
        (a) => `
        <div class="ann-popup-item ann-severity-${a.severity}" data-ann-id="${a.id}">
          <p class="ann-popup-item-title">${escapeHtml(a.title)}</p>
          ${a.body ? `<p class="ann-popup-item-body">${escapeHtml(a.body)}</p>` : ''}
          ${a.imageDataUrl ? `<img src="${escapeHtml(a.imageDataUrl)}" class="ann-thumb ann-popup-thumb" alt="" />` : ''}
          ${a.ackRequired ? '<button type="button" class="button-link button-link--small ann-popup-ack-button">Acknowledge</button>' : ''}
          ${a.updatedByName ? `<p class="ann-popup-item-author">${escapeHtml(a.updatedByName)}</p>` : ''}
        </div>
      `
      )
      .join('');
    bodyEl.querySelectorAll('.ann-popup-ack-button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = btn.closest('[data-ann-id]');
        const annId = Number(item.dataset.annId);
        btn.disabled = true;
        try {
          await fetch(`/api/announcements/${annId}/acknowledge`, { method: 'POST' });
          announcements = announcements.filter((a) => a.id !== annId);
          renderItems();
        } catch {
          btn.disabled = false; // best-effort -- leave the item up, user can retry
        }
      });
    });
    bodyEl.querySelectorAll('.ann-popup-thumb').forEach((img) => {
      img.addEventListener('click', () => window.openImageLightbox(img.src));
    });
  }
  renderItems();
}

// A small screenshot (e.g. on an Announcement) renders inline at a capped
// thumbnail width via the .ann-thumb CSS class alone -- no JS needed for
// that part, since max-width only ever shrinks an image, never upscales
// one already smaller. This is just the "click to show full size" half,
// by request -- exposed on window (same convention openAnnouncementsPopup
// already uses) so any page's own client.js can reuse the one overlay
// implementation instead of building its own. Same shared
// .history-modal-overlay Escape/click-outside-to-close shape as every
// other popup on this dashboard, just holding a plain <img> instead of a
// modal panel.
window.openImageLightbox = function (src) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay ann-image-lightbox-overlay';
  overlay.innerHTML = `<img src="${src.replace(/"/g, '&quot;')}" alt="" />`;
  document.body.appendChild(overlay);
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
  };
  function onKeydown(e) {
    if (e.key === 'Escape') close();
  }
  document.addEventListener('keydown', onKeydown);
  overlay.addEventListener('click', close);
};

async function maybeShowAnnouncements() {
  let announcements = [];
  try {
    const res = await fetch('/api/announcements/active');
    const data = await res.json();
    announcements = data.announcements || [];
  } catch {
    return;
  }
  if (announcements.length === 0) return;
  showAnnouncementsPopup(announcements);
}

// On-demand entry point (by request -- a green "Announcements" button on
// What's On), same best-effort fetch-then-render shape as
// maybeShowAnnouncements() above, just callable from any page's own
// client.js instead of only firing once on page load. app.js is always
// loaded and evaluated before any page's own client.js module is mounted,
// so this is guaranteed to exist by the time a button elsewhere calls it
// -- same convention this file's own top-of-file window.fetch=/window.open=
// overrides already use for exposing shell-level behaviour to the rest of
// the dashboard.
window.openAnnouncementsPopup = async function () {
  try {
    const res = await fetch('/api/announcements/active');
    const data = await res.json();
    const announcements = data.announcements || [];
    if (announcements.length === 0) return;
    showAnnouncementsPopup(announcements);
  } catch {
    // best-effort, same as maybeShowAnnouncements -- a failed fetch here
    // just means the button quietly does nothing for this one click
  }
};

async function init() {
  tree = await loadTree();
  // Needs to be loaded before the first renderNav() (inside loadPage()
  // below) -- otherwise My Favourites would render empty on first paint
  // and only pop in on some LATER re-render, instead of showing correctly
  // from the start.
  await loadFavorites();
  // Doesn't need to block the rest of init() -- the search box is empty on
  // a fresh load regardless, so there's nothing yet for this to affect;
  // once it resolves, searching by a tab's name just starts working.
  loadTabbedPageTabs();
  // Only actually reveal the preview-user button once loadTree() has come
  // back and confirmed this session is the real dashboard admin --
  // `editable` is exactly that confirmation (see its own comment).
  previewUserToggle.hidden = !editable;
  if (editable) renderPreviewUserToggle();
  window.addEventListener('hashchange', () => loadPage(currentPageId()));
  await loadPage(currentPageId());
  renderUserInfo();
  maybeShowAnnouncements();
  maybeAutoStartRotation();
  maybeAutoEnterFullScreen();
  maybeResumeRotationAfterWatchdogReload();
}
init();
