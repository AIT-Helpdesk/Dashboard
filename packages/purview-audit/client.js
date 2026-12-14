export const id = 'purview-audit';
export const label = 'M365 Audit Analysis';

// Module-scope, not inside mount() -- same "survives a shell re-mount"
// convention every other page's client.js on this dashboard already
// uses (e.g. classification-summary's own activeDimension/lastData*).
let currentInvestigationId = null;
let activeTab = 'analysis'; // 'analysis' | 'client-report' | 'internal-assessment' -- the latter two are Phase C placeholders for now
let cachedTimezones = null;
let activeMount = null; // stale-remount guard, same pattern classification-summary's own activeRender documents

const TABS = [
  { key: 'analysis', label: 'Analysis' },
  { key: 'client-report', label: 'Client Report' },
  { key: 'internal-assessment', label: 'Internal Assessment' },
];

const STATUS_LABELS = { open: 'Open', in_progress: 'In Progress', closed: 'Closed' };
function statusLabel(status) {
  return STATUS_LABELS[status] || status;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ObjectId is a real SharePoint/OneDrive URL for file operations (e.g.
// FileDownloaded) -- for other record types (Exchange, Teams, sign-in)
// it's some other opaque id, so only show/export the Link column when
// it genuinely looks like a URL, by request Dec 2026.
function isLikelyUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

// Exchange-family events' own ObjectId is a mailbox GUID, not anything a
// technician can read (by request, Dec 2026 -- "should show the item...
// Sender, Recipient, Subject if possible"). Mirrors
// deriveExchangeItemIdentity() in routes/analysis.js, but working off the
// extraFields/recordType the Finding Evidence and single-event modals
// already get back from routes/evidence.js (rather than a server round
// trip just for this) -- the main Events table itself reads the server's
// own version (events already carry a computed `itemIdentity`, not
// extraFields, from /events).
const EXCHANGE_ITEM_RECORD_TYPES = new Set(['ExchangeAdmin', 'ExchangeItem', 'ExchangeItemGroup', 'ExchangeAggregatedOperation', 'MailSubmission']);
function exchangeItemIdentity(recordType, extraFields) {
  if (!EXCHANGE_ITEM_RECORD_TYPES.has(recordType) || !extraFields) return null;
  if (extraFields.Subject) {
    const sender = extraFields.P2Sender || extraFields.P1Sender || null;
    const recipients = Array.isArray(extraFields.Recipients) ? extraFields.Recipients.join(', ') : null;
    const parts = [`"${extraFields.Subject}"`];
    if (sender) parts.push(`From: ${sender}`);
    if (recipients) parts.push(`To: ${recipients}`);
    return parts.join(' -- ');
  }
  if (Array.isArray(extraFields.Parameters) && extraFields.Parameters.length > 0) {
    return extraFields.Parameters
      .filter((p) => p && p.Name)
      .map((p) => `${p.Name}: ${p.Value}`)
      .join('; ');
  }
  return null;
}

function formatDateTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' });
}

async function fetchTimezones() {
  if (cachedTimezones) return cachedTimezones;
  try {
    const res = await fetch('/api/purview-audit/timezones');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    cachedTimezones = data.timezones;
    return cachedTimezones;
  } catch {
    return [{ value: 'Australia/Brisbane', label: 'Brisbane (AEST, no DST)' }];
  }
}

export function mount(container) {
  container.classList.add('purview-audit-page');
  const thisMount = {};
  activeMount = thisMount;
  if (currentInvestigationId) {
    renderInvestigation(container, thisMount, currentInvestigationId);
  } else {
    renderPicker(container, thisMount);
  }
}

// ---- Investigation picker (list existing + create new) ----

async function renderPicker(container, thisMount) {
  container.innerHTML = `
    <header class="page-header">
      <h1>Microsoft 365 Audit Analysis</h1>
    </header>
    <p class="status">Loading investigations...</p>
  `;
  let investigations = [];
  try {
    const res = await fetch('/api/purview-audit/investigations');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    investigations = data.investigations;
  } catch (err) {
    if (activeMount !== thisMount) return;
    container.querySelector('.status').textContent = `Could not load investigations: ${err.message}`;
    return;
  }
  if (activeMount !== thisMount) return;

  const timezones = await fetchTimezones();
  if (activeMount !== thisMount) return;

  container.innerHTML = `
    <header class="page-header">
      <h1>Microsoft 365 Audit Analysis</h1>
    </header>
    <div class="purview-audit-new-form">
      <h2>New Investigation</h2>
      <p class="status">Only Client Name is required -- fill in whatever else you know, then click Create Investigation. You'll upload the Purview CSV export(s) on the next screen, once the investigation exists; the analysed date range comes straight from what's in the file(s), not from anything typed here.</p>
      <div class="purview-audit-new-form-grid">
        <div class="purview-audit-new-form-col">
          <div class="purview-audit-new-form-row">
            <label for="pa-client-name">Client Name:</label>
            <input type="text" id="pa-client-name" required />
          </div>
          <div class="purview-audit-new-form-row">
            <label for="pa-employee-name">Employee Name (optional):</label>
            <input type="text" id="pa-employee-name" />
          </div>
          <div class="purview-audit-new-form-row">
            <label for="pa-account">Investigated Account (optional):</label>
            <input type="text" id="pa-account" placeholder="e.g. jason@kraftur.com.au" />
          </div>
        </div>
        <div class="purview-audit-new-form-col">
          <div class="purview-audit-new-form-row">
            <label for="pa-ticket">Ticket/Reference Number:</label>
            <input type="text" id="pa-ticket" />
          </div>
          <div class="purview-audit-new-form-row">
            <label for="pa-timezone">Reporting Timezone:</label>
            <select id="pa-timezone">
              ${timezones.map((tz) => `<option value="${escapeHtml(tz.value)}"${tz.value === 'Australia/Brisbane' ? ' selected' : ''}>${escapeHtml(tz.label)}</option>`).join('')}
            </select>
          </div>
        </div>
      </div>
      <div class="date-form">
        <button type="button" id="pa-create-button" class="button-link button-link--small refresh-button--emphasis">Create Investigation</button>
      </div>
      <p id="pa-create-status" class="status" hidden></p>
    </div>
    <h2>Existing Investigations</h2>
    <div id="pa-list" class="results"></div>
  `;

  const listEl = container.querySelector('#pa-list');
  if (investigations.length === 0) {
    listEl.innerHTML = '<p class="status">No investigations yet.</p>';
  } else {
    listEl.innerHTML = `
      <table>
        <thead><tr><th>Client</th><th>Investigated Account</th><th>Ticket</th><th>Status</th><th>Created</th><th></th></tr></thead>
        <tbody>
          ${investigations
            .map(
              (inv) => `
            <tr>
              <td>${escapeHtml(inv.clientName)}</td>
              <td>${escapeHtml(inv.investigatedAccount || '--')}</td>
              <td>${escapeHtml(inv.ticketReference || '--')}</td>
              <td>${escapeHtml(statusLabel(inv.status))}</td>
              <td>${formatDateTime(inv.createdAt)}</td>
              <td><button type="button" class="button-link button-link--small" data-open-investigation="${inv.id}">Open</button></td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    listEl.querySelectorAll('[data-open-investigation]').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentInvestigationId = Number(btn.dataset.openInvestigation);
        mount(container);
      });
    });
  }

  container.querySelector('#pa-create-button').addEventListener('click', async () => {
    const statusEl = container.querySelector('#pa-create-status');
    const clientName = container.querySelector('#pa-client-name').value.trim();
    if (!clientName) {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = 'Client Name is required.';
      return;
    }
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Creating...';
    try {
      const res = await fetch('/api/purview-audit/investigations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientName,
          employeeName: container.querySelector('#pa-employee-name').value.trim() || null,
          investigatedAccount: container.querySelector('#pa-account').value.trim() || null,
          ticketReference: container.querySelector('#pa-ticket').value.trim() || null,
          timezone: container.querySelector('#pa-timezone').value,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      currentInvestigationId = data.investigationId;
      mount(container);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Could not create investigation: ${err.message}`;
    }
  });
}

// ---- Report tabs: Client Report / Internal Assessment ----
// Generate writes a fresh AI draft; the editor is seeded from the last
// SAVED edit if one exists, otherwise the draft -- editing then Saving
// is the only thing that ever changes what Copy sends, mirroring
// @dashboard/live-reports' own "edited-form-is-source-of-truth" rule.

async function renderReportTab(panelEl, investigation, kind) {
  const isClient = kind === 'client';
  panelEl.innerHTML = `
    <div class="date-form">
      <button type="button" id="pa-generate-button" class="button-link button-link--small refresh-button--emphasis">Generate ${isClient ? 'Client Report' : 'Internal Assessment'}</button>
      <button type="button" id="pa-save-button" class="button-link button-link--small">Save</button>
      <button type="button" id="pa-copy-button" class="button-link button-link--small">Copy</button>
    </div>
    <p id="pa-report-status" class="status"></p>
    <p id="pa-data-period" class="status"></p>
    ${!isClient ? '<p class="status error">Internal Use Only -- never copy this into a client-facing document.</p>' : ''}
    <div id="pa-report-editor" class="purview-audit-report-editor"></div>
  `;

  const statusEl = panelEl.querySelector('#pa-report-status');
  const dataPeriodEl = panelEl.querySelector('#pa-data-period');
  const editorEl = panelEl.querySelector('#pa-report-editor');

  // Deterministic, never AI-authored or hand-edited -- always reflects
  // whatever's actually been uploaded for this investigation, straight
  // from the same /summary endpoint the Analysis tab's own "Available
  // events" line uses. Shown at the top of both report tabs, and
  // included at the top of both the on-screen view and the Copy
  // output, so a reader always knows the real span of the underlying
  // export(s) -- never just Claude's prose.
  //
  // Scoped to the Search section's filters (Dec 2026, "still shows the
  // full date range ... instead of the selected data range") whenever
  // the CURRENT analysis run (whichever findings this report is actually
  // reporting on) was itself run against a filtered subset --
  // db.getCurrentAnalysisRunFilters, looked up fresh here since the
  // Report tabs are a separate view from the Analysis tab that ran it.
  // Falls back to the whole investigation when no run has happened yet,
  // or the run that did happen wasn't filtered.
  let dataPeriodText = '';
  try {
    const filtersRes = await fetch(`/api/purview-audit/investigations/${investigation.id}/current-run-filters`);
    const filtersData = await filtersRes.json();
    const runFilters = filtersRes.ok ? filtersData.filters : null;
    const qs = runFilters ? buildFilterQueryString(runFilters) : '';
    const summaryRes = await fetch(`/api/purview-audit/investigations/${investigation.id}/summary${qs ? `?${qs}` : ''}`);
    const summary = await summaryRes.json();
    if (summaryRes.ok && summary.earliestEventUtc && summary.latestEventUtc) {
      dataPeriodText = runFilters
        ? `Reports/Logs contained data for (selected date range): ${formatDateTime(summary.earliestEventUtc)} TO ${formatDateTime(summary.latestEventUtc)}.`
        : `Reports/Logs contained data for: ${formatDateTime(summary.earliestEventUtc)} TO ${formatDateTime(summary.latestEventUtc)}.`;
    }
  } catch (err) {
    // Non-critical -- the report itself still works without this line.
  }
  dataPeriodEl.textContent = dataPeriodText;

  let content = isClient
    ? { executiveSummary: '', significantFindings: [], confirmedFindings: [] }
    : { technicalObservations: [], securityConsiderations: [] };

  // Each editable item carries its own frozen snapshot of what it
  // looked like the moment it was created (AI-generated, or blank if
  // added by hand) -- e.g. a significant finding has `heading`/`body`
  // (live, editable) plus `_originalHeading`/`_originalBody` (written
  // once, at creation, never touched again). "Originally: ..." /
  // Revert compares and restores purely from an item's OWN snapshot.
  //
  // This replaces an earlier version that instead matched a row to
  // the last-generated AI draft BY ARRAY POSITION. Amber caught that
  // it was unsafe: regenerate after editing (different finding count
  // or order) and position-matching can pair a row with a totally
  // unrelated finding's original text -- Revert would then silently
  // overwrite a correct edit with the wrong wording. Self-contained
  // per-item snapshots can't suffer that failure mode: there is no
  // cross-array lookup to get out of sync in the first place, so if
  // the data's not there, nothing is shown or reverted -- never a
  // guess.
  function stampOriginal(item, fields, rawOriginal) {
    for (const field of fields) {
      const key = '_original' + field.charAt(0).toUpperCase() + field.slice(1);
      if (item[key] !== undefined) continue;
      item[key] = rawOriginal && rawOriginal[field] != null ? rawOriginal[field] : item[field] != null ? item[field] : '';
    }
  }

  // Removed rows are a "simulated delete" (Amber's call) -- they move
  // into parallel removed* arrays rather than being spliced away for
  // good, so a technician can still copy them into the ticket's
  // internal notes, or restore one if it was removed by mistake. All
  // of this lives inside the same content blob that already
  // round-trips through PUT .../reports/:kind, so no backend change
  // is needed.
  //
  // `rawDraft`, when given, is the untouched draft_json fetched
  // alongside an existing edited_json -- a ONE-TIME migration backfill
  // for reports generated/edited before this feature existed, so those
  // findings aren't stuck forever with "no original to revert to"
  // (Amber asked for exactly this). Matched by array position, which
  // is only safe here because draft_json and edited_json are provably
  // from the SAME generation when their array lengths still match --
  // never across a later regenerate, which is the exact mismatch Amber
  // caught earlier. A length mismatch (rows added/removed since) means
  // there's no safe way to tell which original pairs with which row,
  // so that array is left unbackfilled rather than guessed at. Once a
  // technician hits Save after this backfill runs, the recovered
  // originals are permanently part of edited_json -- this path never
  // needs to run again for that investigation.
  function prepareContent(rawDraft) {
    const sameLength = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length;
    if (isClient) {
      content.removedSignificantFindings = content.removedSignificantFindings || [];
      content.significantFindings = content.significantFindings || [];
      const sfOk = rawDraft && sameLength(rawDraft.significantFindings, content.significantFindings);
      content.significantFindings.forEach((f, i) => stampOriginal(f, ['heading', 'body'], sfOk ? rawDraft.significantFindings[i] : null));
      // confirmedFindings predates this feature as a plain array of
      // strings -- normalized to {text, _originalText} so it can carry
      // its own snapshot the same way every other field does.
      const toCfItem = (item) => (typeof item === 'string' ? { text: item } : item);
      content.confirmedFindings = (content.confirmedFindings || []).map(toCfItem);
      content.removedConfirmedFindings = (content.removedConfirmedFindings || []).map(toCfItem);
      const cfOk = rawDraft && sameLength(rawDraft.confirmedFindings, content.confirmedFindings);
      content.confirmedFindings.forEach((c, i) => {
        const raw = cfOk ? rawDraft.confirmedFindings[i] : null;
        stampOriginal(c, ['text'], raw != null ? { text: typeof raw === 'string' ? raw : raw.text } : null);
      });
      // A scalar field has no "which position" ambiguity, so backfilling
      // it from the draft is always safe whenever a draft exists at all.
      if (content._originalExecutiveSummary === undefined) {
        content._originalExecutiveSummary = rawDraft && rawDraft.executiveSummary != null ? rawDraft.executiveSummary : content.executiveSummary || '';
      }
    } else {
      content.removedTechnicalObservations = content.removedTechnicalObservations || [];
      content.removedSecurityConsiderations = content.removedSecurityConsiderations || [];
      content.technicalObservations = content.technicalObservations || [];
      content.securityConsiderations = content.securityConsiderations || [];
      const toOk = rawDraft && sameLength(rawDraft.technicalObservations, content.technicalObservations);
      content.technicalObservations.forEach((o, i) =>
        stampOriginal(o, ['observation', 'technicalSignificance', 'limitation'], toOk ? rawDraft.technicalObservations[i] : null)
      );
      const scOk = rawDraft && sameLength(rawDraft.securityConsiderations, content.securityConsiderations);
      content.securityConsiderations.forEach((s, i) => stampOriginal(s, ['topic', 'body'], scOk ? rawDraft.securityConsiderations[i] : null));
    }
  }
  prepareContent();

  statusEl.textContent = 'Loading...';
  try {
    const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/reports/${kind}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    if (data.report && (data.report.edited || data.report.draft)) {
      content = data.report.edited || data.report.draft;
      prepareContent(data.report.draft);
      statusEl.textContent = data.report.lastEditedAt
        ? `Last edited ${formatDateTime(data.report.lastEditedAt)} by ${data.report.lastEditedByName || 'someone'}.`
        : `Generated ${formatDateTime(data.report.generatedAt)} -- not yet saved.`;
    } else {
      statusEl.textContent = 'Not generated yet -- run analysis on the Analysis tab first, then click Generate.';
    }
  } catch (err) {
    statusEl.className = 'status error';
    statusEl.textContent = `Could not load: ${err.message}`;
  }

  // Reads a field's frozen original back off its row's data-orig-*
  // attribute -- undefined (attribute absent) means "no original
  // known for this row", never a guessed value.
  function origAttr(row, field) {
    const key = 'orig' + field.charAt(0).toUpperCase() + field.slice(1);
    return row.dataset[key];
  }

  function readFromDom() {
    if (isClient) {
      content.executiveSummary = editorEl.querySelector('#pa-exec-summary')?.value || '';
      content.significantFindings = [...editorEl.querySelectorAll('[data-sf-row]')].map((row) => {
        const item = { heading: row.querySelector('[data-field="heading"]').value, body: row.querySelector('[data-field="body"]').value };
        if (origAttr(row, 'heading') !== undefined) item._originalHeading = origAttr(row, 'heading');
        if (origAttr(row, 'body') !== undefined) item._originalBody = origAttr(row, 'body');
        return item;
      });
      content.confirmedFindings = [...editorEl.querySelectorAll('[data-cf-row]')].map((row) => {
        const item = { text: row.querySelector('input').value };
        if (origAttr(row, 'text') !== undefined) item._originalText = origAttr(row, 'text');
        return item;
      });
    } else {
      content.technicalObservations = [...editorEl.querySelectorAll('[data-to-row]')].map((row) => {
        const item = {
          observation: row.querySelector('[data-field="observation"]').value,
          technicalSignificance: row.querySelector('[data-field="technicalSignificance"]').value,
          limitation: row.querySelector('[data-field="limitation"]').value,
        };
        if (origAttr(row, 'observation') !== undefined) item._originalObservation = origAttr(row, 'observation');
        if (origAttr(row, 'technicalSignificance') !== undefined) item._originalTechnicalSignificance = origAttr(row, 'technicalSignificance');
        if (origAttr(row, 'limitation') !== undefined) item._originalLimitation = origAttr(row, 'limitation');
        return item;
      });
      content.securityConsiderations = [...editorEl.querySelectorAll('[data-sc-row]')].map((row) => {
        const item = { topic: row.querySelector('[data-field="topic"]').value, body: row.querySelector('[data-field="body"]').value };
        if (origAttr(row, 'topic') !== undefined) item._originalTopic = origAttr(row, 'topic');
        if (origAttr(row, 'body') !== undefined) item._originalBody = origAttr(row, 'body');
        return item;
      });
    }
  }

  // Renders the row attribute that carries a field's frozen original
  // forward through the next readFromDom() -- omitted entirely when
  // there is no original for this field (never falls back to a guess).
  function origDataAttr(field, value) {
    return value !== undefined ? ` data-orig-${field.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}="${escapeHtml(value)}"` : '';
  }

  // Builds the "Removed Findings" section shared by both tabs -- the
  // X button never actually deletes anything (Amber's call: "only
  // simulate a delete"), it just moves the row here so a technician
  // can still grab it for the ticket's internal notes, or restore it.
  function renderRemovedSection() {
    const groups = isClient
      ? [
          { items: content.removedSignificantFindings, kind: 'sf', render: (f) => `<strong>${escapeHtml(f.heading)}:</strong> ${escapeHtml(f.body)}` },
          { items: content.removedConfirmedFindings, kind: 'cf', render: (c) => escapeHtml(c.text) },
        ]
      : [
          {
            items: content.removedTechnicalObservations,
            kind: 'to',
            render: (o) => `<strong>Observation:</strong> ${escapeHtml(o.observation)} <strong>Significance:</strong> ${escapeHtml(o.technicalSignificance)} <strong>Limitation:</strong> ${escapeHtml(o.limitation)}`,
          },
          { items: content.removedSecurityConsiderations, kind: 'sc', render: (s) => `<strong>${escapeHtml(s.topic)}:</strong> ${escapeHtml(s.body)}` },
        ];
    const total = groups.reduce((sum, g) => sum + g.items.length, 0);
    if (total === 0) return '';
    return `
      <div class="purview-audit-removed-section">
        <h3>Removed Findings <button type="button" id="pa-copy-removed" class="button-link button-link--small">Copy Removed Findings</button></h3>
        <p class="status">Not deleted -- kept here so you can still paste them into the ticket's internal notes if useful.</p>
        ${groups
          .map((g) =>
            g.items
              .map(
                (item, i) => `
          <div class="purview-audit-removed-item">
            <div class="purview-audit-removed-item-text">${g.render(item)}</div>
            <button type="button" class="button-link button-link--small" data-restore="${g.kind}" data-restore-index="${i}">Restore</button>
          </div>`
              )
              .join('')
          )
          .join('')}
      </div>`;
  }

  function removedFindingsPlainText() {
    const lines = [];
    if (isClient) {
      for (const f of content.removedSignificantFindings) lines.push(`${f.heading}: ${f.body}`);
      for (const c of content.removedConfirmedFindings) lines.push(c.text);
    } else {
      for (const o of content.removedTechnicalObservations) {
        lines.push(`Observation: ${o.observation}`, `Technical significance: ${o.technicalSignificance}`, `Limitation: ${o.limitation}`, '');
      }
      for (const s of content.removedSecurityConsiderations) lines.push(`${s.topic}: ${s.body}`);
    }
    return lines.join('\n');
  }

  function wireRemovedSection() {
    const copyBtn = editorEl.querySelector('#pa-copy-removed');
    if (!copyBtn) return;
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(removedFindingsPlainText());
        const original = copyBtn.textContent;
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = original;
        }, 1200);
      } catch (err) {
        alert(`Could not copy: ${err.message}`);
      }
    });
    editorEl.querySelectorAll('[data-restore]').forEach((btn) =>
      btn.addEventListener('click', () => {
        readFromDom();
        const index = Number(btn.dataset.restoreIndex);
        const restoreMap = isClient
          ? { sf: ['removedSignificantFindings', 'significantFindings'], cf: ['removedConfirmedFindings', 'confirmedFindings'] }
          : { to: ['removedTechnicalObservations', 'technicalObservations'], sc: ['removedSecurityConsiderations', 'securityConsiderations'] };
        const [fromKey, toKey] = restoreMap[btn.dataset.restore];
        const [item] = content[fromKey].splice(index, 1);
        content[toKey].push(item);
        renderEditor();
      })
    );
  }

  function renderEditor() {
    if (isClient) {
      const execChanged = content._originalExecutiveSummary !== undefined && content._originalExecutiveSummary !== (content.executiveSummary || '');
      editorEl.innerHTML = `
        <h3>Executive Summary</h3>
        <textarea id="pa-exec-summary" class="purview-audit-exec-summary" rows="8">${escapeHtml(content.executiveSummary || '')}</textarea>
        ${execChanged ? `<div class="purview-audit-original-hint">Originally: ${escapeHtml(content._originalExecutiveSummary)} <button type="button" class="button-link button-link--small" id="pa-revert-exec">Revert</button></div>` : ''}
        <h3>Significant Findings</h3>
        ${(content.significantFindings || [])
          .map((f, i) => {
            const changed = f._originalHeading !== undefined && (f._originalHeading !== f.heading || (f._originalBody || '') !== (f.body || ''));
            const hint = changed
              ? `<div class="purview-audit-original-hint">Originally: <strong>${escapeHtml(f._originalHeading)}:</strong> ${escapeHtml(f._originalBody)} <button type="button" class="button-link button-link--small" data-revert-sf="${i}">Revert</button></div>`
              : '';
            return `
          <div data-sf-row data-index="${i}"${origDataAttr('heading', f._originalHeading)}${origDataAttr('body', f._originalBody)} class="purview-audit-row-editor">
            <button type="button" class="purview-audit-row-remove" data-remove-sf="${i}" title="Remove this finding" aria-label="Remove this finding">&times;</button>
            <div class="purview-audit-row-fields">
              <input type="text" data-field="heading" value="${escapeHtml(f.heading)}" placeholder="Heading" />
              <textarea data-field="body" rows="2">${escapeHtml(f.body || '')}</textarea>
              ${hint}
            </div>
          </div>`;
          })
          .join('')}
        <button type="button" id="pa-add-sf" class="button-link button-link--small">Add Finding</button>
        <h3>Confirmed Findings</h3>
        ${(content.confirmedFindings || [])
          .map((c, i) => {
            const changed = c._originalText !== undefined && c._originalText !== c.text;
            const hint = changed
              ? `<div class="purview-audit-original-hint">Originally: ${escapeHtml(c._originalText)} <button type="button" class="button-link button-link--small" data-revert-cf="${i}">Revert</button></div>`
              : '';
            return `
          <div data-cf-row data-index="${i}"${origDataAttr('text', c._originalText)} class="purview-audit-row-editor">
            <button type="button" class="purview-audit-row-remove" data-remove-cf="${i}" title="Remove this item" aria-label="Remove this item">&times;</button>
            <div class="purview-audit-row-fields">
              <input type="text" value="${escapeHtml(c.text)}" />
              ${hint}
            </div>
          </div>`;
          })
          .join('')}
        <button type="button" id="pa-add-cf" class="button-link button-link--small">Add Confirmed Finding</button>
        ${renderRemovedSection()}
      `;
      const revertExecBtn = editorEl.querySelector('#pa-revert-exec');
      if (revertExecBtn) {
        revertExecBtn.addEventListener('click', () => {
          readFromDom();
          content.executiveSummary = content._originalExecutiveSummary;
          renderEditor();
        });
      }
      editorEl.querySelector('#pa-add-sf').addEventListener('click', () => {
        readFromDom();
        content.significantFindings.push({ heading: '', body: '', _originalHeading: '', _originalBody: '' });
        renderEditor();
      });
      editorEl.querySelectorAll('[data-remove-sf]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const [removed] = content.significantFindings.splice(Number(btn.dataset.removeSf), 1);
          content.removedSignificantFindings.push(removed);
          renderEditor();
        })
      );
      editorEl.querySelectorAll('[data-revert-sf]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const f = content.significantFindings[Number(btn.dataset.revertSf)];
          if (f._originalHeading !== undefined) {
            f.heading = f._originalHeading;
            f.body = f._originalBody;
          }
          renderEditor();
        })
      );
      editorEl.querySelector('#pa-add-cf').addEventListener('click', () => {
        readFromDom();
        content.confirmedFindings.push({ text: '', _originalText: '' });
        renderEditor();
      });
      editorEl.querySelectorAll('[data-remove-cf]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const idx = Number(btn.dataset.removeCf);
          const [removed] = content.confirmedFindings.splice(idx, 1);
          content.removedConfirmedFindings.push(removed);
          renderEditor();
        })
      );
      editorEl.querySelectorAll('[data-revert-cf]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const c = content.confirmedFindings[Number(btn.dataset.revertCf)];
          if (c._originalText !== undefined) c.text = c._originalText;
          renderEditor();
        })
      );
      wireRemovedSection();
    } else {
      editorEl.innerHTML = `
        <h3>A. Technical Observations</h3>
        ${(content.technicalObservations || [])
          .map((o, i) => {
            const changed =
              o._originalObservation !== undefined &&
              (o._originalObservation !== o.observation || o._originalTechnicalSignificance !== o.technicalSignificance || o._originalLimitation !== o.limitation);
            const hint = changed
              ? `<div class="purview-audit-original-hint">Originally: <strong>Observation:</strong> ${escapeHtml(o._originalObservation)} <strong>Significance:</strong> ${escapeHtml(o._originalTechnicalSignificance)} <strong>Limitation:</strong> ${escapeHtml(o._originalLimitation)} <button type="button" class="button-link button-link--small" data-revert-to="${i}">Revert</button></div>`
              : '';
            return `
          <div data-to-row data-index="${i}"${origDataAttr('observation', o._originalObservation)}${origDataAttr('technicalSignificance', o._originalTechnicalSignificance)}${origDataAttr('limitation', o._originalLimitation)} class="purview-audit-row-editor">
            <button type="button" class="purview-audit-row-remove" data-remove-to="${i}" title="Remove this observation" aria-label="Remove this observation">&times;</button>
            <div class="purview-audit-row-fields">
              <label>Observation</label><textarea data-field="observation" rows="2">${escapeHtml(o.observation || '')}</textarea>
              <label>Technical Significance</label><textarea data-field="technicalSignificance" rows="2">${escapeHtml(o.technicalSignificance || '')}</textarea>
              <label>Limitation</label><textarea data-field="limitation" rows="2">${escapeHtml(o.limitation || '')}</textarea>
              ${hint}
            </div>
          </div>`;
          })
          .join('')}
        <button type="button" id="pa-add-to" class="button-link button-link--small">Add Observation</button>
        <h3>B. Security Considerations</h3>
        ${(content.securityConsiderations || [])
          .map((s, i) => {
            const changed = s._originalTopic !== undefined && (s._originalTopic !== s.topic || (s._originalBody || '') !== (s.body || ''));
            const hint = changed
              ? `<div class="purview-audit-original-hint">Originally: <strong>${escapeHtml(s._originalTopic)}:</strong> ${escapeHtml(s._originalBody)} <button type="button" class="button-link button-link--small" data-revert-sc="${i}">Revert</button></div>`
              : '';
            return `
          <div data-sc-row data-index="${i}"${origDataAttr('topic', s._originalTopic)}${origDataAttr('body', s._originalBody)} class="purview-audit-row-editor">
            <button type="button" class="purview-audit-row-remove" data-remove-sc="${i}" title="Remove this item" aria-label="Remove this item">&times;</button>
            <div class="purview-audit-row-fields">
              <input type="text" data-field="topic" value="${escapeHtml(s.topic)}" placeholder="Topic" />
              <textarea data-field="body" rows="2">${escapeHtml(s.body || '')}</textarea>
              ${hint}
            </div>
          </div>`;
          })
          .join('')}
        <button type="button" id="pa-add-sc" class="button-link button-link--small">Add Consideration</button>
        ${renderRemovedSection()}
      `;
      editorEl.querySelector('#pa-add-to').addEventListener('click', () => {
        readFromDom();
        content.technicalObservations.push({ observation: '', technicalSignificance: '', limitation: '', _originalObservation: '', _originalTechnicalSignificance: '', _originalLimitation: '' });
        renderEditor();
      });
      editorEl.querySelectorAll('[data-remove-to]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const [removed] = content.technicalObservations.splice(Number(btn.dataset.removeTo), 1);
          content.removedTechnicalObservations.push(removed);
          renderEditor();
        })
      );
      editorEl.querySelectorAll('[data-revert-to]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const o = content.technicalObservations[Number(btn.dataset.revertTo)];
          if (o._originalObservation !== undefined) {
            o.observation = o._originalObservation;
            o.technicalSignificance = o._originalTechnicalSignificance;
            o.limitation = o._originalLimitation;
          }
          renderEditor();
        })
      );
      editorEl.querySelector('#pa-add-sc').addEventListener('click', () => {
        readFromDom();
        content.securityConsiderations.push({ topic: '', body: '', _originalTopic: '', _originalBody: '' });
        renderEditor();
      });
      editorEl.querySelectorAll('[data-remove-sc]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const [removed] = content.securityConsiderations.splice(Number(btn.dataset.removeSc), 1);
          content.removedSecurityConsiderations.push(removed);
          renderEditor();
        })
      );
      editorEl.querySelectorAll('[data-revert-sc]').forEach((btn) =>
        btn.addEventListener('click', () => {
          readFromDom();
          const s = content.securityConsiderations[Number(btn.dataset.revertSc)];
          if (s._originalTopic !== undefined) {
            s.topic = s._originalTopic;
            s.body = s._originalBody;
          }
          renderEditor();
        })
      );
      wireRemovedSection();
    }
  }
  renderEditor();

  panelEl.querySelector('#pa-generate-button').addEventListener('click', async () => {
    statusEl.className = 'status';
    statusEl.textContent = 'Generating...';
    try {
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/reports/${kind}/generate`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      content = data.draft;
      prepareContent();
      renderEditor();
      statusEl.textContent = 'Generated -- review and edit below, then Save.';
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Generate failed: ${err.message}`;
    }
  });

  panelEl.querySelector('#pa-save-button').addEventListener('click', async () => {
    readFromDom();
    statusEl.className = 'status';
    statusEl.textContent = 'Saving...';
    try {
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/reports/${kind}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      statusEl.textContent = 'Saved.';
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Save failed: ${err.message}`;
    }
  });

  panelEl.querySelector('#pa-copy-button').addEventListener('click', async () => {
    readFromDom();
    const { plainText, html } = isClient
      ? buildClientReportCopy(investigation, content, dataPeriodText)
      : buildInternalAssessmentCopy(investigation, content, dataPeriodText);
    try {
      const validateRes = await fetch(`/api/purview-audit/investigations/${investigation.id}/reports/${kind}/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: plainText }),
      });
      const { hits } = await validateRes.json();
      if (hits && hits.length > 0) {
        const proceed = confirm(`This text contains wording the spec says to avoid (${hits.join(', ')}). Copy anyway?`);
        if (!proceed) return;
      }
      await copyRichText(plainText, html);
      const btn = panelEl.querySelector('#pa-copy-button');
      const original = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = original;
      }, 1200);
    } catch (err) {
      alert(`Could not copy: ${err.message}`);
    }
  });
}

// Writes both a plain-text and an inline-styled HTML representation to
// the clipboard -- copied locally from @dashboard/saas-protection/client.js's
// own copyRichText() (no shared package exports this, by the same
// convention saas-protection/whats-on already follow). Falls back to
// writeText() on a browser with no ClipboardItem support.
async function copyRichText(plainText, html) {
  if (window.ClipboardItem && navigator.clipboard.write) {
    const item = new ClipboardItem({
      'text/plain': new Blob([plainText], { type: 'text/plain' }),
      'text/html': new Blob([html], { type: 'text/html' }),
    });
    await navigator.clipboard.write([item]);
  } else {
    await navigator.clipboard.writeText(plainText);
  }
}

function buildClientReportCopy(investigation, content, dataPeriodText) {
  const lines = ['Microsoft 365 User Activity Report', `Client: ${investigation.clientName}`];
  if (investigation.investigatedAccount) lines.push(`Account: ${investigation.investigatedAccount}`);
  lines.push(`Timezone: ${investigation.timezone}`);
  if (dataPeriodText) lines.push(dataPeriodText);
  lines.push('', 'Executive Summary', content.executiveSummary || '', '');
  if (content.significantFindings && content.significantFindings.length > 0) {
    lines.push('Significant Findings');
    for (const f of content.significantFindings) lines.push(`${f.heading}: ${f.body}`);
    lines.push('');
  }
  if (content.confirmedFindings && content.confirmedFindings.length > 0) {
    lines.push('Confirmed Findings');
    content.confirmedFindings.forEach((f, i) => lines.push(`${i + 1}. ${f.text}`));
    lines.push('');
  }
  lines.push(`Source Information: Based on Microsoft Purview audit records supplied on ${new Date().toLocaleDateString('en-AU')}.`);
  const plainText = lines.join('\n');

  // Matches the look of a reference report Amber supplied (bold field
  // labels, a blue section heading, each finding's heading on its own
  // bold line above its body rather than colon-joined inline) -- visual
  // restyle only, by request; the heading/body data itself is unchanged.
  // rem/em-based margins below were silently ignored by Outlook's
  // Word-based rendering engine the same way max-width was (confirmed
  // live) -- pt is a unit Word's own engine natively understands, so
  // every margin here is pt, sized off the 10pt body text.
  const sectionHeadingStyle = 'color:#1a5fa0; font-size:1.15em; margin:28pt 0 6pt;';
  const bodyParaStyle = 'margin:0 0 10pt;';
  const html = [
    '<table role="presentation" width="650" cellpadding="0" cellspacing="0" border="0" style="width:650px; max-width:650px; font-family:Arial,sans-serif; font-size:10pt; line-height:1.5;"><tr><td style="word-wrap:break-word; overflow-wrap:break-word;">',
    '<h2 style="margin-bottom:0;">Microsoft 365 User Activity Report</h2>',
    `<p style="margin-top:2pt; color:#555;"><strong>Client:</strong> ${escapeHtml(investigation.clientName)}${investigation.investigatedAccount ? ` &mdash; <strong>Account:</strong> ${escapeHtml(investigation.investigatedAccount)}` : ''} &mdash; <strong>Timezone:</strong> ${escapeHtml(investigation.timezone)}</p>`,
    dataPeriodText ? `<p style="color:#555;">${escapeHtml(dataPeriodText)}</p>` : '',
    `<h3 style="${sectionHeadingStyle}">Executive Summary</h3><p style="${bodyParaStyle}">${escapeHtml(content.executiveSummary || '')}</p>`,
    content.significantFindings && content.significantFindings.length > 0
      ? `<h3 style="${sectionHeadingStyle}">Significant Findings</h3>${content.significantFindings
          .map((f) => `<p style="font-weight:bold; margin:0 0 3pt;">${escapeHtml(f.heading)}</p><p style="${bodyParaStyle}">${escapeHtml(f.body)}</p>`)
          .join('')}`
      : '',
    content.confirmedFindings && content.confirmedFindings.length > 0
      ? `<h3 style="${sectionHeadingStyle}">Confirmed Findings</h3><ol>${content.confirmedFindings.map((f) => `<li style="margin-bottom:4pt;">${escapeHtml(f.text)}</li>`).join('')}</ol>`
      : '',
    `<p style="color:#777; font-size:0.85em; margin-top:14pt;">Source Information: Based on Microsoft Purview audit records supplied on ${new Date().toLocaleDateString('en-AU')}.</p>`,
    '</td></tr></table>',
  ].join('');
  return { plainText, html };
}

function buildInternalAssessmentCopy(investigation, content, dataPeriodText) {
  const lines = ['INTERNAL USE ONLY -- Technical Assessment', `Client: ${investigation.clientName}`];
  if (dataPeriodText) lines.push(dataPeriodText);
  lines.push('');
  if (content.technicalObservations && content.technicalObservations.length > 0) {
    lines.push('A. Technical Observations');
    for (const o of content.technicalObservations) {
      lines.push(`Observation: ${o.observation}`, `Technical significance: ${o.technicalSignificance}`, `Limitation: ${o.limitation}`, '');
    }
  }
  if (content.securityConsiderations && content.securityConsiderations.length > 0) {
    lines.push('B. Security Considerations');
    for (const s of content.securityConsiderations) lines.push(`${s.topic}: ${s.body}`);
  }
  const plainText = lines.join('\n');

  const html = [
    '<table role="presentation" width="650" cellpadding="0" cellspacing="0" border="0" style="width:650px; max-width:650px; font-family:Arial,sans-serif; font-size:10pt;"><tr><td style="word-wrap:break-word; overflow-wrap:break-word;">',
    '<h2 style="color:#b00020;">INTERNAL USE ONLY &ndash; Technical Assessment</h2>',
    `<p style="color:#555;">Client: ${escapeHtml(investigation.clientName)}</p>`,
    dataPeriodText ? `<p style="color:#555;">${escapeHtml(dataPeriodText)}</p>` : '',
    content.technicalObservations && content.technicalObservations.length > 0
      ? `<h3>A. Technical Observations</h3>${content.technicalObservations
          .map((o) => `<p><strong>Observation:</strong> ${escapeHtml(o.observation)}<br/><strong>Technical significance:</strong> ${escapeHtml(o.technicalSignificance)}<br/><strong>Limitation:</strong> ${escapeHtml(o.limitation)}</p>`)
          .join('')}`
      : '',
    content.securityConsiderations && content.securityConsiderations.length > 0
      ? `<h3>B. Security Considerations</h3>${content.securityConsiderations.map((s) => `<p><strong>${escapeHtml(s.topic)}:</strong> ${escapeHtml(s.body)}</p>`).join('')}`
      : '',
    '</td></tr></table>',
  ].join('');
  return { plainText, html };
}

// ---- One investigation: tabs + Analysis tab ----

async function renderInvestigation(container, thisMount, investigationId) {
  container.innerHTML = `<p class="status">Loading investigation...</p>`;
  let investigation, sourceFiles;
  try {
    const res = await fetch(`/api/purview-audit/investigations/${investigationId}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    investigation = data.investigation;
    sourceFiles = data.sourceFiles;
  } catch (err) {
    if (activeMount !== thisMount) return;
    container.innerHTML = `<p class="status error">Could not load investigation: ${escapeHtml(err.message)}</p>`;
    return;
  }
  if (activeMount !== thisMount) return;

  container.innerHTML = `
    <header class="page-header">
      <h1>Microsoft 365 Audit Analysis</h1>
      <div class="date-form">
        <button type="button" id="pa-back-button" class="button-link button-link--small">&larr; All Investigations</button>
      </div>
    </header>
    <div class="purview-audit-investigation-header" id="pa-inv-header-display">
      <strong>${escapeHtml(investigation.clientName)}</strong>
      ${investigation.employeeName ? ` -- ${escapeHtml(investigation.employeeName)}` : ''}
      ${investigation.investigatedAccount ? ` <span class="muted">(${escapeHtml(investigation.investigatedAccount)})</span>` : ''}
      ${investigation.ticketReference ? ` -- <span class="muted">${escapeHtml(investigation.ticketReference)}</span>` : ''}
      <span class="muted"> -- ${escapeHtml(investigation.timezone)} -- Status: ${escapeHtml(statusLabel(investigation.status))}</span>
      <button type="button" id="pa-edit-details-button" class="button-link button-link--small">Edit Details</button>
    </div>
    <div class="purview-audit-new-form-grid" id="pa-inv-header-edit" hidden>
      <div class="purview-audit-new-form-col">
        <div class="purview-audit-new-form-row">
          <label for="pa-edit-employee-name">Employee Name:</label>
          <input type="text" id="pa-edit-employee-name" value="${escapeHtml(investigation.employeeName || '')}" />
        </div>
        <div class="purview-audit-new-form-row">
          <label for="pa-edit-account">Investigated Account:</label>
          <input type="text" id="pa-edit-account" value="${escapeHtml(investigation.investigatedAccount || '')}" />
        </div>
      </div>
      <div class="purview-audit-new-form-col">
        <div class="purview-audit-new-form-row">
          <label for="pa-edit-ticket">Ticket/Reference Number:</label>
          <input type="text" id="pa-edit-ticket" value="${escapeHtml(investigation.ticketReference || '')}" />
        </div>
        <div class="purview-audit-new-form-row">
          <label for="pa-edit-status">Status:</label>
          <select id="pa-edit-status">
            ${Object.entries(STATUS_LABELS)
              .map(([value, label]) => `<option value="${value}"${value === investigation.status ? ' selected' : ''}>${escapeHtml(label)}</option>`)
              .join('')}
          </select>
        </div>
      </div>
      <div class="date-form">
        <button type="button" id="pa-inv-save-button" class="button-link button-link--small refresh-button--emphasis">Save</button>
        <button type="button" id="pa-inv-cancel-button" class="button-link button-link--small">Cancel</button>
      </div>
      <p id="pa-inv-edit-status" class="status" hidden></p>
    </div>
    <div id="pa-tabs" class="rmmf-tabs rmmf-tabs--primary"></div>
    <div id="pa-tab-panel"></div>
  `;

  container.querySelector('#pa-back-button').addEventListener('click', () => {
    currentInvestigationId = null;
    mount(container);
  });

  const headerDisplayEl = container.querySelector('#pa-inv-header-display');
  const headerEditEl = container.querySelector('#pa-inv-header-edit');
  container.querySelector('#pa-edit-details-button').addEventListener('click', () => {
    headerDisplayEl.hidden = true;
    headerEditEl.hidden = false;
  });
  container.querySelector('#pa-inv-cancel-button').addEventListener('click', () => {
    headerEditEl.hidden = true;
    headerDisplayEl.hidden = false;
  });
  container.querySelector('#pa-inv-save-button').addEventListener('click', async () => {
    const editStatusEl = container.querySelector('#pa-inv-edit-status');
    editStatusEl.hidden = false;
    editStatusEl.className = 'status';
    editStatusEl.textContent = 'Saving...';
    try {
      const res = await fetch(`/api/purview-audit/investigations/${investigationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeName: container.querySelector('#pa-edit-employee-name').value.trim() || null,
          investigatedAccount: container.querySelector('#pa-edit-account').value.trim() || null,
          ticketReference: container.querySelector('#pa-edit-ticket').value.trim() || null,
          status: container.querySelector('#pa-edit-status').value,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      renderInvestigation(container, thisMount, investigationId);
    } catch (err) {
      editStatusEl.className = 'status error';
      editStatusEl.textContent = `Could not save: ${err.message}`;
    }
  });

  const tabsEl = container.querySelector('#pa-tabs');
  function renderTabs() {
    tabsEl.innerHTML = TABS.map((t) => `<button type="button" class="rmmf-tab${t.key === activeTab ? ' rmmf-tab--active' : ''}" data-tab="${t.key}">${escapeHtml(t.label)}</button>`).join('');
    tabsEl.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        renderTabs();
        renderTabPanel();
      });
    });
  }

  const panelEl = container.querySelector('#pa-tab-panel');
  function renderTabPanel() {
    if (activeTab === 'analysis') {
      renderAnalysisTab(panelEl, thisMount, investigation, sourceFiles, () => renderInvestigation(container, thisMount, investigationId));
    } else if (activeTab === 'client-report') {
      renderReportTab(panelEl, investigation, 'client');
    } else if (activeTab === 'internal-assessment') {
      renderReportTab(panelEl, investigation, 'internal');
    }
  }

  renderTabs();
  renderTabPanel();
}

// ---- Analysis tab: upload, source files, summary cards, event table, evidence modal ----

// Shared by the main (unfiltered) summary cards and the Search section's
// own live "Results" counts below -- same card set, same /summary
// response shape, just fed a different summary object.
function summaryCardsHtml(s) {
  const CARDS = [
    ['Total Records', s.totalRecords],
    ['Unique Accounts', s.uniqueAccounts],
    ['Files Accessed', s.filesAccessed],
    ['Download Events', s.downloadEvents],
    ['Distinct Downloaded Files', s.distinctDownloadedFiles],
    ['Modifications', s.modifications],
    ['Sharing Events', s.sharingEvents],
    ['Bulk ZIP Operations', s.bulkZipOperations],
    ['Unique Originating IPs', s.uniqueOriginatingIps],
  ];
  return `<div class="purview-audit-summary-cards">${CARDS.map(([label2, value]) => `<div class="purview-audit-summary-card"><div class="purview-audit-summary-card-value">${value}</div><div class="purview-audit-summary-card-label">${escapeHtml(label2)}</div></div>`).join('')}</div>`;
}

// Watch section (by request, Dec 2026, "a new section above the Activity
// Clusters showing known Watch activities") -- same card shell as the
// Summary cards above, but clickable (drills into the matching events)
// and visually flagged when a card actually hit (count > 0) vs. a clean
// check (count === 0) -- the point of this section is showing what WAS
// checked, so a zero is still shown, just not flagged.
function watchCardsHtml(items) {
  return `<div class="purview-audit-watch-cards">${items
    .map(
      (item) => `
    <button type="button" class="purview-audit-watch-card${item.count > 0 ? ' purview-audit-watch-card--hit' : ''}" data-watch-key="${escapeHtml(item.key)}" data-watch-label="${escapeHtml(item.label)}" title="View matching events"${item.count === 0 ? ' disabled' : ''}>
      <div class="purview-audit-watch-card-value">${item.count}</div>
      <div class="purview-audit-watch-card-label">${escapeHtml(item.label)}</div>
    </button>`
    )
    .join('')}</div>`;
}

function renderWatchSummary(watchAreaEl, investigation, items, collapsedState, onConfigSaved) {
  const bodyEl = renderSectionShell(watchAreaEl, {
    title: 'Watch',
    collapsedState,
    bodyHtml: `
      ${watchCardsHtml(items)}
      <button type="button" id="pa-watch-config-button" class="button-link button-link--small">Configure Watch thresholds</button>
    `,
  });
  bodyEl.querySelectorAll('[data-watch-key]').forEach((btn) => {
    btn.addEventListener('click', () => openWatchEvidenceModal(investigation.id, btn.dataset.watchKey, btn.dataset.watchLabel));
  });
  bodyEl.querySelector('#pa-watch-config-button').addEventListener('click', () => openWatchConfigModal(onConfigSaved));
}

function formatHoursSpan(hours) {
  const minutes = Math.round(hours * 60);
  if (minutes < 60) return `${minutes} minute(s)`;
  if (hours < 48) return `${(Math.round(hours * 10) / 10).toFixed(1)} hour(s)`;
  return `${(Math.round((hours / 24) * 10) / 10).toFixed(1)} day(s)`;
}

// Sequences (by request, Dec 2026, "are we identifying clusters of
// different activities that indicate a sequence of events") -- a NEW
// section, below Watch, correlating DIFFERENT categories together per
// user in order (analysis/sequences.js), unlike Watch or Activity
// Clusters which are each single-category. Always live, same treatment
// as Watch. No drill-down modal here (yet) -- each step's event id is
// in the data but there's no per-user evidence view to open it into;
// the step's own time/operation is shown inline instead.
//
// The <details> block (by request, Dec 2026, "I still don't understand
// how this covers any of those cases" -- the chain rules weren't
// visible anywhere before this) lists every sequence actually being
// checked, from the SAME definitions object the matching itself runs
// against (routes/analysis.js's describeSequences()), so this can never
// silently drift out of sync with what's really being evaluated.
function renderSequences(sequencesAreaEl, matches, definitions, collapsedState) {
  const hasMatches = matches && matches.length > 0;
  renderSectionShell(sequencesAreaEl, {
    title: `Sequences (${hasMatches ? matches.length : 0})`,
    collapsedState,
    bodyHtml: `
      <p class="status">Cross-category chains per user -- a match only requires the steps below to occur IN ORDER, with no time limit between them (bounded only by the investigation's own data). "Sign-in" means ANY successful sign-in -- this tool has no IP geolocation, so a match is not proof a sign-in itself was from an unexpected location, only that these steps happened in this order.</p>
      <details class="purview-audit-sequence-definitions">
        <summary>What sequences are being checked? (${definitions.length})</summary>
        <ol>
          ${definitions
            .map(
              (d) => `
            <li>
              <strong>${escapeHtml(d.name)}</strong>
              <div class="status">${d.steps.map((s) => `${escapeHtml(s.label)}${s.minOccurrences > 1 ? ` (${s.minOccurrences}+)` : ''}`).join(' &rarr; ')}</div>
            </li>`
            )
            .join('')}
        </ol>
      </details>
      ${
        hasMatches
          ? `<div class="results">
              ${matches
                .map(
                  (m) => `
                <div class="purview-audit-sequence-card">
                  <div class="purview-audit-sequence-card-header"><strong>${escapeHtml(m.sequenceName)}</strong> -- ${escapeHtml(m.userId)}</div>
                  <div class="purview-audit-sequence-steps">
                    ${m.steps
                      .map(
                        (s, i) => `
                      <span class="purview-audit-sequence-step">${escapeHtml(s.label)} <span class="purview-audit-sequence-step-time">(${escapeHtml(formatDateTime(s.time))})</span></span>${i < m.steps.length - 1 ? ' <span class="purview-audit-sequence-arrow">&rarr;</span> ' : ''}`
                      )
                      .join('')}
                  </div>
                  <div class="status">Span: ${escapeHtml(formatHoursSpan(m.spanHours))}</div>
                </div>`
                )
                .join('')}
            </div>`
          : '<p class="status">No multi-step sequences matched.</p>'
      }
    `,
  });
}

// Collapsible "section" shell shared by Summary/Activity Clusters/Events
// (by request, Dec 2026, "allow minimising the section") -- a header
// (title, optional Export, Minimize/Maximize toggle) wrapping a body
// that's just hidden/shown; the toggle never re-fetches or re-renders
// the section's own content. `collapsedState` is a small object the
// CALLER owns ({ collapsed: false }) so a section's collapsed/expanded
// state survives that section's own re-renders (e.g. Events re-renders
// on every Search/Clear click) -- this function only ever reads/writes
// its one `collapsed` field, never replaces the object itself.
function renderSectionShell(containerEl, { title, collapsedState, bodyHtml, onExport, exportFormat = 'CSV' }) {
  const collapsed = !!collapsedState?.collapsed;
  containerEl.innerHTML = `
    <div class="purview-audit-section-header">
      <div class="purview-audit-section-title-group">
        <h3>${title}</h3>
        <button type="button" class="wsp-icon-btn" data-section-action="toggle" title="${collapsed ? 'Maximize' : 'Minimize'}">${collapsed ? '+' : '−'}</button>
      </div>
      ${onExport ? `<button type="button" class="wsp-icon-btn" data-section-action="export" title="Export to ${escapeHtml(exportFormat)}">&#8681; Export</button>` : ''}
    </div>
    <div class="purview-audit-section-body"${collapsed ? ' hidden' : ''}>${bodyHtml}</div>
  `;
  const bodyEl = containerEl.querySelector('.purview-audit-section-body');
  containerEl.querySelector('[data-section-action="toggle"]').addEventListener('click', (e) => {
    const nowCollapsed = !bodyEl.hidden;
    bodyEl.hidden = nowCollapsed;
    e.currentTarget.textContent = nowCollapsed ? '+' : '−';
    e.currentTarget.title = nowCollapsed ? 'Maximize' : 'Minimize';
    if (collapsedState) collapsedState.collapsed = nowCollapsed;
  });
  if (onExport) {
    containerEl.querySelector('[data-section-action="export"]').addEventListener('click', onExport);
  }
  return bodyEl;
}

// CSV export, shared by all three sections' own Export button -- plain
// comma-separated, quoting only cells that need it (contain a comma,
// quote, or newline), same minimal-escaping convention as every other
// CSV writer on this dashboard.
function downloadCsv(filename, rows) {
  const escapeCsvCell = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
function csvFilename(investigation, suffix) {
  const slug = (investigation.clientName || 'investigation').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  return `${slug}-${suffix}.csv`;
}
function exportSummaryCsv(investigation, summary) {
  downloadCsv(csvFilename(investigation, 'summary'), [
    ['Metric', 'Value'],
    ['Total Records', summary.totalRecords],
    ['Unique Accounts', summary.uniqueAccounts],
    ['Files Accessed', summary.filesAccessed],
    ['Download Events', summary.downloadEvents],
    ['Distinct Downloaded Files', summary.distinctDownloadedFiles],
    ['Modifications', summary.modifications],
    ['Sharing Events', summary.sharingEvents],
    ['Bulk ZIP Operations', summary.bulkZipOperations],
    ['Unique Originating IPs', summary.uniqueOriginatingIps],
    ['Earliest Event (UTC)', summary.earliestEventUtc || ''],
    ['Latest Event (UTC)', summary.latestEventUtc || ''],
  ]);
}
function exportFindingsCsv(investigation, findings) {
  const rows = [['Category', 'Title', 'Earliest Event (UTC)', 'Latest Event (UTC)', 'Summary']];
  for (const f of findings) {
    rows.push([findingCategoryLabel(f.category), f.title, f.earliestEventUtc || '', f.latestEventUtc || '', JSON.stringify(f.summary || {})]);
  }
  downloadCsv(csvFilename(investigation, 'activity-clusters'), rows);
}
// .xlsx instead of CSV (by request, Dec 2026, "can you make the links
// clickable?") -- built server-side (routes/analysis.js's own
// export-xlsx route) from the SAME filters currently applied, so the
// Link column lands as a real clickable hyperlink cell, not just plain
// URL text. Sends only the filters, not the events array itself -- a
// large investigation's full event list blew straight through Express's
// json() body-size limit (413) when it was sent back as the request body.
async function exportEventsXlsx(investigation, filters) {
  try {
    const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/events/export-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(filters || {}),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = csvFilename(investigation, 'events').replace(/\.csv$/, '.xlsx');
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert(`Export failed: ${err.message}`);
  }
}

// Shared by the Analysis tab's own Search section and the Report tabs'
// "data period" line below -- both need to turn a {dateFrom, dateTo,
// userId, operations} filters object into the same query string /events/
// /summary/etc already understand.
function buildFilterQueryString(filters) {
  const params = new URLSearchParams();
  if (filters?.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters?.dateTo) params.set('dateTo', filters.dateTo);
  if (filters?.userId) params.set('userId', filters.userId);
  if (filters?.workload) params.set('workload', filters.workload);
  for (const op of filters?.operations || []) params.append('operations', op);
  return params.toString();
}

async function renderAnalysisTab(panelEl, thisMount, investigation, sourceFiles, reload) {
  panelEl.innerHTML = `
    <div class="purview-audit-upload-area">
      <label for="pa-upload-input" class="button-link button-link--small">Upload Purview CSV Export(s)</label>
      <input type="file" id="pa-upload-input" accept=".csv" multiple hidden />
      <span id="pa-upload-status" class="status"></span>
    </div>
    <div id="pa-source-files"></div>
    <div id="pa-summary" class="summary"></div>
    <div id="pa-search-box" class="purview-audit-search-box" hidden>
      <h3>Filter By</h3>
      <div class="date-form date-form--stacked">
        <div class="date-form-row">
          <label for="pa-search-date-from">Date Range</label>
          <input type="date" id="pa-search-date-from" />
          <input type="time" id="pa-search-time-from" value="00:00" />
          <span class="pa-search-date-to-label">to</span>
          <input type="date" id="pa-search-date-to" />
          <input type="time" id="pa-search-time-to" />
        </div>
        <div class="pa-search-user-operation-row">
          <div class="pa-search-user-workload-col">
            <div class="date-form-row">
              <label for="pa-search-userid">UserId</label>
              <input type="text" id="pa-search-userid" placeholder="e.g. jane@client.com" />
            </div>
            <div class="date-form-row">
              <label for="pa-search-workload">Workload</label>
              <select id="pa-search-workload"><option value="">(All)</option></select>
            </div>
          </div>
          <div class="pa-search-operation-col">
            <label for="pa-search-operation">Operation</label>
            <select id="pa-search-operation" multiple size="10"></select>
          </div>
        </div>
        <div class="date-form-row">
          <button type="button" id="pa-search-button" class="button-link button-link--small">Search</button>
          <button type="button" id="pa-search-clear-button" class="button-link button-link--small">Clear</button>
          <span id="pa-search-status" class="status"></span>
        </div>
      </div>
      <div class="purview-audit-search-results">
        <h4>Results</h4>
        <div id="pa-search-results-summary"><p class="status">Enter search criteria above to see live counts for what matches.</p></div>
      </div>
    </div>
    <div class="date-form">
      <button type="button" id="pa-run-analysis-button" class="button-link button-link--small refresh-button--emphasis">Run Analysis</button>
      <span id="pa-analysis-status" class="status"></span>
    </div>
    <div id="pa-watch-area"></div>
    <div id="pa-sequences-area"></div>
    <div id="pa-findings-area"></div>
    <div id="pa-events-area"></div>
  `;

  const sourceFilesEl = panelEl.querySelector('#pa-source-files');
  function renderSourceFiles() {
    if (!sourceFiles || sourceFiles.length === 0) {
      sourceFilesEl.innerHTML = '<p class="status">No files uploaded yet.</p>';
      return;
    }
    sourceFilesEl.innerHTML = `
      <table class="purview-audit-source-files-table">
        <thead><tr><th>File</th><th>Rows</th><th>Uploaded</th><th>Warnings</th><th>Original</th></tr></thead>
        <tbody>
          ${sourceFiles
            .map(
              (f, i) => `
            <tr>
              <td>${escapeHtml(f.filename)}</td>
              <td>${f.rowCount}</td>
              <td>${formatDateTime(f.uploadedAt)}</td>
              <td>${
                f.parseWarnings.length > 0
                  ? `<button type="button" class="cell-flag-red purview-audit-warning-count-btn" data-view-warnings="${i}" title="Click to see the warning(s)">${f.parseWarnings.length}</button>`
                  : '0'
              }</td>
              <td>${f.sharePointWebUrl ? `<a href="${escapeHtml(f.sharePointWebUrl)}" target="_blank" rel="noopener noreferrer">Open</a>` : '--'}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    sourceFilesEl.querySelectorAll('[data-view-warnings]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const f = sourceFiles[Number(btn.dataset.viewWarnings)];
        openSourceFileWarningsModal(f.filename, f.parseWarnings);
      });
    });
  }
  renderSourceFiles();

  const uploadInput = panelEl.querySelector('#pa-upload-input');
  const uploadStatusEl = panelEl.querySelector('#pa-upload-status');
  uploadInput.addEventListener('change', async () => {
    const files = [...uploadInput.files];
    if (files.length === 0) return;
    uploadStatusEl.textContent = `Uploading ${files.length} file(s)...`;
    const formData = new FormData();
    for (const f of files) formData.append('files', f);
    try {
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/upload`, { method: 'POST', body: formData });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      const totalInserted = data.results.reduce((sum, r) => sum + r.eventsInserted, 0);
      const totalWarnings = data.results.reduce((sum, r) => sum + r.warnings.length, 0);
      uploadStatusEl.textContent = `Done -- ${totalInserted} event(s) inserted${totalWarnings ? `, ${totalWarnings} warning(s)` : ''}${data.fileErrors.length ? `, ${data.fileErrors.length} file(s) failed` : ''}.`;
      reload();
    } catch (err) {
      uploadStatusEl.className = 'status error';
      uploadStatusEl.textContent = `Upload failed: ${err.message}`;
    }
  });

  const summaryEl = panelEl.querySelector('#pa-summary');
  const watchAreaEl = panelEl.querySelector('#pa-watch-area');
  const sequencesAreaEl = panelEl.querySelector('#pa-sequences-area');
  const eventsAreaEl = panelEl.querySelector('#pa-events-area');
  if (!sourceFiles || sourceFiles.length === 0) {
    summaryEl.hidden = true;
    watchAreaEl.innerHTML = '';
    sequencesAreaEl.innerHTML = '';
    eventsAreaEl.innerHTML = '';
    return;
  }

  summaryEl.innerHTML = '<p class="status">Loading summary...</p>';
  watchAreaEl.innerHTML = '<p class="status">Loading watch summary...</p>';
  sequencesAreaEl.innerHTML = '<p class="status">Loading sequences...</p>';
  eventsAreaEl.innerHTML = '<p class="status">Loading events...</p>';

  let summary, eventsData, watchData, sequencesData;
  try {
    const [summaryRes, eventsRes, watchRes, sequencesRes] = await Promise.all([
      fetch(`/api/purview-audit/investigations/${investigation.id}/summary`),
      fetch(`/api/purview-audit/investigations/${investigation.id}/events`),
      fetch(`/api/purview-audit/investigations/${investigation.id}/watch`),
      fetch(`/api/purview-audit/investigations/${investigation.id}/sequences`),
    ]);
    summary = await summaryRes.json();
    if (!summaryRes.ok) throw new Error(summary.error || `Request failed (${summaryRes.status})`);
    eventsData = await eventsRes.json();
    if (!eventsRes.ok) throw new Error(eventsData.error || `Request failed (${eventsRes.status})`);
    watchData = await watchRes.json();
    if (!watchRes.ok) throw new Error(watchData.error || `Request failed (${watchRes.status})`);
    sequencesData = await sequencesRes.json();
    if (!sequencesRes.ok) throw new Error(sequencesData.error || `Request failed (${sequencesRes.status})`);
  } catch (err) {
    summaryEl.innerHTML = `<p class="status error">Could not load analysis: ${escapeHtml(err.message)}</p>`;
    watchAreaEl.innerHTML = '';
    sequencesAreaEl.innerHTML = '';
    eventsAreaEl.innerHTML = '';
    return;
  }

  const summaryCollapsedState = { collapsed: false };
  renderSectionShell(summaryEl, {
    title: 'Summary',
    collapsedState: summaryCollapsedState,
    bodyHtml: `
      ${summaryCardsHtml(summary)}
      <p class="status">
        ${summary.requestedPeriodStart || summary.requestedPeriodEnd ? `Requested period: ${summary.requestedPeriodStart ? formatDateTime(summary.requestedPeriodStart) : 'not specified'} &ndash; ${summary.requestedPeriodEnd ? formatDateTime(summary.requestedPeriodEnd) : 'not specified'}<br/>` : ''}
        Available events: ${formatDateTime(summary.earliestEventUtc)} &ndash; ${formatDateTime(summary.latestEventUtc)}
      </p>
    `,
    onExport: () => exportSummaryCsv(investigation, summary),
  });

  const watchCollapsedState = { collapsed: false };
  const sequencesCollapsedState = { collapsed: false };
  // Re-fetches and re-renders Watch AND Sequences -- after a Watch
  // Configuration save (both read the same admin-editable operation
  // lists, so a change needs to be reflected in both immediately), AND
  // as the current Search set changes / after Run Analysis (by request,
  // Dec 2026, "the counts in the Watch section do not seem to change
  // based on the new Search set or Run Analysis") -- these two now scope
  // to `filters` exactly like /summary's own Results section and
  // /analyze already do, instead of always covering the whole
  // investigation regardless of what's currently selected. Each has its
  // own request-id guard (same pattern as updateLiveSearch's
  // liveSearchRequestId below) so a slower, older call -- e.g. a Watch
  // Config save racing a fast edit in the Search fields -- can't land
  // its response after a newer one and show stale counts.
  let watchRequestId = 0;
  let sequencesRequestId = 0;
  async function reloadWatchSummary(filters) {
    const requestId = ++watchRequestId;
    try {
      const qs = buildFilterQueryString(filters);
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/watch${qs ? `?${qs}` : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (requestId !== watchRequestId) return;
      renderWatchSummary(watchAreaEl, investigation, data.items, watchCollapsedState, onWatchConfigSaved);
    } catch (err) {
      if (requestId !== watchRequestId) return;
      watchAreaEl.innerHTML = `<p class="status error">Could not reload Watch: ${escapeHtml(err.message)}</p>`;
    }
  }
  async function reloadSequences(filters) {
    const requestId = ++sequencesRequestId;
    try {
      const qs = buildFilterQueryString(filters);
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/sequences${qs ? `?${qs}` : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (requestId !== sequencesRequestId) return;
      renderSequences(sequencesAreaEl, data.matches, data.definitions, sequencesCollapsedState);
    } catch (err) {
      if (requestId !== sequencesRequestId) return;
      sequencesAreaEl.innerHTML = `<p class="status error">Could not reload Sequences: ${escapeHtml(err.message)}</p>`;
    }
  }
  // Re-reads the Search fields live rather than closing over whatever
  // was selected when the Watch Config modal was opened -- a technician
  // could edit Search while that modal is open.
  function onWatchConfigSaved() {
    const currentFilters = readFiltersFromFields();
    const currentScoped = !filtersAreEmpty(currentFilters);
    reloadWatchSummary(currentScoped ? currentFilters : null);
    reloadSequences(currentScoped ? currentFilters : null);
  }
  renderWatchSummary(watchAreaEl, investigation, watchData.items, watchCollapsedState, onWatchConfigSaved);
  renderSequences(sequencesAreaEl, sequencesData.matches, sequencesData.definitions, sequencesCollapsedState);

  const eventsCollapsedState = { collapsed: false };
  // Events table's own sort/filter (by request, Dec 2026) -- separate from
  // the Search box above it: Search scopes which events are fetched from
  // the server at all, this just sorts/filters that already-fetched set
  // on screen. Declared once per tab mount (not inside renderEventsTable
  // itself) so it survives every re-render the Search box triggers.
  const eventsTableState = {
    sort: { column: 'time', direction: 'desc' },
    filters: { time: '', account: '', operation: '', workload: '', recordType: '', file: '', ip: '' },
  };
  renderEventsTable(eventsAreaEl, investigation, eventsData.events, eventsCollapsedState, null, eventsTableState);

  // Search & Extract (by request, Dec 2026) -- Date Range/UserId/
  // Operation. Run Analysis (below) always reads these fields live and
  // scopes itself to whatever's currently entered -- by request, Dec
  // 2026 ("That section is still showing results for the whole csv file
  // instead of the chosen set"), it never depends on Search having been
  // clicked first. Search itself still has its own job: filtering the
  // Events table below for manual review/export (the live Results
  // section above only ever shows counts, never the matching rows).
  const searchBoxEl = panelEl.querySelector('#pa-search-box');
  const searchStatusEl = panelEl.querySelector('#pa-search-status');
  const dateFromInput = panelEl.querySelector('#pa-search-date-from');
  const timeFromInput = panelEl.querySelector('#pa-search-time-from');
  const dateToInput = panelEl.querySelector('#pa-search-date-to');
  const timeToInput = panelEl.querySelector('#pa-search-time-to');
  const userIdInput = panelEl.querySelector('#pa-search-userid');
  const workloadSelect = panelEl.querySelector('#pa-search-workload');
  const operationSelect = panelEl.querySelector('#pa-search-operation');

  // "Now" (local wall-clock HH:MM), by request -- the start time field
  // defaults to 00:00 (set directly in the HTML above), the end time
  // field defaults to the current time instead, both editable.
  function nowTimeString() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function todayDateString() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  // Time To's default only makes sense relative to its own date (by
  // request, Dec 2026): "Now" only when Date To IS today -- any other
  // date (past or future) runs through to the end of that day instead,
  // re-applied every time Date To changes.
  function applyTimeToDefault() {
    timeToInput.value = dateToInput.value === todayDateString() ? nowTimeString() : '23:59';
  }
  applyTimeToDefault();
  dateToInput.addEventListener('change', applyTimeToDefault);

  // Entering a Date From defaults its own time to midnight (start of
  // day), and -- only if Date To hasn't been set yet -- completes the
  // range out to "today, now" rather than leaving an open-ended end
  // date (by request, Dec 2026).
  dateFromInput.addEventListener('change', () => {
    timeFromInput.value = '00:00';
    if (!dateToInput.value) {
      dateToInput.value = todayDateString();
      applyTimeToDefault();
    }
  });

  const distinctWorkloads = [...new Set(eventsData.events.map((e) => e.workload).filter(Boolean))].sort();
  workloadSelect.innerHTML = `<option value="">(All)</option>${distinctWorkloads.map((w) => `<option value="${escapeHtml(w)}">${escapeHtml(w)}</option>`).join('')}`;

  // Operation list grouped Record Type -> Operation, each with its own
  // event count (by request, Dec 2026 -- "count of incidents next to the
  // row"). Record Type, not Workload, is confirmed Operation's real
  // parent here: checked live against this investigation's own 52k
  // events, every one of its 83 distinct Operations maps to exactly one
  // Record Type with zero exceptions, while a single Record Type can span
  // >1 Workload (e.g. SharePointFileOperation under both SharePoint and
  // OneDrive) -- so Workload doesn't nest cleanly around Record Type and
  // got its own separate dropdown above instead.
  const operationCounts = new Map();
  const operationRecordType = new Map();
  for (const e of eventsData.events) {
    if (!e.operation) continue;
    operationCounts.set(e.operation, (operationCounts.get(e.operation) || 0) + 1);
    if (!operationRecordType.has(e.operation)) operationRecordType.set(e.operation, e.recordType || 'Unknown');
  }
  const recordTypeGroups = new Map();
  for (const [op, rt] of operationRecordType) {
    if (!recordTypeGroups.has(rt)) recordTypeGroups.set(rt, []);
    recordTypeGroups.get(rt).push(op);
  }
  operationSelect.innerHTML = [...recordTypeGroups.keys()]
    .sort()
    .map((rt) => {
      const ops = recordTypeGroups.get(rt).sort();
      const groupTotal = ops.reduce((sum, op) => sum + operationCounts.get(op), 0);
      return `
        <optgroup label="${escapeHtml(rt)} (${groupTotal})">
          ${ops.map((op) => `<option value="${escapeHtml(op)}">${escapeHtml(op)} (${operationCounts.get(op)})</option>`).join('')}
        </optgroup>`;
    })
    .join('');
  searchBoxEl.hidden = false;

  // Combines the date + optional time field into one value comparable
  // against creation_date_utc's own full ISO timestamps (event-filters.js,
  // server side) -- a bare date with no time component falls back to
  // "whole day" bounds there, so this only needs to supply a value when a
  // date was actually picked. No explicit timezone conversion -- these
  // time fields are plain local wall-clock entries compared directly
  // against the UTC-labelled creation_date_utc, same simplification the
  // date-only version of this filter already made.
  function combineDateTime(dateVal, timeVal) {
    if (!dateVal) return null;
    return `${dateVal}T${timeVal || '00:00'}:00`;
  }
  function readFiltersFromFields() {
    return {
      dateFrom: combineDateTime(dateFromInput.value, timeFromInput.value),
      dateTo: combineDateTime(dateToInput.value, timeToInput.value),
      userId: userIdInput.value.trim() || null,
      workload: workloadSelect.value || null,
      operations: [...operationSelect.selectedOptions].map((o) => o.value),
    };
  }
  function filtersAreEmpty(f) {
    return !f.dateFrom && !f.dateTo && !f.userId && !f.workload && f.operations.length === 0;
  }
  async function fetchEvents(filters) {
    const qs = buildFilterQueryString(filters);
    const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/events${qs ? `?${qs}` : ''}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data.events;
  }
  async function fetchLiveSummary(filters) {
    const qs = buildFilterQueryString(filters);
    const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/summary${qs ? `?${qs}` : ''}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // Live search (by request, Dec 2026, "live while editing if possible" /
  // "Events section is showing All lines from the CSV instead of the
  // filtered set") -- as the search fields change, both the Results
  // counts (/summary) AND the Events table (/events) below update
  // together, with no button press required. A request token guards
  // against a slower earlier response landing after a newer edit's
  // response; Search/Clear just trigger the same update immediately
  // instead of waiting out the debounce.
  const resultsSummaryEl = panelEl.querySelector('#pa-search-results-summary');
  let liveSearchRequestId = 0;
  let liveSearchDebounceTimer = null;
  async function updateLiveSearch() {
    const filters = readFiltersFromFields();
    const empty = filtersAreEmpty(filters);
    const requestId = ++liveSearchRequestId;
    if (empty) {
      resultsSummaryEl.innerHTML = '<p class="status">Enter search criteria above to see live counts for what matches.</p>';
    } else {
      resultsSummaryEl.innerHTML = '<p class="status">Loading...</p>';
    }
    searchStatusEl.className = 'status';
    searchStatusEl.textContent = empty ? '' : 'Searching...';
    try {
      const [liveSummary, events] = await Promise.all([empty ? null : fetchLiveSummary(filters), fetchEvents(empty ? null : filters)]);
      if (requestId !== liveSearchRequestId) return;
      // Watch/Sequences track the Search set too (by request, Dec 2026)
      // -- fired alongside, not awaited in the same Promise.all, since
      // each has its own request-id guard and renders into its own area.
      reloadWatchSummary(empty ? null : filters);
      reloadSequences(empty ? null : filters);
      if (liveSummary) {
        resultsSummaryEl.innerHTML = `
          ${summaryCardsHtml(liveSummary)}
          <p class="status">Matching events: ${formatDateTime(liveSummary.earliestEventUtc)} &ndash; ${formatDateTime(liveSummary.latestEventUtc)}</p>
        `;
      }
      renderEventsTable(eventsAreaEl, investigation, events, eventsCollapsedState, empty ? null : filters, eventsTableState);
      searchStatusEl.textContent = empty ? '' : `Showing ${events.length} matching event(s).`;
    } catch (err) {
      if (requestId !== liveSearchRequestId) return;
      if (!empty) resultsSummaryEl.innerHTML = `<p class="status error">Could not load live counts: ${escapeHtml(err.message)}</p>`;
      searchStatusEl.className = 'status error';
      searchStatusEl.textContent = `Search failed: ${err.message}`;
    }
  }
  function scheduleLiveSearchUpdate() {
    if (liveSearchDebounceTimer) clearTimeout(liveSearchDebounceTimer);
    liveSearchDebounceTimer = setTimeout(updateLiveSearch, 300);
  }
  dateFromInput.addEventListener('change', updateLiveSearch);
  timeFromInput.addEventListener('change', updateLiveSearch);
  dateToInput.addEventListener('change', updateLiveSearch);
  timeToInput.addEventListener('change', updateLiveSearch);
  userIdInput.addEventListener('input', scheduleLiveSearchUpdate);
  workloadSelect.addEventListener('change', updateLiveSearch);
  operationSelect.addEventListener('change', updateLiveSearch);

  panelEl.querySelector('#pa-search-button').addEventListener('click', updateLiveSearch);
  panelEl.querySelector('#pa-search-clear-button').addEventListener('click', () => {
    dateFromInput.value = '';
    timeFromInput.value = '00:00';
    dateToInput.value = '';
    timeToInput.value = nowTimeString();
    userIdInput.value = '';
    workloadSelect.value = '';
    [...operationSelect.options].forEach((o) => (o.selected = false));
    updateLiveSearch();
  });

  const findingsAreaEl = panelEl.querySelector('#pa-findings-area');
  const analysisStatusEl = panelEl.querySelector('#pa-analysis-status');
  const findingsCollapsedState = { collapsed: false };
  // Per-category collapse state for the grouped Activity Clusters below
  // (by request, Dec 2026) -- a plain object keyed by category, not a
  // fresh default every render, so a group a technician opens stays open
  // across a Run Analysis refresh. Absent key == collapsed (start
  // minimized, by request), same "missing means default" convention the
  // rest of this file's collapsedState objects already use.
  const findingGroupCollapsedState = {};
  async function loadFindings() {
    findingsAreaEl.innerHTML = '<p class="status">Loading findings...</p>';
    try {
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/findings`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      renderFindings(findingsAreaEl, investigation, data.findings, findingsCollapsedState, findingGroupCollapsedState);
    } catch (err) {
      findingsAreaEl.innerHTML = `<p class="status error">Could not load findings: ${escapeHtml(err.message)}</p>`;
    }
  }
  panelEl.querySelector('#pa-run-analysis-button').addEventListener('click', async () => {
    // Always reads the Search fields live (by request, Dec 2026) -- no
    // dependency on the Search button having been clicked first, so this
    // can never silently fall back to the whole investigation just
    // because Search wasn't pressed.
    const filters = readFiltersFromFields();
    const scoped = !filtersAreEmpty(filters);
    analysisStatusEl.className = 'status';
    analysisStatusEl.textContent = scoped ? 'Running analysis on the chosen set...' : 'Running analysis...';
    try {
      const res = await fetch(`/api/purview-audit/investigations/${investigation.id}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scoped ? filters : {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      analysisStatusEl.textContent = scoped
        ? `Done -- ${data.findingCount} finding(s) from ${data.matchedEventCount} matching event(s). You can now Generate the reports on the other tabs.`
        : `Done -- ${data.findingCount} finding(s). You can now Generate the reports on the other tabs.`;
      loadFindings();
      reloadWatchSummary(scoped ? filters : null);
      reloadSequences(scoped ? filters : null);
    } catch (err) {
      analysisStatusEl.className = 'status error';
      analysisStatusEl.textContent = `Analysis failed: ${err.message}`;
    }
  });
  loadFindings();
}

function findingCategoryLabel(category) {
  const labels = {
    concentrated_download: 'Concentrated Download Activity',
    bulk_zip: 'Bulk ZIP Download',
    repeated_access: 'Repeated Access',
    sharing_activity: 'Sharing Activity',
    document_category: 'Document Category',
    auth_device: 'Sign-in / Device',
    exchange_activity: 'Exchange Activity',
    teams_activity: 'Teams Activity',
  };
  return labels[category] || category;
}

// Same declared order findingCategoryLabel() reads/writes in -- download-
// related clusters first, then access/sharing, then sign-in/app activity.
// Kept as its own list (not Object.keys(labels)) since a future category
// this list doesn't know about still needs to render somewhere, just
// pushed to the end rather than silently dropped.
const FINDING_CATEGORY_ORDER = [
  'concentrated_download',
  'bulk_zip',
  'repeated_access',
  'sharing_activity',
  'document_category',
  'auth_device',
  'exchange_activity',
  'teams_activity',
];
// Groups findings by category (by request, Dec 2026 -- "Activity Clusters
// can be huge... can we group these by that Cluster/Activity type") --
// a single investigation can produce dozens of "Repeated Access" findings,
// one per file/user combination, which read as a wall of identical bold
// prefixes before this; grouped under one heading per category instead.
function groupFindingsByCategory(findings) {
  const groups = new Map();
  for (const f of findings) {
    if (!groups.has(f.category)) groups.set(f.category, []);
    groups.get(f.category).push(f);
  }
  const orderedCategories = [
    ...FINDING_CATEGORY_ORDER.filter((c) => groups.has(c)),
    ...[...groups.keys()].filter((c) => !FINDING_CATEGORY_ORDER.includes(c)).sort(),
  ];
  return orderedCategories.map((category) => ({ category, items: groups.get(category) }));
}

function renderFindings(findingsAreaEl, investigation, findings, collapsedState, groupCollapsedState) {
  const hasFindings = findings && findings.length > 0;
  const bodyEl = renderSectionShell(findingsAreaEl, {
    title: `Activity Clusters Identified (${hasFindings ? findings.length : 0})`,
    collapsedState,
    bodyHtml: hasFindings
      ? `
      <div class="results">
        ${groupFindingsByCategory(findings)
          .map((group) => {
            // Absent key == collapsed (start minimized, by request, Dec
            // 2026 -- a large investigation's "Repeated Access" group
            // alone can run to dozens of cards).
            const groupCollapsed = groupCollapsedState[group.category] !== false;
            return `
          <div class="purview-audit-finding-group">
            <div class="purview-audit-finding-group-header">
              <h4 class="purview-audit-finding-group-title">${escapeHtml(findingCategoryLabel(group.category))} (${group.items.length})</h4>
              <button type="button" class="wsp-icon-btn purview-audit-finding-toggle-btn" data-finding-group-toggle="${escapeHtml(group.category)}" title="${groupCollapsed ? 'Maximize' : 'Minimize'}">${groupCollapsed ? '+' : '−'}</button>
            </div>
            <div class="purview-audit-finding-group-body"${groupCollapsed ? ' hidden' : ''}>
              ${group.items
                .map(
                  (f) => `
              <div class="purview-audit-finding-card">
                <div>${escapeHtml(f.title)}</div>
                <button type="button" class="button-link button-link--small" data-view-finding-evidence="${f.id}">View Evidence</button>
              </div>`
                )
                .join('')}
            </div>
          </div>`;
          })
          .join('')}
      </div>
    `
      : '<p class="status">No findings yet -- click Run Analysis above.</p>',
    onExport: hasFindings ? () => exportFindingsCsv(investigation, findings) : null,
  });
  bodyEl.querySelectorAll('[data-view-finding-evidence]').forEach((btn) => {
    btn.addEventListener('click', () => openFindingEvidenceModal(investigation.id, Number(btn.dataset.viewFindingEvidence)));
  });
  // Per-group minimize/maximize (by request, Dec 2026) -- same direct
  // DOM-toggle pattern renderSectionShell()'s own outer toggle uses
  // (flip .hidden + the button glyph/title in place) rather than a full
  // re-render, so opening one group doesn't reset scroll position or
  // any other group's own state.
  bodyEl.querySelectorAll('[data-finding-group-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const category = btn.dataset.findingGroupToggle;
      const groupBody = btn.closest('.purview-audit-finding-group').querySelector('.purview-audit-finding-group-body');
      const nowCollapsed = !groupBody.hidden;
      groupBody.hidden = nowCollapsed;
      btn.textContent = nowCollapsed ? '+' : '−';
      btn.title = nowCollapsed ? 'Maximize' : 'Minimize';
      groupCollapsedState[category] = nowCollapsed;
    });
  });
}

async function openFindingEvidenceModal(investigationId, findingId) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel pa-finding-evidence-modal-panel">
      <div class="history-modal-panel-header">
        <span>Finding Evidence</span>
        <button type="button" class="history-modal-close" aria-label="Close">&#10005;</button>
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

  const bodyEl = overlay.querySelector('.history-modal-body');
  try {
    const res = await fetch(`/api/purview-audit/investigations/${investigationId}/findings/${findingId}/evidence`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    bodyEl.innerHTML = `
      <p><strong>${escapeHtml(findingCategoryLabel(data.finding.category))}</strong> -- ${escapeHtml(data.finding.title)}</p>
      <pre>${escapeHtml(JSON.stringify(data.finding.summary, null, 2))}</pre>
      <h4>Underlying events (${data.events.length})</h4>
      <div class="results">
        <table>
          <thead><tr><th>Time (local)</th><th>Account</th><th>Operation</th><th>File/Object</th><th>IP</th></tr></thead>
          <tbody>
            ${data.events
              .map(
                (e) => `
              <tr>
                <td>${escapeHtml(e.creationDateLocal || e.creationDateUtc || '--')}</td>
                <td>${escapeHtml(e.userId)}</td>
                <td>${escapeHtml(e.operation)}</td>
                <td>${escapeHtml(exchangeItemIdentity(e.recordType, e.extraFields) || e.sourceFileName || e.objectId || '--')}</td>
                <td>${escapeHtml(e.clientIp)}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } catch (err) {
    bodyEl.innerHTML = `<p class="status error">Could not load this finding's evidence: ${escapeHtml(err.message)}</p>`;
  }
}

// Watch section drill-down (by request, Dec 2026) -- same modal shell as
// Finding Evidence above, fed by /watch/:key/events instead of a stored
// finding -- Watch items aren't persisted rows, they're recomputed live
// every time the Watch section itself loads.
async function openWatchEvidenceModal(investigationId, key, label) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel pa-finding-evidence-modal-panel">
      <div class="history-modal-panel-header">
        <span>Watch -- ${escapeHtml(label)}</span>
        <button type="button" class="history-modal-close" aria-label="Close">&#10005;</button>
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

  const bodyEl = overlay.querySelector('.history-modal-body');
  try {
    const res = await fetch(`/api/purview-audit/investigations/${investigationId}/watch/${encodeURIComponent(key)}/events`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    bodyEl.innerHTML = `
      <h4>Matching events (${data.events.length})</h4>
      <div class="results">
        <table>
          <thead><tr><th>Time (local)</th><th>Account</th><th>Workload</th><th>Operation</th><th>Record Type</th><th>File/Object/Item</th><th>IP</th></tr></thead>
          <tbody>
            ${data.events
              .map(
                (e) => `
              <tr>
                <td>${escapeHtml(e.creationDateLocal || e.creationDateUtc || '--')}</td>
                <td>${escapeHtml(e.userId)}</td>
                <td>${escapeHtml(e.workload)}</td>
                <td>${escapeHtml(e.operation)}</td>
                <td>${escapeHtml(e.recordType)}</td>
                <td>${escapeHtml(exchangeItemIdentity(e.recordType, e.extraFields) || e.sourceFileName || e.objectId || '--')}</td>
                <td>${escapeHtml(e.clientIp)}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } catch (err) {
    bodyEl.innerHTML = `<p class="status error">Could not load this Watch item's events: ${escapeHtml(err.message)}</p>`;
  }
}

// Watch config (by request, Dec 2026, "do the config section") -- global
// (not per-investigation), admin-only to edit (GET is open to any
// signed-in tech so they can at least see what's in effect; PUT 403s for
// anyone the server's own isDashboardAdmin() check rejects). One-per-line
// textareas for the three operation lists rather than individual rows --
// these are ad hoc Microsoft operation names, not a structured list that
// benefits from add/remove-row UI.
async function openWatchConfigModal(onSaved) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel pa-finding-evidence-modal-panel">
      <div class="history-modal-panel-header">
        <span>Watch Configuration</span>
        <button type="button" class="history-modal-close" aria-label="Close">&#10005;</button>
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

  const bodyEl = overlay.querySelector('.history-modal-body');
  try {
    const res = await fetch('/api/purview-audit/watch-config');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    const { config, editable } = data;
    const dis = editable ? '' : 'disabled';
    bodyEl.innerHTML = `
      <p class="status">Sign-in, Bulk ZIP, Concentrated Download and External Sharing aren't here -- those stay on their existing, already-verified detection and aren't separately tunable. ${editable ? '' : "Only the dashboard admin can edit these -- shown read-only below."}</p>
      <div class="date-form date-form--stacked">
        <div class="date-form-row"><label for="pawc-mailbox-rule-ops">Mailbox Rule operations (one per line)</label></div>
        <div class="date-form-row"><textarea id="pawc-mailbox-rule-ops" rows="4" style="width:100%" ${dis}>${escapeHtml(config.mailboxRuleOperations.join('\n'))}</textarea></div>

        <div class="date-form-row"><label for="pawc-delete-ops">Large Delete operations (one per line)</label></div>
        <div class="date-form-row"><textarea id="pawc-delete-ops" rows="7" style="width:100%" ${dis}>${escapeHtml(config.deleteOperations.join('\n'))}</textarea></div>
        <div class="date-form-row">
          <label for="pawc-delete-window">Window (minutes)</label>
          <input type="number" id="pawc-delete-window" min="1" value="${config.largeDeleteWindowMinutes}" ${dis} />
          <label for="pawc-delete-count">Min count</label>
          <input type="number" id="pawc-delete-count" min="1" value="${config.largeDeleteMinCount}" ${dis} />
        </div>

        <div class="date-form-row"><label for="pawc-mailmove-ops">Large Mail Move operations (one per line)</label></div>
        <div class="date-form-row"><textarea id="pawc-mailmove-ops" rows="3" style="width:100%" ${dis}>${escapeHtml(config.mailMoveOperations.join('\n'))}</textarea></div>
        <div class="date-form-row">
          <label for="pawc-mailmove-window">Window (minutes)</label>
          <input type="number" id="pawc-mailmove-window" min="1" value="${config.largeMailMoveWindowMinutes}" ${dis} />
          <label for="pawc-mailmove-count">Min count</label>
          <input type="number" id="pawc-mailmove-count" min="1" value="${config.largeMailMoveMinCount}" ${dis} />
        </div>

        <div class="date-form-row"><label for="pawc-mailsend-ops">Mail Send operations (one per line) -- used by Sequences only, no Watch card</label></div>
        <div class="date-form-row"><textarea id="pawc-mailsend-ops" rows="3" style="width:100%" ${dis}>${escapeHtml(config.mailSendOperations.join('\n'))}</textarea></div>

        ${
          editable
            ? `
        <div class="date-form-row">
          <button type="button" id="pawc-save-button" class="button-link button-link--small">Save</button>
          <span id="pawc-status" class="status"></span>
        </div>`
            : ''
        }
      </div>
    `;
    if (editable) {
      bodyEl.querySelector('#pawc-save-button').addEventListener('click', async () => {
        const statusEl = bodyEl.querySelector('#pawc-status');
        const payload = {
          mailboxRuleOperations: bodyEl.querySelector('#pawc-mailbox-rule-ops').value.split('\n'),
          deleteOperations: bodyEl.querySelector('#pawc-delete-ops').value.split('\n'),
          mailMoveOperations: bodyEl.querySelector('#pawc-mailmove-ops').value.split('\n'),
          mailSendOperations: bodyEl.querySelector('#pawc-mailsend-ops').value.split('\n'),
          largeDeleteWindowMinutes: Number(bodyEl.querySelector('#pawc-delete-window').value),
          largeDeleteMinCount: Number(bodyEl.querySelector('#pawc-delete-count').value),
          largeMailMoveWindowMinutes: Number(bodyEl.querySelector('#pawc-mailmove-window').value),
          largeMailMoveMinCount: Number(bodyEl.querySelector('#pawc-mailmove-count').value),
        };
        statusEl.className = 'status';
        statusEl.textContent = 'Saving...';
        try {
          const saveRes = await fetch('/api/purview-audit/watch-config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const saveData = await saveRes.json();
          if (!saveRes.ok) throw new Error(saveData.error || `Request failed (${saveRes.status})`);
          if (onSaved) onSaved();
          close();
        } catch (err) {
          statusEl.className = 'status error';
          statusEl.textContent = `Could not save: ${err.message}`;
        }
      });
    }
  } catch (err) {
    bodyEl.innerHTML = `<p class="status error">Could not load Watch configuration: ${escapeHtml(err.message)}</p>`;
  }
}

// Events table's own column sort/filter (by request, Dec 2026) -- applied
// client-side, on top of whatever the Search box above already fetched.
// Same hdm-sortable/hdm-filter-row/hdm-filter-input convention Helpdesk
// Inbound's own tables use dashboard-wide (those classes are unscoped
// despite the "hdm-" prefix -- reused directly rather than redefined here).
const PA_EVENTS_SORT_GETTERS = {
  time: (e) => e.creationDateLocal || e.creationDateUtc || '',
  account: (e) => e.userId || '',
  operation: (e) => e.operation || '',
  workload: (e) => e.workload || '',
  recordType: (e) => e.recordType || '',
  file: (e) => e.itemIdentity || e.sourceFileName || e.objectId || '',
  ip: (e) => e.clientIp || '',
};
function paEventsSortArrow(tableState, column) {
  if (tableState.sort.column !== column) return '';
  return tableState.sort.direction === 'asc' ? ' ▲' : ' ▼';
}
function applyPaEventsFilterSort(events, tableState) {
  let list = events;
  for (const [key, filterValue] of Object.entries(tableState.filters)) {
    const needle = filterValue.trim().toLowerCase();
    if (!needle) continue;
    const getValue = PA_EVENTS_SORT_GETTERS[key];
    list = list.filter((e) => getValue(e).toLowerCase().includes(needle));
  }
  const getter = PA_EVENTS_SORT_GETTERS[tableState.sort.column];
  list = [...list].sort((a, b) => {
    const av = getter(a);
    const bv = getter(b);
    if (av < bv) return -1;
    if (av > bv) return 1;
    return 0;
  });
  if (tableState.sort.direction === 'desc') list.reverse();
  return list;
}

function renderEventsTable(eventsAreaEl, investigation, events, collapsedState, filters, tableState) {
  const filteredSorted = applyPaEventsFilterSort(events, tableState);
  const bodyEl = renderSectionShell(eventsAreaEl, {
    title: `Events (${filteredSorted.length}${filteredSorted.length !== events.length ? ` of ${events.length}` : ''})`,
    collapsedState,
    bodyHtml: `
      <div class="results">
        <table class="purview-audit-events-table">
          <thead>
            <tr class="shaded-row">
              <th class="hdm-sortable" data-sort-key="time">Time (local)${paEventsSortArrow(tableState, 'time')}</th>
              <th class="hdm-sortable" data-sort-key="account">Account${paEventsSortArrow(tableState, 'account')}</th>
              <th class="hdm-sortable" data-sort-key="workload">Workload${paEventsSortArrow(tableState, 'workload')}</th>
              <th class="hdm-sortable" data-sort-key="operation">Operation${paEventsSortArrow(tableState, 'operation')}</th>
              <th class="hdm-sortable" data-sort-key="recordType">Record Type${paEventsSortArrow(tableState, 'recordType')}</th>
              <th class="hdm-sortable" data-sort-key="file">File/Object${paEventsSortArrow(tableState, 'file')}</th>
              <th>Link</th>
              <th class="hdm-sortable" data-sort-key="ip">IP${paEventsSortArrow(tableState, 'ip')}</th>
              <th></th>
            </tr>
            <tr class="hdm-filter-row">
              <th><input type="text" class="hdm-filter-input" data-filter-key="time" placeholder="Filter..." value="${escapeHtml(tableState.filters.time)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="account" placeholder="Filter..." value="${escapeHtml(tableState.filters.account)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="workload" placeholder="Filter..." value="${escapeHtml(tableState.filters.workload)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="operation" placeholder="Filter..." value="${escapeHtml(tableState.filters.operation)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="recordType" placeholder="Filter..." value="${escapeHtml(tableState.filters.recordType)}" /></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="file" placeholder="Filter..." value="${escapeHtml(tableState.filters.file)}" /></th>
              <th></th>
              <th><input type="text" class="hdm-filter-input" data-filter-key="ip" placeholder="Filter..." value="${escapeHtml(tableState.filters.ip)}" /></th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${
              filteredSorted.length === 0
                ? `<tr><td colspan="9" class="status">No events match the current filters.</td></tr>`
                : filteredSorted
                    .map(
                      (e) => `
              <tr${e.isParseError ? ' class="cell-flag-red"' : ''}>
                <td>${escapeHtml(e.creationDateLocal || e.creationDateUtc || '--')}</td>
                <td>${escapeHtml(e.userId)}</td>
                <td>${escapeHtml(e.workload)}</td>
                <td>${escapeHtml(e.operation)}</td>
                <td>${escapeHtml(e.recordType)}</td>
                <td>${escapeHtml(e.itemIdentity || e.sourceFileName || e.objectId || '--')}</td>
                <td>${isLikelyUrl(e.objectId) ? `<a href="${escapeHtml(e.objectId)}" target="_blank" rel="noopener noreferrer" class="purview-audit-link-icon" title="${escapeHtml(e.objectId)}">&#128279;</a>` : ''}</td>
                <td>${escapeHtml(e.clientIp)}</td>
                <td><button type="button" class="button-link button-link--small" data-view-evidence="${e.id}">View</button></td>
              </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    `,
    onExport: () => exportEventsXlsx(investigation, filters),
    exportFormat: 'Excel',
  });
  bodyEl.querySelectorAll('[data-view-evidence]').forEach((btn) => {
    btn.addEventListener('click', () => openEvidenceModal(investigation.id, Number(btn.dataset.viewEvidence)));
  });
  bodyEl.querySelectorAll('.hdm-sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sortKey;
      if (tableState.sort.column === key) {
        tableState.sort.direction = tableState.sort.direction === 'asc' ? 'desc' : 'asc';
      } else {
        tableState.sort = { column: key, direction: 'asc' };
      }
      renderEventsTable(eventsAreaEl, investigation, events, collapsedState, filters, tableState);
    });
  });
  bodyEl.querySelectorAll('.hdm-filter-input').forEach((input) => {
    input.addEventListener('input', (e) => {
      const key = input.dataset.filterKey;
      tableState.filters[key] = e.target.value;
      const selectionStart = e.target.selectionStart;
      const newBodyEl = renderEventsTable(eventsAreaEl, investigation, events, collapsedState, filters, tableState);
      const newInput = newBodyEl.querySelector(`.hdm-filter-input[data-filter-key="${key}"]`);
      if (newInput) {
        newInput.focus();
        newInput.setSelectionRange(selectionStart, selectionStart);
      }
    });
  });
  return bodyEl;
}

// ---- Source file warnings modal ----
// Parse warnings (by request, Dec 2026 -- "how do I see what the warning
// is") are already shipped down with each source file's own record
// (routes/investigations.js), just never shown beyond a bare count until
// now -- no fetch needed here, just render what renderSourceFiles()
// already has in hand. Typical contents: a row whose CreationDate didn't
// parse, a row that failed to parse at all, duplicate events skipped on
// a re-upload, or an empty file.

function openSourceFileWarningsModal(filename, warnings) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel">
      <div class="history-modal-panel-header">
        <span>Warnings -- ${escapeHtml(filename)}</span>
        <button type="button" class="history-modal-close" aria-label="Close">&#10005;</button>
      </div>
      <div class="history-modal-body">
        <ul>
          ${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}
        </ul>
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

// ---- Evidence modal ----

async function openEvidenceModal(investigationId, eventId) {
  const overlay = document.createElement('div');
  overlay.className = 'history-modal-overlay';
  overlay.innerHTML = `
    <div class="history-modal-panel pa-evidence-modal-panel">
      <div class="history-modal-panel-header">
        <span>Event Evidence</span>
        <button type="button" class="history-modal-close" aria-label="Close">&#10005;</button>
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

  const bodyEl = overlay.querySelector('.history-modal-body');
  try {
    const res = await fetch(`/api/purview-audit/investigations/${investigationId}/events/${eventId}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    const e = data.event;
    // Every value rendered via escapeHtml()/textContent, never innerHTML
    // from event content -- spec section 12's own untrusted-content
    // handling (a crafted filename/field value in a real Purview export
    // is still just data here, never markup).
    bodyEl.innerHTML = `
      <table>
        <tbody>
          <tr><th>Time (UTC)</th><td>${escapeHtml(e.creationDateUtc)}</td></tr>
          <tr><th>Time (local)</th><td>${escapeHtml(e.creationDateLocal)}</td></tr>
          <tr><th>Account</th><td>${escapeHtml(e.userId)}</td></tr>
          <tr><th>Operation</th><td>${escapeHtml(e.operation)}</td></tr>
          <tr><th>Workload</th><td>${escapeHtml(e.workload)}</td></tr>
          <tr><th>Record Type</th><td>${escapeHtml(e.recordType)}</td></tr>
          ${
            exchangeItemIdentity(e.recordType, e.extraFields)
              ? `<tr><th>Item</th><td>${escapeHtml(exchangeItemIdentity(e.recordType, e.extraFields))}</td></tr>`
              : ''
          }
          <tr><th>Client IP</th><td>${escapeHtml(e.clientIp)}</td></tr>
          <tr><th>User Agent</th><td>${escapeHtml(e.userAgent)}</td></tr>
          <tr><th>Object</th><td>${escapeHtml(e.objectId)}</td></tr>
          <tr><th>Source File</th><td>${escapeHtml(e.sourceFileName)}</td></tr>
          <tr><th>Site URL</th><td>${escapeHtml(e.siteUrl)}</td></tr>
          <tr><th>Device</th><td>${escapeHtml(e.deviceName)}</td></tr>
          <tr><th>Sharing/Permission</th><td>${escapeHtml(e.sharingType)}</td></tr>
          <tr><th>ZIP File</th><td>${escapeHtml(e.zipFileName)}</td></tr>
          <tr><th>Correlation Id</th><td>${escapeHtml(e.correlationId)}</td></tr>
        </tbody>
      </table>
      ${e.isParseError ? `<p class="status error">Parse issue: ${escapeHtml(e.parseErrorMessage)}</p>` : ''}
      <details>
        <summary>Raw CSV row</summary>
        <pre>${escapeHtml(JSON.stringify(e.rawRow, null, 2))}</pre>
      </details>
      <details>
        <summary>Raw AuditData JSON</summary>
        <pre>${escapeHtml(JSON.stringify(e.auditData, null, 2))}</pre>
      </details>
      <details>
        <summary>Other extracted fields</summary>
        <pre>${escapeHtml(JSON.stringify(e.extraFields, null, 2))}</pre>
      </details>
    `;
  } catch (err) {
    bodyEl.innerHTML = `<p class="status error">Could not load this event: ${escapeHtml(err.message)}</p>`;
  }
}
