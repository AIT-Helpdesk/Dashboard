export const id = "check-client";
export const label = "Check Client";

// Module-scope, not inside mount() -- the shell fully tears down and
// re-mounts a page's DOM on every navigation away and back, but the
// dynamically-imported module itself is cached by the browser and stays
// alive for the session, so a module-level variable survives across
// re-mounts and lets the last search restore instantly instead of coming
// back blank. Same convention every other page on this dashboard uses.
// Autotask and Ingram/Datto sometimes carry a different name for the same
// real client, so one wildcard search can't reliably match all three
// systems at once -- by request, Ingram Client/Datto Site now default to
// the resolved Autotask company's own "Name:Ingram Micro"/"Name:Datto RMM"
// UDF (see GET /resolve-client in server.js, and Data Matching's own write
// path for how those UDFs get set), falling back to mirroring Autotask
// Client's own typed text when a company has no UDF of its own ("assume
// matches"). A manual pencil-edit overrides that for the rest of this page
// visit, same "persists across a same-session remount" convention the old
// one-way-mirror-until-edited design used -- but by request, ALWAYS resets
// the moment Autotask Client itself changes (see its own 'input' listener
// in mount()), rather than surviving a now-stale company resolution.
let lastAutotaskClient = '';
let lastExactClient = false; // off by default -- the normal wildcard/contains search
let lastExactDattoSite = false; // off by default -- the normal wildcard/contains search
// `null` means "no manual override -- derive from the UDF/fallback below";
// an empty string IS a valid override (a deliberate blank), so this can't
// just be falsy-checked.
let lastIngramClientOverride = null;
let lastDattoSiteOverride = null;
// The last GET /resolve-client result -- every matched company (one
// Autotask Client search can resolve to several) plus its own
// ingramClient/dattoSite UDF values, re-used to redraw the resolved-field
// UI on a same-session remount without a fresh fetch.
let lastResolveMatches = [];
let lastSince = null;
let lastMonth = null;
let lastOrdersData = null;
let lastSubscriptionsData = null;
let lastM365Data = null;
let lastServicesData = null;
let lastDattoData = null;
// Adjustment-worded contract lines (Refund/Prorate) that contractMatchesForSku()
// dropped from a Contract (AT) total because a real sibling line already
// covered it -- by request, surfaced in their own list below the summary
// table instead of silently disappearing, so a genuinely temporary
// adjustment (self-resolves) can be told apart from leftover garbage from
// historical bad data (never goes away on its own). Keyed by the line's own
// real id (ContractServiceUnits/ContractServiceBundleUnits row id) so the
// same line encountered more than once (contractMatchesForSku() runs once
// per SKU, and the same underlying ghost-license check below also calls it)
// only ever lists once. Reset at the start of every buildClientCheckSummaryRows()
// call -- reflects exactly the current render, not a stale accumulation
// from an earlier search.
let excludedAdjustmentLines = new Map();
// Only ever set once the "Show Users" button (Microsoft 365 Tenancy's own
// lazy toggle) has actually been clicked -- by request, the Tech Cover
// Elite section's own licensed-users count does NOT trigger that fetch on
// its own, it just reads whatever's already there (or isn't).
let lastM365UsersData = null;
// Fired automatically once Services loads (loadOtherContracts() below,
// called from loadServices()) -- unlike lastM365UsersData above, this
// one isn't gated behind a click, by request; it's meant to just sit
// next to the Tech Cover Check Summary section(s) once a search
// resolves. { contracts: [...] } once loaded, or null before that/on a
// fresh search.
let lastOtherContractsData = null;

// True for the whole span between search() starting and finishing --
// survives a remount same as every lastXxxData above (module-scope, not
// inside mount()). By request ("keep loaded data ... not stop the
// loading") -- switching tabs away mid-search never cancels any fetch
// (nothing here ever did), but mount() used to have no way to tell a
// search was still running, so coming back showed the pristine form --
// indistinguishable from never having searched, which is what made it
// LOOK stopped and prompted re-running it. mount() checks this now (see
// its own bottom) and resumes showing the Search button disabled, same
// as mid-search. Each SECTION's own in-flight state is tracked
// separately below (ordersInFlight etc.) since they settle at different
// times -- this one flag only covers the Search button itself.
let searchInFlight = false;
let ordersInFlight = false;
let subsInFlight = false;
let servicesInFlight = false;
let dattoInFlight = false;
// 'waiting' (Orders/Subscriptions/Services/Datto still running -- see
// loadSubscriptions()'s own "stale the moment a new search starts" block)
// or 'loading' (loadM365Tenancy()'s own fetch actually in flight) or null
// (idle) -- a 2-state enum, not a boolean, so a resumed mount can tell
// which of its own two different status messages to show.
let m365Phase = null;

// Whichever mount() is CURRENTLY on screen registers its own section
// render functions here, overwriting whatever the previous mount left
// behind. Fixes a real bug (by request, "if i change pages in the
// dashboard while something is running it stops"): each load*() function
// below is a closure over ITS OWN mount()'s local DOM elements, so if you
// navigate away before a search finishes and come back before it actually
// resolves, the in-flight fetch's own render call was writing into the
// OLD, torn-down mount's detached elements -- invisible, so nothing ever
// seemed to happen, and lastXxxData (which IS module-scope and did update
// correctly) only got picked up by the NEW mount's own one-time "restore
// on remount" check below, which already ran BEFORE that late result came
// in. Routing every load*()'s render call through this dispatch table
// instead of calling its own closed-over render function directly means
// whichever mount is actually visible always receives the update, even
// when the fetch that produced it was kicked off by a mount that no
// longer exists.
let activeRenderers = {};

// Same six checkbox-style fields Contract Checks itself carries -- see
// packages/contract-checks/db.js/README for the schema. Duplicated here
// (not imported -- this is a browser module, contract-checks' db.js is
// server-side) same way every page duplicates small shared enums between
// client and server.
const TOGGLE_COLUMNS = [
  { field: 'checked_contract', atKey: 'checkedContractAt', label: 'Contract' },
  { field: 'm365_ok', atKey: 'm365OkAt', label: 'M365 OK' },
  { field: 'tc_elite', atKey: 'tcEliteAt', label: 'TC ELITE' },
  { field: 'tc_ess', atKey: 'tcEssAt', label: 'TC ESS' },
  { field: 'others', atKey: 'othersAt', label: 'OTHERS' },
  { field: 'all_done', atKey: 'allDoneAt', label: 'DONE' },
];
const FIELD_LABELS = {
  checked_contract: 'Checked Contract',
  m365_ok: 'M365 OK',
  tc_elite: 'TC ELITE',
  tc_ess: 'TC ESS',
  others: 'OTHERS',
  all_done: 'ALL DONE',
  info_question: 'Info Question',
  info_answer: 'Info Answer',
  ticket_note: 'Ticket Note',
};
const TOGGLE_FIELD_SET = new Set(TOGGLE_COLUMNS.map((c) => c.field));

// Same fixed display order/labels Ingram Subscriptions' own client.js uses
// for its status breakdown.
const STATUS_ORDER = ['active', 'pending', 'hold', 'terminated', 'removed'];
const STATUS_LABELS = { active: 'active', pending: 'pending', hold: 'on hold', terminated: 'terminated', removed: 'removed' };

export function mount(container) {
  container.innerHTML = `
    <div class="check-client-page">
    <header class="page-header">
      <div class="chk-title-block">
        <h1>Check Client</h1>
        <div id="client-label" class="chk-client-label" hidden></div>
      </div>
      <form id="filter-form" class="date-form date-form--stacked">
        <div class="date-form-row chk-date-row">
          <label for="since-input">Since</label>
          <input type="date" id="since-input" name="since" required />
          <label for="month-input">Month</label>
          <input type="month" id="month-input" name="month" required />
          <!-- Invisible twin of the real Search button below, by request --
               "right justify Since/Month, but only up to before the Search
               button's position." Reserves exactly the Search button's own
               rendered width (same text/classes, so it's never a guessed
               pixel value) so justify-content: flex-end on this row lands
               Since/Month's right edge at the button's LEFT edge, not the
               far right of the form. -->
          <button type="button" class="chk-search-spacer" aria-hidden="true" tabindex="-1" disabled>Search</button>
        </div>
        <div class="date-form-row">
          <label for="autotask-client-input">Autotask Client</label>
          <input type="text" id="autotask-client-input" name="autotaskClient" placeholder="e.g. Acme* (wildcards with *)" required />
          <label class="inline-checkbox-label chk-exact-client-label" title="Force an exact match on the Autotask Client name (instead of the usual wildcard/contains search)">
            <input type="checkbox" id="exact-client-input" />
          </label>
          <button type="submit" id="search-button">Search</button>
        </div>
        <!-- Ingram Client/Datto Site's own resolved-field editors, by
             request -- stacked directly under Autotask Client (one
             .date-form-row each, same as every other field in this form),
             so all three line up on the same left edge instead of sitting
             in a separate side-by-side block below the form. The Datto
             exact-match checkbox lives on Datto Site's own row, right next
             to the field it actually affects. -->
        <div class="date-form-row">
          <div id="ingram-client-field" class="chk-resolved-field" hidden></div>
        </div>
        <div class="date-form-row">
          <div id="datto-site-field" class="chk-resolved-field" hidden></div>
          <label class="inline-checkbox-label chk-exact-client-label" title="Force an exact match on the Datto Site name (instead of the usual wildcard/contains search)">
            Exact Datto Site Match <input type="checkbox" id="exact-datto-site-input" />
          </label>
        </div>
      </form>
    </header>
    <div class="chk-summary-box">
      <h2 class="chk-section-heading">Client Check Summary <span id="summary-m365-pending" class="status loading" hidden>Loading Microsoft 365 Tenancy...</span></h2>
      <p id="summary-status" class="status" hidden>Search above to see a combined Ingram Subscriptions / Microsoft 365 Tenancy comparison.</p>
      <div id="summary-results" class="results"></div>
    </div>

    <div class="chk-summary-box">
      <h2 class="chk-section-heading">Orders <span class="inline-subtext">(Ingram Micro)</span></h2>
      <p id="orders-status" class="status" hidden></p>
      <div id="orders-summary" class="summary" hidden></div>
      <div id="orders-results" class="results"></div>

      <hr class="chk-box-divider" />

      <h2 class="chk-section-heading">Subscriptions <span class="inline-subtext">(Ingram Micro)</span></h2>
      <p id="subs-status" class="status" hidden></p>
      <div id="subs-summary" class="summary" hidden></div>
      <p id="subs-current-data-note" class="chk-current-data-note" hidden>Current Data Shown, no historical point in time available.</p>
      <div id="subs-results" class="results"></div>
    </div>

    <h2 class="chk-section-heading">Microsoft 365 Tenancy <span class="inline-subtext">(Ingram tenant ID &rarr; Rewst &rarr; M365)</span> <button type="button" id="m365-refresh-btn" class="button-link button-link--small">&#8635; Refresh</button></h2>
    <p id="m365-status" class="status" hidden></p>
    <div id="m365-summary" class="summary" hidden></div>
    <p id="m365-current-data-note" class="chk-current-data-note" hidden>Current Data Shown, no historical point in time available.</p>
    <div id="m365-results" class="results"></div>

    <h2 class="chk-section-heading">Contracts <span class="inline-subtext">(Autotask)</span></h2>
    <p id="services-status" class="status" hidden></p>
    <div id="services-summary" class="summary" hidden></div>
    <div id="services-results" class="results"></div>

    <h2 class="chk-section-heading">Datto RMM <span class="inline-subtext">(devices &amp; open alerts)</span></h2>
    <p id="datto-status" class="status" hidden></p>
    <div id="datto-summary" class="summary" hidden></div>
    <p id="datto-current-data-note" class="chk-current-data-note" hidden>Current Data Shown, no historical point in time available.</p>
    <div id="datto-results" class="results"></div>
    </div>
  `;

  const form = container.querySelector('#filter-form');
  const clientLabelEl = container.querySelector('#client-label');
  const autotaskClientInput = container.querySelector('#autotask-client-input');
  const exactClientInput = container.querySelector('#exact-client-input');
  const exactDattoSiteInput = container.querySelector('#exact-datto-site-input');
  const sinceInput = container.querySelector('#since-input');
  const monthInput = container.querySelector('#month-input');
  const searchButton = container.querySelector('#search-button');
  const ingramClientFieldEl = container.querySelector('#ingram-client-field');
  const dattoSiteFieldEl = container.querySelector('#datto-site-field');

  const summaryStatusEl = container.querySelector('#summary-status');
  const summaryResultsEl = container.querySelector('#summary-results');
  const ordersStatusEl = container.querySelector('#orders-status');
  const ordersSummaryEl = container.querySelector('#orders-summary');
  const ordersResultsEl = container.querySelector('#orders-results');
  const subsStatusEl = container.querySelector('#subs-status');
  const subsSummaryEl = container.querySelector('#subs-summary');
  const subsCurrentDataNoteEl = container.querySelector('#subs-current-data-note');
  const subsResultsEl = container.querySelector('#subs-results');
  const m365StatusEl = container.querySelector('#m365-status');
  // Mirrors m365StatusEl's own current message next to the Client Check
  // Summary heading, by request -- the Summary combines Ingram
  // Subscriptions AND Microsoft 365 Tenancy, so it's otherwise not
  // obvious up there that M365 hasn't finished (or hasn't matched, or
  // errored). ANY message m365StatusEl shows mirrors here now, not just
  // whichever one a specific call site remembered to toggle -- by
  // request ("show any message... not just the last one", after
  // "Waiting for Subscriptions and Contracts..." -- set from
  // loadSubscriptions(), not loadM365Tenancy() itself -- didn't show).
  // syncSummaryM365Pending() below is called right after every single
  // place this file touches m365StatusEl, so this can't drift out of
  // sync with a future call site the way the old hard-coded toggles did.
  const summaryM365PendingEl = container.querySelector('#summary-m365-pending');
  function syncSummaryM365Pending() {
    summaryM365PendingEl.hidden = m365StatusEl.hidden;
    summaryM365PendingEl.className = m365StatusEl.className;
    summaryM365PendingEl.textContent = m365StatusEl.textContent;
  }
  const m365SummaryEl = container.querySelector('#m365-summary');
  const m365CurrentDataNoteEl = container.querySelector('#m365-current-data-note');
  const m365ResultsEl = container.querySelector('#m365-results');
  const m365RefreshBtn = container.querySelector('#m365-refresh-btn');
  const servicesStatusEl = container.querySelector('#services-status');
  const servicesSummaryEl = container.querySelector('#services-summary');
  const servicesResultsEl = container.querySelector('#services-results');
  const dattoStatusEl = container.querySelector('#datto-status');
  const dattoSummaryEl = container.querySelector('#datto-summary');
  const dattoCurrentDataNoteEl = container.querySelector('#datto-current-data-note');
  const dattoResultsEl = container.querySelector('#datto-results');

  // AEST (UTC+10, no DST in Queensland) "today", not the browser's own local
  // timezone -- same defaultSinceISO() Contract Checks' own client.js uses.
  // Defaults to the 1st of the current month -- EXCEPT when today is still
  // early in the month (before the 7th), where the 1st of LAST month is the
  // more useful starting point instead.
  function defaultSinceISO() {
    const aestNow = new Date(Date.now() + 10 * 60 * 60 * 1000);
    const year = aestNow.getUTCFullYear();
    const month = aestNow.getUTCMonth();
    const day = aestNow.getUTCDate();
    const targetMonth = day < 7 ? month - 1 : month;
    return new Date(Date.UTC(year, targetMonth, 1)).toISOString().slice(0, 10);
  }

  // Same currentMonthISO() Contract Services' own client.js uses.
  function currentMonthISO() {
    return new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString().slice(0, 7);
  }

  autotaskClientInput.value = lastAutotaskClient;
  exactClientInput.checked = lastExactClient;
  exactDattoSiteInput.checked = lastExactDattoSite;
  sinceInput.value = lastSince || defaultSinceISO();
  monthInput.value = lastMonth || currentMonthISO();

  // See the module-scope comment on lastIngramClientOverride/
  // lastDattoSiteOverride/lastResolveMatches above for the full model.
  let ingramClientOverride = lastIngramClientOverride;
  let dattoSiteOverride = lastDattoSiteOverride;
  let resolveMatches = lastResolveMatches;
  // The actual value last used to drive Orders/Subscriptions (Ingram
  // Client) and Datto RMM (Datto Site) -- kept in sync by
  // renderIngramClientField()/renderDattoSiteField() below (and by
  // search() before the first render), so the Tech Cover "Refresh" button
  // further down reuses the exact same effective value rather than
  // re-deriving or guessing at it.
  let effectiveIngramClientValue = '';
  let effectiveDattoSiteValue = '';

  // Whether each section has actually FINISHED its own fetch attempt this
  // search cycle (success, error, or a synchronous "nothing confirmed to
  // search for" skip all count) -- by request, the Client label below
  // shows a blank line while still waiting rather than "(no X match)",
  // which otherwise looked identical to a genuine "checked, found
  // nothing" result while the real answer just hadn't arrived yet. Reset
  // false at the top of every search(); Ingram Micro's own line needs
  // BOTH Orders and Subscriptions settled (its names are merged from
  // both), not just one.
  let servicesSettled = false;
  let ordersSettled = false;
  let subsSettled = false;
  let microsoftSettled = false;
  let dattoSettled = false;

  // A vertical "Autotask: X / Ingram Micro: X / Microsoft: X / Datto RMM: X"
  // list under the page title, by request -- the REAL resolved name each
  // system actually matched, not the raw search text typed into the boxes
  // (a wildcard like "Acme*" resolves to whatever real name(s) it
  // matched), one line per system so a real cross-system name mismatch is
  // obvious at a glance -- the whole reason Ingram Client/Datto Site exist
  // as their own fields in the first place. Can only be computed from
  // fetched data (not from the input boxes), so this is called from each
  // render*() function below as its own section's data arrives/changes,
  // not live as the fields are typed. Autotask's own resolved name comes
  // from Contract Services' own byCompany; Ingram's from Orders' and
  // Subscriptions' own byClient, merged -- either one alone can be empty
  // for a client with no matching rows in that particular section (e.g. a
  // brand new client with active subscriptions but no order history yet),
  // so neither is trusted alone; Microsoft's own "Tenancy Name" is Rewst's
  // own rewstClientName for the matched tenant; Datto RMM's is every
  // distinct site name its own device list actually returned.
  function uniqueNonEmpty(arr) {
    return [...new Set(arr.filter(Boolean))];
  }
  // Datto creates a second "<Site> - On Demand" site alongside a client's
  // main site -- by request, that's not a genuine second client match, so
  // it's folded into the main site's own name here before this label counts
  // "Multiple Matches", as long as the part before " - On Demand" exactly
  // matches another real site name already in the list. The underlying
  // device data for both sites still renders separately further down (see
  // renderDattoRmm()'s own loop over data.bySite) -- this only affects the
  // Client label's own match-count logic.
  function collapseOnDemandSites(names) {
    return names.filter((name) => {
      const match = /^(.*) - On Demand$/.exec(name);
      return !(match && names.includes(match[1]));
    });
  }
  function updateClientLabel() {
    const autotaskNames = uniqueNonEmpty(lastServicesData ? lastServicesData.byCompany.map((c) => c.companyName) : []);
    const ingramNames = uniqueNonEmpty([
      ...(lastOrdersData ? lastOrdersData.byClient.map((c) => c.clientName) : []),
      ...(lastSubscriptionsData ? lastSubscriptionsData.byClient.map((c) => c.clientName) : []),
    ]);
    const microsoftNames = uniqueNonEmpty(lastM365Data?.rewstClientName ? [lastM365Data.rewstClientName] : []);
    const dattoNames = collapseOnDemandSites(uniqueNonEmpty(lastDattoData?.connected ? (lastDattoData.bySite || []).map((s) => s.site) : []));
    const ingramSettled = ordersSettled && subsSettled;

    // Nothing has even STARTED yet (a genuinely fresh page, no search ever
    // run) -- hidden entirely, same as before. Once a search has started,
    // the label stays visible and fills in line by line as each section
    // settles (see nameFor()'s own `settled` param below), rather than
    // disappearing/reappearing as sections resolve at different times.
    const anyStarted = servicesSettled || ordersSettled || subsSettled || microsoftSettled || dattoSettled;
    if (!anyStarted && autotaskNames.length === 0 && ingramNames.length === 0 && microsoftNames.length === 0 && dattoNames.length === 0) {
      clientLabelEl.hidden = true;
      return;
    }
    // Blank while that section's own fetch hasn't settled yet, by request
    // -- "(no X match)" otherwise read identically whether it was a real,
    // checked, confirmed non-match or just hadn't come back yet. More than
    // one real match, by request, is flagged as "Multiple Matches (<the
    // search text that caused it>)" rather than listing every name -- a
    // wide wildcard matching several real clients isn't the same situation
    // as a genuine single-client name mismatch across systems, and
    // spelling out every match here got noisy fast.
    function nameFor(names, searchText, notFoundText, settled) {
      if (!settled) return '';
      if (names.length === 0) return notFoundText;
      if (names.length > 1) return `Multiple Matches (${searchText})`;
      return names[0];
    }
    const autotaskText = nameFor(autotaskNames, autotaskClientInput.value.trim(), '(no Autotask match)', servicesSettled);
    const ingramText = nameFor(ingramNames, effectiveIngramClientValue || '', '(no Ingram match)', ingramSettled);
    const microsoftText = nameFor(microsoftNames, effectiveIngramClientValue || '', '(no Microsoft match)', microsoftSettled);
    const dattoText = nameFor(dattoNames, effectiveDattoSiteValue || '', '(no Datto RMM match)', dattoSettled);

    clientLabelEl.hidden = false;
    // A 2-column grid (see .chk-client-label-grid in styles.css) rather
    // than plain text, by request -- "Autotask:"/"Ingram Micro:"/
    // "Microsoft:"/"Datto RMM:" are different lengths, so the values after
    // each colon used to start at a different x position per line.
    clientLabelEl.innerHTML = `
      <div class="chk-client-label-grid">
        <span>Autotask:</span><span>${escapeHtml(autotaskText)}</span>
        <span>Ingram Micro:</span><span>${escapeHtml(ingramText)}</span>
        <span>Microsoft:</span><span>${escapeHtml(microsoftText)}</span>
        <span>Datto RMM:</span><span>${escapeHtml(dattoText)}</span>
      </div>
    `;
    // Red/bold "tab" box, by request -- same shape as a tab page's own
    // active-tab pill (.tab-button.active's border/background-tint/
    // border-radius recipe), just red instead of blue -- a wide wildcard
    // matching several real clients is worth flagging more loudly than
    // the plain muted-text label this normally is.
    const anyMultiple = autotaskNames.length > 1 || ingramNames.length > 1 || microsoftNames.length > 1 || dattoNames.length > 1;
    clientLabelEl.classList.toggle('chk-client-label--multiple-matches', anyMultiple);
  }

  // "Always reset any entered or UDF values when the Autotask Client field
  // changes", by request -- a resolved company's UDF (or a manual
  // override of it) only means anything for the company that resolution
  // was actually run against; the moment the search term itself changes,
  // both are stale. The next Search click re-resolves and re-derives from
  // scratch (see search() below) -- this just clears what's currently
  // shown/stored in the meantime, so nothing stale lingers on screen.
  autotaskClientInput.addEventListener('input', () => {
    ingramClientOverride = null;
    dattoSiteOverride = null;
    resolveMatches = [];
    ingramClientFieldEl.hidden = true;
    ingramClientFieldEl.innerHTML = '';
    dattoSiteFieldEl.hidden = true;
    dattoSiteFieldEl.innerHTML = '';
    // Exact Client Match only ever means something for the name it was
    // ticked against (set automatically by the "N Autotask companies
    // matched -- choose one" picker further down), by request -- the
    // moment someone starts typing a new search term, that's stale too,
    // same reasoning as everything else this listener already clears.
    // Doesn't fire on the picker's own programmatic
    // autotaskClientInput.value= (no native `input` event from a plain
    // assignment), so it can't undo that one's own
    // exactClientInput.checked = true right after it.
    exactClientInput.checked = false;
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    search();
  });

  // Ingram Client/Datto Site's own "resolved field" UI -- by request,
  // defaults to the resolved Autotask company's own "Name:Ingram
  // Micro"/"Name:Datto RMM" UDF when present, shown as plain text with a
  // pencil to edit it (pre-filled with that UDF value); when a company has
  // NO UDF of its own, nothing is shown at all ("assume matches" -- the
  // effective value computed below just falls back to Autotask Client's
  // own text, silently, same as the old one-way mirror used to). Shared by
  // both fields -- `udfKey` picks which of `matches[].ingramClient`/
  // `.dattoSite` this one reads.
  function renderResolvedField(containerEl, label, matches, udfKey, override, onOverrideChange) {
    containerEl.innerHTML = '';
    containerEl.hidden = true;

    if (override !== null) {
      containerEl.hidden = false;
      renderResolvedDisplay(containerEl, label, override, onOverrideChange);
      return;
    }
    if (matches.length === 0) return; // nothing resolved yet -- no UI, caller falls back to Autotask Client's own text
    if (matches.length === 1) {
      const udfVal = matches[0][udfKey];
      if (!udfVal) return; // no UDF on this company -- assume matches, don't show
      containerEl.hidden = false;
      renderResolvedDisplay(containerEl, label, udfVal, onOverrideChange);
      return;
    }
    // More than one Autotask company matched -- no single UDF to default
    // to, so a picker instead, listing only the candidates that actually
    // HAVE a UDF value, by request (confirmed live: with a wide wildcard
    // like "Sleepy's", most of the ~43 matched companies have no UDF of
    // their own at all, and a blank one is never a useful pick -- it would
    // just fall back to that company's own name anyway, which Autotask
    // Client's own search text already assumes by default).
    const candidatesWithUdf = matches.filter((m) => m[udfKey]);
    if (candidatesWithUdf.length === 0) return; // none of them have one -- nothing useful to show, assume matches
    containerEl.hidden = false;
    renderResolvedPicker(containerEl, label, candidatesWithUdf, udfKey, onOverrideChange);
  }

  function renderResolvedDisplay(containerEl, label, value, onOverrideChange) {
    // Same real pencil-outline SVG + .wsp-icon-btn shell as the Units
    // pencil above/contract-checks' own ticket-number edit button, not the
    // "&#9998;" text glyph this replaced -- by request, that glyph was
    // effectively invisible at rest on at least one real browser/OS combo
    // (only visible once the mouse was already over it), the same
    // currentColor-vs-fixed-glyph-rendering issue documented wherever this
    // dashboard already moved off a pencil emoji/glyph for its edit icons.
    containerEl.innerHTML = `
      <span class="chk-resolved-label">${escapeHtml(label)}:</span>
      <span class="chk-resolved-value">${escapeHtml(value)}</span>
      <button type="button" class="wsp-icon-btn chk-resolved-edit-btn" title="Edit ${escapeHtml(label)}"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>
    `;
    containerEl.querySelector('.chk-resolved-edit-btn').addEventListener('click', () => {
      containerEl.innerHTML = `
        <span class="chk-resolved-label">${escapeHtml(label)}:</span>
        <input type="text" class="chk-resolved-input" value="${escapeHtml(value)}" />
      `;
      const input = containerEl.querySelector('.chk-resolved-input');
      input.focus();
      input.select();
      // Committed on blur, by request ("wait for next Search click" to
      // actually use it) -- just needs to be captured before this field
      // goes back to plain-display mode, not applied live.
      input.addEventListener('blur', () => {
        const newValue = input.value.trim();
        onOverrideChange(newValue);
        renderResolvedDisplay(containerEl, label, newValue, onOverrideChange);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          input.blur();
        }
      });
    });
  }

  // `matches` here is already filtered down to just the candidates that
  // HAVE a UDF value (see renderResolvedField above) -- every option can
  // just show it directly, no "no UDF" case to account for.
  function renderResolvedPicker(containerEl, label, matches, udfKey, onOverrideChange) {
    containerEl.innerHTML = `
      <span class="chk-resolved-label">${escapeHtml(label)}:</span>
      <select class="chk-resolved-select">
        <option value="">${matches.length} Autotask ${matches.length === 1 ? 'company has' : 'companies have'} a ${escapeHtml(label)} UDF -- pick one&hellip;</option>
        ${matches.map((m, i) => `<option value="${i}">${escapeHtml(m.companyName)} &mdash; "${escapeHtml(m[udfKey])}" (UDF)</option>`).join('')}
      </select>
    `;
    containerEl.querySelector('.chk-resolved-select').addEventListener('change', (e) => {
      if (e.target.value === '') return;
      const m = matches[Number(e.target.value)];
      onOverrideChange(m[udfKey]);
      renderResolvedDisplay(containerEl, label, m[udfKey], onOverrideChange);
    });
  }

  function renderIngramClientField() {
    renderResolvedField(ingramClientFieldEl, 'Ingram Client', resolveMatches, 'ingramClient', ingramClientOverride, (v) => {
      ingramClientOverride = v;
    });
  }
  function renderDattoSiteField() {
    renderResolvedField(dattoSiteFieldEl, 'Datto Site', resolveMatches, 'dattoSite', dattoSiteOverride, (v) => {
      dattoSiteOverride = v;
    });
  }

  // A manual override always wins; otherwise, when Autotask Client resolved
  // to EXACTLY ONE real company, that company's own UDF value ("confirmed
  // match") or, failing that, its own real companyName ("assume matches" --
  // but the real resolved name, never the raw search text typed into
  // Autotask Client). `null` otherwise (nothing resolved, or several
  // companies did) -- by request, this page is moving away from finding
  // Ingram/Datto data on fuzzy matches: confirmed live, searching "Sleepy"
  // (ambiguous -- 43 real companies matched) still found real Ingram orders
  // for "Sleepys", purely because BOTH that raw typed text and Ingram's own
  // real customer name happen to contain "Sleepy" -- not because anything
  // ever confirmed these are the same client. A `null` here means the
  // caller skips the Ingram/Datto fetch entirely rather than guessing.
  function effectiveValue(matches, udfKey, override) {
    if (override !== null) return override;
    if (matches.length !== 1) return null;
    return matches[0][udfKey] || matches[0].companyName;
  }

  // Blocks every other section (nothing confirmed to search for yet) and
  // asks which of the ambiguously-matched real companies is actually
  // meant -- see search()'s own comment above for why. Picking one re-runs
  // a normal search, forced to an EXACT match on that company's own real
  // name (never that name's own plain text re-submitted, which could
  // itself still be ambiguous -- e.g. "Sleepy's" alone matches 43 of its
  // own franchise locations by "contains").
  function renderClientPicker(matches) {
    lastOrdersData = null;
    lastServicesData = null;
    lastDattoData = null;
    lastSubscriptionsData = null;
    lastM365Data = null;
    ordersStatusEl.hidden = true;
    ordersSummaryEl.hidden = true;
    ordersResultsEl.innerHTML = '';
    subsStatusEl.hidden = true;
    subsSummaryEl.hidden = true;
    subsResultsEl.innerHTML = '';
    servicesStatusEl.hidden = true;
    servicesSummaryEl.hidden = true;
    servicesResultsEl.innerHTML = '';
    dattoStatusEl.hidden = true;
    dattoSummaryEl.hidden = true;
    dattoResultsEl.innerHTML = '';
    m365StatusEl.hidden = true;
    m365SummaryEl.hidden = true;
    m365ResultsEl.innerHTML = '';
    ingramClientFieldEl.hidden = true;
    ingramClientFieldEl.innerHTML = '';
    dattoSiteFieldEl.hidden = true;
    dattoSiteFieldEl.innerHTML = '';
    syncSummaryM365Pending();
    activeRenderers.renderClientCheckSummary();

    clientLabelEl.hidden = false;
    clientLabelEl.classList.remove('chk-client-label--multiple-matches');
    clientLabelEl.innerHTML = `
      <span>${matches.length} Autotask companies matched -- choose one:</span>
      <select class="chk-client-picker-select">
        <option value="">Pick a client&hellip;</option>
        ${matches.map((m, i) => `<option value="${i}">${escapeHtml(m.companyName)}</option>`).join('')}
      </select>
    `;
    clientLabelEl.querySelector('.chk-client-picker-select').addEventListener('change', (e) => {
      if (e.target.value === '') return;
      const m = matches[Number(e.target.value)];
      autotaskClientInput.value = m.companyName;
      exactClientInput.checked = true;
      search();
    });
  }

  // Fires Orders/Subscriptions/Contract Services/Datto RMM in parallel --
  // Section 1 (Orders) and Section 2 (Subscriptions) both key off Ingram
  // Client (their own client_name data is Ingram-sourced, same as Ingram
  // Subscriptions' own page); Section 3 (Contract Services) keys off
  // Autotask Client (Autotask companyName); Section 5 (Datto RMM) keys off
  // Datto Site. One of these being slow or down must not block the
  // others -- each load*() function below catches its own errors and
  // renders its own section's status independently, so Promise.allSettled
  // here is only about running them concurrently and knowing when ALL are
  // done (to re-enable the Search button) -- not about propagating
  // failures. GET /resolve-client runs FIRST and is awaited on its own,
  // ahead of all four -- it's what Ingram Client/Datto Site actually
  // derive from (see effectiveValue() above), so it has to finish before
  // those two can be computed; it's also a single lightweight Autotask
  // query (no Ingram/Datto/contract data of its own), so this doesn't
  // meaningfully add to the overall search time.
  async function search() {
    const autotaskClient = autotaskClientInput.value.trim();
    const exactClient = exactClientInput.checked;
    const exactDattoSite = exactDattoSiteInput.checked;
    const since = sinceInput.value;
    const month = monthInput.value;
    searchInFlight = true;
    searchButton.disabled = true;
    // Clears the Client Check Summary immediately, by request -- otherwise
    // the PREVIOUS client's own comparison rows keep showing right through
    // the loads below (Subscriptions and M365 Tenancy both take a real
    // moment), which reads as this new search's own data until it isn't.
    // Subscriptions'/M365's own section tables clear themselves the same
    // way already (their own loadXxx()'s first few lines), this is just
    // the one section with no single load() of its own to do it from.
    lastSubscriptionsData = null;
    lastM365Data = null;
    lastM365UsersData = null;
    lastOtherContractsData = null;
    activeRenderers.renderClientCheckSummary();
    // Blanks out the Client label's own lines immediately (see
    // updateClientLabel()'s own `settled` handling) rather than leaving
    // the PREVIOUS client's resolved names showing while this search is
    // still in flight.
    servicesSettled = false;
    ordersSettled = false;
    subsSettled = false;
    microsoftSettled = false;
    dattoSettled = false;
    updateClientLabel();
    try {
      try {
        const params = new URLSearchParams({ client: autotaskClient, exactClient: exactClient ? 'true' : 'false' });
        const res = await fetch(`/api/check-client/resolve-client?${params.toString()}`);
        const data = await res.json();
        resolveMatches = res.ok ? data.matches || [] : [];
      } catch {
        // Best-effort only -- a failure here just means Ingram Client/Datto
        // Site have nothing resolved to work from, same as a genuinely
        // ambiguous/no-match Autotask Client search (see effectiveValue()
        // above) -- their own sections just won't fetch anything this time.
        resolveMatches = [];
      }
      // By request -- a plain (no explicit "*") Autotask Client search that
      // resolves to more than one real company blocks the rest of this
      // page entirely until ONE is chosen, rather than quietly fetching
      // Ingram/Datto/Contracts/M365 data across all of them (confirmed
      // live: searching "sleep" pulled in real Ingram orders/subscriptions/
      // Datto RMM devices/contracts for an entire 45-company franchise
      // group, none of it actually confirmed to be the one real client
      // being checked). An explicit "*" is this dashboard's own existing
      // wildcard convention elsewhere -- typing one here is read as "I
      // know this matches many, show me all of them", same as today.
      const hasExplicitWildcard = !exactClient && autotaskClient.includes('*');
      if (resolveMatches.length > 1 && !hasExplicitWildcard) {
        renderClientPicker(resolveMatches);
        return;
      }

      renderIngramClientField();
      renderDattoSiteField();
      const ingramClient = effectiveValue(resolveMatches, 'ingramClient', ingramClientOverride);
      const dattoSite = effectiveValue(resolveMatches, 'dattoSite', dattoSiteOverride);
      effectiveIngramClientValue = ingramClient;
      effectiveDattoSiteValue = dattoSite;

      // Datto RMM has no dependency on the other sections' own results
      // (unlike Microsoft 365 Tenancy below), so it runs alongside the
      // first three rather than waiting on them.
      await Promise.allSettled([
        loadOrders(ingramClient, since),
        loadSubscriptions(ingramClient),
        loadServices(autotaskClient, exactClient, month),
        loadDattoRmm(dattoSite, false, exactDattoSite),
      ]);
      // Runs only after all three above have settled -- Microsoft 365
      // Tenancy's own fallback path (see loadM365Tenancy()'s comment) wants
      // the resolved Autotask name too, not just Ingram's, and that only
      // exists once Contract Services' own load has finished.
      await loadM365Tenancy();
    } finally {
      lastAutotaskClient = autotaskClient;
      lastExactClient = exactClient;
      lastExactDattoSite = exactDattoSite;
      lastIngramClientOverride = ingramClientOverride;
      lastDattoSiteOverride = dattoSiteOverride;
      lastResolveMatches = resolveMatches;
      lastSince = since;
      lastMonth = month;
      searchInFlight = false;
      searchButton.disabled = false;
    }
  }

  // ---------------------------------------------------------------------
  // Client Check Summary -- a combined view at the top of the page, by
  // request ("a comparison of Ingram Subscriptions and Microsoft 365
  // Tenancy ... Later we will also add Contracts into the line"). Pure
  // client-side join of two sections' own already-fetched data (Section 2
  // -- Subscriptions, Section 4 -- Microsoft 365 Tenancy) -- no new API
  // call of its own, so it's re-rendered (via activeRenderers, same
  // staleness protection every other section here already has) every time
  // either underlying section's data changes, from whichever side arrives
  // last. Grouped by the Microsoft FRIENDLY product name (Section 4's own
  // `productName`, resolved server-side from product_mappings'
  // friendly_ms_product_name) rather than the raw Ingram Micro product
  // name -- by request, "so that matching items appear on one line": the
  // same real Microsoft product can legitimately be listed under more than
  // one Ingram Micro name, and grouping on the Ingram-side name alone
  // (the previous approach)
  // split those into separate rows repeating the identical M365 numbers.
  // A full comparison, not just "Ingram subscriptions that happen to have
  // M365 data" -- an M365 SKU with no matching Ingram subscription, and an
  // Ingram subscription with no matching M365 SKU, both still get their
  // own row (blank on whichever side didn't match) rather than being
  // silently dropped, since a missing match on either side is exactly the
  // kind of discrepancy this section exists to surface.
  // ---------------------------------------------------------------------

  // Every active-contract service/bundle line this client has, flattened
  // across however many company groups Contract Services' own response
  // has (normally just one, for a single-client search) -- the "Contract
  // (AT)" column's own match pool, by request ("Check all active
  // contracts for the product" -- Contract Services' own data is already
  // scoped to active contracts only, see its own summary line/server.js).
  function allServiceRows() {
    return (lastServicesData?.byCompany || []).flatMap((c) => c.rows);
  }

  // Real Autotask service/invoice names almost always carry a
  // billing-term or adjustment qualifier AFTER the base product name,
  // so this is a PREFIX match (same approach, same " and "/"+"
  // bundle-exclusion guard, as matchSkuByFriendlyNamePrefix() above),
  // not an exact one; an exact match against these real names would
  // almost never succeed.
  // Real bug, confirmed against G & H Civil Contractors' own M365 contract:
  // the plain "Microsoft 365 Business Standard" SKU has no explicit
  // Autotask name mapping, so it falls back to its own Ingram product
  // name(s) as prefixes here -- and a real "Microsoft 365 Business
  // Standard with Copilot" contract line starts with that same text, so
  // it was wrongly swept into the PLAIN Standard SKU's own count too,
  // double-counting that line on top of the "with Copilot" SKU's own
  // (correct) separate match of it -- Contract (AT) read 58 (57 next
  // period) instead of the real 57 (56 next period). " with " is now
  // excluded from the remainder here the same way " and "/"+" already
  // were -- a genuinely different, separately-licensed bundled/qualified
  // product, never a trivial suffix variant of the base one.
  function serviceRowNameStartsWithAny(rowName, names) {
    const lower = (rowName || '').trim().toLowerCase();
    if (!lower) return false;
    for (const name of names) {
      if (!lower.startsWith(name)) continue;
      const remainder = lower.slice(name.length);
      if (/^\s+and\s/.test(remainder) || /^\s*\+/.test(remainder) || /^\s+with\s/.test(remainder)) continue;
      return true;
    }
    return false;
  }

  // A real contract line whose own name marks it as a Refund or a
  // Prorate adjustment is excluded from the Contract (AT) count
  // entirely, by request -- a billing adjustment for units already
  // counted elsewhere, not a distinct standing quantity, so summing it
  // in alongside the real standing service lines would inflate the
  // count.
  function isAdjustmentLine(r) {
    return /refund|prorate/i.test(r.serviceItemName || '') || /refund|prorate/i.test(r.serviceName || '');
  }

  // A SKU's Autotask name(s) (server.js's own autotaskNames, from
  // product_mappings' server-name/invoice-name columns) matched against
  // every active contract service row's OWN name -- checked against
  // BOTH serviceItemName (the real Autotask Service name) and serviceName
  // (the invoice description) since either one can legitimately be what
  // product_mappings recorded. Grouped by contractName (summing units
  // within the same contract, in case the same service appears on it more
  // than once) -- "if it exists in more than one place" means more than
  // one real CONTRACT, by request, not just more than one matching row.
  // Falls back to the SKU's own Ingram product name(s) when
  // product_mappings has no Autotask name recorded at all, by request --
  // an Autotask contract service is occasionally named after the Ingram
  // listing rather than a Microsoft friendly name, so this still has a
  // real shot at matching instead of just going blank.
  //
  // Deliberately NOT scoped to any one Term/Billing Period split row --
  // tried that, but since M365 Licenses already always shows the full
  // cross-term total on every split row, a term-scoped Contract (AT)
  // never actually lined up with it either; showing the full breakdown
  // on every split row (same as M365 Licenses) is the more useful,
  // less confusing version. See clientCheckSummaryRowHtml()'s own
  // comment for how its total is now reconciled against IM/M365
  // instead.
  function contractMatchesForSku(sku) {
    if (!sku) return [];
    const rawNames = sku.autotaskNames && sku.autotaskNames.length > 0 ? sku.autotaskNames : (sku.ingramProductName || '').split('\n');
    const names = [...new Set(rawNames.map((n) => n.trim().toLowerCase()).filter(Boolean))];
    if (names.length === 0) return [];
    // A mid-month unit change splits a contract line's own
    // ContractServiceUnit period in two -- e.g. one day at the OLD count
    // immediately followed by the rest of the month at the NEW count --
    // and BOTH rows legitimately overlap "active this month", so both
    // arrive here. Those must collapse to ONE number (the most CURRENT
    // period), never summed together, or a routine mid-month adjustment
    // inflates the count by the old count's own leftover sliver.
    // contractServiceID/contractServiceBundleID (the line's own real FK,
    // not just contractName) is what tells two rows apart as "the same
    // line, different period" vs. "a genuinely different line" -- only
    // genuinely different lines (a separate add-on line, or a different
    // contract entirely) get summed together; same-line period rows just
    // keep whichever one started most recently.
    const byContract = new Map(); // contractName -> Map(lineKey -> latest-period row)
    for (const r of allServiceRows()) {
      const matches = serviceRowNameStartsWithAny(r.serviceItemName, names) || serviceRowNameStartsWithAny(r.serviceName, names);
      if (!matches) continue;
      const contractKey = r.contractName || '(no contract name)';
      const lineKey = r.isBundle ? `bundle:${r.contractServiceBundleID}` : `service:${r.contractServiceID}`;
      if (!byContract.has(contractKey)) byContract.set(contractKey, new Map());
      const lines = byContract.get(contractKey);
      const existing = lines.get(lineKey);
      if (!existing || r.startDate > existing.startDate) lines.set(lineKey, r);
    }
    // nextPeriodUnits -- the same per-line "count as at the start of this
    // line's own next billing period" Contract Services' own unitsCell()
    // already shows. Tracked as "known or not" (hasNextPeriod) rather
    // than defaulting to 0, since Contract Services only resolves this
    // when it found a real next-period row to look it up from -- a
    // contract with no known next period shouldn't display as "(0)".
    //
    // Real bug, confirmed against Kraftur's real "Microsoft 365 Copilot"
    // contract line: once hasNextPeriod is true for the GROUP, a line
    // whose OWN nextPeriodUnits is null must be summed as 0 (it genuinely
    // isn't renewing), NOT as a fallback to its current units. Kraftur's
    // contract carries a base recurring line (5 units, Autotask-generated
    // periods out to 2045 -- a real scheduled continuation) alongside a
    // one-off top-up line (1 unit, a single period with nothing after it
    // at all -- confirmed live, not a generation lag: findNextPeriodUnits()
    // in Contract Services' own server.js fetches that line's ENTIRE
    // period history with no date cutoff, so "nothing found" there means
    // "this line ends," the same way the base line's own real continuation
    // was found by the identical exhaustive lookup). The OLD `?? r.units`
    // fallback silently re-added that ending line's current count into the
    // projected total (5 + 1 = 6, identical to today's 6, so the "(NN)"
    // bracket never appeared at all) instead of reflecting that it drops
    // out (5 + 0 = 5) -- hiding a real, already-scheduled reduction.
    return [...byContract.entries()]
      .map(([contractName, lines]) => {
        // A Refund/Prorate-worded line (isAdjustmentLine()) is dropped
        // here -- but ONLY when a real, non-adjustment line is ALSO
        // present for this same contract -- not unconditionally.
        // Real bug, confirmed against Medical Administration Training's
        // own M365 Business Standard contract line: its own (and ONLY)
        // ContractServiceUnits row for this period is genuinely the real
        // standing quantity (5 units), but its invoice description
        // happens to read "...- Refund" -- dropping it unconditionally
        // (the old behaviour) left nothing at all to sum, so Contract
        // (AT) showed blank despite a real, correct contract existing.
        // Compare Business Basic on the same client/contract: a real
        // "Recurring" line (3 units) PLUS a genuinely separate one-time
        // "Prorate" line (1 unit, its own distinct contractServiceID) --
        // there, the Prorate line IS redundant (double-counting against
        // the Recurring line it tops up), so it's still right to drop.
        // The real line's own presence is what distinguishes "safe to
        // drop" from "this is literally the only count there is."
        const allLines = [...lines.values()];
        const hasRealLine = allLines.some((r) => !isAdjustmentLine(r));
        const picked = hasRealLine ? allLines.filter((r) => !isAdjustmentLine(r)) : allLines;
        // Record every line actually dropped here (real sibling present,
        // so it isn't counted above) that still carries a non-zero count
        // for this period -- by request, listed separately below the
        // summary table rather than just silently vanishing. A dropped
        // line with 0 units isn't worth surfacing at all.
        if (hasRealLine) {
          for (const r of allLines) {
            if (!isAdjustmentLine(r) || !r.units) continue;
            excludedAdjustmentLines.set(r.id, { contractName, description: r.serviceName || r.serviceItemName, units: r.units });
          }
        }
        const units = picked.reduce((n, r) => n + (r.units || 0), 0);
        const hasNextPeriod = picked.some((r) => r.nextPeriodUnits !== null && r.nextPeriodUnits !== undefined);
        const nextPeriodUnits = hasNextPeriod ? picked.reduce((n, r) => n + (r.nextPeriodUnits ?? 0), 0) : null;
        // True when NOTHING backs this count except Refund/Prorate-worded
        // line(s) (no real sibling line at all for this contract) -- by
        // request, surfaced to the human as a "[Check item name in
        // contract]" prompt next to the Subscription name
        // (clientCheckSummaryRowHtml() below), since this is exactly the
        // case the Contract-count fix can't tell apart from a genuine
        // one-off refund with no real standing quantity behind it at all.
        const isAdjustmentOnly = !hasRealLine;
        return { contractName, units, nextPeriodUnits, isAdjustmentOnly };
      })
      .sort((a, b) => a.contractName.localeCompare(b.contractName));
  }

  // The contract lines contractMatchesForSku() dropped (Refund/Prorate
  // wording, real sibling line already covering the count), listed
  // plainly below the summary table, by request -- just the line's own
  // invoice description text and its unit count for this period, nothing
  // else (no contract breakdown, no next-period bracket -- those belong
  // to the real line already shown in the table above, and mixing them in
  // here risks being mistaken for that same "(N) = next period" notation
  // used elsewhere on this page). Lets a genuinely temporary adjustment
  // (self-resolves next period) be told apart from leftover garbage from
  // historical bad data (sits here release after release) at a glance,
  // without silently disappearing either way.
  function excludedAdjustmentLinesHtml() {
    if (excludedAdjustmentLines.size === 0) return '';
    const items = [...excludedAdjustmentLines.values()]
      .sort((a, b) => a.description.localeCompare(b.description))
      .map((l) => `<li>${escapeHtml(l.description)}: ${l.units}</li>`)
      .join('');
    return `
      <div class="chk-summary-excluded-lines">
        <p class="chk-summary-excluded-lines-heading">Other contract lines not included above:</p>
        <ul>${items}</ul>
      </div>
    `;
  }

  function buildClientCheckSummaryRows() {
    excludedAdjustmentLines = new Map();
    const subscriptions = (lastSubscriptionsData?.byClient || []).flatMap((c) => c.subscriptions);
    const skus = lastM365Data?.matched ? lastM365Data.skus.filter((s) => !s.isFree && s.ingramProductName) : [];

    // Every Ingram Micro name a SKU's own product_mappings match(es) claim,
    // pointing back at that SKU -- '\n'-joined when ambiguous (see
    // server.js's own comment on this), same split the hover tooltip
    // already does.
    const ingramNameToSku = new Map();
    for (const sku of skus) {
      for (const name of sku.ingramProductName.split('\n')) {
        const trimmed = name.trim();
        if (trimmed) ingramNameToSku.set(trimmed.toLowerCase(), sku);
      }
    }

    // Ingram's own NCE naming convention appends a billing-term suffix onto
    // the base product name, and a hand-typed ingram_product_name can
    // likewise carry its own trailing qualifier -- neither shape has (or
    // could reasonably have) its own product_mappings row for every
    // possible suffix combination. By request ("match using the
    // friendly_ms_product_name so that matching items appear on one
    // line"): when a subscription's name isn't a KNOWN
    // ingram_product_name, it still matches a SKU when its name simply
    // STARTS WITH that SKU's own Microsoft friendly product name
    // (`productName`). Only applied when exactly one SKU's friendly name
    // prefix-matches -- an ambiguous clash (more than one candidate) is
    // left unmatched rather than guessed, same "don't guess" convention
    // server.js's own SKU matching already follows for a genuinely
    // ambiguous case.
    //
    // Real bug, confirmed: this prefix check alone also caught a
    // genuinely DIFFERENT, compound bundle subscription, wrongly merged
    // into a shorter product's own group just because it happened to
    // start with that same text. A real qualifier suffix never joins on
    // " and " or "+" right after the matched name -- only a genuinely
    // separate bundled product name does, so that specific shape is
    // excluded here.
    // Tries BOTH the SKU's Microsoft friendly name AND each of its own
    // already-known Ingram listing name(s) as the prefix, not just the
    // friendly name alone -- a Microsoft rebrand can leave product_mappings'
    // friendly_ms_product_name on the OLD name while a real subscription's
    // own name (and ingram_product_name) already use the NEW one, so the
    // two share no common prefix at all; trying the SKU's own ingram name(s)
    // too still catches it.
    //
    // Real bug, confirmed against Gateway Properties' own "Microsoft 365
    // Business Premium (no Teams) (NCE COM MTH)" subscription: it
    // legitimately prefix-matches TWO real SKUs -- the correct, more
    // specific "Microsoft 365 Business Premium (no Teams)" AND the
    // plain, shorter "Microsoft 365 Business Premium" (itself a strict
    // prefix of the "(no Teams)" name) -- so the old "more than one
    // candidate = give up" rule treated a perfectly resolvable case as
    // ambiguous, leaving the subscription and its SKU in two separate,
    // never-merged rows (IM Licenses on one, M365 Licenses on the other,
    // neither showing the other's numbers). Now picks whichever
    // candidate's OWN matched prefix is longest (the most specific real
    // product name, not just the first/shortest one to match) -- only a
    // genuine tie at the same longest length (two equally-specific,
    // unrelated names) still returns null rather than guessing.
    function matchSkuByFriendlyNamePrefix(subName) {
      const lower = subName.trim().toLowerCase();
      let best = null; // { sku, length }
      let bestIsTie = false;
      for (const s of skus) {
        const prefixes = [s.productName, ...(s.ingramProductName || '').split('\n')]
          .map((p) => (p || '').trim().toLowerCase())
          .filter(Boolean);
        let longestForThisSku = -1;
        for (const prefix of prefixes) {
          if (!lower.startsWith(prefix)) continue;
          const remainder = lower.slice(prefix.length);
          // Same " with " exclusion as serviceRowNameStartsWithAny() above,
          // for the same reason (a "with Copilot" variant is a genuinely
          // different, separately-licensed product) -- kept in sync so a
          // subscription name can't merge into the wrong SKU here either.
          if (/^\s+and\s/.test(remainder) || /^\s*\+/.test(remainder) || /^\s+with\s/.test(remainder)) continue;
          if (prefix.length > longestForThisSku) longestForThisSku = prefix.length;
        }
        if (longestForThisSku < 0) continue;
        if (!best || longestForThisSku > best.length) {
          best = { sku: s, length: longestForThisSku };
          bestIsTie = false;
        } else if (longestForThisSku === best.length && s !== best.sku) {
          bestIsTie = true;
        }
      }
      return best && !bestIsTie ? best.sku : null;
    }

    // Strips that same trailing "(NCE ...)" qualifier back off again for
    // display -- by request, it's useful for matching but just clutter in
    // the table itself.
    function stripNceSuffix(name) {
      return (name || '').replace(/\s*\(NCE[^)]*\)\s*$/i, '').trim();
    }

    // groupKey -> { sku, subscriptions: [] } -- one entry per real
    // Microsoft product (AND, by request, per distinct Term/Billing
    // Period combination -- "only where the term / billing period
    // matches as well") this client either has an M365 SKU for, an
    // Ingram subscription for, or both. A plain product-name key alone
    // used to merge a Monthly subscription and a separate Annual one for
    // the SAME product into one row, whose own Term/Billing Period
    // column could then only show ONE of the two (picked arbitrarily)
    // next to the FULL combined license count -- misleading when the
    // two subscriptions don't carry the same number of licenses each.
    const groups = new Map();
    function groupFor(key, sku) {
      if (!groups.has(key)) groups.set(key, { sku: sku || null, subscriptions: [] });
      else if (sku && !groups.get(key).sku) groups.get(key).sku = sku;
      return groups.get(key);
    }
    // Raw term/billingPeriod (not the formatted display strings) --
    // blank when a subscription carries neither (kept in the SAME group
    // as any other blank-term subscription for that product, same as
    // before this change, rather than needlessly splitting on "no data"
    // alone).
    // Real bug, confirmed: sub.term/sub.billingPeriod are OBJECTS
    // ({type, duration} -- see formatPeriod()'s own comment further down
    // this file), not strings -- calling .trim() on them directly threw
    // a real TypeError inside buildClientCheckSummaryRows(), which is
    // exactly why Client Check Summary went completely blank and
    // Subscriptions' own "(failed to load licenses -- click to retry)"
    // kept firing: loadLicensesForClient() calls
    // activeRenderers.renderClientCheckSummary() inside its OWN try
    // block, so THIS crash was being caught by ITS catch handler and
    // misreported as a license-load failure, even though licenses
    // themselves loaded fine. formatPeriod() already turns this shape
    // into a plain display string safely -- reused here instead of
    // touching sub.term/sub.billingPeriod directly a second way.
    function termKeyFor(sub) {
      const term = formatPeriod(sub.term);
      const billing = formatPeriod(sub.billingPeriod);
      return term || billing ? `${term}|${billing}` : '';
    }
    // Every subscription decides its own group first (product + term)
    // -- a SKU is only pre-seeded into its OWN standalone group
    // afterward, and only when NO subscription claimed it at all, so a
    // SKU whose subscriptions split across two terms correctly ends up
    // attached to BOTH of those term-specific groups (each showing the
    // same real M365 Licenses/Consumed/Suspended numbers -- genuinely
    // not split by term on Microsoft's own side) instead of stranded in
    // a third, orphaned, subscription-less group of its own.
    const claimedSkus = new Set();
    for (const sub of subscriptions) {
      // NCE's own trailing "(NCE COM MTH)"/"(NCE COM ANN)" billing-term
      // qualifier is stripped here BEFORE matching, not just at display
      // time (stripNceSuffix() below was already doing this for display
      // only) -- confirmed against Gateway Properties' real "Microsoft
      // 365 Business Premium (no Teams) (NCE COM MTH)" subscription: with
      // the suffix still attached, this never hit ingramNameToSku's exact
      // match at all (the SKU's own ingram name carries no such suffix),
      // so it fell through to the fuzzy, ambiguity-prone prefix matcher
      // below for something that's actually an exact match once the
      // suffix this dashboard already knows to ignore is gone.
      const strippedName = stripNceSuffix(sub.name);
      const key = strippedName.trim().toLowerCase();
      if (!key) continue;
      const matchedSku = ingramNameToSku.get(key) || matchSkuByFriendlyNamePrefix(strippedName);
      const baseGroupKey = matchedSku ? matchedSku.productName || matchedSku.sku : sub.name;
      const tKey = termKeyFor(sub);
      const groupKey = tKey ? `${baseGroupKey}\u0000${tKey}` : baseGroupKey;
      groupFor(groupKey, matchedSku).subscriptions.push(sub);
      if (matchedSku) claimedSkus.add(matchedSku);
    }
    for (const sku of skus) {
      if (!claimedSkus.has(sku)) groupFor(sku.productName || sku.sku, sku);
    }

    const rows = [...groups.entries()].map(([groupKey, g]) => ({
      // Still the real Ingram subscription name(s) when there's a match
      // (joined, on the rare chance more than one real subscription landed
      // in the same group) -- only falls back to the Microsoft product
      // name itself when there's no Ingram side to show at all. The
      // trailing "(NCE ...)" billing-term qualifier (see
      // matchSkuByFriendlyNamePrefix()'s own comment on it) is stripped
      // here for DISPLAY only, by request -- the real sub.name used for
      // matching above is never touched. Deduped before joining -- two
      // distinct real subscriptions for the same product (e.g. an old
      // one still briefly active alongside its own renewal) can strip
      // down to the IDENTICAL display name, which should still only
      // show once.
      name: g.subscriptions.length > 0 ? [...new Set(g.subscriptions.map((s) => stripNceSuffix(s.name)))].join(' + ') : groupKey,
      subscriptions: g.subscriptions,
      sku: g.sku,
    }));
    rows.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    // Dropped entirely, by request -- a row with real numbers nowhere
    // EXCEPT Suspended isn't worth a line in the comparison (nothing to
    // actually check/reconcile: no IM subscription, no Autotask contract
    // match, nothing currently enabled or consumed in M365 -- just
    // leftover suspended licenses sitting on an otherwise-dead SKU).
    return rows.filter((row) => !isSuspendedOnlyRow(row));
  }

  function isSuspendedOnlyRow(row) {
    const sku = row.sku;
    if (!sku || !sku.suspended) return false;
    const licenseTotal = row.subscriptions.some((s) => s.licenseCount != null) ? row.subscriptions.reduce((n, s) => n + (s.licenseCount || 0), 0) : null;
    if (licenseTotal) return false;
    if (contractMatchesForSku(sku).length > 0) return false;
    if (sku.enabled) return false;
    if (sku.consumed) return false;
    return true;
  }

  function licenseTotalForRow(r) {
    return r.subscriptions.some((s) => s.licenseCount != null) ? r.subscriptions.reduce((n, s) => n + (s.licenseCount || 0), 0) : null;
  }

  // allRows is Array.map's own 3rd callback argument (the array being
  // mapped) -- renderClientCheckSummary() calls this as
  // `rows.map(clientCheckSummaryRowHtml)`, so it arrives for free, no
  // call-site change needed.
  function clientCheckSummaryRowHtml(row, _index, allRows) {
    const subs = row.subscriptions;
    // The one subscription whose own Term/Auto-Renewal/Renews/Expires
    // represents this row -- prefers an active one; arbitrary beyond that
    // (the rare case of more than one REAL subscription sharing one
    // Microsoft product, see buildClientCheckSummaryRows()'s own comment).
    const primarySub = subs.find((s) => s.status === 'active') || subs[0] || null;
    const sku = row.sku;
    const licenseTotal = licenseTotalForRow(row);
    // "Contract (AT)" -- the number of matching licenses/units on this
    // client's active Autotask contract(s) for this product, by request.
    // A single match shows its own plain number; more than one (i.e. the
    // same product billed across more than one real contract) shows each
    // contract's own count joined "NN / NN / NN", with a hover tooltip
    // listing which contract each number belongs to -- contractMatches is
    // already sorted by contractName, so the order here is stable.
    // Deliberately NOT scoped to this row's own Term/Billing Period --
    // tried that, but since M365 Licenses already always shows the FULL
    // cross-term total on every split row, a term-scoped Contract (AT)
    // never actually lines up with it either; showing the SAME full
    // breakdown on every split row (same as M365 Licenses) is the more
    // useful, less confusing version.
    const contractMatches = contractMatchesForSku(sku);
    // IM Licenses vs M365 Licenses vs Contract (AT), by request -- summed
    // ACROSS every term-split row for this same product ("ignoring
    // term"), not just this row's own partial count, since a row's own
    // partial IM total would never equal the full M365/Contract total
    // even when everything genuinely reconciles once all terms are added
    // back together.
    const siblingRows = sku ? (allRows || [row]).filter((r) => r.sku === sku) : [row];
    const imProductTotal = siblingRows.some((r) => licenseTotalForRow(r) !== null) ? siblingRows.reduce((n, r) => n + (licenseTotalForRow(r) || 0), 0) : null;
    const hasContractData = contractMatches.length > 0;
    const contractTotal = contractMatches.reduce((n, m) => n + m.units, 0);
    // Same idea as contractTotal, but using each match's own NEXT-period
    // units where known (falling back to its current units where not,
    // so a contract with no scheduled change just reproduces
    // contractTotal here rather than going null and losing the check).
    const contractNextPeriodTotal = hasContractData ? contractMatches.reduce((n, m) => n + (m.nextPeriodUnits ?? m.units), 0) : null;
    // By request: once a contract line has a known, DIFFERENT next-period
    // count (a scheduled change already entered in Autotask ahead of its
    // effective date), the comparison uses that NEXT-period total
    // instead of the current one -- the current one is expected to look
    // "off" by exactly the pending change in that case, so it's not the
    // number worth checking against IM/M365 any more.
    const usingNextPeriodTotal = hasContractData && contractNextPeriodTotal !== contractTotal;
    const contractComparisonTotal = usingNextPeriodTotal ? contractNextPeriodTotal : contractTotal;
    const knownTotals = [];
    if (imProductTotal !== null) knownTotals.push(imProductTotal);
    if (hasContractData) knownTotals.push(contractComparisonTotal);
    if (sku && sku.enabled !== null) knownTotals.push(sku.enabled);
    const threeWayMismatch = knownTotals.length > 1 && !knownTotals.every((v) => v === knownTotals[0]);
    // Each number's own "(NN)" (shown only when it differs from the
    // current count) is the count as at the start of that contract
    // line's NEXT billing period. When it's shown, IT (not the plain
    // current count beside it) is the one being compared above, so it's
    // the one that gets coloured -- red on a mismatch, green when all
    // three otherwise agree -- while the plain current count stays
    // default/grey either way. When there's no bracket at all, the plain
    // count IS the comparison, so it alone gets the red/not-red colour
    // instead. .cell-flag-red's own !important only applies to the <td>
    // itself, so it's safe to leave the OTHER number in a mismatched cell
    // with no color class at all -- it won't inherit red from the row.
    const contractCell =
      contractMatches.length === 0
        ? ''
        : `<span title="${escapeHtml(contractMatches.map((m) => `${m.contractName}: ${m.units}`).join('\n'))}">${contractMatches
            .map((m) => {
              const showBracket = m.nextPeriodUnits !== null && m.nextPeriodUnits !== m.units;
              const currentHtml = !showBracket && threeWayMismatch ? `<span class="cell-flag-red">${m.units}</span>` : String(m.units);
              const bracketHtml = showBracket
                ? ` <span class="${threeWayMismatch ? 'cell-flag-red' : 'cell-flag-green'}">(${m.nextPeriodUnits})</span>`
                : '';
              return `${currentHtml}${bracketHtml}`;
            })
            .join(' / ')}</span>`;
    // Enabled vs Consumed used to also flag a mismatch here (OR'd into
    // m365Mismatch below) -- removed, by request: this client's own real
    // M365 data always reports Consumed as 0, so that comparison was never
    // a real signal, just permanent noise shading every row red. The
    // Microsoft 365 Tenancy section's own table further down the page
    // keeps its own separate Enabled-vs-Consumed check unchanged -- this
    // only concerns Client Check Summary's own row shading/cell above.
    const m365Mismatch = threeWayMismatch;
    // Suspended deliberately NOT part of this -- "If any of the 3 (ignore
    // suspended) don't match... shade the row red", same --row-warn-bg
    // paler-red row shading this page's own M365 table already uses
    // (tr.row-no-mapping, for an unmapped SKU -- "flagged row, not a hard
    // error").
    // "[Suspended]" etc. after the Subscription name, by request, when
    // the M365 Tenancy side's own status is anything other than
    // "Enabled" -- same .cell-flag-blue colour (and same `!== 'Enabled'`
    // check) that table's own Status column already uses for this.
    const statusBadge = sku && sku.status && sku.status !== 'Enabled' ? ` <span class="cell-flag-blue">[${escapeHtml(sku.status)}]</span>` : '';
    // "[Check item name in contract]", by request -- when the Contract
    // count above came ENTIRELY from a Refund/Prorate-worded line with no
    // real sibling line to back it up (contractMatchesForSku()'s own
    // isAdjustmentOnly), there's no way to tell from the number alone
    // whether that's a genuine standing quantity (just oddly invoiced) or
    // leftover garbage from a real one-off refund -- this prompts a human
    // to go look at the real line in Autotask rather than trusting it
    // silently either way.
    const checkContractBadge = contractMatches.some((m) => m.isAdjustmentOnly)
      ? `<span class="cell-flag-orange chk-check-contract-badge" title="This Contract count came from a line whose own invoice description reads Refund/Prorate, with no other line to back it up -- go check the real item name on the contract in Autotask">[Check item name in contract]</span>`
      : '';
    // Renews and Expires merged into one column, by request -- whichever
    // one is actually the meaningful date for this subscription (Renews
    // when it auto-renews and a renewal date is known, Expires
    // otherwise), coloured green for a Renews date and red for an
    // Expires date so which one's showing is clear without needing two
    // separate columns.
    const renewsExpiresCell = !primarySub
      ? ''
      : primarySub.autoRenews && primarySub.renewalDate
        ? `<span class="cell-flag-green">${formatDate(primarySub.renewalDate)}</span>`
        : primarySub.expirationDate
          ? `<span class="cell-flag-red">${formatDate(primarySub.expirationDate)}</span>`
          : '';
    // If some of IM Licenses / Contract (AT) / M365 Licenses are blank and
    // others aren't, the populated ones go red -- by request, a half-
    // filled set is itself a flag, separate from the numeric mismatch
    // check above. Nothing red when all three are blank or all filled.
    const imBlank = licenseTotal === null;
    const contractBlank = contractMatches.length === 0;
    const m365Blank = !sku || sku.enabled === null || sku.enabled === undefined;
    const blankFlags = [imBlank, contractBlank, m365Blank];
    const mixedBlanks = blankFlags.some((b) => b) && blankFlags.some((b) => !b);
    const imRed = threeWayMismatch || (mixedBlanks && !imBlank);
    const contractRed = mixedBlanks && !contractBlank;
    const m365Red = m365Mismatch || (mixedBlanks && !m365Blank);
    return `
      <tr${m365Mismatch ? ' class="chk-summary-row-mismatch"' : ''}>
        <td>${escapeHtml(row.name || '')}${statusBadge}${checkContractBadge}</td>
        <td class="ticket-number${imRed ? ' cell-flag-red' : ''}">${licenseTotal ?? ''}</td>
        <td class="ticket-number${contractRed ? ' cell-flag-red' : ''}">${contractCell}</td>
        <td class="ticket-number${m365Red ? ' cell-flag-red' : ''}">${sku ? (sku.enabled ?? '') : ''}</td>
        <td class="ticket-number">${sku ? (sku.consumed ?? '') : ''}</td>
        <td class="ticket-number${sku && sku.suspended ? ' cell-flag-red' : ''}">${sku ? (sku.suspended ?? '') : ''}</td>
        <td class="ticket-number">${primarySub ? `${formatPeriod(primarySub.term)} / ${formatPeriod(primarySub.billingPeriod)}` : ''}</td>
        <td class="${primarySub ? (primarySub.autoRenews ? 'cell-flag-green' : 'cell-flag-red') : ''}">${primarySub ? (primarySub.autoRenews ? 'Yes' : 'No') : ''}</td>
        <td class="ticket-number">${renewsExpiresCell}</td>
      </tr>`;
  }

  // Tech Cover (Elite, Essentials, ...), by request -- a separate section
  // per tier, shown only when this client actually has a real Autotask
  // contract whose name STARTS WITH that tier's own prefix (checked
  // against Contract Services' own already-loaded rows, not re-fetched)
  // -- by request, not an exact match, so a real variant name (e.g. "Tech
  // Cover Elite Platinum") still counts. One shared parametrized
  // implementation across tiers -- everything below (the formula
  // identifiers, the Users/RMM counts) is the same client-wide data
  // regardless of which tier's contract lines are being compared against
  // it; Essentials uses the exact same [U*]/[D*]-style tags as Elite,
  // confirmed against a real contract (A Brave Life Ltd, Oct 2026).
  // `prefix` is already lower-cased by every call site below.
  function hasTechCoverContract(prefix) {
    return (lastServicesData?.byCompany || []).some((c) => c.rows.some((r) => (r.contractName || '').trim().toLowerCase().startsWith(prefix)));
  }

  // One row per real contract LINE, by request -- collapses a line that
  // got mid-month split into two period rows (same real issue/fix as
  // Contract (AT)'s own contractMatchesForSku(): a routine unit-count
  // change shouldn't show as an extra phantom row here either) down to
  // just its own most-recently-started period, keyed on the line's real
  // FK (contractServiceID/contractServiceBundleID) within each contract.
  function techCoverContractLines(prefix) {
    const linesByKey = new Map();
    for (const r of allServiceRows()) {
      if (!(r.contractName || '').trim().toLowerCase().startsWith(prefix)) continue;
      const lineKey = `${r.contractId}:${r.isBundle ? `bundle:${r.contractServiceBundleID}` : `service:${r.contractServiceID}`}`;
      const existing = linesByKey.get(lineKey);
      if (!existing || r.startDate > existing.startDate) linesByKey.set(lineKey, r);
    }
    return [...linesByKey.values()].sort((a, b) => (a.serviceItemName || '').localeCompare(b.serviceItemName || ''));
  }

  // The real Autotask data carries this tag in the Internal Description
  // field (confirmed live: "[U1+U2]", "Exch Online Users [U3+U4]",
  // "[DW-U1-U2]") -- extracted verbatim for the Tag column, by request,
  // not parsed there (the TC Calc column below is where it gets
  // interpreted as a formula instead).
  function bracketPart(text) {
    const m = /\[([^\]]*)\]/.exec(text || '');
    return m ? m[1] : '';
  }

  // Shared by the Tag-as-formula column (TC Calc) and the Licensed
  // Users/RMM table below, so both read the exact same underlying
  // counts. Each of u1-u4/w/s/n/o is a number once its own source has
  // loaded, or null while it hasn't -- same "each user counts once,
  // under their SMALLEST user_level" rule as the Licensed Users table
  // (a license with no user_level mapped is ignored when picking that
  // minimum). W is Desktop + Laptop combined, N is "Network Device", O
  // is everything else (deviceType is UNCONFIRMED against this
  // account's real live payload, same caveat renderDattoRmm()'s own
  // per-type grouping already carries).
  function computeTceCounts() {
    function userMinLevel(u) {
      const levels = (u.licenses || []).map((l) => l.userLevel).filter((lvl) => lvl !== null && lvl !== undefined);
      return levels.length > 0 ? Math.min(...levels) : null;
    }
    const userLevelCount = (level) => (lastM365UsersData ? lastM365UsersData.filter((u) => userMinLevel(u) === level).length : null);
    const devices = lastDattoData ? (lastDattoData.bySite || []).flatMap((s) => s.devices) : null;
    const w = devices ? devices.filter((d) => d.deviceType === 'Desktop' || d.deviceType === 'Laptop').length : null;
    const s = devices ? devices.filter((d) => d.deviceType === 'Server').length : null;
    const n = devices ? devices.filter((d) => d.deviceType === 'Network Device').length : null;
    const o = devices ? devices.length - w - s - n : null;
    // The users U1-U4/U* actually count (each with a real user level) --
    // Office:/Dept: identifiers filter within this same set, so
    // U*-Office:Home means "levelled users not at Home", consistent with
    // how U* itself is counted.
    const levelledUsers = lastM365UsersData ? lastM365UsersData.filter((u) => userMinLevel(u) !== null) : null;
    return { u1: userLevelCount(1), u2: userLevelCount(2), u3: userLevelCount(3), u4: userLevelCount(4), w, s, n, o, levelledUsers };
  }

  // TC Calc, by request ("give it a try") -- a real small formula
  // evaluator (recursive descent, standard +/- lowest, then */, then
  // Max()/Min()/parens/identifiers), not just a flat token sum. Real
  // confirmed formulas needed this: Kraftur's own tags are
  // "Max(U*/2,U1)" and "U* - Max(U*/2,U1)" -- a function call AND
  // division, not just +/-. An identifier is "DW"/"DS"/"DN"/"DO" (that
  // DRMM count), "D*" (all 4 DRMM counts summed), "U1".."U4" (that
  // licensed-user-level count), or "U*" (all 4 user levels summed).
  // Returns '' for a blank tag, an unrecognised identifier, or any
  // parse error (never guesses at a formula it can't fully understand),
  // or null if a recognised identifier's own underlying data (Users/
  // Datto) hasn't loaded yet -- null propagates through the whole
  // expression (can't compute ANY of it without that one piece).
  function resolveTceIdentifier(tok, counts) {
    const t = tok.toUpperCase();
    // Office:Home / Dept:Finance -- a count of the levelled users whose
    // M365 office/department matches the value after the colon (case-
    // insensitive, spaces inside the value allowed). The value may be
    // quoted (Dept:"Service/Generic Accounts") so a real office/
    // department name containing +-*/(), doesn't get mistaken for an
    // operator by the tokenizer below -- strip the quotes here before
    // comparing. A * at the start and/or end (only inside a quoted
    // value -- an unquoted one can't contain * at all, see the
    // tokenizer's allow-list) wildcards that end, by request, same
    // dashboard-wide convention as parseWildcard()'s own op/value split
    // (@dashboard/autotask-client): Dept:"Manager*" = starts with
    // "Manager" (e.g. "Manager", "Manager - Melbourne"); Dept:"*
    // Franchise" = ends with " Franchise"; Dept:"*Manager*" = contains
    // "Manager". No *, as before, means an exact match.
    if (t.startsWith('OFFICE:') || t.startsWith('DEPT:')) {
      if (counts.levelledUsers === null) return null;
      const isOffice = t.startsWith('OFFICE:');
      let want = tok.slice(isOffice ? 7 : 5).trim();
      if (want.length >= 2 && want.startsWith('"') && want.endsWith('"')) want = want.slice(1, -1).trim();
      want = want.toUpperCase();
      const field = (u) => ((isOffice ? u.office : u.department) || '').trim().toUpperCase();
      const startsWithStar = want.length > 1 && want.startsWith('*');
      const endsWithStar = want.length > 1 && want.endsWith('*');
      if (startsWithStar || endsWithStar) {
        let needle = want;
        if (startsWithStar) needle = needle.slice(1);
        if (endsWithStar) needle = needle.slice(0, -1);
        needle = needle.trim();
        if (startsWithStar && endsWithStar) return counts.levelledUsers.filter((u) => field(u).includes(needle)).length;
        if (endsWithStar) return counts.levelledUsers.filter((u) => field(u).startsWith(needle)).length;
        return counts.levelledUsers.filter((u) => field(u).endsWith(needle)).length;
      }
      return counts.levelledUsers.filter((u) => field(u) === want).length;
    }
    if (t === 'D*') return [counts.w, counts.s, counts.n, counts.o].some((x) => x === null) ? null : counts.w + counts.s + counts.n + counts.o;
    if (t === 'U*') return [counts.u1, counts.u2, counts.u3, counts.u4].some((x) => x === null) ? null : counts.u1 + counts.u2 + counts.u3 + counts.u4;
    if (t === 'DW') return counts.w;
    if (t === 'DS') return counts.s;
    if (t === 'DN') return counts.n;
    if (t === 'DO') return counts.o;
    if (t === 'U1') return counts.u1;
    if (t === 'U2') return counts.u2;
    if (t === 'U3') return counts.u3;
    if (t === 'U4') return counts.u4;
    return undefined; // unrecognised
  }
  // Tokenizes against an explicit allow-list (identifiers/function names/
  // numbers/parens/operators) rather than a generic letter pattern --
  // anything that doesn't cleanly tokenize this way (a typo, a genuinely
  // different convention) throws, which tcCalcForTag() below turns into
  // a blank cell instead of a wrong guess.
  function tokenizeTceFormula(text) {
    const s = text.trim();
    if (!s) return [];
    // Office:/Dept: values run up to the next operator, paren or comma,
    // so they can contain spaces ("Office:Head Office"). A quoted value
    // (Office:"Service/Generic Accounts", by request) instead runs to
    // the closing quote, so a real office/department name that itself
    // contains +-*/(), (e.g. a "-" or "/" in the name) isn't mistaken
    // for an operator -- the quoted alternative is tried first so it
    // wins over the unquoted one. Everything else is still an explicit
    // allow-list token.
    const re = /\s*(OFFICE:"[^"]*"|DEPT:"[^"]*"|OFFICE:[^+\-*/(),]+|DEPT:[^+\-*/(),]+|DW|DS|DN|DO|D\*|U1|U2|U3|U4|U\*|MAX|MIN|\d+(?:\.\d+)?|[()+\-*/,])\s*/gi;
    const tokens = [];
    let pos = 0;
    while (pos < s.length) {
      re.lastIndex = pos;
      const m = re.exec(s);
      if (!m || m.index !== pos) throw new Error('unrecognised text in formula');
      tokens.push(m[1].trim());
      pos = re.lastIndex;
    }
    return tokens;
  }
  // Standard recursive-descent precedence: expr (+/-) over term (*//)
  // over factor (a number, an identifier, Max(...)/Min(...), a
  // parenthesized expr, or a unary minus). null short-circuits through
  // every combine() -- a sub-expression that can't be computed yet
  // means the WHOLE formula can't be, not a guessed partial answer.
  function evaluateTceFormula(tokens, counts) {
    let pos = 0;
    const peek = () => tokens[pos];
    const combine = (a, b, fn) => (a === null || b === null ? null : fn(a, b));
    function parseExpr() {
      let value = parseTerm();
      while (peek() === '+' || peek() === '-') {
        const op = tokens[pos++];
        value = combine(value, parseTerm(), op === '+' ? (a, b) => a + b : (a, b) => a - b);
      }
      return value;
    }
    function parseTerm() {
      let value = parseFactor();
      while (peek() === '*' || peek() === '/') {
        const op = tokens[pos++];
        // Division rounds UP to the nearest whole number, by request
        // -- Math.ceil, not a plain a/b (e.g. U*/2 for an odd U* total
        // shouldn't leave a .5 in the result).
        value = combine(value, parseFactor(), op === '*' ? (a, b) => a * b : (a, b) => Math.ceil(a / b));
      }
      return value;
    }
    function parseFactor() {
      const tok = peek();
      if (tok === undefined) throw new Error('unexpected end of formula');
      if (tok === '-') {
        pos++;
        const v = parseFactor();
        return v === null ? null : -v;
      }
      if (tok === '(') {
        pos++;
        const v = parseExpr();
        if (tokens[pos++] !== ')') throw new Error('expected )');
        return v;
      }
      if (/^(MAX|MIN)$/i.test(tok)) {
        const fn = tok.toUpperCase();
        pos++;
        if (tokens[pos++] !== '(') throw new Error('expected ( after ' + fn);
        const args = [parseExpr()];
        while (peek() === ',') {
          pos++;
          args.push(parseExpr());
        }
        if (tokens[pos++] !== ')') throw new Error('expected )');
        if (args.some((a) => a === null)) return null;
        return fn === 'MAX' ? Math.max(...args) : Math.min(...args);
      }
      if (/^\d+(\.\d+)?$/.test(tok)) {
        pos++;
        return Number(tok);
      }
      const v = resolveTceIdentifier(tok, counts);
      if (v === undefined) throw new Error('unrecognised identifier ' + tok);
      pos++;
      return v;
    }
    const result = parseExpr();
    if (pos !== tokens.length) throw new Error('unexpected trailing tokens');
    return result;
  }
  function tcCalcForTag(tag, counts) {
    const bracket = bracketPart(tag).trim();
    if (!bracket) return '';
    try {
      const tokens = tokenizeTceFormula(bracket);
      if (tokens.length === 0) return '';
      return evaluateTceFormula(tokens, counts);
    } catch {
      return ''; // couldn't parse/resolve this formula -- never guess
    }
  }

  // Tech Cover Essentials-only fallback, by request -- these real
  // Essentials service items are ALWAYS treated as the given tag even
  // when this particular contract line has no real tag typed into its
  // own Internal Description yet, unlike Elite (where every line needs
  // its own real tag, no safe universal default exists there). Exact
  // match (trimmed/case-insensitive) against the real Autotask catalog
  // item names, not a prefix/contains match -- deliberately narrow so a
  // different, unanticipated Essentials line is never silently guessed
  // at.
  const ESSENTIALS_DEFAULT_TAGS = {
    'kaseya 365 endpoint': 'D*',
    'kaseya 365 user': 'U*',
    'kaseya 365 user & endpoint bundle': 'U*',
  };
  function essentialsDefaultTag(serviceItemName) {
    return ESSENTIALS_DEFAULT_TAGS[(serviceItemName || '').trim().toLowerCase()] || null;
  }

  // "... Bundle CREDIT" lines, by request -- always treated as matching
  // whatever the real "... Bundle" line on the SAME contract currently
  // shows for Contract (its nextPeriodUnits/units), never computed via a
  // formula of its own -- a credit line's whole job is to cancel out the
  // paired bundle line 1:1, so comparing it against anything else would
  // be comparing it to the wrong thing. Exact names, same reasoning as
  // ESSENTIALS_DEFAULT_TAGS above.
  const ESSENTIALS_BUNDLE_NAME = 'kaseya 365 user & endpoint bundle';
  const ESSENTIALS_BUNDLE_CREDIT_NAME = 'kaseya 365 user & endpoint bundle credit';

  function techCoverLinesTableHtml(prefix, label) {
    const lines = techCoverContractLines(prefix);
    if (lines.length === 0) return `<p class="status">No active ${escapeHtml(label)} contract lines found.</p>`;
    const counts = computeTceCounts();
    // Keyed by contractId, not just "the first bundle line found" -- these
    // lines can span several real clients/contracts when this table
    // covers more than one company.
    const bundleContractCountByContractId = new Map();
    for (const r of lines) {
      if ((r.serviceItemName || '').trim().toLowerCase() === ESSENTIALS_BUNDLE_NAME) {
        bundleContractCountByContractId.set(r.contractId, r.nextPeriodUnits ?? r.units);
      }
    }
    const rows = lines
      .map((r) => {
        const isBundleCredit = prefix === 'tech cover essentials' && (r.serviceItemName || '').trim().toLowerCase() === ESSENTIALS_BUNDLE_CREDIT_NAME;
        const realTag = bracketPart(r.internalDescription);
        const defaultTag = !isBundleCredit && prefix === 'tech cover essentials' && !realTag ? essentialsDefaultTag(r.serviceItemName) : null;
        // No bundle line found on this same contract for a CREDIT line ->
        // '' (nothing to compare against), same as "no formula at all"
        // below -- never Not Yet Loaded, this isn't an async-loading gap.
        const calc = isBundleCredit
          ? bundleContractCountByContractId.has(r.contractId)
            ? bundleContractCountByContractId.get(r.contractId)
            : ''
          : tcCalcForTag(realTag ? r.internalDescription : defaultTag ? `[${defaultTag}]` : '', counts);
        // Contract shows the NEXT period's count when one's known, by
        // request -- only falling back to the current count when
        // there's no next-period value at all. Unit Price/Total are
        // deliberately untouched -- those are the real CURRENT billing
        // amounts, not a hypothetical future one.
        const contractCount = r.nextPeriodUnits ?? r.units;
        // Bold red on BOTH cells when they genuinely disagree, by
        // request -- only when calc resolved to a real number (never
        // for '' -- no formula to compare -- or null -- not yet loaded,
        // nothing to compare against either). Compared against the SAME
        // value Contract actually displays, so the highlight always
        // matches what's on screen.
        const mismatch = typeof calc === 'number' && calc !== contractCount;
        const mismatchClass = mismatch ? ' cell-flag-red' : '';
        // "Update" button, by request -- same real action as the Contracts
        // section's own pencil-icon adjustment (openAdjustUnitsModal(),
        // same ContractServiceAdjustment write, same Contract Manager-only
        // gate), just pre-filled with the sign/amount that would actually
        // fix this mismatch (never shown when there's nothing to fix, or
        // for anyone who couldn't use the pencil either). A green pill
        // (.chk-tce-update-btn below), by request -- "more visible than a
        // pencil".
        const updateCell =
          lastServicesData?.isManager && mismatch
            ? (() => {
                const delta = calc - contractCount;
                const sign = delta > 0 ? 1 : -1;
                const unitsAmount = Math.abs(delta);
                return `<button type="button" class="button-link button-link--small chk-tce-update-btn" data-tc-prefix="${escapeHtml(prefix)}" data-unit-id="${escapeHtml(String(r.id))}" data-is-bundle="${r.isBundle ? '1' : '0'}" data-sign="${sign}" data-units-amount="${unitsAmount}" title="${sign === 1 ? 'Add' : 'Remove'} ${unitsAmount} to match TC Calc (${calc})">Update</button>`;
              })()
            : '';
        // Bold red, by request -- same .text-highlight-red class used
        // dashboard-wide for this exact shade, not a new one-off. Two
        // distinct blank states: null is "still waiting on Users/Datto to
        // load" (Not Yet Loaded); '' is "no tag, no default, nothing to
        // calculate at all" ([No Calc]) -- genuinely different reasons,
        // so each gets its own message rather than one generic blank.
        const calcCell =
          calc === null
            ? '<span class="text-highlight-red">Not Yet Loaded</span>'
            : calc === ''
              ? '<span class="text-highlight-red">[No Calc]</span>'
              : calc;
        // A defaulted tag (no real one set on the contract line) shows
        // italic with a tooltip, so it never reads as if Autotask itself
        // carries this tag.
        const tagCell = isBundleCredit
          ? `<i class="inline-subtext" title="Always matches the paired &quot;Kaseya 365 User &amp; Endpoint Bundle&quot; line on this contract">= Bundle</i>`
          : realTag
            ? escapeHtml(realTag)
            : defaultTag
              ? `<i class="inline-subtext" title="No tag set on this contract line -- defaulted for this known Tech Cover Essentials service item">${escapeHtml(defaultTag)}</i>`
              : '';
        return `
      <tr>
        <td>${escapeHtml(r.serviceItemName || '')}</td>
        <td>${tagCell}</td>
        <td class="ticket-number${mismatchClass}">${calcCell}</td>
        <td class="ticket-number${mismatchClass}">${contractCount ?? ''}</td>
        <td class="ticket-number">${formatPrice(perItem(r.price, r.units))}</td>
        <td class="ticket-number">${formatPrice(r.price)}</td>
        <td>${updateCell}</td>
      </tr>`;
      })
      .join('');
    // Link to the real Tech Cover contract itself, by request -- next to
    // the Service Name header, not its own column (every line here
    // belongs to the same one contract, so there's nothing per-row to
    // show). Labelled plainly "Contract", never the real contract name
    // (that column further along already uses "Contract" for the
    // count) -- same real deep-link + "open a positioned window"
    // convention contractLink() below uses, off the first line's own
    // already-loaded r.contractUrl rather than a fresh fetch.
    const contractUrl = lines[0]?.contractUrl;
    // .chk-tce-contract-link overrides this table's own dashboard-wide
    // th { text-transform: uppercase } for just this link, by request --
    // "Contract" stays plain mixed-case rather than reading as "CONTRACT"
    // like the rest of the header row.
    const contractHeaderLink = contractUrl
      ? ` - <a href="${escapeHtml(contractUrl)}" target="_blank" rel="noopener noreferrer" class="chk-tce-contract-link" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">Contract</a>`
      : '';
    return `
      <table class="chk-tce-lines-table">
        <thead><tr class="shaded-row"><th>Service Name${contractHeaderLink}</th><th>Tag</th><th>TC Calc</th><th>Contract</th><th>Unit Price</th><th>Total</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  // Licensed Users reads whatever "Show Users" (Microsoft 365 Tenancy's
  // own lazy toggle) has already loaded -- by request, this section
  // never fires that fetch on its own, so it shows a prompt instead of a
  // number until someone's actually clicked that button this search.
  // Shared across every Tech Cover tier's own section (Elite, Essentials,
  // ...) -- these are the client's real total Users/RMM counts, not
  // anything specific to one tier's own contract lines.
  function techCoverUsersRmmTableHtml() {
    const counts = computeTceCounts();
    // A real button, by request ("avoid having to scroll down" to the
    // real Show Users button further down the page in Microsoft 365
    // Tenancy) -- wired in wireTechCoverShowUsersButtons() below to just
    // click that SAME real button rather than duplicating its fetch/
    // toggle logic here. Only shown once that real button actually
    // exists (Microsoft 365 Tenancy's own search has resolved) -- by
    // request, before that it's a disabled grey "Wait" instead, since
    // there's nothing yet for it to click.
    const usersToggleReady = !!document.querySelector('.chk-m365-users-toggle');
    const usersNotLoadedHtml = usersToggleReady
      ? '<button type="button" class="button-link button-link--small chk-tce-show-users-btn">Load User Counts</button>'
      : '<button type="button" class="button-link button-link--small chk-tce-wait-btn" disabled>Wait</button>';
    // Bold red, by request -- same .text-highlight-red class/wording as
    // the TC Calc column's own "Not Yet Loaded" state, not a new one-off.
    const dattoNotLoadedHtml = '<span class="text-highlight-red">Not Yet Loaded</span>';
    // "N1/N2/N3/N4 = total", by request -- the slash-joined breakdown
    // PLUS the sum of all of them (U* -- "any time you see U*, that's
    // all the U's added together"), one combined row/prompt rather than
    // 4 separate ones.
    function breakdownCell(values, notLoadedHtml) {
      if (values.some((v) => v === null)) return notLoadedHtml;
      return `${values.join(' | ')} = ${values.reduce((a, b) => a + b, 0)}`;
    }
    const licensedUsersCell = breakdownCell([counts.u1, counts.u2, counts.u3, counts.u4], usersNotLoadedHtml);
    const rmmCell = breakdownCell([counts.w, counts.s, counts.n, counts.o], dattoNotLoadedHtml);
    return `
      <table class="chk-tce-table">
        <thead><tr class="shaded-row"><th>Source</th><th>Metric</th><th>Count</th></tr></thead>
        <tbody>
          <tr><td>Users-M365</td><td>Licensed Users</td><td class="ticket-number">${licensedUsersCell}</td></tr>
          <tr><td>DRMM</td><td>W/S/N/O</td><td class="ticket-number">${rmmCell}</td></tr>
        </tbody>
      </table>
    `;
  }

  // One Tech Cover tier's whole section -- `prefix` is the lower-cased
  // contract-name prefix to match (hasTechCoverContract/
  // techCoverContractLines above), `label` is the real display name
  // ("Tech Cover Elite", "Tech Cover Essentials", ...) used in the
  // heading and the lines table's own "nothing found" message.
  function techCoverSectionHtml(label, prefix) {
    if (!hasTechCoverContract(prefix)) return '';
    // Same heading format as Client Check Summary's own (h2.chk-section-
    // heading, not the smaller section-heading--nav style this used
    // before), by request -- including an inline orange status span the
    // same way that heading's own "Loading Microsoft 365 Tenancy..."
    // does, shown here while ANY of TC Calc's own underlying counts
    // (Users/Datto) hasn't loaded yet.
    const counts = computeTceCounts();
    const stillCalculating = Object.values(counts).some((v) => v === null);
    const calculatingBadge = stillCalculating ? ' <span class="status loading chk-tce-calculating">Calculating TC Calc values...</span>' : '';
    // Two columns for the Users/RMM table alongside the shaded grey
    // notes box, same layout as before; the per-line table sits on its
    // own row above both, since it can run to several real lines.
    return `
      <h2 class="chk-section-heading">${escapeHtml(label)} Check Summary${calculatingBadge}</h2>
      ${techCoverLinesTableHtml(prefix, label)}
      <div class="chk-tce-columns">
        ${techCoverUsersRmmTableHtml()}
        <div class="chk-tce-notes">
          <p><u><b>Calculations based on Microsoft allocated licenses and Datto RMM Devices</b></u></p>
          <p>Contract Counts are for Next Period</p>
          <p><strong>USERS:</strong> <span class="text-highlight-orange">U1:</span>Premium,Standard,Office E3 | <span class="text-highlight-orange">U2:</span>Basic | <span class="text-highlight-orange">U3:</span>Exch Online | <span class="text-highlight-orange">U4:</span>F3 = <span class="text-highlight-orange">U*:</span>All</p>
          <p><strong>DRMM:</strong> <span class="text-highlight-orange">DW:</span>Workstation | <span class="text-highlight-orange">DS:</span>Server | <span class="text-highlight-orange">DN:</span>Network | <span class="text-highlight-orange">DO:</span>Other = <span class="text-highlight-orange">D*:</span>All</p>
          <p><strong>OTHER:</strong> <span class="text-highlight-orange">Dept:*</span> | <span class="text-highlight-orange">Office:*</span> = Free text fields</p>
        </div>
      </div>
    `;
  }

  // True only for an end date that has ALREADY PASSED, within the last 13
  // calendar months -- both bounds matter: confirmed against real data
  // (A Brave Life Ltd's own "Annual Antivirus" contract) that an Inactive
  // contract's endDate can sit years in the FUTURE (Autotask leaves the
  // originally-scheduled end date in place for an early-terminated
  // contract, rather than rewriting it to the real termination date), so
  // a one-sided "not too long ago" check alone would wrongly show a
  // contract that hasn't even ended yet. An Active one is never checked
  // against this at all (see otherContractsSectionHtml() below).
  function endedWithinLast13Months(endDate) {
    if (!endDate) return false;
    const end = new Date(endDate);
    const now = new Date();
    const cutoff = new Date();
    cutoff.setUTCMonth(cutoff.getUTCMonth() - 13);
    return end >= cutoff && end <= now;
  }

  // "T&M *" contracts, by request -- never shown Inactive at all, even
  // one that ended recently (unlike every other contract here, see
  // isVisibleOtherContract() below) -- an Adhoc/Time & Materials
  // contract that's finished is just done, not something worth a recent-
  // activity exception for.
  function isTMContract(contractName) {
    return (contractName || '').trim().toLowerCase().startsWith('t&m');
  }

  // Active always shows; an Inactive one shows only if it ended within
  // the last 13 months (endedWithinLast13Months above) -- EXCEPT a
  // "T&M *" contract, which only ever shows when Active (isTMContract
  // above), by request.
  function isVisibleOtherContract(c) {
    if (c.statusCode === 1) return true;
    if (isTMContract(c.contractName)) return false;
    return endedWithinLast13Months(c.endDate);
  }

  // Contract Name links straight to the real Autotask contract, by
  // request -- same deep-link URL (contract-services/server.js's own
  // buildOtherContracts(), via getContractUrl()) and same "open a real
  // separate positioned window, not just a new tab" convention this
  // page's own Contracts table already uses (contractLink() below) --
  // plain text if, for whatever reason, no URL came back.
  function otherContractNameHtml(c) {
    const label = escapeHtml(c.contractName);
    if (!c.contractUrl) return label;
    return `<a href="${escapeHtml(c.contractUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>`;
  }

  // "Other Contracts" box, by request -- sits next to the Tech Cover
  // Check Summary section(s) above, listing every OTHER real contract on
  // this client (contract-services/server.js's own buildOtherContracts()
  // has already dropped the Tech Cover ones, loaded via
  // loadOtherContracts() the moment Services resolves a company). Contract
  // Name, Comment (PO) (the contract's own real Autotask
  // purchaseOrderNumber field, by request), Status, and End Date --
  // legend-sized text (.chk-other-contracts-box), same "supporting
  // context, not the main table" treatment as the Calculations box.
  function otherContractsSectionHtml() {
    if (!lastServicesData) return '';
    if (!lastOtherContractsData) {
      return `
        <h2 class="chk-section-heading">Other Contracts</h2>
        <div class="chk-other-contracts-box"><p class="status">Loading...</p></div>
      `;
    }
    const visible = lastOtherContractsData.contracts.filter(isVisibleOtherContract);
    const rows = visible.length
      ? visible
          .map(
            (c) => `
      <tr>
        <td>${otherContractNameHtml(c)}</td>
        <td>${escapeHtml(c.purchaseOrderNumber || '')}</td>
        <td${c.statusCode !== 1 ? ' class="cell-flag-red"' : ''}>${escapeHtml(c.status)}</td>
        <td>${formatServiceDate(c.endDate)}</td>
      </tr>`
          )
          .join('')
      : '<tr><td colspan="4">No other contracts found.</td></tr>';
    return `
      <h2 class="chk-section-heading">Other Contracts</h2>
      <div class="chk-other-contracts-box">
        <table class="chk-other-contracts-table">
          <thead><tr class="shaded-row"><th>Contract Name</th><th>Comment (PO)</th><th>Status</th><th>End Date</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  // Every Tech Cover tier this section covers, in display order -- add a
  // new tier here (label + its contract-name prefix, already lower-cased)
  // and both Check Summary sections and the formula/Users-RMM machinery
  // above are reused automatically, no other code needs to change.
  const TECH_COVER_TIERS = [
    { label: 'Tech Cover Elite', prefix: 'tech cover elite' },
    { label: 'Tech Cover Essentials', prefix: 'tech cover essentials' },
  ];

  // The Tech Cover lines table's own "Update" button -- same real row
  // lookup shape as wireServiceRowActions() above (id + isBundle, since
  // `id` alone is shared across two different Autotask entity types), just
  // re-derived from techCoverContractLines(prefix) rather than a `group`
  // already in scope, since this button can live in either tier's own
  // section. Re-running that function here is cheap (same already-loaded
  // lastServicesData/allServiceRows(), no re-fetch) and keeps this in sync
  // with whatever's actually on screen without threading the array through.
  function wireTechCoverUpdateButtons(container) {
    container.querySelectorAll('.chk-tce-update-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prefix = btn.dataset.tcPrefix;
        const unitId = btn.dataset.unitId;
        const isBundle = btn.dataset.isBundle === '1';
        const row = techCoverContractLines(prefix).find((r) => String(r.id) === unitId && !!r.isBundle === isBundle);
        if (!row) return;
        openAdjustUnitsModal(row, { sign: Number(btn.dataset.sign), unitsAmount: Number(btn.dataset.unitsAmount) }, btn);
      });
    });
  }

  // The Licensed Users table's own "Show Users" button -- just clicks the
  // real .chk-m365-users-toggle button down in Microsoft 365 Tenancy
  // (rebuilt fresh on every M365 search, so it's looked up live here
  // rather than cached), reusing its own fetch/toggle logic unchanged. A
  // no-op if that section hasn't rendered at all yet (e.g. no M365 match
  // for this client) -- nothing to click, by design never an error.
  // By request, this button is only ever about getting the COUNTS loaded
  // for Tech Cover's own table -- it shouldn't also leave the real user
  // list sitting open down in Microsoft 365 Tenancy, so once that first
  // click's own fetch finishes, a second click immediately closes it
  // again (that toggle's own handler already treats a second click, once
  // loaded, as "just flip hidden" -- see renderM365Tenancy()). Waits for
  // the real toggle's own `disabled` flag to clear (set/cleared
  // synchronously around its fetch) rather than guessing a delay. This
  // button only ever renders while that data is still unloaded (see
  // techCoverUsersRmmTableHtml() above), so the first click always hits
  // that toggle's own "not yet loaded" branch -- never the plain
  // show/hide one a later click would.
  function wireTechCoverShowUsersButtons(container) {
    container.querySelectorAll('.chk-tce-show-users-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const usersToggle = document.querySelector('.chk-m365-users-toggle');
        if (!usersToggle) return;
        usersToggle.click();
        while (usersToggle.disabled) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        // Only close it back up if the load actually succeeded (that
        // toggle's own text flips to "Hide Users (...)" on success) --
        // on a failed fetch there's nothing loaded to hide, and clicking
        // again would just retry instead of closing anything.
        if (usersToggle.textContent.startsWith('Hide')) {
          usersToggle.click();
        }
      });
    });
  }

  // "Refresh" button, by request -- re-fetches just Services and Datto
  // RMM (the two live sources Tech Cover's own TC Calc compares against),
  // not the whole page's worth of searches. Not awaited/no manual button
  // reset here -- same "fire and forget, each load re-renders the Summary
  // on its own completion" convention loadOtherContracts() above already
  // follows; loadServices() already does this itself, and loadDattoRmm()
  // now does too (see its own comment), so the very next render rebuilds
  // this button fresh (re-enabled) regardless of which of the two
  // finishes last.
  function wireTechCoverRefreshButton(container) {
    container.querySelectorAll('.chk-tce-refresh-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        btn.disabled = true;
        btn.textContent = 'Refreshing...';
        loadServices(autotaskClientInput.value.trim(), exactClientInput.checked, monthInput.value);
        loadDattoRmm(effectiveDattoSiteValue, true, exactDattoSiteInput.checked);
      });
    });
  }

  // Matched against the row's own RENDERED text (every column, tags
  // stripped) rather than re-deriving a separate searchable string from
  // row's raw fields -- guarantees the filter can never drift out of sync
  // with what's actually shown (a new column added to
  // clientCheckSummaryRowHtml() later is automatically filterable too,
  // with no second place to update).
  function renderClientCheckSummary() {
    const rows = buildClientCheckSummaryRows();
    // One section per tier this client actually has a contract for (most
    // clients have none or one; nothing stops a client having both),
    // stacked and joined with the same divider the main table already
    // uses below. Other Contracts, by request, sits BESIDE this whole
    // Tech Cover block (one flex row) rather than stacked under it --
    // but only when there's actually a Tech Cover block to sit beside;
    // with none, it just renders full-width on its own, same as before.
    const techCoverTierHtml = TECH_COVER_TIERS.map((t) => techCoverSectionHtml(t.label, t.prefix)).filter(Boolean);
    // Neither tier matched -- by request, a heading-only red flag ("No
    // Tech Cover Contract", .chk-section-heading--alert) rather than no
    // Tech Cover block at all, so Other Contracts still has something to
    // sit beside and this client's own lack of cover is visible, not
    // just silently absent. Only once Services has actually resolved a
    // company (lastServicesData) -- before that there's nothing to
    // report yet, same gating otherContractsSectionHtml() below uses.
    let techCoverHtml = techCoverTierHtml.length
      ? techCoverTierHtml.join('<hr class="chk-box-divider" />')
      : lastServicesData
        ? '<h2 class="chk-section-heading chk-section-heading--alert">No Tech Cover Contract</h2>'
        : '';
    // Refresh just THIS section, by request -- re-fetches only Services
    // (contract lines/Contract column) and Datto RMM (W/S/N/O counts),
    // the two live sources TC Calc actually compares against, without
    // re-running Orders/Subscriptions/M365 Tenancy's own full search.
    // One shared button above both tiers (not one each) since a single
    // refresh updates whichever tier(s) are showing at once. Same spot
    // whether there's a real Tech Cover contract or just the "No Tech
    // Cover Contract" flag -- refreshing is just as useful either way
    // (e.g. checking whether a contract just got added). Inlined onto
    // the heading's own line (after its text and any "Calculating..."
    // badge), by request, rather than sat above it on its own line --
    // `replace` only ever touches the FIRST `</h2>` in the block, which
    // is always this one shared heading (the first tier's own, or the
    // "No Tech Cover Contract" fallback -- never a later tier's).
    if (techCoverHtml) {
      techCoverHtml = techCoverHtml.replace(
        '</h2>',
        ' <button type="button" class="button-link button-link--small chk-tce-refresh-btn">&#8635; Refresh</button></h2>'
      );
    }
    const otherContractsHtml = otherContractsSectionHtml();
    let tceHtml;
    if (techCoverHtml && otherContractsHtml) {
      tceHtml = `
        <div class="chk-summary-side-by-side">
          <div class="chk-summary-side-by-side-tc">${techCoverHtml}</div>
          <div class="chk-summary-side-by-side-other">${otherContractsHtml}</div>
        </div>
      `;
    } else {
      tceHtml = techCoverHtml || otherContractsHtml;
    }
    if (rows.length === 0) {
      summaryResultsEl.innerHTML = tceHtml;
      wireTechCoverUpdateButtons(summaryResultsEl);
      wireTechCoverShowUsersButtons(summaryResultsEl);
      wireTechCoverRefreshButton(summaryResultsEl);
      summaryStatusEl.hidden = false;
      summaryStatusEl.className = 'status';
      summaryStatusEl.textContent =
        lastSubscriptionsData || lastM365Data
          ? 'No comparable Ingram Subscriptions / Microsoft 365 Tenancy data found.'
          : 'Search above to see a combined Ingram Subscriptions / Microsoft 365 Tenancy comparison.';
      return;
    }
    summaryStatusEl.hidden = true;
    summaryResultsEl.innerHTML = `
      <table class="chk-summary-table">
        <thead>
          <tr class="shaded-row">
            <th>Subscription</th><th>IM Licenses</th><th>Contract</th><th>M365 Licenses</th><th>Consumed</th><th>Suspended</th>
            <th>Term / Billing Period</th><th>Auto-Renewal</th><th>Renews / Expires</th>
          </tr>
        </thead>
        <tbody>${rows.map(clientCheckSummaryRowHtml).join('')}</tbody>
      </table>
      ${excludedAdjustmentLinesHtml()}
      ${tceHtml ? `<hr class="chk-box-divider" />${tceHtml}` : ''}
    `;
    wireTechCoverUpdateButtons(summaryResultsEl);
    wireTechCoverShowUsersButtons(summaryResultsEl);
    wireTechCoverRefreshButton(summaryResultsEl);
  }

  // ---------------------------------------------------------------------
  // Section 1 -- Orders (Contract Checks, read-only)
  // ---------------------------------------------------------------------

  async function loadOrders(client, since) {
    ordersStatusEl.hidden = false;
    ordersSummaryEl.hidden = true;
    ordersResultsEl.innerHTML = '';
    lastOrdersData = null;
    // No confirmed Ingram Client (see effectiveValue() above) -- by
    // request, this page no longer falls back to a fuzzy search here;
    // skips the fetch entirely rather than guessing.
    if (!client) {
      ordersStatusEl.className = 'status';
      ordersStatusEl.textContent = 'No confirmed Ingram Client match for this company -- enter one above to see orders.';
      activeRenderers.renderClientCheckSummary();
      ordersSettled = true;
      updateClientLabel();
      return;
    }
    ordersInFlight = true;
    activeRenderers.setOrdersLoading(client);
    try {
      const params = new URLSearchParams({ client, since });
      const data = await fetchJson(`/api/check-client/orders?${params.toString()}`, 'GET');
      lastOrdersData = data;
      activeRenderers.renderOrders(data);
    } catch (err) {
      activeRenderers.renderOrdersError(err.message);
    } finally {
      ordersInFlight = false;
      ordersSettled = true;
      updateClientLabel();
    }
  }

  // Split out of loadOrders() so mount() below can call it directly too,
  // to resume into the same look when returning to a tab whose load is
  // still running -- see searchInFlight's own comment up top.
  function setOrdersLoading(client) {
    ordersStatusEl.hidden = false;
    ordersStatusEl.className = 'status loading';
    ordersStatusEl.textContent = `Loading orders for "${client}"...`;
    ordersSummaryEl.hidden = true;
    ordersResultsEl.innerHTML = '';
  }

  function renderOrdersError(message) {
    ordersStatusEl.hidden = false;
    ordersStatusEl.className = 'status error';
    ordersStatusEl.textContent = `Error: ${message}`;
  }

  function renderOrders(data) {
    updateClientLabel();
    ordersStatusEl.hidden = true;
    const statusBreakdown = Object.entries(data.statusCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${count} ${capitalize(status)}`)
      .join(', ');
    ordersSummaryEl.hidden = false;
    ordersSummaryEl.innerHTML = `<strong>${data.totalCount}</strong> order${data.totalCount === 1 ? '' : 's'} (${statusBreakdown}) across ${data.byClient.length} client${data.byClient.length === 1 ? '' : 's'} since ${data.sinceDate}`;

    ordersResultsEl.innerHTML = '';
    if (data.byClient.length === 0) {
      ordersResultsEl.innerHTML = '<p class="status">No orders found.</p>';
      return;
    }
    for (const client of data.byClient) {
      const groupEl = document.createElement('div');
      groupEl.className = 'resource-group';

      const header = document.createElement('div');
      header.className = 'resource-group-header';
      header.innerHTML = `<span>${escapeHtml(client.clientName || '(unknown)')}</span>`;
      groupEl.appendChild(header);

      const table = document.createElement('table');
      table.className = 'contract-checks-table';
      table.innerHTML = `
        <thead>
          <tr>
            <th>Order #</th><th>Type</th><th>Status</th><th>Created</th><th>Provisioned</th>
            <th>PO #</th><th>Product</th><th>Licenses</th>
            ${TOGGLE_COLUMNS.filter((c) => c.field !== 'all_done')
              .map((c) => `<th>${escapeHtml(c.label)}</th>`)
              .join('')}
            <th>Info</th><th>DONE</th>
          </tr>
        </thead>
        <tbody>${orderRowsHtml(client.orders)}</tbody>
      `;
      groupEl.appendChild(table);
      ordersResultsEl.appendChild(groupEl);
      wireOrderRowActions(groupEl);
    }
  }

  // Read-only variant of Contract Checks' own orderRowsHtml() -- no leading
  // row-select column (no bulk update, by request), every toggle checkbox
  // disabled with no change listener, PO # edit pencil dropped (nothing
  // here is editable). The PO#/ticket link itself stays -- opening Autotask
  // is navigation, not an edit.
  function orderRowsHtml(orders) {
    return orders
      .map(
        (o) => `
      <tr>
        <td class="ticket-number"><button type="button" class="wsp-icon-btn cc-history-btn" data-id="${o.id}" title="${historyIconTitle(o)}">\u{1F553}</button> ${orderNumberCellHtml(o)}</td>
        <td>${escapeHtml(capitalize(o.orderType))}</td>
        <td${o.status !== 'completed' ? ' class="cell-flag-blue"' : ''}>${escapeHtml(capitalize(o.status))}</td>
        <td class="ticket-number">${formatDateTime(o.creationDate)}</td>
        <td class="ticket-number">${provisionedCellHtml(o)}</td>
        <td class="ticket-number">${poNumberCellHtml(o)}</td>
        <td class="cc-product-cell">${escapeHtml((o.products || []).map((p) => p.name).join(', '))}</td>
        <td class="ticket-number">${licensesCellHtml(o)}</td>
        ${TOGGLE_COLUMNS.filter((c) => c.field !== 'all_done')
          .map((c) => `<td>${toggleCellHtml(o, c)}</td>`)
          .join('')}
        <td>${infoIconsHtml(o)}</td>
        <td>${toggleCellHtml(o, TOGGLE_COLUMNS.find((c) => c.field === 'all_done'))}</td>
      </tr>`
      )
      .join('');
  }

  function provisionedCellHtml(o) {
    if (o.status === 'cancelled') return `<span class="text-highlight-blue">Order Cancelled</span>`;
    if (o.provisioningDate) return formatDateTime(o.provisioningDate);
    if (o.status === 'processing' && o.pendingDate) {
      return `<span class="cell-flag-red">${formatDate(o.pendingDate)}</span>`;
    }
    return '';
  }

  function historyIconTitle(o) {
    const count = o.historyCount || 0;
    return `View history (${count} record${count === 1 ? '' : 's'})`;
  }

  // Order # text itself, by request -- click copies a ticket-ready text
  // summary (same shape Ingram Orders' own Copy feature builds) to the
  // clipboard, previewed as the native `title` tooltip on hover. A
  // 'termination' row has no real backing Ingram order (sourceOrderId is a
  // SUBSCRIPTION id there instead -- see contract-checks/server.js's
  // shapeItem() comment), so it stays plain text, same as a row with no
  // sourceOrderId at all. Mirrors Contract Checks' own read-only-page
  // version of this, since this page's Orders section renders the exact
  // same item shape that page does.
  function orderNumberCellHtml(o) {
    if (o.orderType === 'termination' || !o.sourceOrderId) return escapeHtml(o.orderNumber);
    return `<span class="order-copy-btn" data-id="${o.id}" title="Click to copy this order's ticket details">${escapeHtml(o.orderNumber)}</span>`;
  }

  // Ingram order/subscription detail isn't part of this read-only rollup's
  // own data at all -- fetched lazily, on first hover or click, from Ingram
  // Orders' own already-built /detail route, same as Contract Checks' own
  // page does. `o.ticket` stays `undefined` until a fetch is tried, then is
  // the real ticket object or `null` (tried, nothing came back), cached
  // directly on the order object so a second call never re-fetches.
  async function ensureOrderTicket(o) {
    if (o.ticket !== undefined) return o.ticket;
    if (!o._ticketPromise) {
      o._ticketPromise = (async () => {
        try {
          const res = await fetch(`/api/ingram-orders/detail?ids=${encodeURIComponent(o.sourceOrderId)}`);
          const data = await res.json();
          o.ticket = (res.ok && data.details && data.details[o.sourceOrderId] && data.details[o.sourceOrderId].ticket) || null;
        } catch {
          o.ticket = null;
        }
        return o.ticket;
      })();
    }
    return o._ticketPromise;
  }

  // Same field shape Ingram Orders' own buildTicketText() produces.
  function buildOrderTicketText(o, ticket) {
    const t = ticket || {};
    const sub = t.subscription;
    const lines = [];
    lines.push(`Ingram Order ${o.orderNumber} (${capitalize(o.orderType)}) -- ${capitalize(o.status)}`);
    lines.push(`Client: ${o.clientName}`);
    lines.push(`Created: ${formatDateTime(o.creationDate)}`);
    if (o.provisioningDate) lines.push(`Provisioned: ${formatDateTime(o.provisioningDate)}`);
    if (t.poNumber) lines.push(`PO #: ${t.poNumber}`);
    if (t.lineDescription) {
      lines.push('');
      lines.push(t.lineDescription);
    }
    if (t.unitPrice != null) {
      lines.push(`Unit price: ${moneyText(t.unitPrice, t.currency)} | Extended: ${moneyText(t.extendedPrice, t.currency)} | Tax: ${moneyText(t.taxAmount, t.currency)}`);
    }
    if (sub) {
      lines.push('');
      lines.push(`Subscription: ${sub.name} (ID ${sub.id})`);
      lines.push(`Status: ${capitalize(sub.status)} | Auto-renew: ${sub.renewalStatus ? 'Yes' : 'No'}`);
      lines.push(`Created: ${formatDate(sub.creationDate)}`);
      lines.push(sub.renewalStatus ? `Renews: ${formatDate(sub.renewalDate)}` : `Expires: ${formatDate(sub.expirationDate)}`);
      if (sub.seats != null) lines.push(`Seats: ${sub.seats}`);
      if (sub.totalPrice != null) {
        lines.push(
          `Current period total: ${moneyText(sub.totalPrice, t.currency)} | Full term: ${moneyText(sub.totalSubscriptionPrice, t.currency)} (cost ${moneyText(sub.totalSubscriptionCost, t.currency)})`
        );
      }
      if (sub.microsoftDomain) lines.push(`Microsoft tenant domain: ${sub.microsoftDomain}`);
      if (sub.microsoftCustomerId) lines.push(`Microsoft customer ID: ${sub.microsoftCustomerId}`);
      if (sub.microsoftSubscriptionId) lines.push(`Microsoft subscription ID: ${sub.microsoftSubscriptionId}`);
      if (sub.cspOrderId) lines.push(`CSP order ID: ${sub.cspOrderId}`);
    }
    return lines.join('\n');
  }

  function moneyText(amount, currency) {
    if (amount === null || amount === undefined) return '';
    return currency ? `$${amount} ${currency}` : `$${amount}`;
  }

  async function warmOrderTicketTooltip(el, o) {
    const ticket = await ensureOrderTicket(o);
    el.title = ticket ? buildOrderTicketText(o, ticket) : "No ticket details available for this order.";
  }

  async function copyOrderTicket(el, o) {
    const ticket = await ensureOrderTicket(o);
    if (!ticket) {
      el.title = 'No ticket details available for this order.';
      return;
    }
    const text = buildOrderTicketText(o, ticket);
    el.title = text;
    try {
      await navigator.clipboard.writeText(text);
      el.classList.add('order-copy-btn--copied');
      setTimeout(() => el.classList.remove('order-copy-btn--copied'), 1200);
    } catch (err) {
      alert(`Couldn't copy: ${err.message}`);
    }
  }

  // PO # can now hold more than one ticket number, by request -- same
  // split (any mix of "&"/"-"/whitespace, separators kept so the text
  // still reads exactly as typed) and same per-piece o.ticketLinks
  // line-up Contract Checks' own poNumberCellHtml() uses; see that page's
  // own comment for the full reasoning. This page's own version stays
  // read-only (no edit pencil, no per-ticket hover tooltip -- just the
  // link vs. not-found-orange split), matching how this copy already
  // differed from Contract Checks' own before this change.
  function poNumberCellHtml(o) {
    if (!o.poNumber) return '';
    // Real bug, confirmed (same fix as Contract Checks' own
    // poNumberCellHtml()): "&".trim() is still the truthy string "&", so
    // a plain truthiness check here wrongly treated the separator itself
    // as a ticket piece, consuming a links[] slot meant for the NEXT real
    // ticket number and shifting everything after it out of alignment --
    // checking "is this part ENTIRELY separator characters" instead.
    const parts = o.poNumber.split(/([&\-\s]+)/);
    const links = o.ticketLinks || [];
    let linkIndex = 0;
    const linkOrText = parts
      .map((part) => {
        if (/^[&\-\s]*$/.test(part)) return escapeHtml(part);
        const link = links[linkIndex++];
        return link && link.url
          ? `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener" class="cc-ticket-link">${escapeHtml(part)}</a>`
          : `<span class="cc-po-not-found" title="Ticket not found in Autotask">${escapeHtml(part)}</span>`;
      })
      .join('');
    // Small icon after the link, by request, when this ticket's status
    // history ever passed through "Rewst - Stage Done" -- same
    // attachRewstStageDoneFlags() flag Contract Checks' own page shows
    // (check-client/server.js's /orders route calls it too, since this
    // page's Orders section bypasses that page's own GET / route where it
    // normally runs).
    // Rewst's own real logo (packages/shell/public/rewst-icon.png), by
    // request -- served as a plain static asset, same convention as
    // logo.png/favicon.png already sitting in that same folder.
    const rewstIcon = o.hasRewstStageDone
      ? `<img src="/rewst-icon.png" class="cc-rewst-icon" alt="Rewst" title="This ticket passed through Rewst - Stage Done" />`
      : '';
    // After the link, by request -- same two mutually exclusive icons
    // Contract Checks' own page shows (see that page's own poFlagIconHtml()
    // comment for the full reasoning): green check when o.poNumberManual
    // (a human already confirmed this PO#/ticket), else "?" when
    // o.ticketDateMismatch (the ticket's own creation date is more than a
    // day from the order's -- worth a second look). check-client/server.js's
    // /orders route calls attachTicketDetails() (where the mismatch is
    // computed) since this page bypasses Contract Checks' own GET / route.
    const flagIcon = o.poNumberManual
      ? `<span class="cc-po-manual-icon" title="PO # / Ticket manually entered">✓</span>`
      : o.ticketDateMismatch
        ? `<span class="cc-po-mismatch-icon" title="This ticket was created more than a day away from the order's own creation date -- worth double-checking this is the right ticket">?</span>`
        : '';
    return `${linkOrText}${flagIcon}${rewstIcon}`;
  }

  function licensesCellHtml(o) {
    const products = o.products || [];
    if (o.orderType === 'change' && products.length === 1 && typeof products[0].quantity === 'number') {
      const qty = products[0].quantity;
      const total = o.currentTotal;
      const isPendingAdd = qty > 0 && o.status === 'processing';

      if (isPendingAdd && typeof total === 'number' && qty < total) {
        const effectiveDelta = qty - total;
        return `<span class="cell-flag-red">${effectiveDelta}</span> (${total})`;
      }

      const colorClass = qty > 0 ? (isPendingAdd ? 'cell-flag-blue' : 'cell-flag-green') : qty < 0 ? 'cell-flag-red' : '';
      const sign = qty > 0 && !isPendingAdd ? '+' : '';
      const deltaHtml = colorClass ? `<span class="${colorClass}">${sign}${qty}</span>` : `${sign}${qty}`;
      return total === null || total === undefined ? deltaHtml : `${deltaHtml} (${total})`;
    }
    return escapeHtml(products.map((p) => formatLicenseEntry(p, o.orderType)).join(', '));
  }

  function formatLicenseEntry(p, orderType) {
    if (p.quantity === null || p.quantity === undefined) return '';
    if (orderType === 'change') return `${p.quantity > 0 ? '+' : ''}${p.quantity}`;
    return `${p.quantity}`;
  }

  function toggleHistoryTitle(historyArr) {
    if (!historyArr || historyArr.length === 0) return 'No history yet';
    return historyArr.map((e) => `${e.action === 'on' ? 'ON' : 'OFF'} - ${formatDateTime(e.at)} by ${e.byName}`).join('\n');
  }

  // Always disabled, no change listener -- read-only by request. `checked`
  // and the hover-history tooltip (the native `title` attribute) are pure
  // display and carry over unchanged from Contract Checks' own version.
  function toggleCellHtml(o, col) {
    const checked = !!o[col.atKey];
    const history = o.toggleHistory && o.toggleHistory[col.field];
    return `<input type="checkbox" disabled ${checked ? 'checked' : ''} title="${escapeHtml(toggleHistoryTitle(history))}" />`;
  }

  function infoIconsHtml(o) {
    const hasQuestion = !!o.infoQuestion;
    const hasAnswer = !!o.infoAnswer;
    const hasNote = !!o.ticketNote;
    const dataAttrs = `data-id="${o.id}"`;

    let qaHtml;
    if (!hasQuestion && !hasAnswer) {
      qaHtml = `<span class="wsp-qa-icon wsp-qa-icon--q wsp-qa-icon--empty cc-info-icon" ${dataAttrs} title="No question/answer left">?</span>`;
    } else if (!hasQuestion && hasAnswer) {
      qaHtml = `<span class="wsp-qa-icon wsp-qa-icon--a wsp-qa-icon--set cc-info-icon" ${dataAttrs} title="${escapeHtml(o.infoAnswer)}">A</span>`;
    } else {
      const qIcon = `<span class="wsp-qa-icon wsp-qa-icon--q wsp-qa-icon--set cc-info-icon" ${dataAttrs} title="${escapeHtml(o.infoQuestion)}">?</span>`;
      qaHtml = hasAnswer ? `${qIcon}<span class="wsp-qa-icon wsp-qa-icon--a wsp-qa-icon--set cc-info-icon" ${dataAttrs} title="${escapeHtml(o.infoAnswer)}">A</span>` : qIcon;
    }
    const tIcon = `<span class="wsp-qa-icon wsp-qa-icon--t ${hasNote ? 'wsp-qa-icon--set' : 'wsp-qa-icon--empty'} cc-ticket-note-icon" ${dataAttrs} title="${hasNote ? escapeHtml(o.ticketNote) : 'No ticket note left'}">T</span>`;
    return `${qaHtml}${tIcon}`;
  }

  function findOrder(id) {
    if (!lastOrdersData) return null;
    for (const client of lastOrdersData.byClient) {
      const found = client.orders.find((o) => String(o.id) === String(id));
      if (found) return found;
    }
    return null;
  }

  // Same "open as a real separate window, sized/positioned on the same
  // monitor" behaviour Contract Checks' own client.js uses for its PO#
  // link, reused verbatim.
  function openInNewWindow(url) {
    const width = Math.round(window.outerWidth * 0.9);
    const height = Math.round(window.outerHeight * 0.9);
    const left = window.screenX + Math.round((window.outerWidth - width) / 2);
    const top = window.screenY + Math.round((window.outerHeight - height) / 2);
    window.open(url, '_blank', `noopener,width=${width},height=${height},left=${left},top=${top}`);
  }

  function wireOrderRowActions(groupEl) {
    groupEl.querySelectorAll('.cc-ticket-link').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        openInNewWindow(el.href);
      });
    });
    groupEl.querySelectorAll('.cc-info-icon').forEach((el) => {
      el.addEventListener('click', () => openInfoModalReadOnly(findOrder(el.dataset.id)));
    });
    groupEl.querySelectorAll('.cc-ticket-note-icon').forEach((el) => {
      el.addEventListener('click', () => openTicketNoteModalReadOnly(findOrder(el.dataset.id)));
    });
    groupEl.querySelectorAll('.cc-history-btn').forEach((el) => {
      el.addEventListener('click', () => openHistoryModal(el.dataset.id, findOrder(el.dataset.id)));
    });
    groupEl.querySelectorAll('.order-copy-btn').forEach((el) => {
      const o = findOrder(el.dataset.id);
      if (!o) return;
      el.addEventListener('mouseenter', () => warmOrderTicketTooltip(el, o), { once: true });
      el.addEventListener('click', () => copyOrderTicket(el, o));
    });
  }

  // Read-only variant of Contract Checks' own openInfoModal() -- same shell,
  // fields are readonly and there's no Save button, just Close.
  function openInfoModalReadOnly(item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- Info` : 'Info';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="wsp-qa-modal-label">
            <span class="wsp-qa-icon wsp-qa-icon--q wsp-qa-icon--set">?</span>
            <input type="text" class="wsp-field" value="${escapeHtml((item && item.infoQuestion) || '')}" readonly />
          </label>
          <label class="wsp-qa-modal-label">
            <span class="wsp-qa-icon wsp-qa-icon--a wsp-qa-icon--set">A</span>
            <input type="text" class="wsp-field" value="${escapeHtml((item && item.infoAnswer) || '')}" readonly />
          </label>
          <div class="wsp-form-actions">
            <button type="button" class="cc-info-close-button">Close</button>
          </div>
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
    overlay.querySelector('.cc-info-close-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
  }

  // Read-only variant of Contract Checks' own openTicketNoteModal() -- same
  // wider panel (.cc-ticket-note-modal-panel), textarea is readonly, no
  // Save/Get Template/Edit Template buttons, just Close.
  function openTicketNoteModalReadOnly(item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- Ticket Note` : 'Ticket Note';
    overlay.innerHTML = `
      <div class="history-modal-panel wsp-qa-modal-panel cc-ticket-note-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="wsp-qa-modal-label wsp-qa-modal-label--top">
            <span class="wsp-qa-icon wsp-qa-icon--t wsp-qa-icon--set">T</span>
            <textarea class="wsp-field" rows="11" readonly>${escapeHtml((item && item.ticketNote) || '')}</textarea>
          </label>
          <div class="wsp-form-actions">
            <button type="button" class="cc-ticket-note-close-button">Close</button>
          </div>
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
    overlay.querySelector('.cc-ticket-note-close-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
  }

  // History is already pure view-only in Contract Checks itself -- reused
  // as-is, calling that page's own public route directly (the item IDs
  // Check Client's /orders route returns come straight from Contract
  // Checks' own DB rows, so they're the exact same IDs that route expects).
  async function openHistoryModal(itemId, item) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = item ? `${item.orderNumber} -- History` : `Item #${itemId} -- History`;
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body"><p class="status loading">Loading...</p></div>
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

    try {
      const data = await fetchJson(`/api/contract-checks/items/${itemId}/history`, 'GET');
      const body = overlay.querySelector('.history-modal-body');
      if (!data.history || data.history.length === 0) {
        body.innerHTML = '<p class="status">No history found.</p>';
        return;
      }
      body.innerHTML = `<ul class="history-modal-list">${data.history.map(historyEntryHtml).join('')}</ul>`;
    } catch (err) {
      overlay.querySelector('.history-modal-body').innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function historyEntryHtml(entry) {
    const label = FIELD_LABELS[entry.field] || entry.field;
    let changeText;
    if (TOGGLE_FIELD_SET.has(entry.field)) {
      changeText = `${escapeHtml(label)}: ${entry.newValue ? 'ON' : 'OFF'}`;
    } else if (entry.field === 'ticket_note') {
      const block = (value) =>
        value ? `<div class="cc-history-note-block">${escapeHtml(value)}</div>` : `<div class="cc-history-note-block cc-history-note-empty">(none)</div>`;
      changeText = `<div>${escapeHtml(label)}:</div><div class="cc-history-note-label">Before</div>${block(entry.oldValue)}<div class="cc-history-note-label">After</div>${block(entry.newValue)}`;
    } else {
      changeText = `${escapeHtml(label)}: ${escapeHtml(entry.oldValue || '(none)')} → ${escapeHtml(entry.newValue || '(none)')}`;
    }
    const when = `${escapeHtml(entry.changedByName)} -- ${escapeHtml(formatDateTime(entry.changedAt))}`;
    return `<li class="history-modal-entry"><div>${changeText}</div><div class="history-modal-when">${when}</div></li>`;
  }

  // ---------------------------------------------------------------------
  // Section 2 -- Subscriptions (Ingram Subscriptions)
  // ---------------------------------------------------------------------

  async function loadSubscriptions(client) {
    subsStatusEl.hidden = false;
    subsSummaryEl.hidden = true;
    subsCurrentDataNoteEl.hidden = true;
    subsResultsEl.innerHTML = '';
    lastSubscriptionsData = null;
    // Stale the moment a new search starts -- Microsoft 365 Tenancy is
    // derived from this section's (and Contract Services') own results (see
    // loadM365Tenancy() below), so the previous search's answer shouldn't
    // linger on screen while a new one is in flight.
    m365Phase = 'waiting';
    activeRenderers.setM365Waiting();
    // No confirmed Ingram Client (see effectiveValue() above) -- by
    // request, this page no longer falls back to a fuzzy search here;
    // skips the fetch entirely rather than guessing.
    if (!client) {
      subsStatusEl.className = 'status';
      subsStatusEl.textContent = 'No confirmed Ingram Client match for this company -- enter one above to see subscriptions.';
      activeRenderers.renderClientCheckSummary();
      subsSettled = true;
      updateClientLabel();
      return;
    }
    subsInFlight = true;
    activeRenderers.setSubsLoading(client);
    try {
      const params = new URLSearchParams({ client });
      const data = await fetchJson(`/api/check-client/subscriptions?${params.toString()}`, 'GET');
      lastSubscriptionsData = data;
      activeRenderers.renderSubscriptions(data);
      activeRenderers.renderClientCheckSummary();
    } catch (err) {
      activeRenderers.renderSubsError(err.message);
    } finally {
      subsInFlight = false;
      subsSettled = true;
      updateClientLabel();
    }
  }

  // Split out of loadSubscriptions() -- see setOrdersLoading()'s own
  // comment above.
  function setSubsLoading(client) {
    subsStatusEl.hidden = false;
    subsStatusEl.className = 'status loading';
    subsStatusEl.textContent = `Loading subscriptions for "${client}"...`;
    subsSummaryEl.hidden = true;
    subsCurrentDataNoteEl.hidden = true;
    subsResultsEl.innerHTML = '';
  }

  function renderSubsError(message) {
    subsStatusEl.hidden = false;
    subsStatusEl.className = 'status error';
    subsStatusEl.textContent = `Error: ${message}`;
  }

  // Same "stale the moment a new search starts" message loadSubscriptions()
  // above sets inline -- split out so mount() below can resume into it too.
  function setM365Waiting() {
    m365StatusEl.hidden = false;
    m365StatusEl.className = 'status loading';
    m365StatusEl.textContent = 'Waiting for Subscriptions and Contracts...';
    m365SummaryEl.hidden = true;
    m365CurrentDataNoteEl.hidden = true;
    m365ResultsEl.innerHTML = '';
    syncSummaryM365Pending();
  }

  // Microsoft 365 Tenancy -- runs after Orders/Subscriptions/Contracts have
  // ALL settled (called from search() itself, not from any one section's
  // own load), since its fallback path wants Contract Services' resolved
  // Autotask name too, not just Ingram's.
  //
  // PRIMARY: joins the client's real Microsoft tenant ID (Ingram's own
  // ms_customer_id, confirmed elsewhere this session to BE the real MS
  // tenant id -- see Match IDs) against Rewst's own tenant_id field for an
  // EXACT match, by request ("use the Tenant ID from Ingram Micro... is
  // that a better choice?") -- an exact GUID join can't misfire the way
  // name matching sometimes does (e.g. "Sleepys" vs "Sleepy's Pty Ltd").
  // Needs a real Microsoft-named Ingram subscription to read the tenant id
  // off of, and exactly one resolved Ingram client (an ambiguous multi-
  // client match isn't safe to guess a subscription from).
  //
  // FALLBACK, by request ("if not found in Ingram Micro, only then try
  // Rewst"): when there's no such subscription, the resolved Autotask/
  // Ingram client NAME (preferring Autotask's, since Autotask is this
  // MSP's own system of record) is sent instead, and server.js's own
  // matchRewstCustomerByName() -- the same normalize+cascade approach
  // Match IDs' bigger cross-reference uses -- tries to find the right
  // Rewst customer that way. Server-side always tries the tenant-id path
  // first when a subscriptionId is sent, falling back to the name only if
  // that doesn't resolve -- so sending both here is safe, never a
  // name-match overriding a good tenant-id match.
  async function loadM365Tenancy() {
    let subscriptionId = null;
    if (lastSubscriptionsData && lastSubscriptionsData.byClient.length === 1) {
      const msSub = lastSubscriptionsData.byClient[0].subscriptions.find((s) => /microsoft/i.test(s.name));
      if (msSub) subscriptionId = msSub.id;
    }

    const autotaskNames = lastServicesData ? [...new Set(lastServicesData.byCompany.map((c) => c.companyName))] : [];
    const ingramNames = lastSubscriptionsData ? [...new Set(lastSubscriptionsData.byClient.map((c) => c.clientName))] : [];
    const clientName = autotaskNames.length === 1 ? autotaskNames[0] : ingramNames.length === 1 ? ingramNames[0] : null;

    if (!subscriptionId && !clientName) {
      m365Phase = null;
      activeRenderers.setM365NoClient();
      activeRenderers.renderClientCheckSummary();
      microsoftSettled = true;
      updateClientLabel();
      return;
    }

    m365Phase = 'loading';
    activeRenderers.setM365Loading();
    try {
      const params = new URLSearchParams();
      if (subscriptionId) params.set('subscriptionId', subscriptionId);
      if (clientName) params.set('clientName', clientName);
      const data = await fetchJson(`/api/check-client/m365-tenancy?${params.toString()}`, 'GET');
      lastM365Data = data;
      activeRenderers.renderM365Tenancy(data);
      activeRenderers.renderClientCheckSummary();
    } catch (err) {
      activeRenderers.renderM365Error(err.message);
      activeRenderers.renderClientCheckSummary();
    } finally {
      m365Phase = null;
      microsoftSettled = true;
      updateClientLabel();
    }
  }

  // Split out of loadM365Tenancy() -- see setOrdersLoading()'s own
  // comment above.
  function setM365NoClient() {
    m365StatusEl.hidden = false;
    m365StatusEl.className = 'status';
    m365StatusEl.textContent = 'No single client resolved above -- narrow the search to look up Microsoft 365 Tenancy.';
    m365SummaryEl.hidden = true;
    m365CurrentDataNoteEl.hidden = true;
    m365ResultsEl.innerHTML = '';
    syncSummaryM365Pending();
  }

  function setM365Loading() {
    m365StatusEl.hidden = false;
    m365StatusEl.className = 'status loading';
    m365StatusEl.textContent = 'Loading Microsoft 365 Tenancy...';
    m365SummaryEl.hidden = true;
    m365CurrentDataNoteEl.hidden = true;
    m365ResultsEl.innerHTML = '';
    syncSummaryM365Pending();
  }

  function renderM365Error(message) {
    m365StatusEl.hidden = false;
    m365StatusEl.className = 'status error';
    m365StatusEl.textContent = `Error: ${message}`;
    m365SummaryEl.hidden = true;
    m365CurrentDataNoteEl.hidden = true;
    m365ResultsEl.innerHTML = '';
    syncSummaryM365Pending();
  }

  // "Refresh" button, by request -- re-fetches just this section (a live
  // Rewst/M365 lookup, not cached server-side the way Datto RMM's own
  // devices/alerts are, so simply calling loadM365Tenancy() again is
  // already a fresh fetch). Unlike the Tech Cover section's own Refresh
  // button, this heading is static markup (not rebuilt by any render*()
  // call), so the button has to reset its own disabled/text state here
  // once loadM365Tenancy() settles, rather than relying on a re-render to
  // rebuild it fresh.
  m365RefreshBtn.addEventListener('click', async () => {
    m365RefreshBtn.disabled = true;
    m365RefreshBtn.textContent = 'Refreshing...';
    try {
      await loadM365Tenancy();
    } finally {
      m365RefreshBtn.disabled = false;
      m365RefreshBtn.textContent = '↻ Refresh';
    }
  });

  function renderM365Tenancy(data) {
    updateClientLabel();
    if (!data.matched) {
      m365StatusEl.hidden = false;
      m365StatusEl.className = 'status';
      m365StatusEl.textContent = m365UnmatchedText(data);
      m365SummaryEl.hidden = true;
      m365CurrentDataNoteEl.hidden = true;
      m365ResultsEl.innerHTML = '';
      syncSummaryM365Pending();
      return;
    }
    m365StatusEl.hidden = true;
    syncSummaryM365Pending();
    m365SummaryEl.hidden = false;
    m365CurrentDataNoteEl.hidden = false;
    const sourceText = data.tenantSource === 'rewst-name-match' ? ' (matched by name via Rewst -- no Ingram Microsoft subscription found)' : '';
    // The client name was rendering at the line's own normal (larger)
    // font-size while the Tenant ID right beside it sits in
    // .inline-subtext's smaller 0.85em -- by request, sized to match
    // (font-size only, kept bold and at the normal text colour rather than
    // .inline-subtext's muted grey, so it still reads as the emphasised
    // "who" of the line, just no longer oversized next to the Tenant ID).
    m365SummaryEl.innerHTML = `<strong>${data.skus.length}</strong> SKU${data.skus.length === 1 ? '' : 's'} for <strong style="font-size: 0.85em">${escapeHtml(data.rewstClientName)}</strong><span class="inline-subtext"> -- Tenant ID ${escapeHtml(data.tenantId)}${sourceText}</span>`;

    m365ResultsEl.innerHTML = '';
    if (data.skus.length === 0) {
      m365ResultsEl.innerHTML = '<p class="status">No subscribed SKUs found.</p>';
      return;
    }
    // Split into the "Product Table" (everything worth checking -- real
    // paid products, PLUS anything unmapped, since the whole point of that
    // half is surfacing rows that still need a mapping) and the "Free
    // Product Table" (every mapped row product_mappings' own `free` column
    // marks as free -- Pacgold was the confirmed test case), by request --
    // a client with several free SKUs was burying the products actually
    // worth checking. The free table stays out of sight behind a button,
    // and that button only renders at all when there's at least one free
    // row to show.
    // Alphabetical by Product Name, with unmapped rows (no product_mappings
    // match at all, so no name to sort by) always pushed to the bottom
    // rather than interleaved by raw SKU -- by request. Client-side, not
    // server.js's own sort-by-raw-SKU (still there for its own reasons) --
    // this ordering only makes sense once productName is known and the
    // Free split has already happened.
    function sortM365(skus) {
      return [...skus].sort((a, b) => {
        if (!a.productName && !b.productName) return a.sku.localeCompare(b.sku);
        if (!a.productName) return 1;
        if (!b.productName) return -1;
        return a.productName.localeCompare(b.productName, undefined, { sensitivity: 'base' });
      });
    }
    const mainSkus = sortM365(data.skus.filter((s) => !s.isFree));
    const freeSkus = sortM365(data.skus.filter((s) => s.isFree));
    // Bare table (no .ingram-subscriptions-table -- that class's own
    // nth-child column widths are tuned for THAT section's 8 columns, wrong
    // fit for this one's 5), same plain-table-in-a-.resource-group pattern
    // CSP Customers' own client.js uses for its own differently-shaped table.
    // Product Name is looked up server-side from Contract Checks' own
    // product_mappings table, matched on its Microsoft SKU column. Falls
    // back to the raw SKU itself (muted, via .inline-subtext) when nothing
    // matches -- that reference table doesn't cover every SKU yet, and a
    // blank cell would read as a bug rather than "not mapped yet". The raw
    // SKU and the matched row's Ingram Micro Product Name both come back
    // too but, by request, neither is its own column -- shown only as this
    // cell's hover title, so they're there to check without taking up
    // table width.
    // .chk-m365-table -- by request, this table shouldn't stretch to the
    // page's full width the way a plain table normally does dashboard-wide
    // (table { width: 100% }); it's only 5 narrow columns, so it fits its
    // own content instead, and cells never wrap (see that class's own CSS
    // for both).
    // highlightMismatch -- Enabled vs Consumed flagged red/bold when they
    // differ, by request, but ONLY in the main (non-Free) table; the Free
    // Products table below reuses this exact same row renderer, so the
    // check is gated behind a param rather than baked into the row markup
    // itself.
    function m365RowHtml(s, highlightMismatch) {
      // The "[N]" ambiguous-match count is its own span (reusing
      // .text-highlight-orange -- by request, changed from the original
      // .cell-flag-red since it read too easily as an error rather than
      // just a "heads up" flag; same #f59e0b "yellowy orange" shade already
      // established dashboard-wide, not a new one-off) rather than baked
      // into the name text, so it stands out from the name itself, not
      // just read as part of it. Its own hover tooltip lists the shared MS
      // SKU once up top (every matched row has the identical one -- that's
      // what makes it ambiguous in the first place, so showing it per-row
      // would just repeat itself) then every matched row's own Ingram
      // Micro name below it, one per line -- by request. Separate from the
      // product name span's own SKU/Ingram Micro tooltip below, since this
      // one is specifically about what the [N] count actually consists of.
      const matchListTitle = s.ambiguousMatches
        ? [`[${s.ambiguousMatches[0].msSku}]`, ...s.ambiguousMatches.map((m) => m.ingramProductName)].join('\n')
        : '';
      const matchCountFlag = s.matchCount ? ` <span class="text-highlight-orange" title="${escapeHtml(matchListTitle)}">[${s.matchCount}]</span>` : '';
      // SKU column hidden by request -- the raw SKU still shows up
      // as the fallback text for an unmapped row (it's the only
      // thing to show there), and as part of a mapped row's hover
      // title alongside its Ingram Micro name(s), so it's not gone
      // entirely, just out of the table's own width.
      const titleParts = [`SKU: ${s.sku}`];
      if (s.ingramProductName) titleParts.push(`Ingram Micro: ${s.ingramProductName}`);
      const productCell = s.productName
        ? `<span title="${escapeHtml(titleParts.join('\n'))}">${escapeHtml(s.productName)}</span>${matchCountFlag}`
        : `<span class="inline-subtext">${escapeHtml(s.sku)} (no mapping)</span>`;
      // Only flagged when both counts are actually known (neither null) --
      // an unresolved count isn't a real mismatch, just missing data.
      const countsMismatch = highlightMismatch && s.enabled !== null && s.consumed !== null && s.enabled !== s.consumed;
      return `
            <tr${s.productName ? '' : ' class="row-no-mapping"'}>
              <td>${productCell}</td>
              <td${s.status !== 'Enabled' ? ' class="cell-flag-blue"' : ''}>${escapeHtml(s.status)}</td>
              <td class="ticket-number${countsMismatch ? ' cell-flag-red' : ''}">${s.enabled ?? ''}</td>
              <td class="ticket-number${countsMismatch ? ' cell-flag-red' : ''}">${s.consumed ?? ''}</td>
              <td class="ticket-number${s.suspended ? ' cell-flag-red' : ''}">${s.suspended ?? ''}</td>
            </tr>`;
    }
    function m365TableHtml(skus, highlightMismatch) {
      return `
      <table class="chk-m365-table">
        <thead>
          <tr class="shaded-row"><th>Product Name</th><th>Status</th><th>Licenses</th><th>Consumed</th><th>Suspended</th></tr>
        </thead>
        <tbody>
          ${skus.map((s) => m365RowHtml(s, highlightMismatch)).join('')}
        </tbody>
      </table>
    `;
    }

    // Display Name/Email/User Type/Status/Department/Office/Licenses, by
    // request -- Office is always blank right now (see server.js's own
    // comment on this -- the underlying Rewst workflow doesn't $select
    // officeLocation yet), shown as its own column regardless so it starts
    // working with no client-side change the moment that's added. Licenses
    // already comes back as friendly product names (server.js's own
    // ms_sku_id match), joined onto one line, comma-separated -- a
    // wrapping <td>, not .ticket-number's nowrap, since a well-licensed
    // user can easily have 4-5 products listed. User Type ("Member"/
    // "Guest", Graph's own real distinction) and Status (accountEnabled,
    // as "Enabled"/"Disabled") both added by request, confirmed live
    // against real data.
    const M365_USERS_COLUMNS = [
      { key: 'displayName', label: 'Display Name' },
      { key: 'email', label: 'Email' },
      { key: 'userType', label: 'User Type' },
      { key: 'status', label: 'Status' },
      { key: 'department', label: 'Department' },
      { key: 'office', label: 'Office' },
      { key: 'licenses', label: 'Licenses' },
    ];
    // Plain text -- used for the per-column filter match (substring
    // search still has to see every license name, free or not) and as
    // the fallback inside m365UserCellHtml() below for every column that
    // isn't 'licenses'.
    function m365UserCellText(u, key) {
      if (key === 'licenses') return u.licenses.map((l) => l.name).join(', ');
      if (key === 'status') return u.accountEnabled ? 'Enabled' : 'Disabled';
      return u[key] || '';
    }
    // Free licenses sort after the paid ones and render grey/italic in
    // brackets, by request -- only the 'licenses' column needs real HTML
    // (every other column just escapes m365UserCellText() as before).
    function m365UserCellHtml(u, key) {
      if (key !== 'licenses') return escapeHtml(m365UserCellText(u, key));
      const paid = u.licenses.filter((l) => !l.free).map((l) => escapeHtml(l.name));
      const free = u.licenses.filter((l) => l.free).map((l) => escapeHtml(l.name));
      const freeHtml = free.length ? `<span class="chk-m365-free-license">(${free.join(', ')})</span>` : '';
      return [paid.join(', '), freeHtml].filter(Boolean).join(' ');
    }
    // Red row+text for a Disabled account that STILL holds a license
    // (wasting a paid seat), orange/yellow row+text for an Enabled
    // account with NO license (a possible provisioning gap) -- by
    // request ("the red and yellow thing"). Same --row-warn-bg red tint
    // this dashboard already uses elsewhere (chk-summary-row-mismatch
    // etc.) for the red case; a parallel amber tint, new to this table,
    // for the yellow/orange case -- there's no existing dashboard-wide
    // "whole row amber" convention to reuse, only cell-level .status.warn
    // (#b45309), which this borrows for the text color.
    function m365UserRowClass(u) {
      const hasLicense = u.licenses.length > 0;
      if (!u.accountEnabled && hasLicense) return ' class="chk-m365-user-disabled-licensed"';
      // Any unlicensed row still showing here is already Enabled (the
      // server's own filter drops a Disabled+unlicensed row entirely), so
      // this plain !hasLicense check already covers Guests too -- by
      // request ("have Guest rows with no license yellow"), no separate
      // userType check needed.
      if (!hasLicense) return ' class="chk-m365-user-enabled-unlicensed"';
      return '';
    }
    // Per-column filters, by request ("filters on the column headings"),
    // not one combined box -- a second header row, one plain text input
    // per column, each ANDed together (every active filter has to match
    // for a row to show). Built as a real DOM element (not an HTML
    // string, unlike this page's other small table builders) since the
    // filter inputs need live 'input' listeners wired directly to it, not
    // just a static render.
    function buildM365UsersTable(users) {
      const wrap = document.createElement('div');
      if (users.length === 0) {
        wrap.innerHTML = '<p class="status">No users returned.</p>';
        return wrap;
      }
      const filters = {};
      const table = document.createElement('table');
      table.className = 'chk-m365-users-table';
      // The header row's own far-right edge carries the live filtered
      // match count, by request ("when the user table filters are used,
      // show a row count match in the column header like [N]", "make
      // that row count ... the same size and style as the column headers
      // and put it on the far right") -- same plain <th> text as every
      // other header (no separate color/size override), just floated to
      // the right within the LAST column's own header cell. Empty/hidden
      // until at least one filter is actually narrowing the list, see
      // renderRows() below.
      table.innerHTML = `
        <thead>
          <tr class="shaded-row">${M365_USERS_COLUMNS.map((c, i) => `<th>${escapeHtml(c.label)}${i === M365_USERS_COLUMNS.length - 1 ? ' <span class="chk-m365-users-count"></span>' : ''}</th>`).join('')}</tr>
          <tr class="chk-m365-users-filter-row">${M365_USERS_COLUMNS.map((c) => `<th><input type="text" data-filter-key="${c.key}" placeholder="Filter..." /></th>`).join('')}</tr>
        </thead>
        <tbody></tbody>
      `;
      const tbody = table.querySelector('tbody');
      const countEl = table.querySelector('.chk-m365-users-count');
      function renderRows() {
        const anyFilterActive = Object.values(filters).some(Boolean);
        const filtered = users.filter((u) =>
          M365_USERS_COLUMNS.every((c) => {
            const f = filters[c.key];
            return !f || m365UserCellText(u, c.key).toLowerCase().includes(f);
          })
        );
        countEl.textContent = anyFilterActive ? `[${filtered.length}]` : '';
        tbody.innerHTML =
          filtered.length > 0
            ? filtered.map((u) => `<tr${m365UserRowClass(u)}>${M365_USERS_COLUMNS.map((c) => `<td>${m365UserCellHtml(u, c.key)}</td>`).join('')}</tr>`).join('')
            : `<tr><td colspan="${M365_USERS_COLUMNS.length}" class="status">No users matching these filters.</td></tr>`;
      }
      table.querySelectorAll('[data-filter-key]').forEach((input) => {
        input.addEventListener('input', () => {
          filters[input.dataset.filterKey] = input.value.trim().toLowerCase();
          renderRows();
        });
      });
      renderRows();
      wrap.appendChild(table);
      return wrap;
    }

    const group = document.createElement('div');
    group.className = 'resource-group chk-m365-group';
    group.innerHTML = mainSkus.length ? m365TableHtml(mainSkus, true) : '<p class="status">No non-Free subscribed SKUs found.</p>';
    m365ResultsEl.appendChild(group);

    // Both toggle buttons sit together in one row now, by request ("put
    // the Show Users button next to the Show Free Products button" --
    // previously Show Users sat above its own users table, ahead of Show
    // Free Products, which read oddly). Same .date-form flex-row-with-gap
    // class this dashboard already uses elsewhere to group small buttons.
    const buttonRow = document.createElement('div');
    buttonRow.className = 'date-form';
    m365ResultsEl.appendChild(buttonRow);

    // "Show Users" -- a second, separate Rewst call (REWST_WEBHOOK_M365_
    // Users_URL via /api/check-client/m365-users), by request, only fired
    // the first time this button is actually clicked (not on every
    // search) -- most searches never need the user list. Toggles after
    // that first fetch, same show/hide-without-refetching convention
    // chk-m365-free-toggle below already uses. data.organisationId is the
    // SAME real Rewst Organisation ID this M365 Tenancy search already
    // resolved -- no second customer lookup needed.
    const usersToggle = document.createElement('button');
    usersToggle.type = 'button';
    usersToggle.className = 'button-link button-link--small chk-m365-users-toggle';
    usersToggle.textContent = 'Show Users';
    // Appended to buttonRow further down, AFTER Show Free Products -- by
    // request, Show Users goes second.

    const usersGroup = document.createElement('div');
    usersGroup.className = 'resource-group chk-m365-group';
    usersGroup.hidden = true;
    m365ResultsEl.appendChild(usersGroup);

    let usersLoaded = false;
    usersToggle.addEventListener('click', async () => {
      if (!usersLoaded) {
        usersToggle.disabled = true;
        usersGroup.hidden = false;
        usersGroup.innerHTML = '<p class="status">Loading users...</p>';
        try {
          const params = new URLSearchParams({ organisationId: data.organisationId });
          const usersData = await fetchJson(`/api/check-client/m365-users?${params.toString()}`, 'GET');
          usersLoaded = true;
          usersGroup.innerHTML = '';
          usersGroup.appendChild(buildM365UsersTable(usersData.users));
          // "Users (N), N Unlicensed" -- by request; the Show/Hide verb
          // in front is still swapped by the toggle handler below, same
          // as before, so this keeps working across repeat clicks.
          const unlicensedCount = usersData.users.filter((u) => (u.licenses || []).length === 0).length;
          usersToggle.textContent = `Hide Users (${usersData.users.length}), ${unlicensedCount} Unlicensed`;
          // Tech Cover Elite's own licensed-users count reads this --
          // refreshed now that it's actually available, same "each
          // independent load renders the Summary on ITS OWN completion"
          // convention every other section here already follows.
          lastM365UsersData = usersData.users;
          activeRenderers.renderClientCheckSummary();
        } catch (err) {
          usersGroup.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
        } finally {
          usersToggle.disabled = false;
        }
        return;
      }
      usersGroup.hidden = !usersGroup.hidden;
      usersToggle.textContent = usersGroup.hidden ? usersToggle.textContent.replace('Hide', 'Show') : usersToggle.textContent.replace('Show', 'Hide');
    });

    if (freeSkus.length) {
      const freeToggle = document.createElement('button');
      freeToggle.type = 'button';
      freeToggle.className = 'button-link button-link--small chk-m365-free-toggle';
      freeToggle.textContent = `Show Free Products (${freeSkus.length})`;
      buttonRow.appendChild(freeToggle);

      const freeGroup = document.createElement('div');
      freeGroup.className = 'resource-group chk-m365-group';
      freeGroup.hidden = true;
      freeGroup.innerHTML = m365TableHtml(freeSkus, false);
      m365ResultsEl.appendChild(freeGroup);

      freeToggle.addEventListener('click', () => {
        freeGroup.hidden = !freeGroup.hidden;
        freeToggle.textContent = freeGroup.hidden ? `Show Free Products (${freeSkus.length})` : `Hide Free Products (${freeSkus.length})`;
      });
    }

    buttonRow.appendChild(usersToggle);
  }

  function m365UnmatchedText(data) {
    if (data.reason === 'no-rewst-customer') {
      return data.tenantId
        ? `No Rewst customer found with tenant ID ${data.tenantId} -- this client may not be set up in Rewst yet.`
        : 'No Microsoft-named Ingram subscription and no name match in Rewst -- this client may not be set up in Rewst yet.';
    }
    if (data.reason === 'no-organisation-id') return `Rewst customer "${data.rewstClientName}" has no linked Organisation -- can’t look up licenses.`;
    return 'Could not resolve Microsoft 365 Tenancy for this client.';
  }

  function renderSubscriptions(data) {
    updateClientLabel();
    subsStatusEl.hidden = true;
    const statusBreakdown = STATUS_ORDER.filter((s) => data.statusCounts[s] > 0)
      .map((s) => `${data.statusCounts[s]} ${STATUS_LABELS[s]}`)
      .join(', ');
    subsSummaryEl.hidden = false;
    subsSummaryEl.innerHTML = `<strong>${data.totalCount}</strong> subscriptions (${statusBreakdown}) across ${data.byClient.length} client${data.byClient.length === 1 ? '' : 's'}<span class="inline-subtext"> -- as of ${formatDateTime(data.asOf)}</span>`;
    subsCurrentDataNoteEl.hidden = false;

    subsResultsEl.innerHTML = '';
    if (data.byClient.length === 0) {
      subsResultsEl.innerHTML = '<p class="status">No active or pending subscriptions found.</p>';
      return;
    }
    for (const client of data.byClient) {
      const groupEl = document.createElement('div');
      groupEl.className = 'resource-group';

      const header = document.createElement('div');
      header.className = 'resource-group-header';
      header.innerHTML = `
        <span><button type="button" class="link-button client-name-button">${escapeHtml(client.clientName)}</button></span>
        <span class="count">${client.count} subscription${client.count === 1 ? '' : 's'}</span>
      `;
      const nameButton = header.querySelector('.client-name-button');
      // Click still works as a manual retry (loadLicensesForClient()'s own
      // guard skips it once already loaded), but no longer the ONLY way to
      // trigger it -- by request, licenses load automatically here rather
      // than waiting for a click. Unlike Ingram Subscriptions' own page
      // (where a broad, unfiltered search can return dozens of clients,
      // making an eager per-client license fetch expensive), Check Client
      // is already scoped to a specific client search, so this is cheap.
      nameButton.addEventListener('click', () => loadLicensesForClient(client, groupEl, nameButton));
      groupEl.appendChild(header);

      const table = document.createElement('table');
      table.className = 'ingram-subscriptions-table';
      table.innerHTML = `
        <thead>
          <tr><th>Subscription</th><th>Status</th><th>Auto-Renewal</th><th>Licenses</th><th>Term / Billing Period</th><th>Created</th><th>Renews / Expires</th></tr>
        </thead>
        <tbody>${subscriptionRowsHtml(client.subscriptions)}</tbody>
      `;
      groupEl.appendChild(table);
      subsResultsEl.appendChild(groupEl);
      loadLicensesForClient(client, groupEl, nameButton);
    }
  }

  // Colours ANN orange and MTH blue, by request -- only inside the
  // trailing "(NCE COM ...)" billing-term suffix itself (e.g. "(NCE COM
  // MTH)"), never elsewhere a subscription name might otherwise contain
  // those letters as a coincidence. Escaped first so the regex only ever
  // sees/wraps plain ASCII letters, not raw HTML.
  function highlightNceTerm(name) {
    const escaped = escapeHtml(name || '');
    return escaped.replace(/\(NCE[^)]*\)/i, (bracket) =>
      bracket
        .replace(/\bANN\b/g, '<span class="text-highlight-orange">ANN</span>')
        .replace(/\bMTH\b/g, '<span class="text-highlight-blue">MTH</span>')
    );
  }

  function subscriptionRowsHtml(subscriptions) {
    return subscriptions
      .map(
        (s) => `
      <tr>
        <td>${highlightNceTerm(s.name)}</td>
        <td${s.status === 'pending' ? ' class="cell-flag-blue"' : ''}>${escapeHtml(s.status === 'hold' ? 'On Hold' : capitalize(s.status))}</td>
        <td class="${s.autoRenews ? 'cell-flag-green' : 'cell-flag-red'}">${s.autoRenews ? 'Yes' : 'No'}</td>
        <td class="ticket-number">${s.licenseCount ?? ''}</td>
        <td class="ticket-number">${formatPeriod(s.term)} / ${formatPeriod(s.billingPeriod)}</td>
        <td class="ticket-number">${formatDate(s.creationDate)}</td>
        <td class="ticket-number">${s.autoRenews && s.renewalDate ? `<span class="cell-flag-green">${formatDate(s.renewalDate)}</span>` : s.expirationDate ? `<span class="cell-flag-red">${formatDate(s.expirationDate)}</span>` : ''}</td>
      </tr>`
      )
      .join('');
  }

  // Same on-demand per-client license lookup Ingram Subscriptions' own
  // client.js uses -- calls that page's own public /licenses route
  // directly (needs no proxy through check-client's server).
  async function loadLicensesForClient(client, groupEl, nameButton) {
    if (client.licensesLoaded || nameButton.disabled) return;
    nameButton.disabled = true;
    nameButton.textContent = `${client.clientName} (loading licenses...)`;
    try {
      const ids = client.subscriptions.map((s) => s.id).join(',');
      const data = await fetchJson(`/api/ingram-subscriptions/licenses?ids=${encodeURIComponent(ids)}`, 'GET');
      for (const s of client.subscriptions) {
        s.licenseCount = data.licenseCounts[s.id] ?? null;
      }
      client.licensesLoaded = true;
      groupEl.querySelector('tbody').innerHTML = subscriptionRowsHtml(client.subscriptions);
      nameButton.textContent = client.clientName;
      // IM Licenses on the Client Check Summary above comes from this same
      // client.subscriptions data -- refresh it now that licenseCount has
      // actually arrived (it's still null/blank at the time
      // renderClientCheckSummary() first ran, right after Subscriptions
      // itself loaded).
      activeRenderers.renderClientCheckSummary();
    } catch (err) {
      nameButton.textContent = `${client.clientName} (failed to load licenses -- click to retry)`;
    } finally {
      nameButton.disabled = false;
    }
  }

  // Ingram's term/billing-period shape is {type: 'month'|'year'|..., duration: N}.
  function formatPeriod(period) {
    if (!period) return '';
    const { type, duration } = period;
    if (duration === 1) {
      if (type === 'month') return 'Monthly';
      if (type === 'year') return 'Annual';
      if (type === 'day') return 'Daily';
    }
    return `${duration} ${type}${duration === 1 ? '' : 's'}`;
  }

  // ---------------------------------------------------------------------
  // Section 3 -- Contract Services (current month by default)
  // ---------------------------------------------------------------------

  async function loadServices(client, exactClient, month) {
    servicesInFlight = true;
    activeRenderers.setServicesLoading(month);
    try {
      const params = new URLSearchParams({ client, month });
      if (exactClient) params.set('exactClient', 'true');
      const data = await fetchJson(`/api/check-client/services?${params.toString()}`, 'GET');
      lastServicesData = data;
      activeRenderers.renderServices(data);
      // "Other Contracts", by request -- fired automatically the moment
      // Services resolves a real company, not gated behind a click (see
      // lastOtherContractsData's own comment). Not awaited -- it has its
      // own independent loading state and re-renders the Summary on its
      // own completion, same convention every other section here follows.
      loadOtherContracts(data.byCompany.map((g) => g.companyId));
      // Real bug, confirmed: this was the ONE section whose own load()
      // never re-rendered the Client Check Summary at all. Contract (AT)
      // reads straight off lastServicesData (contractMatchesForSku()),
      // and loadServices() runs CONCURRENTLY with loadSubscriptions() (see
      // search()'s own Promise.allSettled) -- whichever of the two
      // happened to resolve first before THIS fix determined whether the
      // Summary's very next render saw fresh Services data or not, which
      // is exactly why Contract (AT) showed up correctly some loads and
      // went blank on others for the SAME client, purely on network
      // timing. Now every one of Subscriptions/M365/Services calls this
      // on its own completion, so whichever finishes LAST always leaves
      // the Summary showing fully-current data regardless of order.
      activeRenderers.renderClientCheckSummary();
    } catch (err) {
      activeRenderers.renderServicesError(err.message);
      activeRenderers.renderClientCheckSummary();
    } finally {
      servicesInFlight = false;
      servicesSettled = true;
      updateClientLabel();
    }
  }

  // Split out of loadServices() -- see setOrdersLoading()'s own comment
  // above.
  function setServicesLoading(month) {
    servicesStatusEl.hidden = false;
    servicesStatusEl.className = 'status loading';
    servicesStatusEl.textContent = `Loading services active in ${formatMonth(month)}...`;
    servicesSummaryEl.hidden = true;
    servicesResultsEl.innerHTML = '';
  }

  function renderServicesError(message) {
    servicesStatusEl.hidden = false;
    servicesStatusEl.className = 'status error';
    servicesStatusEl.textContent = `Error: ${message}`;
  }

  // "Other Contracts" box on Client Check Summary, by request -- every
  // real contract on the resolved company/companies except Tech Cover
  // ones (contract-services/server.js's own buildOtherContracts() has
  // already dropped those). A failed fetch just leaves the box showing
  // nothing rather than an error -- this is a secondary "also, FYI"
  // section, not worth a visible error state of its own on this already
  // busy page.
  async function loadOtherContracts(companyIds) {
    if (companyIds.length === 0) return;
    try {
      const params = new URLSearchParams({ companyIds: companyIds.join(',') });
      lastOtherContractsData = await fetchJson(`/api/check-client/other-contracts?${params.toString()}`, 'GET');
      activeRenderers.renderClientCheckSummary();
    } catch {
      // Silent, see comment above.
    }
  }

  function renderServices(data) {
    updateClientLabel();
    servicesStatusEl.hidden = true;
    servicesSummaryEl.hidden = false;
    servicesSummaryEl.innerHTML = `<strong>${data.totalCount}</strong> service item${data.totalCount === 1 ? '' : 's'} active in ${formatMonth(data.month)} (active contracts only)`;

    if (data.totalCount === 0) {
      servicesResultsEl.innerHTML = '<p class="status">No matching service items.</p>';
      return;
    }
    servicesResultsEl.innerHTML = '';
    for (const group of data.byCompany) {
      const groupEl = document.createElement('div');
      groupEl.className = 'resource-group';

      const header = document.createElement('div');
      header.className = 'resource-group-header';
      header.innerHTML = `<span>${escapeHtml(group.companyName)}</span><span class="count">${group.count} item${group.count === 1 ? '' : 's'}</span>`;
      groupEl.appendChild(header);

      const table = document.createElement('table');
      table.className = 'contract-services-table';
      table.innerHTML = `
        <thead>
          <tr><th>Service</th><th>Contract</th><th title="Bracketed figure is the unit count for the 1st of next month, where already known">Units</th><th>Cost</th><th>Sell</th><th>Total</th><th>Period</th><th>Last Changed</th></tr>
        </thead>
        <tbody>
          ${group.rows
            .map(
              // Rows arrive already sorted by contractName within a company
              // (contract-services/server.js's shared buildReport()), so
              // equal names are always contiguous -- same "differs from the
              // row right above it" boundary check Contract Services' own
              // client.js uses. Contract name/link only shown on the FIRST
              // row of each contract group (i === 0 counts as one too, by
              // request -- "easier to read" when a contract has several
              // service lines, each one no longer repeats the same name/
              // link down the whole column.
              (r, i) => {
                const isContractBoundary = i > 0 && r.contractName !== group.rows[i - 1].contractName;
                const showContract = i === 0 || isContractBoundary;
                return `
            <tr${rowClass(r, isContractBoundary)}>
              <td><div class="col-service" title="${escapeHtml(r.serviceName)}"><span class="col-service-name">${formatServiceName(r.serviceItemName)}</span>${r.internalDescription ? `<span class="cell-subtext">${escapeHtml(r.internalDescription)}</span>` : ''}</div></td>
              <td class="col-contract">${showContract ? contractLink(r) : ''}</td>
              <td class="ticket-number">${unitsCell(r)}</td>
              <td class="ticket-number">${formatPrice(perItem(r.cost, r.units))}</td>
              <td class="ticket-number">${formatPrice(perItem(r.price, r.units))}</td>
              <td class="ticket-number">${formatPrice(r.price)}</td>
              <td class="ticket-number">${formatServiceDate(r.startDate)} - ${formatServiceDate(r.endDate)}</td>
              <td class="ticket-number${isRecentChange(r.contractLastModified) ? ' cell-flag-red' : ''}" title="Contract's last-modified date -- the service unit itself has no modification timestamp">${formatServiceDate(r.contractLastModified)}</td>
            </tr>`;
              }
            )
            .join('')}
        </tbody>
      `;
      groupEl.appendChild(table);
      servicesResultsEl.appendChild(groupEl);
      wireServiceRowActions(groupEl, group);
    }
  }

  // Finds the real row object a click's data-* attributes point at --
  // `group` is already the exact object rendered (not re-derived from
  // lastServicesData), same reasoning wireOrderRowActions()'s own
  // findOrder() has for going straight to what's on screen.
  function wireServiceRowActions(groupEl, group) {
    groupEl.querySelectorAll('.chk-units-clickable').forEach((el) => {
      el.addEventListener('click', () => {
        const unitId = el.dataset.unitId;
        const isBundle = el.dataset.isBundle === '1';
        const row = group.rows.find((r) => String(r.id) === unitId && !!r.isBundle === isBundle);
        if (row) openAdjustUnitsModal(row);
      });
    });
  }

  function formatServiceName(name) {
    return escapeHtml(name).replace(/\s+(AVC\d+)(?!.*AVC\d+)/i, '<br>$1');
  }

  function rowClass(r, isContractBoundary) {
    const classes = [];
    if (isContractBoundary) classes.push('row-contract-boundary');
    if (r.nextPeriodUnits === null) classes.push('row-no-next-period');
    else if (r.nextPeriodUnits !== r.units) classes.push('row-units-changed');
    return classes.length ? ` class="${classes.join(' ')}"` : '';
  }

  function unitsCell(r) {
    const current = escapeHtml(r.units);
    const bracket =
      r.nextPeriodUnits === null
        ? ''
        : ` <span class="inline-subtext${r.nextPeriodUnits < r.units ? ' cell-flag-red' : r.nextPeriodUnits > r.units ? ' cell-flag-green' : ''}">(${escapeHtml(r.nextPeriodUnits)})</span>`;
    const inner = `${current}${bracket}`;
    // Clickable only for a Contract Manager (server-supplied isManager flag
    // on lastServicesData, checked here rather than trusting a stale copy)
    // -- everyone else sees this exact cell unchanged. By request, the
    // click target is a small pencil icon IN FRONT of the number (not the
    // number itself); the number stays plain text, no dotted-underline.
    // Same real pencil-outline SVG path + .wsp-icon-btn shell that
    // contract-checks/client.js's own ticket-number edit button already
    // uses (a currentColor SVG recolors with CSS, unlike a colored emoji
    // glyph, which is why that one moved off emoji too). Identifying
    // fields for openAdjustUnitsModal() below are on the button itself via
    // data-* rather than a separate id-lookup helper -- this row's own
    // `r.id` is a raw Autotask entity id shared across two different
    // entity types (ContractServiceUnit/ContractServiceBundleUnit in the
    // same flat rows array), so isBundle travels with it too rather than
    // relying on `id` alone to stay unique.
    if (!lastServicesData?.isManager) return inner;
    const icon = `<button type="button" class="wsp-icon-btn chk-units-clickable" data-company-id="${escapeHtml(String(r.companyId))}" data-unit-id="${escapeHtml(String(r.id))}" data-is-bundle="${r.isBundle ? '1' : '0'}" title="Adjust units"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>`;
    return `${icon} ${inner}`;
  }

  // The date-only ISO string (YYYY-MM-DD) for the start of this row's own
  // NEXT billing period -- one day after the CURRENT period's own
  // endDate, regardless of whether a real ContractServiceUnits row exists
  // for it yet (most don't, until either Autotask's own billing run
  // creates one or an adjustment like this page's own does) --
  // deterministic from the row's own endDate alone. Shared by the
  // Contract column's own "(next billing date)" annotation below and the
  // adjust-units popup's own date default.
  function nextPeriodStartISO(row) {
    const d = new Date(row.endDate);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }

  function contractLink(r) {
    const label = escapeHtml(r.contractName);
    // By request -- the contract's own next billing date, so it's visible
    // without having to open the adjust-units popup just to see it.
    const nextBilling = ` <span class="inline-subtext">(${formatServiceDate(nextPeriodStartISO(r))})</span>`;
    if (!r.contractUrl) return `${label}${nextBilling}`;
    return `<a href="${escapeHtml(r.contractUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>${nextBilling}`;
  }

  function formatMonth(month) {
    if (!month) return '';
    const [y, m] = month.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'Australia/Brisbane' });
  }

  // Contract Services' own rows carry real ISO datetimes (not date-only
  // strings), so this is a plain local-timezone parse -- kept as its own
  // function (not `formatDate` below) since that one is deliberately
  // AEST-anchored for the date-ONLY strings Orders/Subscriptions use.
  function formatServiceDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString();
  }

  function isRecentChange(iso) {
    if (!iso) return false;
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    return new Date(iso) >= thirtyDaysAgo;
  }

  function formatPrice(value) {
    if (value === null || value === undefined) return '';
    return '$' + Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function perItem(total, units) {
    if (total === null || total === undefined || !units) return total;
    return total / units;
  }

  // By request: default Effective Date is THIS row's own next billing
  // period start (nextPeriodStartISO() above) -- UNLESS today (AEST,
  // same Date.now() + 10h approximation defaultSinceISO() above already
  // uses elsewhere on this page, not DST-aware) is still within 5 days
  // after this row's own CURRENT period started (r.startDate -- "the last
  // effective date"), in which case default to THAT date instead. Same
  // "just after a period boundary probably means THIS period, not the
  // next one" intent the original version of this rule had -- that one
  // was anchored to calendar-month day-of-month (1st-4th); this one's
  // anchored to the row's own real period dates instead, since a period
  // only USUALLY starts on the 1st of a month (every monthly service
  // does, confirmed against real data -- but an annual/quarterly line's
  // own period boundary can fall on any date).
  function defaultEffectiveDateForRow(row) {
    const aestNow = new Date(Date.now() + 10 * 60 * 60 * 1000);
    // Whole-CALENDAR-DAY difference, not raw millisecond math -- comparing
    // the AEST-shifted "now" directly against row.startDate's own
    // unshifted UTC-midnight value produced a real boundary bug (5 days
    // in read as 5.4 fractional days, wrongly tipping into "next" a whole
    // day early); both sides are reduced to a plain UTC-midnight
    // calendar-date key first so only whole days are ever compared.
    const todayKey = Date.UTC(aestNow.getUTCFullYear(), aestNow.getUTCMonth(), aestNow.getUTCDate());
    const lastEffective = new Date(row.startDate);
    const lastKey = Date.UTC(lastEffective.getUTCFullYear(), lastEffective.getUTCMonth(), lastEffective.getUTCDate());
    const daysSinceLast = Math.round((todayKey - lastKey) / 86400000);
    if (daysSinceLast >= 0 && daysSinceLast <= 5) return lastEffective.toISOString().slice(0, 10);
    return nextPeriodStartISO(row);
  }

  // First popup -- Effective Date / +- / Units, by request. `prefill` is
  // only passed when returning here via the confirmation popup's own Back
  // button, so a Back-then-forward round trip never loses what was typed.
  // Shared 3-line heading for both adjust-units popups -- Client Name
  // (green, same #16a34a as .chk-section-heading elsewhere on this page),
  // Contract Name (plain text color, not a literal black, so it still
  // reads in dark mode), Service/Item name (orange, same #f59e0b this
  // page's own "Loading..." status text already uses) -- by request.
  // Service/Item line uses row.serviceItemName (the real Autotask Service's
  // own name), NOT row.serviceName (an invoice description, which can be
  // generic/shared across different services billed the same way) -- the
  // whole point of this popup is confirming exactly which item is being
  // changed.
  function adjustModalHeadingHtml(row) {
    return `
      <div class="chk-adjust-modal-heading">
        <div class="chk-adjust-modal-client">${escapeHtml(row.companyName)}</div>
        <div class="chk-adjust-modal-contract">${escapeHtml(row.contractName)}</div>
        <div class="chk-adjust-modal-service">${escapeHtml(row.serviceItemName)}</div>
      </div>`;
  }

  // `triggerButton` -- the Tech Cover table's own Update pill that opened
  // this (undefined from the pencil-icon call site, which has no such
  // button) -- threaded through to openAdjustUnitsConfirmModal() below so
  // it can be flipped to "Wait" the moment the real write succeeds, by
  // request: loadServices()'s own re-fetch/re-render afterwards is slow
  // enough that the stale Update button would otherwise still sit there
  // clickable for a while, inviting a second, redundant adjustment on the
  // same line before the first one's even reflected on screen.
  function openAdjustUnitsModal(row, prefill, triggerButton) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const sign = prefill?.sign ?? 1;
    overlay.innerHTML = `
      <div class="history-modal-panel chk-adjust-units-modal-panel">
        <div class="history-modal-panel-header">
          ${adjustModalHeadingHtml(row)}
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <label class="chk-adjust-field-label">
            Effective Date
            <input type="date" class="wsp-field chk-adjust-date-input" value="${escapeHtml(prefill?.effectiveDate || defaultEffectiveDateForRow(row))}" />
          </label>
          <div class="chk-adjust-sign-row">
            <button type="button" class="chk-adjust-sign-button${sign === 1 ? ' chk-adjust-sign-button--active' : ''}" data-sign="1">+ Add</button>
            <button type="button" class="chk-adjust-sign-button${sign === -1 ? ' chk-adjust-sign-button--active' : ''}" data-sign="-1">&minus; Remove</button>
          </div>
          <label class="chk-adjust-field-label">
            Units
            <input type="number" min="1" step="1" class="wsp-field chk-adjust-units-input" placeholder="0" value="${prefill?.unitsAmount || ''}" />
          </label>
          <p class="status error chk-adjust-modal-error" hidden></p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link chk-adjust-save-button" disabled>Save</button>
            <button type="button" class="chk-adjust-exit-button">Exit</button>
          </div>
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
    overlay.querySelector('.chk-adjust-exit-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    let currentSign = sign;
    const signButtons = [...overlay.querySelectorAll('.chk-adjust-sign-button')];
    const dateInput = overlay.querySelector('.chk-adjust-date-input');
    const unitsInput = overlay.querySelector('.chk-adjust-units-input');
    const saveButton = overlay.querySelector('.chk-adjust-save-button');

    signButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        currentSign = Number(btn.dataset.sign);
        signButtons.forEach((b) => b.classList.toggle('chk-adjust-sign-button--active', b === btn));
      });
    });
    // Save greyed out with no units, exactly as specified -- a non-numeric
    // or zero amount is treated the same as empty, not a parse error.
    function updateSaveEnabled() {
      const amount = Number(unitsInput.value);
      saveButton.disabled = !unitsInput.value || !Number.isFinite(amount) || amount <= 0;
    }
    unitsInput.addEventListener('input', updateSaveEnabled);
    updateSaveEnabled();

    saveButton.addEventListener('click', () => {
      const effectiveDate = dateInput.value;
      const unitsAmount = Math.trunc(Number(unitsInput.value));
      const errorEl = overlay.querySelector('.chk-adjust-modal-error');
      if (!effectiveDate) {
        errorEl.hidden = false;
        errorEl.textContent = 'Effective Date is required.';
        return;
      }
      close();
      openAdjustUnitsConfirmModal(row, effectiveDate, currentSign, unitsAmount, triggerButton);
    });
    unitsInput.focus();
  }

  // Second popup -- by request, shows current (red) vs new (green) units,
  // cost, and sell before anything is actually sent, since a real Autotask
  // ContractServiceAdjustment can never be edited or deleted once created
  // (only reversed by a later opposite adjustment). New Cost/Sell are
  // computed from THIS row's own already-known per-unit rate
  // (perItem(cost/price, units) -- confirmed live against real contract
  // data that these divide evenly), not a separate fetch -- Autotask itself
  // prices the real adjustment the same way server-side, since
  // adjustedUnitPrice/adjustedUnitCost are deliberately never sent (see
  // contract-services/server.js's own adjustUnits()).
  function openAdjustUnitsConfirmModal(row, effectiveDate, sign, unitsAmount, triggerButton) {
    const unitChange = sign * unitsAmount;
    // By request: when a change is already pending for the next period
    // (row.nextPeriodUnits -- the same value the main table's own "1 (2)"
    // bracket already shows), base New on THAT pending count rather than
    // the currently-billing row.units. The Effective Date defaults to the
    // start of next period (see defaultEffectiveDateForRow()), so a new
    // adjustment almost always stacks on top of a change already scheduled
    // to take effect then, not on top of what's billing right now -- won't
    // always net out exactly right (a chain of several pending
    // adjustments, or one effective mid-period), but reads far clearer
    // than silently basing it on the current period alone.
    const baseUnits = row.nextPeriodUnits ?? row.units;
    const newUnits = baseUnits + unitChange;
    const costRate = perItem(row.cost, row.units);
    const priceRate = perItem(row.price, row.units);
    const newCost = costRate === null || costRate === undefined ? null : costRate * newUnits;
    const newPrice = priceRate === null || priceRate === undefined ? null : priceRate * newUnits;
    // Same "current (pending)" bracket format unitsCell() already uses on
    // the main table, so the Current column here reads consistently with
    // what's already on screen behind this popup -- full size, not
    // .inline-subtext's smaller size, since on this popup the bracketed
    // number is the one the New column's own math actually uses, not a
    // secondary detail.
    const currentUnitsDisplay =
      row.nextPeriodUnits === null || row.nextPeriodUnits === row.units
        ? escapeHtml(row.units)
        : `${escapeHtml(row.units)} <span class="chk-adjust-pending-count">(${escapeHtml(row.nextPeriodUnits)})</span>`;

    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel chk-adjust-units-modal-panel">
        <div class="history-modal-panel-header">
          <div>
            ${adjustModalHeadingHtml(row)}
            <div class="chk-adjust-modal-date"><span class="chk-adjust-modal-date-label">Effective Date:</span> <span class="chk-adjust-modal-date-value">${formatServiceDate(effectiveDate)}</span></div>
          </div>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <table class="chk-adjust-confirm-table">
            <thead><tr><th></th><th>Current</th><th>New</th></tr></thead>
            <tbody>
              <tr><td>Units</td><td class="cell-flag-red">${currentUnitsDisplay}</td><td class="cell-flag-green">${escapeHtml(newUnits)}</td></tr>
              <tr><td>Cost</td><td class="cell-flag-red">${formatPrice(row.cost)}</td><td class="cell-flag-green">${formatPrice(newCost)}</td></tr>
              <tr><td>Sell</td><td class="cell-flag-red">${formatPrice(row.price)}</td><td class="cell-flag-green">${formatPrice(newPrice)}</td></tr>
            </tbody>
          </table>
          <p class="status error chk-adjust-modal-error" hidden></p>
          <div class="wsp-form-actions">
            <button type="button" class="button-link chk-adjust-confirm-button">Confirm</button>
            <button type="button" class="chk-adjust-back-button">Back</button>
          </div>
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
    overlay.querySelector('.chk-adjust-back-button').addEventListener('click', () => {
      close();
      openAdjustUnitsModal(row, { effectiveDate, sign, unitsAmount }, triggerButton);
    });

    const confirmButton = overlay.querySelector('.chk-adjust-confirm-button');
    confirmButton.addEventListener('click', async () => {
      const errorEl = overlay.querySelector('.chk-adjust-modal-error');
      errorEl.hidden = true;
      confirmButton.disabled = true;
      confirmButton.textContent = 'Saving...';
      try {
        await fetchJson('/api/check-client/services/adjust-units', 'POST', {
          contractId: row.contractId,
          serviceId: row.serviceId,
          contractServiceID: row.contractServiceID,
          contractServiceBundleID: row.contractServiceBundleID,
          isBundle: row.isBundle,
          effectiveDate,
          unitChange,
        });
        close();
        // Flip the triggering Update pill to a disabled "Wait" (never
        // re-enabled here -- loadServices()'s own re-render below either
        // drops it entirely, once the mismatch it was fixing is gone, or
        // rebuilds a fresh enabled one), by request -- its own real write
        // just succeeded, but this refresh is slow enough that leaving it
        // clickable in the meantime invites a second, redundant
        // adjustment on the same line before the first is even reflected.
        if (triggerButton) {
          triggerButton.disabled = true;
          triggerButton.textContent = 'Wait';
          triggerButton.classList.add('chk-tce-update-btn--wait');
        }
        await loadServices(autotaskClientInput.value.trim(), exactClientInput.checked, monthInput.value);
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
        confirmButton.disabled = false;
        confirmButton.textContent = 'Confirm';
      }
    });
  }

  // ---------------------------------------------------------------------
  // Section 5 -- Datto RMM (devices & open alerts), read-only
  // ---------------------------------------------------------------------

  // Real gap, confirmed (same kind of bug loadServices()'s own comment
  // already documents): this was the one section whose own load() never
  // re-rendered the Client Check Summary at all, even though Tech Cover's
  // own TC Calc reads lastDattoData for its W/S/N/O counts. Harmless
  // before Tech Cover existed (nothing else depended on this), but once
  // it did, a Datto refresh (including the new "Refresh" button on the
  // Tech Cover section itself) could finish and silently leave the
  // Summary showing stale counts. Now calls it on every path, same
  // "whichever load finishes LAST leaves the freshest view" convention
  // every other section here already follows.
  async function loadDattoRmm(site, force, exactSite) {
    dattoStatusEl.hidden = false;
    dattoStatusEl.className = 'status';
    dattoSummaryEl.hidden = true;
    dattoCurrentDataNoteEl.hidden = true;
    dattoResultsEl.innerHTML = '';
    // No confirmed Datto Site (see effectiveValue() above) -- by request,
    // this page no longer falls back to a fuzzy search here; skips the
    // fetch entirely rather than guessing.
    if (!site) {
      dattoStatusEl.textContent = 'No confirmed Datto Site match for this company -- enter one above to see devices.';
      activeRenderers.renderClientCheckSummary();
      dattoSettled = true;
      updateClientLabel();
      return;
    }
    dattoInFlight = true;
    activeRenderers.setDattoLoading(site);
    try {
      const params = new URLSearchParams({ site });
      if (force) params.set('force', 'true');
      if (exactSite) params.set('exactSite', 'true');
      const data = await fetchJson(`/api/check-client/datto-rmm?${params.toString()}`, 'GET');
      lastDattoData = data;
      activeRenderers.renderDattoRmm(data);
      activeRenderers.renderClientCheckSummary();
    } catch (err) {
      activeRenderers.renderDattoError(err.message);
      activeRenderers.renderClientCheckSummary();
    } finally {
      dattoInFlight = false;
      dattoSettled = true;
      updateClientLabel();
    }
  }

  // Split out of loadDattoRmm() -- see setOrdersLoading()'s own comment
  // above.
  function setDattoLoading(site) {
    dattoStatusEl.hidden = false;
    dattoStatusEl.className = 'status loading';
    dattoStatusEl.textContent = `Loading Datto RMM devices for "${site}"...`;
    dattoSummaryEl.hidden = true;
    dattoCurrentDataNoteEl.hidden = true;
    dattoResultsEl.innerHTML = '';
  }

  function renderDattoError(message) {
    dattoStatusEl.hidden = false;
    dattoStatusEl.className = 'status error';
    dattoStatusEl.textContent = `Error: ${message}`;
  }

  function renderDattoRmm(data) {
    updateClientLabel();
    if (!data.connected) {
      dattoStatusEl.hidden = false;
      dattoStatusEl.className = 'status';
      dattoStatusEl.textContent = 'Datto RMM is not configured in .env.';
      dattoSummaryEl.hidden = true;
      dattoCurrentDataNoteEl.hidden = true;
      dattoResultsEl.innerHTML = '';
      return;
    }
    dattoStatusEl.hidden = true;
    dattoSummaryEl.hidden = false;
    dattoCurrentDataNoteEl.hidden = false;
    const alertsText = data.alertsTotalCount > 0 ? `, ${data.alertsTotalCount} open High/Critical alert${data.alertsTotalCount === 1 ? '' : 's'}` : ', no open High/Critical alerts';
    dattoSummaryEl.innerHTML = `<strong>${data.totalDevices}</strong> device${data.totalDevices === 1 ? '' : 's'} (${data.onlineCount} online, ${data.offlineCount} offline, ${data.rebootRequiredCount} reboot required) across ${data.bySite.length} site${data.bySite.length === 1 ? '' : 's'}${alertsText}<span class="inline-subtext"> -- as of ${formatDateTime(data.asOf)}</span>`;

    dattoResultsEl.innerHTML = '';
    if (data.bySite.length === 0) {
      dattoResultsEl.innerHTML = '<p class="status">No matching Datto RMM sites found.</p>';
      return;
    }

    if (data.alertsTotalCount > 0) {
      const alertsGroup = document.createElement('div');
      alertsGroup.className = 'resource-group';
      alertsGroup.innerHTML = `
        <div class="resource-group-header"><span>Open Alerts (High/Critical)</span><span class="count">${data.alertsTotalCount}</span></div>
        <table>
          <thead>
            <tr class="shaded-row"><th>Time</th><th>Site</th><th>Priority</th><th>Device</th><th>Message</th></tr>
          </thead>
          <tbody>${alertRowsHtml(data.alerts)}</tbody>
        </table>
        ${data.alertsTruncated ? '<p class="inline-subtext" style="padding:0.5rem 1rem;">More alerts exist than shown -- the account-wide alert fetch hit its own cap.</p>' : ''}
      `;
      dattoResultsEl.appendChild(alertsGroup);
    }

    for (const site of data.bySite) {
      const groupEl = document.createElement('div');
      groupEl.className = 'resource-group';
      const header = document.createElement('div');
      header.className = 'resource-group-header';
      header.innerHTML = `<span>${escapeHtml(site.site)}</span><span class="count">${site.devices.length} device${site.devices.length === 1 ? '' : 's'}</span>`;
      groupEl.appendChild(header);

      // By request: instead of one long flat device list per site, show
      // counts by device type (Datto's own deviceType.category/type --
      // "Desktop"/"Laptop"/"Server"/"Network Device"/etc, see
      // mapDeviceSummary() in datto-rmm/lib.js), each expandable to that
      // type's own device list on click. Same real
      // .resource-group-header--toggle/.toggle-arrow collapsible
      // convention Completed Tickets/Ticket Times' own resource groups
      // already use, reused here rather than invented fresh -- collapsed
      // by default, same as those. deviceType is UNCONFIRMED against this
      // account's real live payload (see that field's own comment in
      // datto-rmm/lib.js) -- if it turns out every device falls back to
      // "Unknown", this still works, just as one bucket, until that's
      // confirmed/fixed properly.
      const byType = new Map();
      for (const d of site.devices) {
        const type = d.deviceType || 'Unknown';
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push(d);
      }
      const types = [...byType.keys()].sort((a, b) => a.localeCompare(b));

      for (const type of types) {
        const devices = byType.get(type);
        const typeHeader = document.createElement('div');
        typeHeader.className = 'resource-group-header resource-group-header--toggle chk-datto-type-header';
        typeHeader.innerHTML = `<span><span class="toggle-arrow">▸</span>${escapeHtml(type)}</span><span class="count">${devices.length} device${devices.length === 1 ? '' : 's'}</span>`;
        groupEl.appendChild(typeHeader);

        const typeContent = document.createElement('div');
        typeContent.hidden = true;
        typeContent.innerHTML = `
          <table>
            <thead>
              <tr class="shaded-row"><th>Hostname</th><th>Online</th><th>OS</th><th>Patch Status</th><th>Last User</th><th>External IP</th><th>Last Seen</th></tr>
            </thead>
            <tbody>${deviceRowsHtml(devices)}</tbody>
          </table>
        `;
        groupEl.appendChild(typeContent);

        const arrow = typeHeader.querySelector('.toggle-arrow');
        typeHeader.addEventListener('click', () => {
          typeContent.hidden = !typeContent.hidden;
          arrow.textContent = typeContent.hidden ? '▸' : '▾';
        });
      }
      dattoResultsEl.appendChild(groupEl);
    }
  }

  function deviceRowsHtml(devices) {
    return devices
      .map(
        (d) => `
      <tr>
        <td>${escapeHtml(d.hostname)}${d.rebootRequired ? ' <span class="text-highlight-orange">(reboot required)</span>' : ''}</td>
        <td class="${d.online ? 'cell-flag-green' : 'cell-flag-red'}">${d.online ? 'Online' : 'Offline'}</td>
        <td>${escapeHtml(d.os)}</td>
        <td>${escapeHtml(d.patchStatus)}</td>
        <td>${escapeHtml(d.lastUser)}</td>
        <td class="ticket-number">${escapeHtml(d.extIpAddress || '')}</td>
        <td class="ticket-number">${formatDateTime(d.lastSeen)}</td>
      </tr>`
      )
      .join('');
  }

  function alertRowsHtml(alerts) {
    return alerts
      .map(
        (a) => `
      <tr>
        <td class="ticket-number">${formatDateTime(a.timestamp)}</td>
        <td>${escapeHtml(a.siteName)}</td>
        <td class="${a.priority === 'Critical' ? 'cell-flag-red' : 'cell-flag-blue'}">${escapeHtml(a.priority)}</td>
        <td>${escapeHtml(a.deviceName)}</td>
        <td>${escapeHtml(a.message)}</td>
      </tr>`
      )
      .join('');
  }

  // ---------------------------------------------------------------------
  // Shared boilerplate -- no shared module for this in the codebase (every
  // page keeps its own copy), so this is copied from Contract Checks'
  // own client.js.
  // ---------------------------------------------------------------------

  // This mount is now the active one -- see activeRenderers' own comment
  // up top. Registered before the restore calls below (though it wouldn't
  // matter either way -- these are hoisted function declarations, already
  // callable from the top of mount()).
  activeRenderers = {
    renderOrders,
    renderSubscriptions,
    renderM365Tenancy,
    renderServices,
    renderDattoRmm,
    renderClientCheckSummary,
    setOrdersLoading,
    renderOrdersError,
    setSubsLoading,
    renderSubsError,
    setM365Waiting,
    setM365NoClient,
    setM365Loading,
    renderM365Error,
    setServicesLoading,
    renderServicesError,
    setDattoLoading,
    renderDattoError,
  };

  // Restores the resolved-field UI (and the effective values it implies)
  // on a same-session remount, same as every lastXxxData restore below --
  // computed fresh from the restored resolveMatches/overrides rather than
  // persisted as their own separate values, so there's only one place
  // (effectiveValue()) that ever decides what "effective" means.
  renderIngramClientField();
  renderDattoSiteField();
  effectiveIngramClientValue = effectiveValue(resolveMatches, 'ingramClient', ingramClientOverride);
  effectiveDattoSiteValue = effectiveValue(resolveMatches, 'dattoSite', dattoSiteOverride);

  // Each section's own settled flag (see its declaration above) is a
  // per-mount local, not module-scope -- restored here from whether its
  // own lastXxxData survived the remount, so the Client label doesn't
  // wrongly show blank lines for a search that actually already completed
  // last time this page was open.
  ordersSettled = lastOrdersData !== null;
  subsSettled = lastSubscriptionsData !== null;
  microsoftSettled = lastM365Data !== null;
  servicesSettled = lastServicesData !== null;
  dattoSettled = lastDattoData !== null;

  // A load still in flight wins over a stale finished result, section by
  // section -- see searchInFlight's own comment up top. searchButton's
  // own disabled state (and each section's own loading text) is restored
  // this way rather than left to default back to enabled/pristine, which
  // is what made an in-flight search look stopped on return to this tab.
  searchButton.disabled = searchInFlight;
  if (ordersInFlight) setOrdersLoading(effectiveIngramClientValue);
  else if (lastOrdersData) renderOrders(lastOrdersData);
  if (subsInFlight) setSubsLoading(effectiveIngramClientValue);
  else if (lastSubscriptionsData) renderSubscriptions(lastSubscriptionsData);
  if (m365Phase === 'loading') setM365Loading();
  else if (m365Phase === 'waiting') setM365Waiting();
  else if (lastM365Data) renderM365Tenancy(lastM365Data);
  if (servicesInFlight) setServicesLoading(monthInput.value);
  else if (lastServicesData) renderServices(lastServicesData);
  if (dattoInFlight) setDattoLoading(effectiveDattoSiteValue);
  else if (lastDattoData) renderDattoRmm(lastDattoData);
  renderClientCheckSummary();
  updateClientLabel();

  async function fetchJson(url, method, body) {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    if (res.status !== 204) data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  function capitalize(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString();
  }

  // Plain YYYY-MM-DD date (no time component) -- AEST-anchored, same
  // convention Contract Checks/Ingram Subscriptions/Orders already use for
  // their own date-only fields (pendingDate, subscription creation/renewal/
  // expiration dates).
  function formatDate(isoDateOnly) {
    if (!isoDateOnly) return '';
    return new Date(`${isoDateOnly}T00:00:00.000Z`).toLocaleDateString(undefined, { timeZone: 'Australia/Brisbane' });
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
