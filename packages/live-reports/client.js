// Live Reports -- "Present to Client" -- by request: a live-pulled
// equivalent of Datto RMM's own canned "Executive Summary Report" PDF,
// for one client at a time. Reuses the shared gauge/donut/KPI-tile widget
// builders (gaugeSvg/donutWidget/kpiTileRow, /report-widgets.js) -- same
// visual language these widgets have always used, not a second chart
// implementation. See server.js's own header for what is and isn't
// reproduced here -- Open Alerts is Critical/High only; Asset Management/
// Monitoring ARE now shown (Scorecard below, plus their own breakdown
// tables -- see assetManagementTableHtml()/monitoringTableHtml() below),
// computed via server.js's own real re-creation of Datto's canned-report
// formulas (see server.js's own computeAssetManagementDetail()/
// computeMonitoringDetail() comments).
import { gaugeSvg, donutWidget, donutSvg, kpiTileRow, deviceTypeBarWidget, checkinFreshnessWidget, deviceListTableHtml, wireDeviceFilters, checkIconSvg } from '/report-widgets.js';

export const id = 'live-reports';
export const label = 'Live Reports';

// Same hex values executiveSummaryWidgetsHtml()/patchManagementSummaryWidgetsHtml()
// (report-widgets.js) already use for these exact legend
// labels -- kept as a small local copy rather than importing/exporting
// that function's own internal map, same "copy the small color literal,
// don't reach into another widget's private const" convention that file's
// own per-report-kind color maps already follow for each other.
const PATCH_COLORS = {
  'Fully Patched': '#16a34a',
  'Approved Pending': '#86c95e',
  'Install Error': '#f59e0b',
  'Reboot Required': '#dc2626',
  'No Data': '#7f1d1d',
  'No Policy': '#9aa3af',
};
const ANTIVIRUS_COLORS = {
  'Running and Up to Date': '#16a34a',
  'Not up to date': '#f59e0b',
  'Not Running': '#dc2626',
  'Not Detected': '#7f1d1d',
};
// 'Not Compliant' shown as its own real label here (not the "In Progress"
// rename Make Report's own PDF-derived Executive Summary widget applies)
// -- this page's numbers are live-computed from today's real device
// state, not a point-in-time PDF, so the literal Datto status reads more
// honestly than that page's own softened wording.
const SOFTWARE_COLORS = {
  Compliant: '#16a34a',
  'Not Compliant': '#f59e0b',
  Unmanaged: '#9aa3af',
};

function donutFromLegend(title, legend, colors, deviceHealthItemKey) {
  const segments = Object.entries(legend).map(([label, value]) => ({ label, value, color: colors[label] || '#9aa3af' }));
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const widget = donutWidget(title, segments, total);
  if (!deviceHealthItemKey) return widget;
  // Corner checkbox, by request ("Allow Each of the Workstation widgets to
  // have their own tick box") -- donutWidget() is shared with other pages
  // (report-widgets.js), so its own markup is never touched
  // beyond adding a class and inserting the checkbox right after its own
  // opening tags (string surgery, not a wrapping div -- a wrapper div
  // would sit OUTSIDE the flex item .mtg-widget-grid actually sizes/
  // stretches, breaking row-height matching with its siblings; this way
  // .live-reports-cyber-card lands on the real .mtg-widget div itself,
  // same as the 6 Cybersecurity Systems cards above do directly).
  return widget
    .replace('class="mtg-widget"', 'class="mtg-widget live-reports-cyber-card"')
    .replace('<p class="mtg-widget-title">', `${deviceHealthItemCornerToggleHtml(deviceHealthItemKey)}<p class="mtg-widget-title">`);
}

// Module scope, not nested inside mount() like it used to be -- the
// vendor-summary functions below are top-level (built once, reused by
// every mount()), so they need their own escaping helper in a scope they
// can actually reach, not one buried inside mount()'s own closure.
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// "Include in PDF" tick boxes, by request -- every section (sits inline
// right next to its own heading, by request) and every Cybersecurity
// Systems/Device Health widget box (small checkbox in its own corner)
// gets one, ticked by default. No visible "Include in PDF" text, by
// request -- just the checkbox, with a tooltip. Pure markup here --
// mount() below tracks the actual on/off state (sectionToggles/
// cyberCardToggles/deviceHealthItemToggles, via one delegated change
// listener on `container` itself) and sends it as `sections`/
// `sections.cyberCards`/`sections.deviceHealthItems` on the /pdf request;
// pdf-template.js treats a missing/undefined key as shown, so an unticked
// box is the only thing that ever hides something.
function sectionToggleHtml(key, label) {
  return `<input type="checkbox" class="live-reports-section-toggle-input" data-section="${key}" title="Untick to leave ${escapeHtml(label)} out of the PDF" checked />`;
}
// Same toggle, but WITH the section's own name shown -- for the 4
// narrative sections below, which have no on-screen heading of their own
// to sit next to (they're PDF-only, written by Generate Summary), so the
// name has to be shown here or nowhere.
function namedSectionToggleHtml(key, label) {
  return `<label class="live-reports-section-toggle" title="Untick to leave ${escapeHtml(label)} out of the PDF"><input type="checkbox" class="live-reports-section-toggle-input" data-section="${key}" checked /> ${escapeHtml(label)}</label>`;
}
// `checked` defaults true (every card starts ticked) -- Email Domain
// Protection passes false when there's no resolvable domain yet, by
// request ("untick this section so that it is excluded from the PDF"),
// since there's nothing real to show in that case.
function cyberCardToggleHtml(key, checked = true) {
  return `<label class="live-reports-card-toggle" title="Untick to leave this card out of the PDF"><input type="checkbox" class="live-reports-card-toggle-input" data-cyber-card="${key}" ${checked ? 'checked' : ''} /></label>`;
}
// Device Health's own sub-items (Asset Management/Monitoring tables, each
// Workstations donut), by request -- a separate tracked bucket/data
// attribute from cyberCardToggleHtml above since these nest under
// sections.deviceHealthItems, not sections.cyberCards, on the server.
function deviceHealthItemToggleHtml(key, label) {
  return `<input type="checkbox" class="live-reports-device-health-item-toggle-input" data-device-health-item="${key}" title="Untick to leave ${escapeHtml(label)} out of the PDF" checked />`;
}
// Corner-positioned variant of the above, for a widget (like each
// Workstations donut) whose own heading lives inside a SHARED component
// (donutWidget(), report-widgets.js) this file can't reach
// into without touching a module other pages also use -- same
// .live-reports-cyber-card/.live-reports-card-toggle corner treatment the
// Cybersecurity Systems cards already use, just a different data
// attribute so it's tracked separately.
function deviceHealthItemCornerToggleHtml(key) {
  return `<label class="live-reports-card-toggle" title="Untick to leave this out of the PDF"><input type="checkbox" class="live-reports-device-health-item-toggle-input" data-device-health-item="${key}" checked /></label>`;
}

// Scorecard, by request ("show the Scorecard on the on screen view before
// the Workstations") -- same AREA/RESULT/STATUS rows and same 90/70
// On Track/Watch/In Progress thresholds pdf-template.js's own
// statusForScore()/scorecardStatus() already use, so the on-screen page
// and the exported PDF read as the same scorecard, not two different
// ones. "Action needed" shows as "In Progress" here too, same PDF-only
// relabel reasoning (a lower score reads as actively being worked
// through, not a fixed hard failure) -- this IS that same scorecard, on
// screen now as well as in the PDF.
function scorecardStatus(score) {
  if (score === null || score === undefined) return { label: 'Unknown', tier: '' };
  if (score >= 90) return { label: 'On track', tier: 'good' };
  if (score >= 70) return { label: 'Watch', tier: 'warn' };
  return { label: 'In Progress', tier: 'bad' };
}
function scorecardRow(area, result, score) {
  const status = scorecardStatus(score);
  return `<tr><td>${escapeHtml(area)}</td><td>${escapeHtml(result)}</td><td><span class="mtg-score-badge mtg-score-badge--${status.tier}">${escapeHtml(status.label)}</span></td></tr>`;
}
// `vendors` is OPTIONAL -- the Scorecard renders immediately off the main
// report alone (SaaS Alerts/SaaS Protection rows just don't exist yet),
// then loadVendorSummaries() below re-renders it with those 2 rows added
// once vendors has actually loaded, same "fast first paint, fill in
// vendor data after" split this page's own Other Systems section already
// uses.
function scorecardHtml(report, vendors) {
  const rows = [
    report.assetManagement != null && scorecardRow('Asset Management', `${report.assetManagement}%`, report.assetManagement),
    report.monitoring != null && scorecardRow('Monitoring', `${report.monitoring}%`, report.monitoring),
    report.workstation && scorecardRow('Workstation Patch Management', `${report.workstation.patch.score}%`, report.workstation.patch.score),
    report.workstation && scorecardRow('Workstation Software Compliance', `${report.workstation.software.score}%`, report.workstation.software.score),
    report.workstation && scorecardRow('Workstation Antivirus', `${report.workstation.antivirus.score}%`, report.workstation.antivirus.score),
    report.server && scorecardRow('Server Antivirus', `${report.server.antivirus.score}%`, report.server.antivirus.score),
    scorecardRow('Open Alerts (Critical/High)', String(report.alertsTotalCount), report.alertsTotalCount > 0 ? 50 : 100),
    vendors &&
      vendors.saasAlerts.status === 'ok' &&
      vendors.saasAlerts.monitored &&
      scorecardRow(
        'SaaS Alerts (30 days)',
        `${vendors.saasAlerts.criticalCount} critical, ${vendors.saasAlerts.mediumCount} medium`,
        vendors.saasAlerts.criticalCount > 0 ? 40 : vendors.saasAlerts.mediumCount > 0 ? 75 : 100
      ),
    vendors && vendors.saasProtection.status === 'ok' && vendors.saasProtection.installed && scorecardRow('SaaS Protection (Backup)', `${vendors.saasProtection.backupPercentage}%`, vendors.saasProtection.backupPercentage),
  ]
    .filter(Boolean)
    .join('');
  return `
    <div id="scorecard-table">
      <h2 class="client-summary-section-heading">Scorecard ${sectionToggleHtml('scorecard', 'Scorecard')}</h2>
      <table class="live-reports-scorecard-table">
        <thead><tr><th>Area</th><th>Result</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// Asset Management / Monitoring breakdown tables, by request ("I thought
// you were going to give me some widgets and device info") -- the Scorecard
// above already shows each one's rolled-up %, but these are the REAL
// per-check/per-priority numbers behind it (server.js's own
// computeAssetManagementDetail()/computeMonitoringDetail()), same structure
// as Datto's own canned report's own "Asset Management" and "Total Alerts
// by Priority" tables. Reuses .live-reports-scorecard-table (same look as
// the Scorecard immediately above -- not a new table style) rather than a
// donut/KPI-tile treatment, since the real content here IS a small table,
// same as Datto's own report shows it.
function assetManagementTableHtml(detail) {
  if (!detail || !detail.checks || detail.checks.length === 0) return '';
  const rows = detail.checks
    .map((c) => `<tr><td>${escapeHtml(c.label)}</td><td>${c.passed} / ${c.total}</td><td><span class="mtg-score-badge mtg-score-badge--${scorecardStatus(c.score).tier}">${c.score == null ? 'No data' : `${c.score}%`}</span></td></tr>`)
    .join('');
  return `
    <h2 class="client-summary-section-heading">Asset Management <span class="inline-subtext">${detail.score != null ? `(${detail.score}%)` : ''}</span> ${deviceHealthItemToggleHtml('assetManagement', 'Asset Management')}</h2>
    <table class="live-reports-scorecard-table">
      <thead><tr><th>Check</th><th>Passed</th><th>Score</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}
function monitoringTableHtml(detail) {
  if (!detail || !detail.byPriority) return '';
  const rows = detail.byPriority
    .map((p) => `<tr><td>${escapeHtml(p.priority)}</td><td>${p.raised}</td><td>${p.resolved}</td><td>${p.unresolved}</td><td><span class="mtg-score-badge mtg-score-badge--${scorecardStatus(p.score).tier}">${p.score}%</span></td></tr>`)
    .join('');
  return `
    <h2 class="client-summary-section-heading">Monitoring <span class="inline-subtext">(${detail.score}%)</span> ${deviceHealthItemToggleHtml('monitoring', 'Monitoring')}</h2>
    <table class="live-reports-scorecard-table">
      <thead><tr><th>Priority</th><th>Raised</th><th>Resolved</th><th>Unresolved</th><th>Score</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

// Raised-in-last-30-days vs currently-Open counts, Critical/High/Moderate,
// by request ("show that widget with Raised in last 30 days and open
// alerts critical, high, moderate on the widget with their counts") --
// replaces the old plain "Open Alerts (Critical/High)" donut. `summary`
// is server.js's own alertSummaryByPriority ([{priority,
// raisedLast30Days, open}], from datto-rmm/lib.js's own
// getSiteAlertsBreakdown()). Wrapped in .mtg-widget itself (donutWidget()
// did the same for the widget it's replacing) so it still sizes/sits
// correctly inside the Overall Health View's own .mtg-widget-grid.
const ALERT_PRIORITY_BADGE_TIER = { Critical: 'bad', High: 'warn', Moderate: 'ok' };
function alertSummaryTableHtml(summary) {
  if (!summary || summary.length === 0) return '';
  const rows = summary
    .map(
      (p) =>
        `<tr><td><span class="mtg-score-badge mtg-score-badge--${ALERT_PRIORITY_BADGE_TIER[p.priority] || 'warn'}">${escapeHtml(p.priority)}</span></td><td>${p.raisedLast30Days}</td><td>${p.open}</td></tr>`
    )
    .join('');
  return `
    <div class="mtg-widget">
      <p class="mtg-widget-title">Alerts (Critical / High / Moderate)</p>
      <table class="live-reports-scorecard-table">
        <thead><tr><th>Priority</th><th>Raised (30d)</th><th>Open</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// A Datto RMM alert message can run to hundreds of characters (real
// example: a disk cleanup alert whose message is mostly a long run of
// "=" separator padding) -- blows the row out sideways instead of
// wrapping sensibly. Cut to a sensible on-screen length with a small
// glasses-icon link to the real full text in a popup
// (openAlertMessageModal() below), by request. Also addresses "line up
// the end with the Alerts box above" -- .live-reports-scorecard-table's
// own base width is `auto` (shrink-wraps to its own content, confirmed
// in styles.css; nothing here forces it to stretch), so the shorter the
// Message column's text, the closer this table's own natural width lands
// to the Alerts summary widget's own (just a tiny 3-column table, so
// it's already about as narrow as a real widget on this page gets).
const ALERT_MESSAGE_TRUNCATE_LEN = 50;

// The open Critical/High/Moderate alerts themselves, by request ("also
// list them") -- lets this be cross-checked directly against Datto RMM's
// own console instead of just trusting the widget's counts. On-screen
// only, not sent to the PDF (server.js's own `openAlerts` field carries
// the same mapAlert() shape datto-rmm/lib.js's getSiteAlertsBreakdown()
// returns) -- the PDF never shows this list at all, so the truncation
// here is purely a screen-rendering concern.
function openAlertsListHtml(alerts) {
  if (!alerts || alerts.length === 0) return '';
  const rows = alerts
    .map((a, i) => {
      const full = a.message || '';
      const isLong = full.length > ALERT_MESSAGE_TRUNCATE_LEN;
      const shown = isLong ? `${full.slice(0, ALERT_MESSAGE_TRUNCATE_LEN)}…` : full;
      return `<tr>
        <td><span class="mtg-score-badge mtg-score-badge--${ALERT_PRIORITY_BADGE_TIER[a.priority] || 'warn'}">${escapeHtml(a.priority)}</span></td>
        <td>${escapeHtml(a.deviceName)}</td>
        <td>${escapeHtml(shown || '—')}${
          isLong
            ? ` <button type="button" class="lr-alert-view-full-btn" data-alert-index="${i}" title="View full message"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="6" cy="14" r="4"/><circle cx="18" cy="14" r="4"/><path d="M10 14h4"/><path d="M2 13c0-3.5 1-7 4-7"/><path d="M22 13c0-3.5-1-7-4-7"/></svg></button>`
            : ''
        }</td>
        <td>${a.timestamp ? new Date(a.timestamp).toLocaleString() : '—'}</td>
      </tr>`;
    })
    .join('');
  return `
    <h2 class="client-summary-section-heading">Open Critical/High/Moderate Alerts <span class="inline-subtext">(${alerts.length})</span></h2>
    <table class="live-reports-scorecard-table">
      <thead><tr><th>Priority</th><th>Device</th><th>Message</th><th>Raised</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

// `data-alert-index` above is this SAME alerts array's own index -- cheap
// and safe (just an int in the DOM), rather than trying to carry the
// full message text through an HTML attribute.
function wireOpenAlertsLinks(container, alerts) {
  if (!alerts || alerts.length === 0) return;
  container.querySelectorAll('.lr-alert-view-full-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const alert = alerts[Number(btn.dataset.alertIndex)];
      if (alert) openAlertMessageModal(alert);
    });
  });
}

// Same .history-modal-overlay/.history-modal-panel shell + open/close/
// Escape/click-outside wiring every other popup on this dashboard uses
// (openInfoModal() in contract-checks/client.js is the direct model).
function openAlertMessageModal(alert) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel wsp-qa-modal-panel lr-alert-message-modal-panel">
      <div class="history-modal-panel-header">
        <span>${escapeHtml(alert.deviceName)} -- ${escapeHtml(alert.priority)} Alert</span>
        <button type="button" class="history-modal-close" aria-label="Close">✕</button>
      </div>
      <div class="history-modal-body">
        <p class="inline-subtext">${alert.timestamp ? new Date(alert.timestamp).toLocaleString() : '—'}</p>
        <p class="lr-alert-full-message">${escapeHtml(alert.message || '—')}</p>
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
}

// Proactive Maintenance, by request -- same list the PDF now shows (top of
// its own Devices page), server.js's own getProactiveMaintenanceItems()
// (live off the intranet's own Proactive Maintenance Jobs table, same as
// the Cybersecurity Systems descriptions -- see sharepoint-client.js),
// sourced once on the server rather than duplicated here, so the two
// surfaces can't drift apart. Now sits INSIDE the Device Health section
// box, last (after the Replacement Recommendation/Operating System
// donuts), by request -- it used to be its own separate top-level section
// further down the page. Styled as the same purple card the PDF's own
// drawProactiveMaintenanceNote() draws (2 columns, dash-bulleted, italic
// caption) -- literal brand-purple hex values, not the --purple/--card
// theme tokens, by design: this is the dashboard's one fixed brand-colour
// card treatment (same as the PDF, which is always on a white page), not
// something that should shift with light/dark mode. Being a plain inline
// card (not its own .lr-section-box) is exactly what lets it nest inside
// Device Health's own box without a double border.
function proactiveMaintenanceHtml(items) {
  if (!items || items.length === 0) return '';
  const half = Math.ceil(items.length / 2);
  const col = (colItems) => `<ul class="live-reports-proactive-maintenance-list">${colItems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
  return `
    <div class="live-reports-proactive-maintenance-box">
      <p class="live-reports-proactive-maintenance-heading">Proactive Maintenance ${sectionToggleHtml('proactiveMaintenance', 'Proactive Maintenance')}</p>
      <p class="live-reports-source-note">Source: live from the intranet's "Proactive Maintenance Jobs" table (falls back to a fixed built-in list if that table can't be reached). On screen only.</p>
      <div class="live-reports-proactive-maintenance-cols">${col(items.slice(0, half))}${col(items.slice(half))}</div>
      <p class="live-reports-proactive-maintenance-caption">Standard activities performed across all managed devices -- not scored.</p>
    </div>`;
}

// Understanding Your Scores / Cybersecurity Module Descriptions -- on
// screen now too, by request (both were PDF-only before: pdf-template.js's
// own drawScoreExplanations()/drawCybersecurityExplanations()). Fetched
// once per page load via loadReportExplanations() below (server.js's new
// GET /report-explanations, not siteName-scoped -- this reference text is
// the same regardless of which client's report is currently showing) and
// cached module-scope, same "survives a re-search, no need to re-fetch"
// reasoning every other module-scope cache on this page already follows.
// Sits at the very bottom of the page, after everything else, by request.
let reportExplanationsCache = null; // { scoreExplanations, cyberModules } | null (fetch failed)
let reportExplanationsPromise = null;

async function loadReportExplanations() {
  if (reportExplanationsCache) return reportExplanationsCache;
  if (!reportExplanationsPromise) {
    reportExplanationsPromise = fetch('/api/live-reports/report-explanations')
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        reportExplanationsCache = data;
        return data;
      })
      .catch((err) => {
        console.error('Live Reports: report-explanations load failed:', err);
        return null;
      })
      .finally(() => {
        reportExplanationsPromise = null;
      });
  }
  return reportExplanationsPromise;
}

// Shared boxed title+body list, same purple-card look as the PDF's own
// drawExplanationsBox() (pdf-template.js) -- see .live-reports-
// explanations-box (styles.css) for why these are literal brand-purple
// hex values, not theme tokens.
function explanationsBoxHtml(items) {
  if (!items || items.length === 0) return '';
  return `<div class="live-reports-explanations-box">${items
    .map((item) => `<p class="live-reports-explanations-title">${escapeHtml(item.title)}</p><p class="live-reports-explanations-body">${escapeHtml(item.body)}</p>`)
    .join('')}</div>`;
}

// Order matches how the user asked for these two ("Understanding your
// scores and Cybersecurity Module Descriptions"), same order the PDF
// itself draws them in.
function reportExplanationsHtml(data) {
  if (!data) return '';
  return `
    <h2 class="client-summary-section-heading">Understanding Your Scores</h2>
    <p class="live-reports-source-note">Source: fixed methodology notes maintained in this report's own template -- not derived from this client's live data. On screen only.</p>
    ${explanationsBoxHtml(data.scoreExplanations)}
    <h2 class="client-summary-section-heading">Cybersecurity Module Descriptions</h2>
    <p class="live-reports-source-note">Source: live from the intranet's "Cybersecurity Services for Managed Service Clients" table (falls back to a fixed built-in list if that table can't be reached). On screen only.</p>
    ${explanationsBoxHtml(data.cyberModules)}
  `;
}

// Microsoft License Counts, by request ("add a set of Microsoft license
// counts... Use the Product counts from the M365 Contract in Autotask") --
// the only section on this page backed by a real Autotask Company/Contract
// lookup rather than a Datto-site-name cross-reference (see server.js's own
// getM365LicenseCounts() comment for exactly how "current" counts are
// derived from Autotask's real ContractServiceUnits data, and why an
// ambiguous/missing company match is surfaced honestly rather than guessed
// past). Reuses .live-reports-scorecard-table's own look (grey header,
// centred last column) rather than a new table style.
function m365LicensesHtml(m365) {
  if (!m365) return '';
  const plainHeading = `<h2 class="client-summary-section-heading">Microsoft License Counts ${sectionToggleHtml('m365Licenses', 'Microsoft License Counts')}</h2>`;
  if (m365.status === 'ambiguous') {
    return `${plainHeading}<p class="inline-subtext">Multiple Autotask companies match this client's name -- can't show license counts without risking the wrong one. Matches: ${m365.matches.map((m) => escapeHtml(m.companyName)).join(', ')}</p>`;
  }
  if (m365.status === 'not-found') {
    return `${plainHeading}<p class="inline-subtext">No matching Autotask company found for this client.</p>`;
  }
  if (m365.status === 'no-contract') {
    return `${plainHeading}<p class="inline-subtext">No active M365 contract found in Autotask for ${escapeHtml(m365.companyName)}.</p>`;
  }
  if (m365.status !== 'ok') {
    return `${plainHeading}<p class="inline-subtext">Could not load Microsoft license counts.</p>`;
  }
  // Literal "(from contract)" now, by request -- not the real contract
  // name (which could be more than one contract anyway now that several
  // active M365*-named contracts are combined -- see server.js's own
  // getM365LicenseCounts()).
  const heading = `<h2 class="client-summary-section-heading">Microsoft License Counts <span class="inline-subtext">(from contract)</span> ${sectionToggleHtml('m365Licenses', 'Microsoft License Counts')}</h2>`;
  if (!m365.items || m365.items.length === 0) {
    return `${heading}<p class="inline-subtext">No current license counts found.</p>`;
  }
  // No header row, by request ("Product / Count... seems kind of
  // obvious") -- same showHeader: false the Scorecard table already uses
  // for the same reason, on the PDF side (drawM365LicensesTable()). Term
  // (Monthly/Annual) is its own column now, by request -- "--" when
  // Autotask's own invoiceDescription doesn't name one (a real case, see
  // parseM365Product()'s own comment).
  const rows = m365.items.map((item) => `<tr><td>${escapeHtml(item.product)}</td><td>${escapeHtml(item.term || '--')}</td><td>${item.count}</td></tr>`).join('');
  return `
    ${heading}
    <table class="live-reports-scorecard-table">
      <tbody>${rows}</tbody>
    </table>`;
}

// "Other Systems" section, by request -- one small widget card per vendor
// that actually has live data worth showing on-screen during a client
// meeting (no quick-glance badge row above them anymore, by request -- a
// vendor with nothing live to show just contributes no card at all, no
// placeholder of any kind).
function vendorWidgetsHtml(vendors) {
  const widgets = [];

  // SaaS Alerts -- by request, a literal 30-day window (see server.js's
  // own comment on why this isn't the "1 month" Client Summary uses).
  // Layout by request: the 3 count tiles smaller, stacked down the left
  // (.live-reports-saas-alerts-layout/-kpis, styles.css), Top Events as
  // an actual list to their right instead of a comma-joined sentence.
  if (vendors.saasAlerts.status === 'ok' && vendors.saasAlerts.monitored) {
    const sa = vendors.saasAlerts;
    // Critical-severity event names shown bold (red removed, by later
    // request) -- same "severity carried through, not lost once merged by
    // name" data server.js's own buildSaasAlertsSummary() now returns.
    // Counts shown here are each event name's own REAL critical/medium
    // counts, never merged into one combined number -- confirmed live this
    // session (Back 2 Basics) that merging them made the red-coloured
    // numbers add up to MORE than the real Critical tile, a genuine
    // accuracy bug a client could (and did) catch.
    const formatEventCounts = (e) => (e.criticalCount > 0 && e.mediumCount > 0 ? `${e.criticalCount} critical, ${e.mediumCount} medium` : String(e.criticalCount || e.mediumCount));
    const eventsListHtml =
      sa.topEvents.length > 0
        ? `<ul class="live-reports-saas-alerts-events">${sa.topEvents
            .map((e) => `<li${e.criticalCount > 0 ? ' class="live-reports-event-critical"' : ''}>${escapeHtml(e.name)} <span class="muted">(${formatEventCounts(e)})</span></li>`)
            .join('')}</ul>`
        : '<p class="inline-subtext">No alerts in this window.</p>';
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card">
        ${cyberCardToggleHtml('saasAlerts')}
        <p class="mtg-widget-title">SaaS Alerts (Last ${sa.windowDays} Days)</p>
        <div class="live-reports-saas-alerts-layout">
          <div class="live-reports-saas-alerts-kpis">
            ${kpiTileRow([
              { label: 'Critical', value: sa.criticalCount, tier: sa.criticalCount > 0 ? 'bad' : 'good' },
              { label: 'Medium', value: sa.mediumCount, tier: sa.mediumCount > 0 ? 'warn' : 'good' },
              { label: 'Low', value: sa.lowCount },
            ])}
          </div>
          ${eventsListHtml}
        </div>
      </div>`);
  }

  // SaaS Backups (renamed from "SaaS Protection (Backup)", by request) --
  // backupPercentage/billableSeatCount are the same figures the badge's
  // own hover detail already shows, repeated here visibly since this page
  // is meant to be read on-screen, not hovered. Layout by request, after
  // the first cut (3 tiles in one row + a list beside the whole row) read
  // wrong on a real screenshot -- "App Types Healthy"'s own longer label
  // wrapped to 2 lines, making that tile visibly taller than the other
  // two even though their widths matched. Now: Backup %/Seats on their own
  // row 1, App Types Healthy alone on row 2 with the per-app seat
  // breakdown sitting beside THAT one tile specifically, not the row
  // above.
  if (vendors.saasProtection.status === 'ok' && vendors.saasProtection.installed) {
    const sp = vendors.saasProtection;
    const tier = sp.backupPercentage == null ? undefined : sp.backupPercentage >= 95 ? 'good' : sp.backupPercentage >= 70 ? 'warn' : 'bad';
    // Per-app breakdown (Email/OneDrive/SharePoint/Teams), by request --
    // replaces the old "Needs attention: ..." summary line entirely (this
    // shows the same unhealthy-app information, just per-app and with a
    // seat count alongside it, so the summary line would just be
    // repeating a subset of this).
    const breakdownHtml =
      sp.appBreakdown.length > 0
        ? `<ul class="live-reports-app-breakdown">${sp.appBreakdown
            .map((a) => {
              const seatText = a.seatCount != null ? `${a.seatCount} seat${a.seatCount === 1 ? '' : 's'}` : a.status;
              return `<li${a.healthy ? '' : ' class="live-reports-app-unhealthy"'}>${escapeHtml(a.label)}: ${escapeHtml(seatText)}${a.healthy ? '' : ` <span class="muted">(${escapeHtml(a.status)})</span>`}</li>`;
            })
            .join('')}</ul>`
        : '';
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card">
        ${cyberCardToggleHtml('saasProtection')}
        <p class="mtg-widget-title">SaaS Backups</p>
        <div class="live-reports-saas-protection-row live-reports-saas-protection-row1">
          ${kpiTileRow([
            { label: 'Backup %', value: sp.backupPercentage ?? '--', tier },
            { label: 'Seats', value: sp.billableSeatCount ?? '--' },
          ])}
        </div>
        <div class="live-reports-saas-protection-row live-reports-saas-protection-row2">
          ${kpiTileRow([{ label: 'App Types Healthy', value: `${sp.appTypesHealthy}/${sp.appTypesTotal}` }])}
          ${breakdownHtml}
        </div>
      </div>`);
  }

  // Inky (email security) -- messagesProcessed/cautionCount/dangerCount are
  // INKY's own last-30-days statistics totals (server.js's own
  // buildInkySummary(): neutral/caution/danger daily counts, summed), same
  // "Last 30 Days" window every other date-ranged card in this section
  // already uses. Top Threat Reasons mirrors SaaS Alerts' own tiles-then-
  // list layout (.live-reports-inky-layout/-kpis/-reasons, styles.css), by
  // request.
  if (vendors.inky.status === 'ok' && vendors.inky.installed) {
    const ik = vendors.inky;
    const reasonsListHtml =
      ik.topReasons.length > 0
        ? `<ul class="live-reports-inky-reasons">${ik.topReasons.map((r) => `<li>${escapeHtml(r.label)} <span class="muted">(${r.count})</span></li>`).join('')}</ul>`
        : '<p class="inline-subtext">No threats flagged in this window.</p>';
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card">
        ${cyberCardToggleHtml('inky')}
        <p class="mtg-widget-title">Email Security <span class="muted">(30 days)</span></p>
        <div class="live-reports-inky-layout">
          <div class="live-reports-inky-top-kpis">
            ${kpiTileRow([
              { label: 'Protected Mailboxes', value: ik.protectedMailboxCount ?? '--', tier: 'good' },
              { label: 'Messages Processed', value: ik.messagesProcessed },
            ])}
          </div>
          <div class="live-reports-inky-bottom-row">
            <div class="live-reports-inky-severity-kpis">
              ${kpiTileRow([
                { label: 'Caution', value: ik.cautionCount, tier: ik.cautionCount > 0 ? 'warn' : 'good' },
                { label: 'Danger', value: ik.dangerCount, tier: ik.dangerCount > 0 ? 'bad' : 'good' },
              ])}
            </div>
            ${reasonsListHtml}
          </div>
        </div>
      </div>`);
  } else if (vendors.inky.status === 'error') {
    // By request: unlike every other vendor card here (which just vanishes
    // on a catchVendorError() failure, same as "not installed"), Inky's own
    // card STAYS, with a plain-English note instead of the real figures --
    // nothing here claims to know WHY it failed (could be anything from a
    // network blip to INKY's own API genuinely changing shape), so the
    // wording stays deliberately generic/reassuring rather than echoing the
    // real underlying error.message, which would be too technical to put
    // in front of a client reading this report.
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card">
        ${cyberCardToggleHtml('inky')}
        <p class="mtg-widget-title">Email Security <span class="muted">(30 days)</span></p>
        <p class="status warn">Email security platform is currently updating how it connects to this report, so live threat data couldn't be pulled in this time. This usually resolves on its own -- no action needed, and the figures will be back next time this report runs.</p>
      </div>`);
  }

  // Datto EDR -- agentCount/activeAgentCount/alertCount/alertCount30d are
  // summed/filtered across every matched Location (a client can have
  // several, see server.js's own comment), not just one. Locations tile
  // removed, 30-day alert tile added, by request -- see
  // buildDattoEdrSummary()'s own comment for how alertCount30d is derived
  // (the API itself has no working date-range filter). A real 2x2 grid
  // for these 4 tiles, by request -- kpiTileRow's own plain flex-wrap left
  // 3 tiles on row 1 and stretched the 4th alone across all of row 2
  // (confirmed wrong on a real screenshot); .live-reports-dattoedr-kpis
  // overrides it the same way .live-reports-kpi-grid already does for
  // Meeting Prep's own 4 Datto Live tiles.
  if (vendors.dattoEdr.status === 'ok' && vendors.dattoEdr.installed) {
    const edr = vendors.dattoEdr;
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card">
        ${cyberCardToggleHtml('dattoEdr')}
        <p class="mtg-widget-title">Endpoint Detection and Response (EDR)</p>
        <div class="live-reports-dattoedr-kpis">
          ${kpiTileRow([
            { label: 'Agents', value: edr.agentCount },
            { label: 'Active Agents', value: edr.activeAgentCount },
            { label: 'Open Alerts', value: edr.alertCount, tier: edr.alertCount > 0 ? 'bad' : 'good' },
            { label: 'Alerts (30 Days)', value: edr.alertCount30d, tier: edr.alertCount30d > 0 ? 'warn' : 'good' },
          ])}
        </div>
        ${edr.lastScannedOn ? `<p class="inline-subtext">Last scanned: ${new Date(edr.lastScannedOn).toLocaleString()}</p>` : ''}
      </div>`);
  }

  // Huntress -- incidentReportsCount is a LIFETIME total (Huntress's own
  // /organizations endpoint has no date-range param); caption shortened to
  // just that fact, by request.
  if (vendors.huntress.status === 'ok' && vendors.huntress.installed) {
    const h = vendors.huntress;
    const tiles = [
      { label: 'Agents Monitored', value: h.agentsCount ?? '--' },
      { label: 'Incident Reports', value: h.incidentReportsCount ?? '--', tier: h.incidentReportsCount > 0 ? 'warn' : 'good' },
    ];
    if (h.microsoft365UsersCount) tiles.push({ label: 'M365 Users', value: h.microsoft365UsersCount });
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card">
        ${cyberCardToggleHtml('huntress')}
        <p class="mtg-widget-title">Huntress Threat Watch</p>
        ${kpiTileRow(tiles)}
        <p class="inline-subtext">Lifetime total incidents.</p>
      </div>`);
  }

  // AutoElevate -- elevation requests/events widgets, by request. "Approved
  // (Manual)" is deliberately not labelled "by a technician" -- see
  // server.js's own classifyElevationOutcomes() comment for why that
  // distinction isn't reliably knowable from the API. donutSvg() used
  // directly rather than the full donutWidget() (which wraps itself in its
  // OWN .mtg-widget card) -- this already has its own outer .mtg-widget
  // card below, same as every other vendor widget here; nesting another
  // .mtg-widget inside it would double the border/padding.
  if (vendors.autoElevate.status === 'ok' && vendors.autoElevate.installed && vendors.autoElevate.deployedSince) {
    const ae = vendors.autoElevate;
    const el = ae.elevation;
    let body = '';
    if (el) {
      // Donut/KPI tile/top-apps widgets always shown now, by request --
      // even with zero elevation activity in the window (donutSvg() itself
      // already renders a plain empty ring + "0" centre label when every
      // segment is 0, same as every other zero-count donut on this page,
      // so there's no special-case rendering needed here beyond always
      // building `body` whenever `el` exists).
      const segments = [
        { label: 'Approved (Auto)', value: el.outcomes.autoApproved, color: '#16a34a' },
        { label: 'Approved (Manual)', value: el.outcomes.manualApproved, color: '#2563eb' },
        { label: 'Denied', value: el.outcomes.denied, color: '#dc2626' },
        { label: 'Pending', value: el.outcomes.pending, color: '#f59e0b' },
      ];
      const legendRows = segments
        .map(
          (s) =>
            `<div class="mtg-donut-legend-row" title="${escapeHtml(s.label)}"><span class="mtg-swatch" style="background:${s.color}"></span><span class="mtg-donut-legend-label">${escapeHtml(s.label)}</span><span class="mtg-donut-val">${s.value}</span></div>`
        )
        .join('');
      // No "No elevation requests" placeholder for the empty case, by
      // request -- the donut/legend already show 0 for every category, so
      // the caption was just repeating what's obvious from the zero.
      const topAppsHtml = el.topApps.length > 0 ? `<ul class="live-reports-saas-alerts-events">${el.topApps.map((a) => `<li>${escapeHtml(a.name)} <span class="muted">(${a.count})</span></li>`).join('')}</ul>` : '';
      // Requests Handled KPI tile (and the "Deployed since" line below, and
      // the trend-vs-previous-period calc it used to need) removed, by
      // request -- the donut + legend + top-apps list already say
      // everything that tile repeated. "(30 days)" moved into the title
      // itself (grey, via .muted), also by request, instead of the window
      // length only showing inside that now-removed tile's own label.
      body = `
        <div class="live-reports-saas-alerts-layout">
          <div class="mtg-donut-row">${donutSvg(segments, el.handledCount)}<div class="mtg-donut-legend">${legendRows}</div></div>
          ${topAppsHtml}
        </div>`;
    }
    widgets.push(`
      <div class="mtg-widget live-reports-cyber-card live-reports-autoelevate-card">
        ${cyberCardToggleHtml('autoElevate')}
        <p class="mtg-widget-title">AutoElevate${el ? ` <span class="muted">(${el.windowDays} days)</span>` : ''}</p>
        ${body}
      </div>`);
  }

  return widgets.join('');
}

// Email Domain Protection -- live DNS checks (DMARC/SPF/DKIM), by
// request. A brand new, separate card from Mail Domain Protection
// Monitoring (the manual-entry one, mdpCardHtml() below).
//
// IT Glue's own Domains feature turned out to be READ-ONLY via their
// public API (confirmed live -- GET works, every write shape tried
// 404s), so there's no "Save to IT Glue" button here any more. Instead,
// by request ("Allow the user of Live Reports to choose or enter a
// domain and prompt them to fix IT Glue"): when IT Glue has no
// resolvable primary domain, the admin can pick one of the client's
// existing IT Glue domains or type a brand new one, which runs the real
// DNS checks for THIS report only -- the 'needs-domain' card itself (not
// the resolved 'ok' card, by request) carries the small red reminder to
// go fix it for real in IT Glue, next to its own "Use this domain"
// button.
//
// The "include in PDF" checkbox starts UNTICKED whenever there's no
// resolved domain yet, by request ("untick this section so that it is
// excluded from the PDF") -- there's nothing real to show in that case,
// unlike every other card here which defaults ticked.
// Shared select/input pair -- used both by the 'ok' card's own always-
// visible picker and the unresolved states' own picker. `selectedDomain`
// pre-selects the dropdown's current match (the 'ok' case only -- there's
// nothing to pre-select when nothing's resolved yet).
function edpPickerFieldsHtml(domains, selectedDomain) {
  return `
    ${
      domains.length > 0
        ? `<label for="edp-domain-select">Use an existing IT Glue domain</label>
           <select id="edp-domain-select">
             <option value="">-- choose a domain --</option>
             ${domains.map((d) => `<option value="${escapeHtml(d.name)}" ${d.name === selectedDomain ? 'selected' : ''}>${escapeHtml(d.name)}</option>`).join('')}
           </select>`
        : ''
    }
    <label for="edp-new-domain">Or use this domain instead</label>
    <input type="text" id="edp-new-domain" placeholder="example.com.au" />
  `;
}

// "Set this Domain as Primary" checkbox, by request -- ticking it when
// "Use this domain" is clicked tags that domain as this organisation's own
// Primary Domain in IT Glue's Flexible Asset (see
// setPrimaryDomainForSite() server-side), not just for this one report.
// Only works for a domain already in IT Glue's own Domain Tracker (the
// dropdown's own options) -- a brand-new typed-in domain can't be tagged
// yet, and the save handler below surfaces that plainly if tried.
function edpSetPrimaryCheckboxHtml() {
  return `
    <label class="inline-checkbox-label" for="edp-set-primary-input">
      <input type="checkbox" id="edp-set-primary-input" />
      Set this Domain as Primary
    </label>
  `;
}

function emailDomainProtectionCardHtml(state) {
  if (state.status === 'loading') {
    return `
      <div class="mtg-widget live-reports-cyber-card" id="edp-card">
        ${cyberCardToggleHtml('emailDomainProtection', false)}
        <p class="mtg-widget-title">Mail Domain Protection DNS Check</p>
        <p class="inline-subtext live-reports-loading-text">Loading...</p>
      </div>`;
  }
  if (state.status === 'ok') {
    // Tagged with whichever provider's own record was actually found
    // (Microsoft/Google), by request -- email-domain-protection.js's own
    // checkSpf()/checkDkim() set `provider`; neither found (or not
    // present at all) leaves the row untagged.
    const providerTag = (provider) => (provider === 'microsoft' ? ' (Microsoft)' : provider === 'google' ? ' (Google)' : '');
    const rows = [
      {
        label: 'DMARC',
        present: state.dmarc.exists,
        status: !state.dmarc.exists
          ? null
          : state.dmarc.policy === 'reject'
            ? { text: 'Reject bad emails', cls: 'good' }
            : state.dmarc.policy === 'quarantine'
              ? { text: 'Quarantine bad emails', cls: 'warn' }
              : { text: 'Exists', cls: 'muted' },
      },
      { label: `SPF${providerTag(state.spf.provider)}`, present: state.spf.exists, status: null },
      { label: `DKIM${providerTag(state.dkim.provider)}`, present: state.dkim.exists, status: null },
    ];
    const rowsHtml = rows
      .map(
        (r) => `
      <div class="live-reports-edp-row">
        ${checkIconSvg(r.present ? 'pass' : 'fail')}
        <span class="live-reports-edp-row-label">${escapeHtml(r.label)}</span>
        ${r.status ? `<span class="live-reports-edp-row-status live-reports-edp-row-status--${r.status.cls}">${escapeHtml(r.status.text)}</span>` : ''}
      </div>`
      )
      .join('');
    // No "fix IT Glue" reminder here any more, by request -- that
    // instruction now lives only on the 'needs-domain' card itself (next
    // to its own Use this domain button, below), not repeated again here
    // once a domain's actually resolved. The override picker only shows
    // when the resolved domain ISN'T already an explicit Flexible Asset
    // tag, by request ("if a primary domain is found we don't need this
    // part") -- an EXPLICIT tag (state.primarySource === 'flexible-asset')
    // is already authoritative, so there's nothing to override; the
    // IMPLICIT single-domain fallback still offers the picker + "Set this
    // Domain as Primary" checkbox so it can be promoted to a real tag.
    const showPicker = state.primarySource !== 'flexible-asset';
    return `
      <div class="mtg-widget live-reports-cyber-card" id="edp-card">
        ${cyberCardToggleHtml('emailDomainProtection')}
        <p class="mtg-widget-title">Mail Domain Protection DNS Check</p>
        <p class="live-reports-edp-domain">Domain: ${escapeHtml(state.domain)}</p>
        <div class="live-reports-edp-rows">${rowsHtml}</div>
        ${
          showPicker
            ? `<div class="live-reports-edp-picker" id="edp-picker">
                 <p class="live-reports-edp-reason">Pick a different domain for this report:</p>
                 ${edpPickerFieldsHtml(state.domains || [], state.domain)}
                 <div class="live-reports-edp-action-row">
                   <button type="button" id="edp-save-button" class="button-link button-link--small">Use this domain</button>
                   ${edpSetPrimaryCheckboxHtml()}
                 </div>
                 <p class="status error" id="edp-error" hidden></p>
               </div>`
            : ''
        }
      </div>`;
  }
  // 'needs-domain' / 'org-not-found' / 'org-ambiguous' / 'error' -- no
  // resolvable domain from IT Glue, for whatever reason. The manual
  // picker/entry shows regardless of WHY (even an unresolved organization
  // doesn't stop the admin typing a domain by hand), by request.
  const domains = state.domains || [];
  // Short, by request ("Change this ... to be small text and just 'No
  // primary domain found in IT Glue'") -- the other 3 reasons keep their
  // own instruction sentence (there's genuinely more to explain there:
  // WHY there's no org match at all), just needs-domain is trimmed down.
  const reason =
    state.status === 'org-not-found'
      ? "Could not find this client's organization in IT Glue. Pick one below, or type one, to check it for this report."
      : state.status === 'org-ambiguous'
        ? "More than one IT Glue organization matches this client's name. Pick one below, or type one, to check it for this report."
        : state.status === 'needs-domain'
          ? 'No primary domain found in IT Glue'
          : 'Could not load Mail Domain Protection. Pick one below, or type one, to check it for this report.';
  return `
    <div class="mtg-widget live-reports-cyber-card" id="edp-card">
      ${cyberCardToggleHtml('emailDomainProtection', false)}
      <p class="mtg-widget-title">Mail Domain Protection DNS Check</p>
      <p class="live-reports-edp-reason">${escapeHtml(reason)}</p>
      ${edpPickerFieldsHtml(domains, null)}
      <div class="live-reports-edp-action-row">
        <button type="button" id="edp-save-button" class="button-link button-link--small">Use this domain</button>
        ${edpSetPrimaryCheckboxHtml()}
      </div>
      ${
        state.status === 'needs-domain'
          ? `<p class="live-reports-edp-fix-note live-reports-edp-fix-note--full">If the domain isn't listed above, add it to IT Glue's Domain Tracker first -- then it can be tagged as Primary.</p>`
          : ''
      }
      <p class="status error" id="edp-error" hidden></p>
    </div>`;
}

function vendorSummariesHtml(vendors) {
  if (!vendors) return '';
  // "Cybersecurity Systems" heading restored, by request (removed earlier
  // this session, now wanted back) -- same name as the PDF's own section
  // (pdf-template.js's drawCybersecurityLayers(), renamed from
  // "Cybersecurity Layers" at the same time) so the two surfaces read as
  // the same section. Mail Domain Protection DNS Check and Mail Domain
  // Protection Monitoring (both live now -- loadEmailDomainProtection()/
  // loadMailDomainProtection() below each fill in their own placeholder
  // slot once their own fetch resolves) sit together inside their own
  // light-red surrounding box, on screen only, by request -- both commonly
  // need manual attention (an unresolved IT Glue domain; a domain
  // EasyDMARC doesn't track yet), so the shared box is a visual flag for
  // that, not a PDF concept (pdf-template.js's own drawCybersecurityLayers()
  // just packs them as 2 plain cards like everything else there).
  // id/class repeated here (not just on the loading placeholder in the main
  // template) because loadVendorSummaries() below replaces that placeholder
  // WHOLESALE (vendorEl.outerHTML = ...), so this returned string is the
  // only thing that actually ends up in the DOM once real data loads --
  // without its own id="vendor-summaries" class="lr-section-box" here, the
  // border box (and the ability to find this element again) would vanish
  // the moment this replaces the loading placeholder.
  // mdp-stats-card-slot sits OUTSIDE the red alert box, by design -- unlike
  // EDP/MDP, it's purely informational (no "needs manual attention" case of
  // its own), so it shouldn't borrow their alert-box styling. It's still a
  // sibling flex item in the same live-reports-other-systems row, so it
  // lands immediately to the right of the alert box (which ends with the
  // Mail Domain Protection Monitoring card) -- by request ("same size and
  // to the right of the MDPM section").
  return `<div class="lr-section-box" id="vendor-summaries"><h2 class="client-summary-section-heading">Cybersecurity Systems ${sectionToggleHtml('cybersecurity', 'Cybersecurity Systems')}</h2><div class="mtg-widget-grid live-reports-other-systems">${vendorWidgetsHtml(vendors)}<div class="live-reports-domain-protection-alert"><div id="edp-card-slot">${emailDomainProtectionCardHtml({ status: 'loading' })}</div><div id="mdp-card-slot">${mdpCardHtml({ status: 'loading' })}</div></div><div id="mdp-stats-card-slot"></div><div id="mdp-trend-card-slot"></div><div id="mdp-reporters-card-slot"></div></div></div>`;
}

// Generate Summary / edit-before-PDF, by request -- see server.js's own
// /commentary route comment for the full flow. `commentary` here is
// exactly the shape ai-commentary.js's buildCommentary() returns:
// { executiveSummary, onTrack, actionNeeded, watch, recommendations }.
// Bullet lists are edited as one-line-per-item plain text (simplest
// reliable editing UI for a short list, no add/remove-row wiring needed) --
// only Recommendations (each row has 3 distinct fields: priority/
// recommendation/why it matters) gets its own repeatable-row UI below.
function commentaryEditorHtml(commentary) {
  const bulletsToText = (arr) => (arr || []).join('\n');
  const recRows = (commentary.recommendations || []).map((r) => recommendationRowHtml(r)).join('');
  return `
    <div class="live-reports-commentary-editor">
      <h2 class="client-summary-section-heading">Report Narrative (Editable)</h2>
      <p class="inline-subtext">AI-drafted from the report above -- edit anything below before creating the PDF. The PDF uses exactly what's here, as-is.</p>

      <label class="live-reports-commentary-label" for="commentary-exec-summary">Executive Summary ${sectionToggleHtml('executiveSummary', 'Executive Summary')}</label>
      <textarea id="commentary-exec-summary" class="live-reports-commentary-field live-reports-commentary-textarea" rows="4">${escapeHtml(commentary.executiveSummary || '')}</textarea>

      <div class="live-reports-commentary-cols">
        <div>
          <label class="live-reports-commentary-label live-reports-commentary-label--on-track" for="commentary-on-track">On Track <span class="inline-subtext">(one per line)</span> ${sectionToggleHtml('onTrackActionWatch', 'On Track / Action Needed / Watch')}</label>
          <textarea id="commentary-on-track" class="live-reports-commentary-field live-reports-commentary-textarea" rows="4">${escapeHtml(bulletsToText(commentary.onTrack))}</textarea>
        </div>
        <div>
          <label class="live-reports-commentary-label live-reports-commentary-label--action-needed" for="commentary-action-needed">Action Needed <span class="inline-subtext">(one per line)</span></label>
          <textarea id="commentary-action-needed" class="live-reports-commentary-field live-reports-commentary-textarea" rows="4">${escapeHtml(bulletsToText(commentary.actionNeeded))}</textarea>
        </div>
        <div>
          <label class="live-reports-commentary-label live-reports-commentary-label--watch" for="commentary-watch">Watch <span class="inline-subtext">(one per line)</span></label>
          <textarea id="commentary-watch" class="live-reports-commentary-field live-reports-commentary-textarea" rows="4">${escapeHtml(bulletsToText(commentary.watch))}</textarea>
        </div>
      </div>

      <label class="live-reports-commentary-label">Our Recommendations ${sectionToggleHtml('recommendations', 'Our Recommendations')}</label>
      <div id="commentary-recommendations">${recRows}</div>
      <button type="button" id="commentary-add-recommendation" class="button-link button-link--small">+ Add Recommendation</button>
    </div>
  `;
}

function recommendationRowHtml(r) {
  const rec = r || { priority: 'Watch', recommendation: '', whyItMatters: '' };
  return `
    <div class="live-reports-commentary-rec-row" data-rec-row>
      <select class="live-reports-commentary-field live-reports-commentary-rec-priority">
        <option value="Action needed" ${rec.priority === 'Action needed' ? 'selected' : ''}>Action needed</option>
        <option value="Watch" ${rec.priority === 'Watch' ? 'selected' : ''}>Watch</option>
      </select>
      <input type="text" class="live-reports-commentary-field live-reports-commentary-rec-text" placeholder="Recommendation" value="${escapeHtml(rec.recommendation || '')}" />
      <input type="text" class="live-reports-commentary-field live-reports-commentary-rec-why" placeholder="Why it matters" value="${escapeHtml(rec.whyItMatters || '')}" />
      <button type="button" class="button-link button-link--small live-reports-commentary-rec-remove" title="Remove this recommendation">Remove</button>
    </div>`;
}

// Event delegation (one listener on the editor root) rather than wiring
// each row's own Remove button individually -- rows can be added/removed
// after this runs once (the +Add Recommendation button itself), so a
// per-row listener would need re-wiring on every add anyway.
function wireCommentaryEditor(root) {
  const addButton = root.querySelector('#commentary-add-recommendation');
  const rowsEl = root.querySelector('#commentary-recommendations');
  if (addButton && rowsEl) {
    addButton.addEventListener('click', () => {
      rowsEl.insertAdjacentHTML('beforeend', recommendationRowHtml(null));
    });
  }
  root.addEventListener('click', (e) => {
    const removeButton = e.target.closest('.live-reports-commentary-rec-remove');
    if (removeButton) removeButton.closest('[data-rec-row]').remove();
  });
}

// Reads whatever's CURRENTLY in the editor form (edited or not) at the
// moment Create PDF is clicked -- not a copy kept in sync on every
// keystroke, so there's exactly one source of truth (the DOM itself) and
// no risk of it drifting from what's actually on screen. Returns null when
// the editor was never opened (Generate Summary not clicked this session),
// which createPdf() uses to mean "let the server draft its own", same as
// before this feature existed.
function readCommentaryFromEditor(root) {
  const editor = root.querySelector('.live-reports-commentary-editor');
  if (!editor) return null;
  const linesOf = (selector) =>
    (editor.querySelector(selector).value || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  const recommendations = [...editor.querySelectorAll('[data-rec-row]')]
    .map((row) => ({
      priority: row.querySelector('.live-reports-commentary-rec-priority').value,
      recommendation: row.querySelector('.live-reports-commentary-rec-text').value.trim(),
      whyItMatters: row.querySelector('.live-reports-commentary-rec-why').value.trim(),
    }))
    .filter((r) => r.recommendation); // a row left blank (e.g. added then never filled in) is dropped, not sent as an empty row
  return {
    executiveSummary: editor.querySelector('#commentary-exec-summary').value.trim(),
    onTrack: linesOf('#commentary-on-track'),
    actionNeeded: linesOf('#commentary-action-needed'),
    watch: linesOf('#commentary-watch'),
    recommendations,
  };
}

// Mail Domain Protection Monitoring -- live EasyDMARC pull, by request
// ("get more interesting information for the client's Live Reports Mail
// Domain Protection Monitoring section ... from the EasyDMARC api"). Was a
// fully manual-entry card (score/dots/pass-rates looked up in EasyDMARC by
// hand and typed in on screen) -- now fetched via server.js's own
// /mail-domain-protection route (mail-domain-protection.js,
// @dashboard/easydmarc-client) for whichever domain Mail Domain Protection
// DNS Check has currently resolved/overridden (edpDomain above) -- see
// loadMailDomainProtection() below. The two cards always report on the
// exact same domain, never two independently-resolved ones. Card joins the
// SAME Cybersecurity Systems grid as the vendor widgets, by request ("put
// it in the Cybersecurity section" / "size more like the other
// Cybersecurity items") -- see vendorSummariesHtml() above.
const MDP_STATUS_ICON = { valid: 'pass', warning: 'unknown', 'no-record': 'fail', missing: 'fail', invalid: 'fail' };
// BIMI gets its OWN icon map, deliberately less alarming than the one
// above -- unlike a missing DMARC/SPF/DKIM record, a missing BIMI record
// (the common case: it's an opt-in branding feature, not a security
// control) isn't a real gap worth a red X, so "missing"/"no-record" falls
// through to checkIconSvg()'s own default (a plain grey dot, "not
// applicable") rather than 'fail'.
const MDP_BIMI_STATUS_ICON = { valid: 'pass', warning: 'unknown' };
const MDP_POLICY_TIERS = { reject: 'good', quarantine: 'warn', none: 'bad' };
const MDP_POLICY_LABELS = { reject: 'Reject', quarantine: 'Quarantine', none: 'None' };
const MDP_TREND_ARROW = { increased: '↑', decreased: '↓', unchanged: '→' };
// 2 segments (compliance-coloured + a light grey remainder) so donutSvg()
// draws a ring filled overallCompliance/100, with the rounded percentage
// itself as the centre label -- same ring widget AutoElevate's own card
// uses (donutSvg(), same size/geometry), just a 0-100 EasyDMARC score now
// instead of a hand-picked 0-10 one.
function mdpComplianceSegments(percent) {
  const color = percent >= 80 ? '#16a34a' : percent >= 50 ? '#f59e0b' : '#dc2626';
  return [
    { label: 'Compliant', value: percent, color },
    { label: 'Remaining', value: Math.max(0, 100 - percent), color: '#e5e7eb' },
  ];
}
// Small white-tick-in-a-green-circle, same shape checkIconSvg('pass')
// draws at the start of each row, just shrunk down to fit inside the
// policy pill itself -- by request ("put the tick in the green circle in
// the green pill as well ... so it's more obvious that Reject is good").
// Only the DMARC policy pill's own "Reject" case uses this.
function mdpPillCheckIconHtml() {
  return `<svg class="live-reports-mdp-pill-check" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9" fill="#16a34a"/><path d="M6 10.5l2.5 2.5 6-6" stroke="white" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
// `isTcElite` (server.js's own resolveCyberServiceTierColumn() result on
// the main report) defaults this card's own "include in PDF" tick to
// UNTICKED for anyone who isn't TC Elite, same as the old manual card, by
// request -- every other card here still starts ticked regardless of tier.
// Also defaults unticked whenever there's nothing real to show (no
// resolved domain, or EasyDMARC doesn't track it) -- same "nothing to
// show -> default unticked" reasoning emailDomainProtectionCardHtml()'s
// own unresolved states already use.
function mdpCardHtml(state, isTcElite) {
  if (state.status === 'loading') {
    return `
      <div class="mtg-widget live-reports-mdp-widget live-reports-cyber-card" id="mdp-widget">
        ${cyberCardToggleHtml('mailDomainProtection', false)}
        <p class="mtg-widget-title">Mail Domain Protection Monitoring</p>
        <p class="inline-subtext live-reports-loading-text">Loading...</p>
      </div>`;
  }
  if (state.status !== 'ok') {
    const reason =
      state.status === 'not-tracked'
        ? `${escapeHtml(state.domain || '')} isn't tracked in EasyDMARC yet.`
        : state.status === 'no-domain'
          ? 'No resolved domain yet -- see Mail Domain Protection DNS Check above.'
          : 'Could not load Mail Domain Protection Monitoring.';
    return `
      <div class="mtg-widget live-reports-mdp-widget live-reports-cyber-card" id="mdp-widget">
        ${cyberCardToggleHtml('mailDomainProtection', false)}
        <p class="mtg-widget-title">Mail Domain Protection Monitoring</p>
        <p class="live-reports-edp-reason">${reason}</p>
      </div>`;
  }
  const overallCompliance = state.compliance?.overallCompliance ?? 0;
  const policyLabel = MDP_POLICY_LABELS[state.policy] || 'None';
  const rows = [
    { status: state.dmarc, icon: MDP_STATUS_ICON, name: 'DMARC', pill: { label: policyLabel, tier: MDP_POLICY_TIERS[state.policy] || 'bad' } },
    { status: state.spf, icon: MDP_STATUS_ICON, name: 'SPF', suffix: state.spfPassRate != null ? `${state.spfPassRate.toFixed(1)}%` : null },
    { status: state.dkim, icon: MDP_STATUS_ICON, name: 'DKIM', suffix: state.dkimPassRate != null ? `${state.dkimPassRate.toFixed(1)}%` : null },
    // BIMI -- the richer EasyDMARC field the old Mail Domain Protection
    // DNS Check card never had (plain DNS lookups don't cover it), by
    // request ("what was that additional info and stats ... let's
    // proceed with that instead of the DNS Check"). Own icon map (see
    // MDP_BIMI_STATUS_ICON above) since "missing" isn't a real gap here.
    { status: state.bimi, icon: MDP_BIMI_STATUS_ICON, name: 'BIMI' },
  ];
  const rowsHtml = rows
    .map(
      (r) => `
        <div class="live-reports-mdp-row">
          <span class="live-reports-mdp-dots">${checkIconSvg(r.icon[r.status] || 'na')}</span>
          <span class="live-reports-mdp-row-name">${r.name}</span>
          ${
            r.pill
              ? `<span class="mtg-score-badge mtg-score-badge--${r.pill.tier}">${escapeHtml(r.pill.label)}${r.pill.tier === 'good' ? mdpPillCheckIconHtml() : ''}</span>`
              : r.suffix
                ? `<span class="live-reports-mdp-rate-display">${escapeHtml(r.suffix)}</span>`
                : ''
          }
        </div>`
    )
    .join('');
  // Message volume + the compliant-mail trend over the same 30-day
  // window, by request -- another EasyDMARC field the old DNS Check card
  // never had (that was DNS-only, no actual mail-flow visibility at all).
  // Shown exactly as EasyDMARC reports it (trend direction + the
  // percentage it gave, not a derived/invented relationship between
  // volume and the compliance numbers above).
  const volumeHtml =
    state.volume != null && state.compliance?.compliant
      ? `<p class="live-reports-mdp-volume">${state.volume.toLocaleString()} messages checked in the last 30 days -- compliant mail ${escapeHtml(state.compliance.compliant.trend || 'unchanged')} ${Math.abs(state.compliance.compliant.percentage || 0).toFixed(1)}% ${MDP_TREND_ARROW[state.compliance.compliant.trend] || ''}</p>`
      : '';
  return `
    <div class="mtg-widget live-reports-mdp-widget live-reports-cyber-card" id="mdp-widget">
      ${cyberCardToggleHtml('mailDomainProtection', isTcElite)}
      <p class="mtg-widget-title">Mail Domain Protection Monitoring</p>
      <p class="live-reports-edp-domain">Domain: ${escapeHtml(state.domain)}</p>
      <div class="live-reports-mdp-body">
        <div class="live-reports-mdp-score-wrap">${donutSvg(mdpComplianceSegments(overallCompliance), `${Math.round(overallCompliance)}%`)}</div>
        <div class="live-reports-mdp-rows">${rowsHtml}</div>
      </div>
      ${volumeHtml}
    </div>
  `;
}

// Second, purely graphical companion card sitting to the right of Mail
// Domain Protection Monitoring, by request ("something more graphical...
// don't want lists of things, just statistical stuff") -- same already-
// fetched EasyDMARC fields (compliance.compliant/nonCompliant volumes +
// trends, same single fetch loadMailDomainProtection() below makes, no
// second request), just a different visual treatment: a donut split of
// actual message volume + big-number KPI tiles, instead of more status
// rows. Renders nothing (returned '') whenever those fields aren't
// present, same "nothing to show -> no card" reasoning mdpCardHtml()'s
// own not-ok states already follow.
function mdpStatsCardHtml(state, isTcElite) {
  const compliant = state.compliance?.compliant;
  const nonCompliant = state.compliance?.nonCompliant;
  if (state.status !== 'ok' || !compliant || !nonCompliant) return '';
  const segments = [
    { label: 'Compliant', value: compliant.value || 0, color: '#16a34a' },
    { label: 'Non-Compliant', value: nonCompliant.value || 0, color: '#dc2626' },
  ];
  const centerLabel = state.volume != null ? state.volume.toLocaleString() : '';
  // Non-compliant mail going UP is the bad direction (opposite of every
  // other trend on this page), so its own tile tier is flipped accordingly.
  const nonCompliantTier = nonCompliant.trend === 'increased' ? 'bad' : nonCompliant.trend === 'decreased' ? 'good' : undefined;
  const tiles = kpiTileRow([
    {
      value: compliant.value.toLocaleString(),
      label: 'Compliant Mail',
      tier: 'good',
      sub: `${MDP_TREND_ARROW[compliant.trend] || ''} ${Math.abs(compliant.percentage || 0).toFixed(1)}%`,
    },
    {
      value: nonCompliant.value.toLocaleString(),
      label: 'Non-Compliant Mail',
      tier: nonCompliantTier,
      sub: `${MDP_TREND_ARROW[nonCompliant.trend] || ''} ${Math.abs(nonCompliant.percentage || 0).toFixed(1)}%`,
    },
  ]);
  return `
    <div class="mtg-widget live-reports-mdp-stats-widget live-reports-cyber-card" id="mdp-stats-widget">
      ${cyberCardToggleHtml('mailDomainProtectionStats', isTcElite)}
      <p class="mtg-widget-title">Mail Compliance Breakdown</p>
      <div class="live-reports-mdp-stats-body">
        <div class="live-reports-mdp-score-wrap">${donutSvg(segments, centerLabel)}</div>
        <div class="live-reports-mdp-stats-kpis">${tiles}</div>
      </div>
    </div>
  `;
}

// 30-Day Volume Trend -- a hand-rolled SVG bar chart (no chart library is
// loaded anywhere in this shell), by request ("Volume trend over time",
// chosen over a subdomain breakdown and over leaving the page as it was).
// Full width (flex: 1 1 100% below, styles.css) since 30-31 daily bars
// need more horizontal room than the narrow cards beside it. Bars colour
// red on any day with non-compliant mail present -- a second series
// stacked/overlaid would be harder to read at this bar width, so the
// colour itself carries that signal instead.
function mdpTrendChartSvg(volumeByDay) {
  const width = 600;
  const height = 70;
  const gap = 2;
  const n = volumeByDay.length;
  const barW = (width - gap * (n - 1)) / n;
  const max = Math.max(1, ...volumeByDay.map((d) => d.dmarcCapable));
  const bars = volumeByDay
    .map((d, i) => {
      const h = Math.max(1, (d.dmarcCapable / max) * (height - 4));
      const x = i * (barW + gap);
      const y = height - h;
      const color = d.nonCompliant > 0 ? '#dc2626' : '#2563eb';
      return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${barW.toFixed(2)}" height="${h.toFixed(2)}" rx="1" fill="${color}"><title>${escapeHtml(d.date)}: ${d.dmarcCapable} messages${d.nonCompliant ? `, ${d.nonCompliant} non-compliant` : ''}</title></rect>`;
    })
    .join('');
  return `<svg class="live-reports-mdp-trend-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">${bars}</svg>`;
}
function mdpTrendCardHtml(state, isTcElite) {
  const volumeByDay = state.volumeByDay;
  if (state.status !== 'ok' || !volumeByDay?.length) return '';
  // Forwarded/threat-unknown mail totalled as a one-line caption rather
  // than a second chart series -- both are typically near-zero counts
  // (confirmed live), so a dedicated chart for them would mostly be empty.
  const forwardedTotal = volumeByDay.reduce((sum, d) => sum + (d.forwarded || 0), 0);
  const threatTotal = volumeByDay.reduce((sum, d) => sum + (d.threatUnknown || 0), 0);
  const extra = [forwardedTotal ? `${forwardedTotal} forwarded` : '', threatTotal ? `${threatTotal} threat/unknown` : ''].filter(Boolean).join(', ');
  return `
    <div class="mtg-widget live-reports-mdp-trend-widget live-reports-cyber-card" id="mdp-trend-widget">
      ${cyberCardToggleHtml('mailDomainProtectionTrend', isTcElite)}
      <p class="mtg-widget-title">30-Day Volume Trend</p>
      ${mdpTrendChartSvg(volumeByDay)}
      <p class="live-reports-mdp-trend-caption">Daily DMARC-capable mail volume -- red marks a day with non-compliant mail${extra ? ` -- ${extra} over the period` : ''}.</p>
    </div>
  `;
}

// Top Mail Reporters -- which mail providers sent DMARC aggregate reports
// back for this domain, by request ("Top reporters"). Reuses the exact
// same .mtg-bar-row/.mtg-bar-track/.mtg-bar-fill classes
// compareBarsWidget()/barWidget() already use elsewhere (report-widgets.js)
// rather than importing that function's own full-card wrapper, since this
// card needs its own cyber-card toggle/title treatment like every other
// card here, and nesting one .mtg-widget inside another would double up
// the border/padding.
const REPORTER_BAR_COLORS = ['#2563eb', '#7c3aed', '#0891b2', '#ca8a04', '#be185d', '#4d7c0f'];
function mdpReportersCardHtml(state, isTcElite) {
  const reporters = state.reporters;
  if (state.status !== 'ok' || !reporters?.length) return '';
  const top = reporters.slice(0, 6);
  const max = Math.max(1, ...top.map((r) => r.count));
  const rows = top
    .map((r, i) => {
      const color = REPORTER_BAR_COLORS[i % REPORTER_BAR_COLORS.length];
      return `
      <div class="mtg-bar-row">
        <span class="mtg-bar-label">${escapeHtml(r.name)}</span>
        <div class="mtg-bar-track"><div class="mtg-bar-fill" style="width:${(r.count / max) * 100}%; background:${color}"></div></div>
        <span class="mtg-bar-pct" style="color:${color}">${r.count.toLocaleString()}</span>
      </div>`;
    })
    .join('');
  return `
    <div class="mtg-widget live-reports-mdp-reporters-widget live-reports-cyber-card" id="mdp-reporters-widget">
      ${cyberCardToggleHtml('mailDomainProtectionReporters', isTcElite)}
      <p class="mtg-widget-title">Top Mail Reporters</p>
      ${rows}
    </div>
  `;
}

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>Live Reports</h1>
    </header>
    <form id="search-form" class="date-form">
      <div class="date-form-row">
        <label for="site-input">Autotask Client</label>
        <input type="text" id="site-input" placeholder="e.g. Acme* (wildcards with *, optional)" />
        <label class="inline-checkbox-label" title="Force an exact match on the Autotask Client name (instead of the usual wildcard/contains search)">
          <input type="checkbox" id="exact-site-input" /> Exact
        </label>
        <button type="submit" id="search-button" class="button-link button-link--small refresh-button--emphasis" title="Pull a report for this client (uses the 20-minute cache if still warm)">Search</button>
        <button type="button" id="refresh-button" class="button-link button-link--small" title="Re-fetch live Datto RMM data (bypasses the 20-minute cache) -- use this when you need the absolute latest, not what was cached up to 20 minutes ago">Refresh</button>
        <button type="button" id="generate-commentary-button" class="button-link button-link--small" disabled title="Loads with the report above">Generate Summary</button>
        <button type="button" id="pdf-button" class="button-link button-link--small" disabled title="Loads with the report above">Create PDF</button>
      </div>
    </form>
    <p id="status" class="status">Type an Autotask Client name above to pull a live report.</p>
    <p id="pdf-status" class="status" hidden></p>
    <p id="commentary-status" class="status" hidden></p>
    <div id="commentary-editor-container"></div>
    <div id="results"></div>
  `;

  const form = container.querySelector('#search-form');
  const siteInput = container.querySelector('#site-input');
  const exactInput = container.querySelector('#exact-site-input');
  const refreshButton = container.querySelector('#refresh-button');
  const pdfButton = container.querySelector('#pdf-button');
  const generateCommentaryButton = container.querySelector('#generate-commentary-button');
  const statusEl = container.querySelector('#status');
  const pdfStatusEl = container.querySelector('#pdf-status');
  const commentaryStatusEl = container.querySelector('#commentary-status');
  const commentaryEditorContainer = container.querySelector('#commentary-editor-container');
  const resultsEl = container.querySelector('#results');

  // The PDF (ai-commentary.js/pdf-template.js on the server) is built
  // from whatever's CURRENTLY on screen -- these two are set once the
  // main report and the "Other Systems" section have each settled (see
  // render()/loadVendorSummaries() below), not re-fetched by the PDF
  // route itself, so the PDF always matches what the client can actually
  // see before clicking the button.
  let currentReportData = null;
  let currentVendorsData = null;
  // The real Autotask company resolved by resolveClientAndLoad() below --
  // load()/the Refresh button both key off resolvedDattoSite (never read
  // siteInput.value directly any more), so Refresh re-fetches live data
  // for the SAME already-resolved client rather than re-running the
  // Autotask lookup. resolvedCompanyId is threaded into the main report
  // and /vendors fetches below so a real id/UDF match is tried before a
  // plain name match throughout the rest of the report, by request
  // ("ensure a UDF match is used before a direct name match").
  let resolvedCompanyName = null;
  let resolvedCompanyId = null;
  let resolvedDattoSite = null;

  // "Include in PDF" tick boxes -- every key defaults true (ticked), only
  // ever flipped false by an explicit untick (see the delegated listener
  // below). Delegated on `container` itself (not resultsEl/vendorEl,
  // which get destroyed and rebuilt by render()/loadVendorSummaries()) so
  // it keeps working across every re-render without needing to be rewired,
  // via delegation instead of per-field listeners since there are a
  // couple dozen of these checkboxes scattered across the page.
  let sectionToggles = {};
  let cyberCardToggles = {};
  let deviceHealthItemToggles = {};
  // Email Domain Protection's own resolved domain -- whatever's currently
  // shown on screen (IT Glue's own automatic match, or an admin's manual
  // pick/typed domain for this report), kept in sync by
  // renderEmailDomainProtection() below. Sent through on Create PDF so
  // the PDF's own fresh DNS re-check runs against the SAME domain that's
  // on screen, not an independent IT Glue re-resolution that could land
  // on "unresolved" again if IT Glue itself was never actually fixed.
  let edpDomain = null;
  container.addEventListener('change', (e) => {
    const sectionInput = e.target.closest('.live-reports-section-toggle-input');
    if (sectionInput) {
      sectionToggles[sectionInput.dataset.section] = sectionInput.checked;
      return;
    }
    const cardInput = e.target.closest('.live-reports-card-toggle-input');
    if (cardInput) {
      cyberCardToggles[cardInput.dataset.cyberCard] = cardInput.checked;
      return;
    }
    const itemInput = e.target.closest('.live-reports-device-health-item-toggle-input');
    if (itemInput) deviceHealthItemToggles[itemInput.dataset.deviceHealthItem] = itemInput.checked;
  });

  // Mail Domain Protection Monitoring -- fills #mdp-card-slot (created by
  // vendorSummariesHtml() above) once the live EasyDMARC status is known.
  // Takes the domain explicitly (not read from edpDomain itself) since the
  // only caller, loadVendorSummaries() below, always calls this right
  // after loadEmailDomainProtection() has just set edpDomain -- passing it
  // through makes that ordering dependency visible at the call site
  // instead of an implicit shared-variable read.
  async function loadMailDomainProtection(domain, isTcElite) {
    const slot = resultsEl.querySelector('#mdp-card-slot');
    if (!slot) return null;
    let state;
    try {
      const res = await fetch(`/api/live-reports/mail-domain-protection?domain=${encodeURIComponent(domain || '')}`, { cache: 'no-store' });
      state = await res.json();
      if (!res.ok) throw new Error(state.error || `Request failed (${res.status})`);
    } catch (err) {
      console.error('Live Reports: Mail Domain Protection Monitoring load failed:', err);
      state = { status: 'error' };
    }
    // Real resolved value, overwriting the placeholder's own unticked
    // default set in loadVendorSummaries() above -- same tick-tracking
    // convention renderEmailDomainProtection() below uses for
    // cyberCardToggles.emailDomainProtection.
    cyberCardToggles.mailDomainProtection = isTcElite && state.status === 'ok';
    if (slot.isConnected) slot.innerHTML = mdpCardHtml(state, isTcElite);
    const statsSlot = resultsEl.querySelector('#mdp-stats-card-slot');
    const statsHtml = mdpStatsCardHtml(state, isTcElite);
    cyberCardToggles.mailDomainProtectionStats = isTcElite && !!statsHtml;
    if (statsSlot && statsSlot.isConnected) statsSlot.innerHTML = statsHtml;
    const trendSlot = resultsEl.querySelector('#mdp-trend-card-slot');
    const trendHtml = mdpTrendCardHtml(state, isTcElite);
    cyberCardToggles.mailDomainProtectionTrend = isTcElite && !!trendHtml;
    if (trendSlot && trendSlot.isConnected) trendSlot.innerHTML = trendHtml;
    const reportersSlot = resultsEl.querySelector('#mdp-reporters-card-slot');
    const reportersHtml = mdpReportersCardHtml(state, isTcElite);
    cyberCardToggles.mailDomainProtectionReporters = isTcElite && !!reportersHtml;
    if (reportersSlot && reportersSlot.isConnected) reportersSlot.innerHTML = reportersHtml;
    return state;
  }

  // Email Domain Protection -- fills #edp-card-slot (created by
  // vendorSummariesHtml() above) once the real IT Glue + DNS status is
  // known. Its own fetch, separate from /vendors above -- the slot
  // genuinely doesn't exist until AFTER that vendors HTML lands, so this
  // can't start any earlier anyway, unlike the independent-for-speed
  // split that reasoning above describes for Other Systems/M365 itself.
  async function loadEmailDomainProtection(siteName, isTcElite) {
    const slot = resultsEl.querySelector('#edp-card-slot');
    if (!slot) return;
    let state;
    try {
      const res = await fetch(`/api/live-reports/email-domain-protection?siteName=${encodeURIComponent(siteName)}`, { cache: 'no-store' });
      state = await res.json();
      if (!res.ok) throw new Error(state.error || `Request failed (${res.status})`);
    } catch (err) {
      console.error('Live Reports: Email Domain Protection load failed:', err);
      state = { status: 'error' };
    }
    if (slot.isConnected) renderEmailDomainProtection(slot, siteName, state, isTcElite);
  }

  // Renders the card for whatever state was just fetched/checked, and
  // keeps 2 bits of TRACKED state in sync with it (not just the DOM,
  // which the admin may never interact with by hand): cyberCardToggles.
  // emailDomainProtection (Create PDF's own "include in PDF" source of
  // truth -- see this file's own sectionToggles/cyberCardToggles comment)
  // and edpDomain (the domain name Create PDF sends through for the PDF's
  // own fresh re-check -- see createPdf() below). Mail Domain Protection
  // Monitoring is reloaded for this SAME domain right here too, by
  // request -- it must never show stale data for a domain Email Domain
  // Protection has since moved on from, whether that's the very first
  // automatic resolution or a later manual "Use this domain" override
  // (the recursive call inside the saveButton listener below hits this
  // same path). Wires the picker's own "Use this domain" button always
  // now, by request -- the 'ok' card's own picker is always visible now
  // too (no longer gated behind unticking "include in PDF"), so this is
  // just one listener either way.
  function renderEmailDomainProtection(slot, siteName, state, isTcElite) {
    slot.innerHTML = emailDomainProtectionCardHtml(state);
    cyberCardToggles.emailDomainProtection = state.status === 'ok';
    edpDomain = state.status === 'ok' ? state.domain : null;
    // Visible again by default (a previous resolution may have hidden it
    // below) while the fresh Mail Domain Protection Monitoring check for
    // THIS domain is in flight.
    slot.hidden = false;
    loadMailDomainProtection(edpDomain, isTcElite).then((mdpState) => {
      // Mail Domain Protection Monitoring supersedes this card once it has
      // real EasyDMARC data for the same domain, by request ("leave out
      // the Mail Domain Protection DNS Check panel" when EasyDMARC has
      // info) -- DMARC/SPF/DKIM presence is already covered there, with
      // real pass-rate/compliance numbers plain DNS lookups can't show.
      if (slot.isConnected) slot.hidden = mdpState?.status === 'ok';
    });
    const card = slot.querySelector('#edp-card');

    const select = card.querySelector('#edp-domain-select');
    const newInput = card.querySelector('#edp-new-domain');
    const setPrimaryInput = card.querySelector('#edp-set-primary-input');
    const saveButton = card.querySelector('#edp-save-button');
    if (!saveButton) return;
    const errorEl = card.querySelector('#edp-error');
    saveButton.addEventListener('click', async () => {
      errorEl.hidden = true;
      const existingDomain = select ? select.value : '';
      const newDomain = newInput.value.trim();
      const domain = existingDomain || newDomain;
      const setAsPrimary = !!setPrimaryInput?.checked;
      if (!domain) {
        errorEl.hidden = false;
        errorEl.textContent = 'Pick an existing domain, or type one.';
        return;
      }
      saveButton.disabled = true;
      saveButton.textContent = 'Checking...';
      try {
        const res = await fetch('/api/live-reports/email-domain-protection/check-domain', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ domain, siteName, setAsPrimary }),
        });
        const newState = await res.json();
        if (!res.ok) throw new Error(newState.error || `Request failed (${res.status})`);
        // check-domain only ever returns the DNS result, not the client's
        // own IT Glue domains list (it doesn't touch IT Glue at all) --
        // carried forward from whatever was last known so the dropdown
        // stays populated across a manual re-check, instead of emptying
        // out after the first one.
        if (!newState.domains) newState.domains = state.domains || [];
        if (slot.isConnected) {
          renderEmailDomainProtection(slot, siteName, newState, isTcElite);
          // "Set this Domain as Primary" is a deliberately separate,
          // non-fatal write from the DNS check itself -- a failure here
          // (e.g. a brand-new typed-in domain not yet in IT Glue's Domain
          // Tracker) still leaves a perfectly good DNS result showing, just
          // flagged alongside it rather than losing the check over it.
          if (newState.primarySetError) {
            const freshError = slot.querySelector('#edp-card #edp-error');
            if (freshError) {
              freshError.hidden = false;
              freshError.textContent = `Domain check succeeded, but couldn't set it as Primary: ${newState.primarySetError}`;
            }
          }
        }
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Could not check this domain: ${err.message}`;
        saveButton.disabled = false;
        saveButton.textContent = 'Use this domain';
      }
    });
  }

  function resetCommentaryEditor() {
    commentaryEditorContainer.innerHTML = '';
    commentaryStatusEl.hidden = true;
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    resolveClientAndLoad();
  });
  // Refresh reuses whatever client was last resolved -- never re-runs the
  // Autotask lookup (load() below reads resolvedDattoSite, not
  // siteInput.value, so this stays correct even if the box's text has
  // since been edited without hitting Search again).
  refreshButton.addEventListener('click', () => load(true));
  pdfButton.addEventListener('click', createPdf);
  generateCommentaryButton.addEventListener('click', generateCommentary);

  // Generate Summary -> edit -> Create PDF, by request ("a button to
  // generate the Executive Summary, On Track, Action Needed, Watch, and
  // Our Recommendations sections before requesting the PDF... allow us to
  // edit the content before creating the PDF"). Separate from createPdf()
  // below -- this only drafts the narrative and renders it as an editable
  // form; nothing is sent to /pdf until the Create PDF button is clicked,
  // at which point readCommentaryFromEditor() reads whatever is currently
  // in that form (edited or not) and sends it along instead of letting the
  // server draft its own (see server.js's own /commentary and /pdf
  // routes).
  async function generateCommentary() {
    if (!currentReportData || !currentVendorsData) return;
    generateCommentaryButton.disabled = true;
    generateCommentaryButton.textContent = 'Generating...';
    pdfButton.disabled = true;
    commentaryStatusEl.hidden = false;
    commentaryStatusEl.className = 'status loading';
    commentaryStatusEl.textContent = 'Drafting the report narrative with AI... this can take up to a minute.';
    try {
      const res = await fetch('/api/live-reports/commentary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ report: currentReportData, vendors: currentVendorsData }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      commentaryEditorContainer.innerHTML = commentaryEditorHtml(data.commentary);
      wireCommentaryEditor(commentaryEditorContainer);
      commentaryStatusEl.hidden = true;
    } catch (err) {
      commentaryStatusEl.className = 'status error';
      commentaryStatusEl.textContent = `Could not generate report narrative: ${err.message}`;
    } finally {
      generateCommentaryButton.disabled = false;
      generateCommentaryButton.textContent = 'Generate Summary';
      pdfButton.disabled = !currentReportData || !currentVendorsData;
    }
  }

  async function createPdf() {
    if (!currentReportData || !currentVendorsData) return;
    // Wait here too -- actively generating, same "not available" state as
    // the report/vendor-data-loading windows above (this one also has its
    // own pdfStatusEl progress line below, but the button itself should
    // read the same way every other "disabled because something's in
    // flight" moment on this page does).
    pdfButton.disabled = true;
    pdfButton.textContent = 'Loading';
    generateCommentaryButton.disabled = true;
    pdfStatusEl.hidden = false;
    // 'status loading', not plain 'status', by request -- picks up the
    // shared orange .status.loading convention (styles.css) instead of the
    // default muted grey, same "a process is running" treatment Microsoft
    // License Counts/Other Systems' own loading placeholders below now get.
    pdfStatusEl.className = 'status loading';
    pdfStatusEl.textContent = 'Generating PDF... this can take up to a minute.';
    // Whatever's currently in the (possibly-edited) Generate Summary form
    // is used as-is -- null when that form was never opened at all (no
    // commentary key sent), in which case server.js's /pdf route no longer
    // calls the AI itself either, by request -- the PDF just ships with
    // placeholder space in those sections instead.
    const editedCommentary = readCommentaryFromEditor(commentaryEditorContainer);
    const sections = { ...sectionToggles, cyberCards: cyberCardToggles, deviceHealthItems: deviceHealthItemToggles };
    try {
      const res = await fetch('/api/live-reports/pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          report: currentReportData,
          vendors: currentVendorsData,
          // server.js's own /pdf route re-fetches live EasyDMARC data for
          // this exact domain itself (mail-domain-protection.js), same "the
          // real check happens server-side at PDF time" principle
          // emailDomainProtectionDomain already follows -- Mail Domain
          // Protection Monitoring reports on this SAME resolved domain, so
          // there's no separate manual payload to send any more.
          emailDomainProtectionDomain: edpDomain,
          sections,
          ...(editedCommentary ? { commentary: editedCommentary } : {}),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${currentReportData.siteName} - Managed Services Report - ${new Date().toISOString().slice(0, 10)}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      pdfStatusEl.hidden = true;
    } catch (err) {
      pdfStatusEl.className = 'status error';
      pdfStatusEl.textContent = `Could not generate PDF: ${err.message}`;
    } finally {
      pdfButton.disabled = false;
      pdfButton.textContent = 'Create PDF';
      generateCommentaryButton.disabled = false;
    }
  }

  // The Autotask Client lookup, by request ("change to using the Autotask
  // Client as the lookup... provide a list to choose from" when more than
  // one real company matches). Resolves the typed text to a real Autotask
  // company (or a picker, if ambiguous), then that company's own
  // "Name:Datto RMM" UDF if it has one -- see useResolvedClient() below
  // for the fallback when it doesn't.
  async function resolveClientAndLoad() {
    const clientSearch = siteInput.value.trim();
    if (!clientSearch) {
      statusEl.hidden = false;
      statusEl.className = 'status';
      statusEl.textContent = 'Type an Autotask Client name above to pull a live report.';
      resultsEl.innerHTML = '';
      return;
    }
    resolvedCompanyName = null;
    resolvedDattoSite = null;
    statusEl.hidden = false;
    statusEl.className = 'status loading';
    statusEl.textContent = 'Looking up Autotask Client...';
    resultsEl.innerHTML = '';
    try {
      const params = new URLSearchParams({ client: clientSearch });
      if (exactInput.checked) params.set('exactClient', 'true');
      const res = await fetch(`/api/live-reports/resolve-client?${params.toString()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      const matches = data.matches || [];
      if (matches.length === 0) {
        statusEl.className = 'status error';
        statusEl.textContent = `No Autotask Client found matching "${clientSearch}".`;
        return;
      }
      if (matches.length === 1) {
        useResolvedClient(matches[0]);
        return;
      }
      statusEl.hidden = true;
      renderClientPicker(matches, clientSearch);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    }
  }

  // More than one real Autotask company matched -- by request, same
  // compact "Client Name/Status/Classification, columns aligned, no
  // header" list format Client Summary/Client Activity/Client Financials/
  // M365 Environment's own ambiguous-match pickers already use
  // (.client-match-list in styles.css, matchLabelHtml() below), rather
  // than this page's own previous plain name-only list -- this is the
  // page's own main lookup, not a small in-widget picker like Mail Domain
  // Protection's own org picker further down, so it still gets full
  // prominence in the results area rather than squeezed into a dropdown.
  function renderClientPicker(matches, clientSearch) {
    resultsEl.innerHTML = `<p class="inline-subtext">More than one Autotask Client matches "${escapeHtml(clientSearch)}" -- choose one:</p>`;
    const list = document.createElement('div');
    list.className = 'resource-group client-match-list';
    list.innerHTML = `
      <table>
        <tbody>
          ${matches
            .map((m) => `<tr><td><button type="button" class="link-button${m.isActive ? '' : ' link-button--inactive'}" data-company-id="${m.companyId}">${matchLabelHtml(m)}</button></td></tr>`)
            .join('')}
        </tbody>
      </table>
    `;
    list.querySelectorAll('button[data-company-id]').forEach((btn, i) => {
      btn.addEventListener('click', () => useResolvedClient(matches[i]));
    });
    resultsEl.appendChild(list);
  }

  // Same three-column layout (Name/Status/Classification) every other
  // client-picker list on this dashboard uses -- see .client-match-list in
  // styles.css for the fixed-width grid that keeps them aligned.
  function matchLabelHtml(m) {
    const statusBadge = m.isActive ? '<span class="cell-flag-green">Active</span>' : '<span class="cell-flag-red">Inactive</span>';
    return `<span class="cml-name" title="${escapeHtml(m.companyName)}">${escapeHtml(m.companyName)}</span><span class="cml-status">${statusBadge}</span><span class="cml-classification">${m.classification ? escapeHtml(m.classification) : ''}</span>`;
  }

  function useResolvedClient(match) {
    resolvedCompanyName = match.companyName;
    resolvedCompanyId = match.companyId;
    // Use the "Name:Datto RMM" UDF if the company has one on record; if
    // it's blank, fall back to a normal lookup using the SAME Autotask
    // Client name text (by request -- a strict "never guess, report not
    // found" version of this blocked real, working clients whose UDF
    // simply hadn't been filled in, e.g. a real "Smart Mortgages" lookup
    // that should have just worked). load() below still does its own
    // real Datto RMM match-or-not-found against whichever name this
    // ends up being -- "No Datto RMM devices matched" still shows
    // honestly if even the company name itself doesn't match any real
    // Datto site.
    resolvedDattoSite = match.dattoSite || match.companyName;
    statusEl.hidden = false;
    load(false);
  }


  async function load(force) {
    const site = resolvedDattoSite;
    // A previous client's (or a previous fetch's) generated/edited
    // narrative is no longer valid once new report data is about to load --
    // cleared unconditionally here, same as currentReportData/
    // currentVendorsData themselves get reset below, so a stale edited
    // paragraph can never silently end up in a different client's PDF.
    resetCommentaryEditor();
    // Same for every "include in PDF" tick box -- back to all-ticked.
    // Every one of these checkboxes lives inside either resultsEl/the
    // Cybersecurity grid (rebuilt fresh by load()/loadVendorSummaries()
    // below) or the commentary editor (cleared by resetCommentaryEditor()
    // above), so their own markup already defaults back to checked -- no
    // DOM to reset by hand here, just the tracked state objects.
    sectionToggles = {};
    cyberCardToggles = {};
    deviceHealthItemToggles = {};
    edpDomain = null;
    if (!site) {
      statusEl.hidden = false;
      statusEl.className = 'status';
      statusEl.textContent = 'Type an Autotask Client name above to pull a live report.';
      resultsEl.innerHTML = '';
      return;
    }
    statusEl.hidden = false;
    // 'status loading', not plain 'status', by request -- same orange
    // "a process is running" treatment as the PDF status line above.
    statusEl.className = 'status loading';
    statusEl.textContent = 'Loading...';
    resultsEl.innerHTML = '';
    // Disabled + "Wait" from the moment a fetch starts, by request -- not
    // just once the main report lands (render()'s own `pdfButton.disabled
    // = true` further down). Without this, a Create PDF click mid-search
    // (while the OLD client's report is still showing and its own PDF data
    // is still sitting in currentReportData/currentVendorsData) would
    // silently generate a PDF for the WRONG client.
    pdfButton.disabled = true;
    pdfButton.textContent = 'Loading';
    generateCommentaryButton.disabled = true;
    try {
      const params = new URLSearchParams({ site, exactSite: 'true' });
      if (force) params.set('force', 'true');
      if (resolvedCompanyId) params.set('companyId', String(resolvedCompanyId));
      // cache: 'no-store' -- defensive, by request (ruling out a stale
      // browser-cached response as a possible cause of "the page doesn't
      // reflect what the server now returns" reports). This route's
      // response changes between calls (force, live data), so it should
      // never be served from the browser's own HTTP cache regardless of
      // whatever headers the response happens to carry.
      const res = await fetch(`/api/live-reports?${params.toString()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      render(data, force);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    }
  }

  // "Systems Not Found" summary, by request -- when a client has no real
  // Datto RMM match, the page still proceeds with whatever else is
  // available (loadVendorSummaries() below), rather than stopping dead;
  // this reports which of those OTHER systems also came back with no
  // real match for this client, in one short list at the top. Each
  // vendor's own "installed/monitored: false" IS its own "no match
  // found" signal (confirmed in server.js's own buildXSummary()
  // functions -- there's no separate "matched but not subscribed" state,
  // !match already means exactly this). 'not-configured' is excluded --
  // that means THIS DASHBOARD has no credentials for that vendor at all,
  // a setup gap, not a per-client match failure.
  const SYSTEM_NOT_FOUND_CHECKS = [
    { key: 'saasAlerts', label: 'SaaS Alerts', notFound: (v) => v.status === 'ok' && v.monitored === false },
    { key: 'saasProtection', label: 'SaaS Protection', notFound: (v) => v.status === 'ok' && v.installed === false },
    { key: 'dattoEdr', label: 'Datto EDR', notFound: (v) => v.status === 'ok' && v.installed === false },
    { key: 'autoElevate', label: 'AutoElevate', notFound: (v) => v.status === 'ok' && v.installed === false },
    { key: 'huntress', label: 'Huntress', notFound: (v) => v.status === 'ok' && v.installed === false },
    { key: 'inky', label: 'Email Security', notFound: (v) => v.status === 'ok' && v.installed === false },
  ];
  function computeSystemsNotFound(vendors, includeDattoRmm) {
    const notFound = includeDattoRmm ? ['Datto RMM'] : [];
    for (const check of SYSTEM_NOT_FOUND_CHECKS) {
      const v = vendors[check.key];
      if (v && check.notFound(v)) notFound.push(check.label);
    }
    return notFound;
  }
  function systemsNotFoundHtml(notFoundLabels) {
    if (notFoundLabels.length === 0) return '<div id="systems-not-found-slot" hidden></div>';
    return `<p id="systems-not-found-slot" class="live-reports-systems-not-found">Client Match not found: ${notFoundLabels.map(escapeHtml).join(', ')}</p>`;
  }

  // "Other Systems" loads AFTER the main report above has already
  // rendered, via its own separate request -- confirmed live this
  // session that folding these 5 vendor calls into the main report made
  // the WHOLE page take 60-70+ seconds on a cold per-client cache, which
  // read as broken rather than slow. This keeps the fast Datto RMM report
  // fast (unchanged), with this section filling in underneath once it's
  // ready. Guarded on isConnected -- if the user searches a different
  // client before this resolves, resultsEl has already been replaced and
  // this placeholder is no longer on the page, so there's nothing to fill in.
  async function loadVendorSummaries(siteName, force, isTcElite, companyId, noDattoMatch) {
    const vendorEl = resultsEl.querySelector('#vendor-summaries');
    const m365El = resultsEl.querySelector('#m365-licenses');
    if (!vendorEl) return;
    // The ONLY thing shown up near the top of the page while these two
    // sections are still loading, by request -- the real Cybersecurity
    // Systems/Microsoft License Counts content itself always renders down
    // in its usual spot (#vendor-summaries/#m365-licenses above, between
    // Device Health and the device list), never up here. Removed the
    // moment each section's own fill-in below finishes, success or
    // failure alike -- there's nothing left to report "still loading" on
    // past that point.
    const removeTopLoading = (id) => resultsEl.querySelector(id)?.remove();
    try {
      const params = new URLSearchParams({ siteName });
      if (force) params.set('force', 'true');
      if (companyId) params.set('companyId', String(companyId));
      const res = await fetch(`/api/live-reports/vendors?${params.toString()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (!vendorEl.isConnected) return;
      currentVendorsData = data.vendors;
      // "Systems Not Found" summary at the top of the page, by request --
      // only ever built when there's a no-Datto-match slot waiting for it
      // (render()'s own degraded-report branch); the normal success path
      // has no such slot, so this is a no-op there.
      const notFoundSlot = resultsEl.querySelector('#systems-not-found-slot');
      if (notFoundSlot && notFoundSlot.isConnected) {
        notFoundSlot.outerHTML = systemsNotFoundHtml(computeSystemsNotFound(data.vendors, noDattoMatch));
      }
      // "Other Systems" and "Microsoft License Counts" are now rendered in
      // their OWN try/catch each, by request -- confirmed this session
      // that a bug in ONE of them (either a thrown exception, or one
      // vendor's own transient failure) could silently prevent the OTHER
      // from ever updating, since they used to share one try block and
      // vendorSummariesHtml() ran first. Each failure is also logged to
      // the browser console now, so a real bug shows up there instead of
      // just reading as "nothing happened".
      try {
        vendorEl.outerHTML = vendorSummariesHtml(data.vendors);
        // Matches the loading card's own rendered default (mdpCardHtml()'s
        // 'loading' branch always renders unticked) rather than leaving
        // this key absent, which pdf-template.js treats as "shown"
        // regardless of what's actually ticked on screen -- updated again
        // to its real value once loadMailDomainProtection() below resolves
        // (renderMailDomainProtection-equivalent inline there).
        cyberCardToggles.mailDomainProtection = false;
        // renderEmailDomainProtection() (called once this resolves) is
        // what actually triggers Mail Domain Protection Monitoring's own
        // load, for whichever domain Email Domain Protection just
        // resolved -- see its own comment.
        loadEmailDomainProtection(siteName, isTcElite);
      } catch (err) {
        console.error('Live Reports: failed to render Other Systems:', err);
        if (vendorEl.isConnected) vendorEl.innerHTML = `<p class="inline-subtext">Could not render Other Systems: ${escapeHtml(err.message)}</p>`;
      }
      removeTopLoading('#vendor-summaries-loading');
      if (m365El && m365El.isConnected) {
        try {
          m365El.innerHTML = m365LicensesHtml(data.vendors.m365Licenses);
        } catch (err) {
          console.error('Live Reports: failed to render Microsoft License Counts:', err, data.vendors.m365Licenses);
          m365El.innerHTML = `<h2 class="client-summary-section-heading">Microsoft License Counts</h2><p class="inline-subtext">Could not render license counts: ${escapeHtml(err.message)}</p>`;
        }
      }
      removeTopLoading('#m365-licenses-loading');
    } catch (err) {
      console.error('Live Reports: /vendors request failed:', err);
      if (vendorEl.isConnected) vendorEl.innerHTML = `<p class="inline-subtext">Could not load Other Systems: ${escapeHtml(err.message)}</p>`;
      if (m365El && m365El.isConnected) m365El.innerHTML = m365LicensesHtml({ status: 'error' });
      removeTopLoading('#vendor-summaries-loading');
      removeTopLoading('#m365-licenses-loading');
      // Create PDF still works even when "Other Systems" itself failed to
      // load -- a safe "nothing available" shape for every vendor rather
      // than blocking the whole PDF over one section's own transient
      // error (same shape pdf-template.js's own vendorMutedCard() already
      // renders as "Not connected" for any non-'ok' status). Scorecard's
      // own SaaS Alerts/SaaS Protection rows check `status === 'ok'`, so
      // this safe fallback just means those 2 rows stay omitted below too,
      // same as if vendors hadn't loaded at all.
      currentVendorsData = {
        saasAlerts: { status: 'not-configured' },
        saasProtection: { status: 'not-configured' },
        dattoEdr: { status: 'not-configured' },
        autoElevate: { status: 'not-configured' },
        huntress: { status: 'not-configured' },
        m365Licenses: { status: 'error' },
      };
    }
    // Scorecard re-rendered with vendors now available, adding the 2
    // vendor-dependent rows it couldn't show on the first (report-only)
    // render -- guarded the same way the Other Systems replace above is
    // (a different client's search may have already replaced resultsEl).
    const scorecardEl = resultsEl.querySelector('#scorecard-table');
    if (scorecardEl && scorecardEl.isConnected && currentReportData) {
      scorecardEl.outerHTML = scorecardHtml(currentReportData, currentVendorsData);
    }
    pdfButton.disabled = !currentReportData || !currentVendorsData;
    // Still waiting (a newer search landed its report but not its vendor
    // data yet) vs. genuinely ready -- same Wait/Create PDF distinction as
    // everywhere else this button's label changes.
    pdfButton.textContent = pdfButton.disabled ? 'Loading' : 'Create PDF';
    pdfButton.title = pdfButton.disabled ? 'Loads with the report above' : 'Download a branded PDF of this report';
    generateCommentaryButton.disabled = pdfButton.disabled;
    generateCommentaryButton.title = pdfButton.title;
  }

  function render(data, force) {
    if (!data.connected) {
      statusEl.className = 'status error';
      statusEl.textContent = 'Datto RMM is not connected -- check DATTO_API_KEY in .env.';
      currentReportData = null;
      currentVendorsData = null;
      // Create PDF, not Wait -- nothing is in flight any more, this is a
      // dead end until the user fixes the underlying connection, not a
      // "still loading" state.
      pdfButton.disabled = true;
      pdfButton.textContent = 'Create PDF';
      generateCommentaryButton.disabled = true;
      return;
    }
    if (!data.found) {
      // No real Datto RMM match for this client -- by request, still
      // proceed with whatever else is available (Other Systems/M365
      // Licenses/Mail Domain Protection, all via loadVendorSummaries()
      // below, matched on the plain Autotask company name since there's
      // no real Datto site to key off), rather than stopping dead here.
      // "Create PDF"/"Generate Summary" stay disabled permanently (not
      // "Loading") -- the PDF builder needs a full Datto-based report
      // (gauge, device counts, etc.) that genuinely doesn't exist for
      // this client, not something loadVendorSummaries() below ever
      // produces.
      statusEl.hidden = true;
      currentReportData = null;
      currentVendorsData = null;
      pdfButton.disabled = true;
      pdfButton.textContent = 'Create PDF';
      generateCommentaryButton.disabled = true;
      generateCommentaryButton.hidden = true;
      resultsEl.innerHTML = `
        <p class="live-reports-client-heading">${escapeHtml(resolvedCompanyName || data.siteTerm)} <span class="live-reports-client-asof">${new Date().toLocaleString()}</span></p>
        <p id="systems-not-found-slot" class="live-reports-systems-not-found">Client Match not found: Datto RMM</p>
        <div class="lr-section-box" id="vendor-summaries"><h2 class="client-summary-section-heading">Cybersecurity Systems</h2><p class="inline-subtext live-reports-loading-text">Loading Other Systems...</p></div>
        <div class="lr-section-box" id="m365-licenses"><h2 class="client-summary-section-heading">Microsoft License Counts</h2><p class="inline-subtext live-reports-loading-text">Loading...</p></div>
      `;
      loadVendorSummaries(resolvedCompanyName || data.siteTerm, force, data.isTcElite, data.companyId, true);
      return;
    }
    statusEl.hidden = true;
    currentReportData = data;
    currentVendorsData = null;
    // Still Wait here -- the main report landed, but "Other Systems"
    // (loadVendorSummaries(), called at the end of this function) hasn't
    // finished yet, and the PDF needs both.
    pdfButton.disabled = true;
    pdfButton.textContent = 'Loading';
    generateCommentaryButton.disabled = true;
    // Generate Summary only shows for people in ALLOW_REPORT_AI_GENERATION
    // (.env), by request -- the real gate is server-side (the /commentary
    // route itself 403s for anyone else), this just keeps the button from
    // ever appearing for someone it would only reject anyway.
    generateCommentaryButton.hidden = !data.canGenerateAi;
    pdfStatusEl.hidden = true;

    // Gauge first, by request -- no section heading (both "Executive
    // Summary" and "Datto RMM (Live)" headings removed, by request; "We
    // will modify what this shows later"). Score composition unchanged
    // (see its own subtext) -- only its position on the page moved.
    const gauge = `
      <div class="mtg-widget mtg-widget--gauge live-reports-gauge">
        ${gaugeSvg(data.overallScore)}
        <p class="inline-subtext">Overall Health Score</p>
      </div>`;

    // The 4 "boxed device counts" next, by request -- Total Devices/Seen
    // <7 Days/Seen 7-30 Days/Not Seen 30+ Days, same tiles Meeting Prep's
    // own dattoLiveDevicesWidgetsHtml() shows, built directly here (rather
    // than via that bundled function) so they can sit on their own,
    // separate from the device-type/freshness widgets below. Replaces the
    // old Total Devices/Online/Offline tile row entirely, by request
    // ("remove the 3 from what was the executive summary section").
    const dattoLive = data.dattoLive;
    const dattoLiveKpis = dattoLive
      ? kpiTileRow([
          { label: 'Total Devices', value: dattoLive.summary.total },
          { label: 'Seen <7 Days', value: dattoLive.summary.seenRecent, tier: 'good' },
          { label: 'Seen 7-30 Days', value: dattoLive.summary.seenAgeing, tier: 'warn' },
          { label: 'Not Seen 30+ Days', value: dattoLive.summary.notSeenStale, tier: 'bad' },
        ])
      : '';

    const alertsWidget = alertSummaryTableHtml(data.alertSummaryByPriority);

    const typeWidget = dattoLive && dattoLive.byType.length > 0 ? deviceTypeBarWidget(dattoLive.byType, dattoLive.summary.total) : '';
    const freshnessWidget = dattoLive ? checkinFreshnessWidget(dattoLive.summary) : '';
    // "All Devices" toggle sits right in the filter row, by request -- its
    // own heading lives inside deviceListTableHtml() (a shared component,
    // report-widgets.js, never touched directly), so this is
    // the same string-surgery approach donutFromLegend() uses above:
    // inject the checkbox as the filter box's first child instead.
    // No-ops harmlessly when there are no devices at all (that branch
    // returns a plain "No devices to list." paragraph with no filter row
    // to match against).
    const deviceList = dattoLive ? deviceListTableHtml(dattoLive).replace('<div class="mtg-device-filter">', `<div class="mtg-device-filter">${sectionToggleHtml('deviceList', 'All Devices')}`) : '';

    // Replacement Recommendation / Operating System, in the Device Health
    // area now (moved off the device list, by request -- "move the
    // Replacement Recommendations & Operating Systems to the Device
    // [Health] section") -- see computeHardwareLifecycle()'s own comment in
    // server.js for how these are derived from live Datto RMM data.
    // "Operating System" (not "OS Support") and the donut itself only ever
    // uses 2 colours (not a 3rd "unsupported unless extended support
    // arranged" tier), both by request -- but its LEGEND now lists the real
    // OS names found (build numbers stripped), each coloured green/red by
    // whether THAT one is supported, rather than 2 generic Supported/
    // Unsupported rows, by request ("List what they are instead of
    // Supported and Unsupported but colour them red and green to match...
    // Keep the widget as just supported and unsupported though" -- the ring
    // itself still only ever uses those same 2 colours). Falls back to the
    // old 2-row legend when there's no OS data at all to name individually.
    // Same shape the PDF's own buildHardwareLifecycleSpecs() builds.
    const hl = data.hardwareLifecycle;
    const osByName = (hl && hl.osSupport.byName) || [];
    const osLegend = osByName.length > 0 ? Object.fromEntries(osByName.map((o) => [o.name, o.count])) : hl ? { Supported: hl.osSupport.supported, Unsupported: hl.osSupport.unsupported } : {};
    const osColors =
      osByName.length > 0 ? Object.fromEntries(osByName.map((o) => [o.name, o.supported ? '#16a34a' : '#dc2626'])) : { Supported: '#16a34a', Unsupported: '#dc2626' };
    const hardwareLifecycleWidgets = hl
      ? `<div class="mtg-widget-grid">
          ${donutFromLegend(
            'Replacement Recommendation',
            { 'Within 12 months': hl.replacementRecommendation.within12, '12 to 24 months': hl.replacementRecommendation.from12to24, 'Suitable 24+ months': hl.replacementRecommendation.suitable24Plus, Unknown: hl.replacementRecommendation.unknown },
            { 'Within 12 months': '#dc2626', '12 to 24 months': '#f59e0b', 'Suitable 24+ months': '#16a34a', Unknown: '#9aa3af' },
            'replacementRecommendation'
          )}
          ${donutFromLegend('Operating System', osLegend, osColors, 'operatingSystem')}
        </div>`
      : '';

    // itemKeys (Device Health "include in PDF" sub-toggles, by request --
    // "Allow Each of the Workstation widgets to have their own tick box")
    // is only ever passed for the Workstations call below, not Servers --
    // Servers' own Antivirus donut stays bundled under the Device Health
    // section toggle, same as before, since that's all that was asked for.
    const groupWidgets = (groupLabel, g, note, itemKeys) => {
      if (!g) return '';
      return `
        <h2 class="client-summary-section-heading">${escapeHtml(groupLabel)} <span class="inline-subtext">(${g.total} device${g.total === 1 ? '' : 's'})</span></h2>
        ${note ? `<p class="inline-subtext">${escapeHtml(note)}</p>` : ''}
        <div class="mtg-widget-grid">
          ${donutFromLegend(`Patch Management (${g.patch.score}%)`, g.patch.legend, PATCH_COLORS, itemKeys && itemKeys.patch)}
          ${donutFromLegend(`Software Management (${g.software.score}%)`, g.software.legend, SOFTWARE_COLORS, itemKeys && itemKeys.software)}
          ${donutFromLegend(`Antivirus (${g.antivirus.score}%)`, g.antivirus.legend, ANTIVIRUS_COLORS, itemKeys && itemKeys.antivirus)}
        </div>`;
    };

    // 2x2, not the usual single wide row -- live-reports-kpi-grid
    // (styles.css) caps the wrapper's width to fit exactly 2 of
    // kpiTileRow's own tiles per line, so the 4 boxes wrap into a small
    // block that sits beside the gauge rather than spanning the page.
    const kpiGrid = dattoLiveKpis ? `<div class="live-reports-kpi-grid">${dattoLiveKpis}</div>` : '';

    resultsEl.innerHTML = `
      <p class="live-reports-client-heading">${escapeHtml(resolvedCompanyName || data.siteName)} <span class="live-reports-client-asof">${new Date(data.asOf).toLocaleString()}</span></p>
      <p id="vendor-summaries-loading" class="inline-subtext live-reports-loading-text">Loading Cybersecurity Systems...</p>
      <p id="m365-licenses-loading" class="inline-subtext live-reports-loading-text">Loading Microsoft License Counts...</p>
      <div class="lr-section-box">
        ${namedSectionToggleHtml('overallHealthView', 'Overall Health View')}
        <div class="mtg-widget-grid">${gauge}${kpiGrid}${alertsWidget}</div>
        ${openAlertsListHtml(data.openAlerts)}
      </div>
      <div class="lr-section-box">
        ${typeWidget || freshnessWidget ? namedSectionToggleHtml('deviceOverview', 'Devices by Type / Check-in Freshness') : ''}
        <div class="live-reports-overview-grid">
          ${typeWidget}
          ${freshnessWidget}
          <div class="live-reports-scorecard-span">${scorecardHtml(data, null)}</div>
        </div>
      </div>
      <div class="lr-section-box">
        ${namedSectionToggleHtml('deviceHealth', 'Device Health')}
        <div class="mtg-widget-grid">
          <div>${assetManagementTableHtml(data.assetManagementDetail)}</div>
          <div>${monitoringTableHtml(data.monitoringDetail)}</div>
        </div>
        ${groupWidgets('Workstations', data.workstation, undefined, { patch: 'workstationPatch', software: 'workstationSoftware', antivirus: 'workstationAntivirus' })}
        ${groupWidgets(
          'Servers',
          data.server,
          'Patch Management and Software Management are not handled through this platform for servers, so they will always show as No Policy / Unmanaged below -- not counted in the Servers Health Score.'
        )}
        ${hardwareLifecycleWidgets}
        ${proactiveMaintenanceHtml(data.proactiveMaintenance)}
      </div>
      <div class="lr-section-box" id="vendor-summaries"></div>
      <div class="lr-section-box" id="m365-licenses"></div>
      <div class="lr-section-box live-reports-device-list">${deviceList}</div>
      <div class="lr-section-box" id="report-explanations-slot"><p class="inline-subtext live-reports-loading-text">Loading...</p></div>
    `;
    wireDeviceFilters(resultsEl);
    wireOpenAlertsLinks(resultsEl, data.openAlerts);
    loadVendorSummaries(data.siteName, force, data.isTcElite, data.companyId);
    // "Understanding Your Scores"/"Cybersecurity Module Descriptions", by
    // request, at the very bottom of the page -- isConnected-guarded same
    // as every other async fill-in on this page (loadVendorSummaries() et
    // al.), in case a different client's search already replaced
    // resultsEl before this resolves.
    loadReportExplanations().then((explanationsData) => {
      const slot = resultsEl.querySelector('#report-explanations-slot');
      if (slot && slot.isConnected) slot.outerHTML = reportExplanationsHtml(explanationsData);
    });
  }
}
