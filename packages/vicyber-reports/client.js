export const id = "vicyber-reports";
export const label = "ViCyber Reports";

// Module-scope, not inside mount() -- same "survives a shell re-mount"
// convention every other page's client.js on this dashboard already uses.
let resolvedClient = null; // { id, companyName }
let lastReportsForClient = null;
let lastReportData = null; // GET /reports/:id response, currently displayed
let lastCompareData = null; // GET /compare response, currently displayed
let viewMode = 'report'; // 'report' | 'compare' -- which of the two above is on screen
let activeCategory = 'endpoint';
let activeGroupBy = 'device'; // 'device' | 'title'
let activeMainTab = 'findings'; // 'findings' | 'technical' | 'client' -- the 3 top-level tabs
const selectedForCompare = new Set(); // report ids ticked in the Past Reports list, max 2

const CATEGORIES = [
  { key: 'endpoint', label: 'Endpoint' },
  { key: 'webapp', label: 'Web App' },
  { key: 'network', label: 'Network' },
  { key: 'darkweb', label: 'Dark Web' },
];

const SEVERITY_FLAG_CLASS = {
  'VERY HIGH': 'cell-flag-red',
  HIGH: 'cell-flag-orange',
  MEDIUM: 'cell-flag-blue',
  LOW: 'cell-flag-green',
};
// Highest-first, for picking a group's own "worst severity" badge and for
// sorting rows worst-first within a group -- INFO is deliberately last (no
// real severity, e.g. a DarkWeb row with nothing notable).
const SEVERITY_ORDER = ['VERY HIGH', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];

const DETAIL_FIELD_LABELS = {
  cveId: 'CVE ID',
  threat: 'Threat',
  ref: 'Ref',
  impact: 'Impact',
  host: 'Host',
  port: 'Port',
  description: 'Description',
  passwordExposed: 'Password Exposed',
  foundLocation: 'Found Location',
};

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function severityHtml(severity) {
  if (!severity) return '';
  const cls = SEVERITY_FLAG_CLASS[severity.toUpperCase()];
  return cls ? `<span class="${cls}">${escapeHtml(severity)}</span>` : `<span class="inline-subtext">${escapeHtml(severity)}</span>`;
}

function highestSeverity(severities) {
  let best = null;
  for (const s of severities) {
    const idx = SEVERITY_ORDER.indexOf((s || '').toUpperCase());
    if (idx === -1) continue;
    if (best === null || idx < best) best = idx;
  }
  return best === null ? null : SEVERITY_ORDER[best];
}

function formatDateTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString();
}

// ---- Client report editor -- shared by both "View Selected" and
// "Compare Selected" (same content shape: executiveSummary +
// keyFindings[{heading,body}] + recommendations[{text}]), mirroring
// @dashboard/purview-audit/client.js's own "Client Report" tab exactly
// (Generate writes a fresh AI draft; the editor is seeded from the last
// SAVED edit if one exists, otherwise the draft; editing then Saving is
// the only thing that ever changes what Copy sends). Written once here
// since both kinds share one shape, instead of duplicated per-kind the
// way Purview's own client/internal tabs are.

// Each editable item carries its own frozen snapshot of what it looked
// like the moment it was created (AI-generated, or blank if added by
// hand) -- see purview-audit/client.js's own stampOriginal() comment for
// why this is matched by the item itself, never by array position
// (Amber caught that bug there: regenerating after an edit can change
// finding count/order, and position-matching would then pair a row with
// an unrelated finding's original text).
function narrativeStampOriginal(item, fields, rawOriginal) {
  for (const field of fields) {
    const key = '_original' + field.charAt(0).toUpperCase() + field.slice(1);
    if (item[key] !== undefined) continue;
    item[key] = rawOriginal && rawOriginal[field] != null ? rawOriginal[field] : item[field] != null ? item[field] : '';
  }
}

// Writes both a plain-text and an inline-styled HTML representation to
// the clipboard -- same pattern purview-audit/client.js's own
// copyRichText() already uses (itself copied from
// @dashboard/saas-protection/client.js; no shared package exports this).
async function copyRichText(plainText, html) {
  if (window.ClipboardItem && navigator.clipboard.write) {
    const item = new ClipboardItem({ 'text/plain': new Blob([plainText], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) });
    await navigator.clipboard.write([item]);
  } else {
    await navigator.clipboard.writeText(plainText);
  }
}

function buildNarrativeCopy(title, subtitleLines, content, labels) {
  const lines = [title, ...subtitleLines, '', 'Executive Summary', content.executiveSummary || '', ''];
  if (content.keyFindings && content.keyFindings.length > 0) {
    lines.push(labels.keyFindings);
    for (const f of content.keyFindings) lines.push(`${f.heading}: ${f.body}`);
    lines.push('');
  }
  if (content.recommendations && content.recommendations.length > 0) {
    lines.push(labels.recommendations);
    content.recommendations.forEach((r, i) => lines.push(`${i + 1}. ${r.text}`));
    lines.push('');
  }
  const plainText = lines.join('\n');

  const sectionHeadingStyle = 'color:#1a5fa0; font-size:1.15em; margin:28pt 0 6pt;';
  const bodyParaStyle = 'margin:0 0 10pt;';
  const html = [
    '<table role="presentation" width="650" cellpadding="0" cellspacing="0" border="0" style="width:650px; max-width:650px; font-family:Arial,sans-serif; font-size:10pt; line-height:1.5;"><tr><td style="word-wrap:break-word; overflow-wrap:break-word;">',
    `<h2 style="margin-bottom:0;">${escapeHtml(title)}</h2>`,
    subtitleLines.map((l) => `<p style="margin-top:2pt; color:#555;">${escapeHtml(l)}</p>`).join(''),
    `<h3 style="${sectionHeadingStyle}">Executive Summary</h3><p style="${bodyParaStyle}">${escapeHtml(content.executiveSummary || '')}</p>`,
    content.keyFindings && content.keyFindings.length > 0
      ? `<h3 style="${sectionHeadingStyle}">${escapeHtml(labels.keyFindings)}</h3>${content.keyFindings
          .map((f) => `<p style="font-weight:bold; margin:0 0 3pt;">${escapeHtml(f.heading)}</p><p style="${bodyParaStyle}">${escapeHtml(f.body)}</p>`)
          .join('')}`
      : '',
    content.recommendations && content.recommendations.length > 0
      ? `<h3 style="${sectionHeadingStyle}">${escapeHtml(labels.recommendations)}</h3><ol>${content.recommendations.map((r) => `<li style="margin-bottom:4pt;">${escapeHtml(r.text)}</li>`).join('')}</ol>`
      : '',
    '</td></tr></table>',
  ].join('');
  return { plainText, html };
}

// `opts`: { fetchUrl, generateUrl, saveUrl, title, subtitleLines,
// labels: {keyFindings, recommendations} }. Renders Generate/Save/Copy
// buttons, an Executive Summary textarea, add/remove/revert rows for the
// two list sections, and a Removed section (Restore + "Copy Removed"),
// into `containerEl`.
async function renderNarrativeEditor(containerEl, opts) {
  containerEl.innerHTML = `
    <div class="date-form">
      <button type="button" class="button-link button-link--small refresh-button--emphasis vcr-nar-generate">Generate Client Report</button>
      <button type="button" class="button-link button-link--small vcr-nar-save">Save</button>
      <button type="button" class="button-link button-link--small vcr-nar-copy">Copy</button>
    </div>
    <p class="status vcr-nar-status"></p>
    <div class="vcr-nar-editor purview-audit-report-editor"></div>
  `;
  const statusEl = containerEl.querySelector('.vcr-nar-status');
  const editorEl = containerEl.querySelector('.vcr-nar-editor');

  let content = { executiveSummary: '', keyFindings: [], recommendations: [] };

  function prepareContent(rawDraft) {
    const sameLength = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length;
    content.removedKeyFindings = content.removedKeyFindings || [];
    content.keyFindings = content.keyFindings || [];
    const kfOk = rawDraft && sameLength(rawDraft.keyFindings, content.keyFindings);
    content.keyFindings.forEach((f, i) => narrativeStampOriginal(f, ['heading', 'body'], kfOk ? rawDraft.keyFindings[i] : null));
    const toRecItem = (item) => (typeof item === 'string' ? { text: item } : item);
    content.recommendations = (content.recommendations || []).map(toRecItem);
    content.removedRecommendations = (content.removedRecommendations || []).map(toRecItem);
    const recOk = rawDraft && sameLength(rawDraft.recommendations, content.recommendations);
    content.recommendations.forEach((r, i) => {
      const raw = recOk ? rawDraft.recommendations[i] : null;
      narrativeStampOriginal(r, ['text'], raw != null ? { text: typeof raw === 'string' ? raw : raw.text } : null);
    });
    if (content._originalExecutiveSummary === undefined) {
      content._originalExecutiveSummary = rawDraft && rawDraft.executiveSummary != null ? rawDraft.executiveSummary : content.executiveSummary || '';
    }
  }
  prepareContent();

  statusEl.textContent = 'Loading...';
  try {
    const res = await fetch(opts.fetchUrl);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    if (data.narrative && (data.narrative.edited || data.narrative.draft)) {
      content = data.narrative.edited || data.narrative.draft;
      prepareContent(data.narrative.draft);
      statusEl.textContent = data.narrative.lastEditedAt
        ? `Last edited ${formatDateTime(data.narrative.lastEditedAt)} by ${data.narrative.lastEditedByName || 'someone'}.`
        : `Generated ${formatDateTime(data.narrative.generatedAt)} -- not yet saved.`;
    } else {
      statusEl.textContent = 'Not generated yet -- click Generate Client Report.';
    }
  } catch (err) {
    statusEl.className = 'status error';
    statusEl.textContent = `Could not load: ${err.message}`;
  }

  function origAttr(row, field) {
    const key = 'orig' + field.charAt(0).toUpperCase() + field.slice(1);
    return row.dataset[key];
  }
  function origDataAttr(field, value) {
    return value !== undefined ? ` data-orig-${field.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}="${escapeHtml(value)}"` : '';
  }

  function readFromDom() {
    content.executiveSummary = editorEl.querySelector('.vcr-nar-exec-summary')?.value || '';
    content.keyFindings = [...editorEl.querySelectorAll('[data-kf-row]')].map((row) => {
      const item = { heading: row.querySelector('[data-field="heading"]').value, body: row.querySelector('[data-field="body"]').value };
      if (origAttr(row, 'heading') !== undefined) item._originalHeading = origAttr(row, 'heading');
      if (origAttr(row, 'body') !== undefined) item._originalBody = origAttr(row, 'body');
      return item;
    });
    content.recommendations = [...editorEl.querySelectorAll('[data-rec-row]')].map((row) => {
      const item = { text: row.querySelector('input').value };
      if (origAttr(row, 'text') !== undefined) item._originalText = origAttr(row, 'text');
      return item;
    });
  }

  // Removed rows are a "simulated delete" (same call as purview-audit) --
  // they move into a parallel removed* array rather than being spliced
  // away for good, so a technician can still grab the text for a ticket,
  // or restore one removed by mistake.
  function renderRemovedSection() {
    const groups = [
      { items: content.removedKeyFindings, kind: 'kf', render: (f) => `<strong>${escapeHtml(f.heading)}:</strong> ${escapeHtml(f.body)}` },
      { items: content.removedRecommendations, kind: 'rec', render: (r) => escapeHtml(r.text) },
    ];
    const total = groups.reduce((sum, g) => sum + g.items.length, 0);
    if (total === 0) return '';
    return `
      <div class="purview-audit-removed-section">
        <h3>Removed <button type="button" class="button-link button-link--small vcr-nar-copy-removed">Copy Removed</button></h3>
        <p class="status">Not deleted -- kept here so you can still grab it, or restore it.</p>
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

  function removedPlainText() {
    const lines = [];
    for (const f of content.removedKeyFindings) lines.push(`${f.heading}: ${f.body}`);
    for (const r of content.removedRecommendations) lines.push(r.text);
    return lines.join('\n');
  }

  function wireRemovedSection() {
    const copyBtn = editorEl.querySelector('.vcr-nar-copy-removed');
    if (!copyBtn) return;
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(removedPlainText());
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
        const restoreMap = { kf: ['removedKeyFindings', 'keyFindings'], rec: ['removedRecommendations', 'recommendations'] };
        const [fromKey, toKey] = restoreMap[btn.dataset.restore];
        const [item] = content[fromKey].splice(index, 1);
        content[toKey].push(item);
        renderEditor();
      })
    );
  }

  function renderEditor() {
    const execChanged = content._originalExecutiveSummary !== undefined && content._originalExecutiveSummary !== (content.executiveSummary || '');
    editorEl.innerHTML = `
      <h3>Executive Summary</h3>
      <textarea class="vcr-nar-exec-summary purview-audit-exec-summary" rows="8">${escapeHtml(content.executiveSummary || '')}</textarea>
      ${execChanged ? `<div class="purview-audit-original-hint">Originally: ${escapeHtml(content._originalExecutiveSummary)} <button type="button" class="button-link button-link--small vcr-nar-revert-exec">Revert</button></div>` : ''}
      <h3>${escapeHtml(opts.labels.keyFindings)}</h3>
      ${(content.keyFindings || [])
        .map((f, i) => {
          const changed = f._originalHeading !== undefined && (f._originalHeading !== f.heading || (f._originalBody || '') !== (f.body || ''));
          const hint = changed
            ? `<div class="purview-audit-original-hint">Originally: <strong>${escapeHtml(f._originalHeading)}:</strong> ${escapeHtml(f._originalBody)} <button type="button" class="button-link button-link--small" data-revert-kf="${i}">Revert</button></div>`
            : '';
          return `
        <div data-kf-row data-index="${i}"${origDataAttr('heading', f._originalHeading)}${origDataAttr('body', f._originalBody)} class="purview-audit-row-editor">
          <button type="button" class="purview-audit-row-remove" data-remove-kf="${i}" title="Remove this finding" aria-label="Remove this finding">&times;</button>
          <div class="purview-audit-row-fields">
            <input type="text" data-field="heading" value="${escapeHtml(f.heading)}" placeholder="Heading" />
            <textarea data-field="body" rows="2">${escapeHtml(f.body || '')}</textarea>
            ${hint}
          </div>
        </div>`;
        })
        .join('')}
      <button type="button" class="button-link button-link--small vcr-nar-add-kf">Add Finding</button>
      <h3>${escapeHtml(opts.labels.recommendations)}</h3>
      ${(content.recommendations || [])
        .map((r, i) => {
          const changed = r._originalText !== undefined && r._originalText !== r.text;
          const hint = changed
            ? `<div class="purview-audit-original-hint">Originally: ${escapeHtml(r._originalText)} <button type="button" class="button-link button-link--small" data-revert-rec="${i}">Revert</button></div>`
            : '';
          return `
        <div data-rec-row data-index="${i}"${origDataAttr('text', r._originalText)} class="purview-audit-row-editor">
          <button type="button" class="purview-audit-row-remove" data-remove-rec="${i}" title="Remove this item" aria-label="Remove this item">&times;</button>
          <div class="purview-audit-row-fields">
            <input type="text" value="${escapeHtml(r.text)}" />
            ${hint}
          </div>
        </div>`;
        })
        .join('')}
      <button type="button" class="button-link button-link--small vcr-nar-add-rec">Add ${escapeHtml(opts.labels.recommendations)}</button>
      ${renderRemovedSection()}
    `;
    const revertExecBtn = editorEl.querySelector('.vcr-nar-revert-exec');
    if (revertExecBtn) {
      revertExecBtn.addEventListener('click', () => {
        readFromDom();
        content.executiveSummary = content._originalExecutiveSummary;
        renderEditor();
      });
    }
    editorEl.querySelector('.vcr-nar-add-kf').addEventListener('click', () => {
      readFromDom();
      content.keyFindings.push({ heading: '', body: '', _originalHeading: '', _originalBody: '' });
      renderEditor();
    });
    editorEl.querySelectorAll('[data-remove-kf]').forEach((btn) =>
      btn.addEventListener('click', () => {
        readFromDom();
        const [removed] = content.keyFindings.splice(Number(btn.dataset.removeKf), 1);
        content.removedKeyFindings.push(removed);
        renderEditor();
      })
    );
    editorEl.querySelectorAll('[data-revert-kf]').forEach((btn) =>
      btn.addEventListener('click', () => {
        readFromDom();
        const f = content.keyFindings[Number(btn.dataset.revertKf)];
        if (f._originalHeading !== undefined) {
          f.heading = f._originalHeading;
          f.body = f._originalBody;
        }
        renderEditor();
      })
    );
    editorEl.querySelector('.vcr-nar-add-rec').addEventListener('click', () => {
      readFromDom();
      content.recommendations.push({ text: '', _originalText: '' });
      renderEditor();
    });
    editorEl.querySelectorAll('[data-remove-rec]').forEach((btn) =>
      btn.addEventListener('click', () => {
        readFromDom();
        const [removed] = content.recommendations.splice(Number(btn.dataset.removeRec), 1);
        content.removedRecommendations.push(removed);
        renderEditor();
      })
    );
    editorEl.querySelectorAll('[data-revert-rec]').forEach((btn) =>
      btn.addEventListener('click', () => {
        readFromDom();
        const r = content.recommendations[Number(btn.dataset.revertRec)];
        if (r._originalText !== undefined) r.text = r._originalText;
        renderEditor();
      })
    );
    wireRemovedSection();
  }
  renderEditor();

  containerEl.querySelector('.vcr-nar-generate').addEventListener('click', async () => {
    statusEl.className = 'status';
    statusEl.textContent = 'Generating...';
    try {
      const res = await fetch(opts.generateUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.generateBody || {}) });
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

  containerEl.querySelector('.vcr-nar-save').addEventListener('click', async () => {
    readFromDom();
    statusEl.className = 'status';
    statusEl.textContent = 'Saving...';
    try {
      const res = await fetch(opts.saveUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(opts.generateBody || {}), content }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      statusEl.textContent = 'Saved.';
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Save failed: ${err.message}`;
    }
  });

  containerEl.querySelector('.vcr-nar-copy').addEventListener('click', async () => {
    readFromDom();
    const { plainText, html } = buildNarrativeCopy(opts.title, opts.subtitleLines, content, opts.labels);
    try {
      await copyRichText(plainText, html);
      const btn = containerEl.querySelector('.vcr-nar-copy');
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

export function mount(container) {
  container.classList.add('vicyber-reports-page');
  container.innerHTML = `
    <header class="page-header">
      <h1>ViCyber Reports</h1>
    </header>
    <div class="resource-group">
      <div class="resource-group-header"><span>Add Customer &amp; ViCyber API Key</span></div>
      <div class="vcr-add-key-body">
        <div class="vcr-form-row">
          <label for="new-key-client-input">Autotask Client</label>
          <input type="text" id="new-key-client-input" placeholder="e.g. Acme* (wildcards with *)" />
          <button type="button" id="new-key-client-search-button" class="button-link button-link--small">Search</button>
        </div>
        <div id="new-key-client-picker"></div>
        <p id="new-key-resolved-client" class="inline-subtext" hidden></p>
        <div class="vcr-form-row" id="new-key-form" hidden>
          <label for="new-key-input">API Key</label>
          <input type="text" id="new-key-input" placeholder="ViCyber API Key" />
          <button type="button" id="new-key-save-button" class="button-link button-link--small">Add</button>
        </div>
      </div>
      <p id="new-key-status" class="status" hidden></p>
    </div>
    <div class="vcr-form-row">
      <label for="client-select">Client</label>
      <select id="client-select">
        <option value="">Pick a client&hellip;</option>
      </select>
    </div>
    <p id="client-status" class="status" hidden></p>
    <p id="client-key-display" class="inline-subtext" hidden></p>
    <div id="client-area" hidden></div>
  `;

  const newKeyClientInput = container.querySelector('#new-key-client-input');
  const newKeyClientSearchButton = container.querySelector('#new-key-client-search-button');
  const newKeyClientPickerEl = container.querySelector('#new-key-client-picker');
  const newKeyFormEl = container.querySelector('#new-key-form');
  const newKeyResolvedClientEl = container.querySelector('#new-key-resolved-client');
  const newKeyInput = container.querySelector('#new-key-input');
  const newKeySaveButton = container.querySelector('#new-key-save-button');
  const newKeyStatusEl = container.querySelector('#new-key-status');

  const clientSelect = container.querySelector('#client-select');
  const clientStatusEl = container.querySelector('#client-status');
  const clientKeyDisplayEl = container.querySelector('#client-key-display');
  const clientAreaEl = container.querySelector('#client-area');

  let newKeyResolvedClient = null;
  let customerKeyChoices = [];

  newKeyClientSearchButton.addEventListener('click', () => searchNewKeyClient());
  newKeyClientInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchNewKeyClient();
  });

  // Still a live Autotask lookup (unlike the Client Choice select below) --
  // this is the one place a brand-new customer needs resolving for the
  // first time, before a key can be recorded for them. No Exact Match
  // toggle, by request -- picking from the multi-match list below already
  // disambiguates without it.
  async function searchNewKeyClient() {
    const term = newKeyClientInput.value.trim();
    if (!term) return;
    newKeyClientSearchButton.disabled = true;
    newKeyFormEl.hidden = true;
    newKeyResolvedClientEl.hidden = true;
    newKeyResolvedClient = null;
    newKeyStatusEl.hidden = false;
    newKeyStatusEl.className = 'status';
    newKeyStatusEl.textContent = 'Searching...';
    newKeyClientPickerEl.innerHTML = '';
    try {
      const params = new URLSearchParams({ client: term });
      const res = await fetch(`/api/vicyber-reports/resolve-client?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      const matches = data.matches || [];
      if (matches.length === 0) {
        newKeyStatusEl.className = 'status error';
        newKeyStatusEl.textContent = `No Autotask company matched "${term}".`;
        return;
      }
      newKeyStatusEl.hidden = true;
      if (matches.length === 1) {
        selectNewKeyClient(matches[0]);
        return;
      }
      newKeyClientPickerEl.innerHTML = `
        <span class="inline-subtext">${matches.length} companies matched -- choose one:</span>
        <select id="new-key-client-picker-select">
          <option value="">Pick a client&hellip;</option>
          ${matches.map((m, i) => `<option value="${i}">${escapeHtml(m.companyName)}</option>`).join('')}
        </select>
      `;
      newKeyClientPickerEl.querySelector('#new-key-client-picker-select').addEventListener('change', (e) => {
        if (e.target.value === '') return;
        selectNewKeyClient(matches[Number(e.target.value)]);
      });
    } catch (err) {
      newKeyStatusEl.className = 'status error';
      newKeyStatusEl.textContent = `Error: ${err.message}`;
    } finally {
      newKeyClientSearchButton.disabled = false;
    }
  }

  function selectNewKeyClient(company) {
    newKeyResolvedClient = company;
    newKeyClientPickerEl.innerHTML = '';
    newKeyClientInput.value = company.companyName;
    newKeyResolvedClientEl.textContent = `Adding a key for: ${company.companyName}`;
    newKeyResolvedClientEl.hidden = false;
    newKeyFormEl.hidden = false;
    newKeyInput.value = '';
    newKeyInput.focus();
  }

  newKeySaveButton.addEventListener('click', async () => {
    if (!newKeyResolvedClient) return;
    const apiKey = newKeyInput.value.trim();
    if (!apiKey) return;
    newKeySaveButton.disabled = true;
    newKeyStatusEl.hidden = false;
    newKeyStatusEl.className = 'status';
    newKeyStatusEl.textContent = 'Saving...';
    try {
      const res = await fetch('/api/vicyber-reports/customer-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: newKeyResolvedClient.id, clientName: newKeyResolvedClient.companyName, apiKey }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      newKeyStatusEl.className = 'status success';
      newKeyStatusEl.textContent = `API Key recorded for ${newKeyResolvedClient.companyName}.`;
      newKeyFormEl.hidden = true;
      newKeyResolvedClientEl.hidden = true;
      newKeyClientInput.value = '';
      newKeyResolvedClient = null;
      await loadClientChoices();
    } catch (err) {
      newKeyStatusEl.className = 'status error';
      newKeyStatusEl.textContent = `Error: ${err.message}`;
    } finally {
      newKeySaveButton.disabled = false;
    }
  });

  // Client Choice is sourced from the server's own union of "has a key" and
  // "has uploaded reports" (by request, Dec 2026) -- no live Autotask lookup
  // at this stage, and so no Exact Match toggle either (there's nothing to
  // disambiguate -- it's a closed list). The "has uploaded reports" half
  // matters on its own: without it, a client with existing report history
  // but no key yet entered would disappear from Client Choice entirely.
  async function loadClientChoices() {
    try {
      const res = await fetch('/api/vicyber-reports/selectable-clients');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      customerKeyChoices = data.clients || [];
      const previousValue = clientSelect.value;
      clientSelect.innerHTML = `
        <option value="">Pick a client&hellip;</option>
        ${customerKeyChoices.map((c) => `<option value="${c.clientId}">${escapeHtml(c.clientName)}${c.hasApiKey ? '' : ' (no API Key)'}</option>`).join('')}
      `;
      if (previousValue && customerKeyChoices.some((c) => String(c.clientId) === previousValue)) clientSelect.value = previousValue;
      clientStatusEl.hidden = true;
    } catch (err) {
      clientStatusEl.hidden = false;
      clientStatusEl.className = 'status error';
      clientStatusEl.textContent = `Could not load clients: ${err.message}`;
    }
  }

  clientSelect.addEventListener('change', () => {
    const clientId = Number(clientSelect.value);
    if (!clientId) {
      clientAreaEl.hidden = true;
      clientKeyDisplayEl.hidden = true;
      return;
    }
    const choice = customerKeyChoices.find((c) => c.clientId === clientId);
    if (!choice) return;
    selectClient({ id: choice.clientId, companyName: choice.clientName });
  });

  loadClientChoices();

  async function showClientApiKey(clientId) {
    clientKeyDisplayEl.hidden = false;
    clientKeyDisplayEl.textContent = 'Loading API Key...';
    try {
      const res = await fetch(`/api/vicyber-reports/customer-keys/${clientId}`);
      if (res.status === 404) {
        clientKeyDisplayEl.textContent = 'No ViCyber API Key recorded for this client yet.';
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      clientKeyDisplayEl.textContent = `ViCyber API Key: ${data.customerKey.apiKey}`;
    } catch (err) {
      clientKeyDisplayEl.textContent = `Could not load API Key: ${err.message}`;
    }
  }

  function selectClient(company) {
    resolvedClient = company;
    clientAreaEl.hidden = false;
    selectedForCompare.clear();
    viewMode = 'report';
    lastReportData = null;
    lastCompareData = null;
    renderClientArea();
    loadReportsList();
    showClientApiKey(company.id);
  }

  function renderClientArea() {
    clientAreaEl.innerHTML = `
      <div class="resource-group">
        <div class="resource-group-header"><span>Upload New Scan -- ${escapeHtml(resolvedClient.companyName)}</span></div>
        <div class="vcr-add-key-body">
          <div class="vcr-form-row">
            <input type="file" id="file-input" accept=".xlsx" />
            <button type="button" id="upload-button" class="button-link button-link--small" disabled>Upload</button>
          </div>
        </div>
        <p id="upload-status" class="status" hidden></p>
      </div>
      <div class="resource-group">
        <div class="resource-group-header"><span>Past Reports</span><span class="count" id="reports-count"></span></div>
        <div id="reports-list"></div>
        <button type="button" id="selection-action-button" class="button-link button-link--small" hidden></button>
      </div>
      <div id="vcr-main-tabs" class="rmmf-tabs" hidden></div>
      <div id="vcr-tab-findings"></div>
      <div id="vcr-tab-technical" hidden></div>
      <div id="vcr-tab-client" hidden></div>
    `;

    const fileInput = clientAreaEl.querySelector('#file-input');
    const uploadButton = clientAreaEl.querySelector('#upload-button');
    const uploadStatusEl = clientAreaEl.querySelector('#upload-status');

    fileInput.addEventListener('change', () => {
      uploadButton.disabled = !fileInput.files.length;
    });

    uploadButton.addEventListener('click', async () => {
      if (!fileInput.files.length) return;
      uploadButton.disabled = true;
      uploadStatusEl.hidden = false;
      uploadStatusEl.className = 'status loading';
      uploadStatusEl.textContent = 'Uploading and parsing...';
      try {
        const formData = new FormData();
        formData.append('file', fileInput.files[0]);
        formData.append('clientId', resolvedClient.id);
        formData.append('clientName', resolvedClient.companyName);
        const res = await fetch('/api/vicyber-reports/upload', { method: 'POST', body: formData });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        uploadStatusEl.hidden = true;
        fileInput.value = '';
        uploadButton.disabled = true;
        await loadReportsList();
        await loadReport(data.reportId);
      } catch (err) {
        uploadStatusEl.className = 'status error';
        uploadStatusEl.textContent = `Error: ${err.message}`;
      } finally {
        uploadButton.disabled = !fileInput.files.length;
      }
    });

    // One button, by request -- "View Selected" with exactly one report
    // ticked, "Compare Selected" with exactly two, hidden otherwise (see
    // updateSelectionActionButton() below). Ticking is what drives both
    // actions now; the per-row "View" button is gone.
    clientAreaEl.querySelector('#selection-action-button').addEventListener('click', () => {
      const ids = [...selectedForCompare];
      if (ids.length === 1) loadReport(ids[0]);
      else if (ids.length === 2) loadCompare(ids[0], ids[1]);
    });
  }

  function updateSelectionActionButton() {
    const button = clientAreaEl.querySelector('#selection-action-button');
    const count = selectedForCompare.size;
    if (count === 1) {
      button.hidden = false;
      button.textContent = 'View Selected';
    } else if (count === 2) {
      button.hidden = false;
      button.textContent = 'Compare Selected';
    } else {
      button.hidden = true;
    }
  }

  async function loadReportsList() {
    const reportsListEl = clientAreaEl.querySelector('#reports-list');
    const reportsCountEl = clientAreaEl.querySelector('#reports-count');
    reportsListEl.innerHTML = '<p class="status">Loading...</p>';
    try {
      const params = new URLSearchParams({ clientId: resolvedClient.id });
      const res = await fetch(`/api/vicyber-reports/reports?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastReportsForClient = data.reports;
      reportsCountEl.textContent = data.reports.length;
      renderReportsList();
    } catch (err) {
      reportsListEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function renderReportsList() {
    const reportsListEl = clientAreaEl.querySelector('#reports-list');
    if (lastReportsForClient.length === 0) {
      reportsListEl.innerHTML = '<p class="status">No reports uploaded yet for this Client.</p>';
      updateSelectionActionButton();
      return;
    }
    reportsListEl.innerHTML = `
      <table>
        <thead><tr><th></th><th>Filename</th><th>Uploaded</th><th>Endpoint</th><th>Web App</th><th>Network</th><th>Dark Web</th><th></th></tr></thead>
        <tbody>
          ${lastReportsForClient
            .map(
              (r) => `
            <tr data-report-id="${r.id}">
              <td><input type="checkbox" class="vcr-compare-check" data-report-id="${r.id}" ${selectedForCompare.has(r.id) ? 'checked' : ''} /></td>
              <td>${escapeHtml(r.filename)}</td>
              <td>${escapeHtml(formatDateTime(r.uploadedAt))}${r.uploadedByName ? ` <span class="inline-subtext">by ${escapeHtml(r.uploadedByName)}</span>` : ''}</td>
              <td>${r.counts.endpoint}</td>
              <td>${r.counts.webapp}</td>
              <td>${r.counts.network}</td>
              <td>${r.counts.darkweb}</td>
              <td><button type="button" class="link-button cell-flag-red vcr-delete-report-btn" data-report-id="${r.id}">Delete</button></td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    reportsListEl.querySelectorAll('.vcr-delete-report-btn').forEach((btn) => {
      btn.addEventListener('click', () => deleteReportRow(Number(btn.dataset.reportId)));
    });
    // Capped at 2, by request-adjacent convenience -- a 3rd tick silently
    // replaces the OLDEST of the two already ticked, rather than being
    // refused outright or letting the selection grow past what "Compare"
    // can use.
    reportsListEl.querySelectorAll('.vcr-compare-check').forEach((input) => {
      input.addEventListener('change', () => {
        const reportId = Number(input.dataset.reportId);
        if (input.checked) {
          if (selectedForCompare.size >= 2) {
            const oldest = [...selectedForCompare][0];
            selectedForCompare.delete(oldest);
          }
          selectedForCompare.add(reportId);
        } else {
          selectedForCompare.delete(reportId);
        }
        renderReportsList();
      });
    });
    updateSelectionActionButton();
  }

  // Permanent, by request -- no undo, hence the confirm() first, same
  // convention this dashboard already uses dashboard-wide for a real
  // DELETE (see e.g. @dashboard/announcements/client.js's own delete
  // button). Clears this report out of the compare selection and, if it
  // was the one currently on screen (either the single-report view, or
  // either side of a compare), clears the viewer too -- showing a now-
  // deleted report's data would be stale, not just unhelpful.
  async function deleteReportRow(reportId) {
    const report = lastReportsForClient.find((r) => r.id === reportId);
    if (!report) return;
    if (!confirm(`Permanently delete "${report.filename}"? This deletes all of its findings and can't be undone.`)) return;
    try {
      const res = await fetch(`/api/vicyber-reports/reports/${reportId}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      selectedForCompare.delete(reportId);
      const viewerEl = clientAreaEl.querySelector('#vcr-tab-findings');
      if (viewMode === 'report' && lastReportData?.report.id === reportId) {
        lastReportData = null;
        viewerEl.innerHTML = '';
        clearMainTabPanels();
      } else if (viewMode === 'compare' && (lastCompareData?.earlierReport.id === reportId || lastCompareData?.laterReport.id === reportId)) {
        lastCompareData = null;
        viewerEl.innerHTML = '';
        clearMainTabPanels();
      }
      await loadReportsList();
    } catch (err) {
      alert(`Error deleting report: ${err.message}`);
    }
  }

  async function loadReport(reportId) {
    const viewerEl = clientAreaEl.querySelector('#vcr-tab-findings');
    viewerEl.innerHTML = '<p class="status">Loading report...</p>';
    try {
      const res = await fetch(`/api/vicyber-reports/reports/${reportId}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      viewMode = 'report';
      lastReportData = data;
      resetMainTabsForNewData();
    } catch (err) {
      viewerEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  async function loadCompare(fromId, toId) {
    const viewerEl = clientAreaEl.querySelector('#vcr-tab-findings');
    viewerEl.innerHTML = '<p class="status">Comparing...</p>';
    try {
      const params = new URLSearchParams({ from: fromId, to: toId });
      const res = await fetch(`/api/vicyber-reports/compare?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      viewMode = 'compare';
      lastCompareData = data;
      resetMainTabsForNewData();
    } catch (err) {
      viewerEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  function renderViewer() {
    if (viewMode === 'compare') renderCompareViewer();
    else renderReportViewer();
  }

  // Top-level tabs -- Findings (the raw grouped tables, unchanged), a
  // Technical Report (the detailed, device/CVE-level AI draft -- the
  // original "Client Report" work, relabeled and moved into its own tab
  // rather than a collapsible section below the findings), and a separate,
  // simplified Client Report (brief, non-technical, reasons/pros-cons
  // framing, cross-referenced against live Datto RMM status -- see
  // datto-match.js). By request, Dec 2026.
  const MAIN_TABS = [
    { key: 'findings', label: 'Findings' },
    { key: 'technical', label: 'Technical Report' },
    { key: 'client', label: 'Client Report' },
  ];

  // Called once per NEW report/compare load (loadReport()/loadCompare()) --
  // resets to the Findings tab and clears the other two panels' lazy-built
  // state, so switching to a different past report never shows a stale
  // Technical/Client Report left over from whatever was loaded before it.
  function resetMainTabsForNewData() {
    activeMainTab = 'findings';
    clearMainTabPanels();
    renderMainTabs();
    showActiveMainTabPanel();
  }

  function clearMainTabPanels() {
    for (const key of ['technical', 'client']) {
      const panel = clientAreaEl.querySelector(`#vcr-tab-${key}`);
      panel.innerHTML = '';
      delete panel.dataset.rendered;
    }
  }

  function renderMainTabs() {
    const tabsEl = clientAreaEl.querySelector('#vcr-main-tabs');
    const hasData = (viewMode === 'report' && lastReportData) || (viewMode === 'compare' && lastCompareData);
    tabsEl.hidden = !hasData;
    if (!hasData) return;
    tabsEl.innerHTML = MAIN_TABS.map((t) => `<button type="button" class="rmmf-tab${t.key === activeMainTab ? ' rmmf-tab--active' : ''}" data-main-tab="${t.key}">${t.label}</button>`).join('');
    tabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeMainTab = btn.dataset.mainTab;
        renderMainTabs();
        showActiveMainTabPanel();
      });
    });
  }

  function showActiveMainTabPanel() {
    clientAreaEl.querySelector('#vcr-tab-findings').hidden = activeMainTab !== 'findings';
    clientAreaEl.querySelector('#vcr-tab-technical').hidden = activeMainTab !== 'technical';
    clientAreaEl.querySelector('#vcr-tab-client').hidden = activeMainTab !== 'client';
    if (activeMainTab === 'findings') renderViewer();
    else if (activeMainTab === 'technical') ensureTechnicalReportPanel();
    else if (activeMainTab === 'client') ensureClientReportPanel();
  }

  // Both panels below build ONCE per report/compare load (tracked via
  // panel.dataset.rendered, cleared by clearMainTabPanels() above) -- never
  // rebuilt on every tab switch, since renderNarrativeEditor() keeps its own
  // in-progress-edit state in the DOM it was given; rebuilding it on a
  // tab-away-and-back would silently discard an unsaved edit.
  function ensureTechnicalReportPanel() {
    const panel = clientAreaEl.querySelector('#vcr-tab-technical');
    if (panel.dataset.rendered) return;
    panel.dataset.rendered = 'true';
    let narrativeOpts = null;
    if (viewMode === 'report' && lastReportData) {
      const report = lastReportData.report;
      narrativeOpts = {
        fetchUrl: `/api/vicyber-reports/reports/${report.id}/narrative`,
        generateUrl: `/api/vicyber-reports/reports/${report.id}/narrative/generate`,
        saveUrl: `/api/vicyber-reports/reports/${report.id}/narrative`,
        title: 'Vulnerability Scan Report',
        subtitleLines: [`Client: ${resolvedClient.companyName}`, `Scan: ${report.filename} (${formatDateTime(report.uploadedAt)})`],
        labels: { keyFindings: 'Key Findings', recommendations: 'Recommendations' },
      };
    } else if (viewMode === 'compare' && lastCompareData) {
      const { earlierReport, laterReport } = lastCompareData;
      narrativeOpts = {
        fetchUrl: `/api/vicyber-reports/compare/narrative?from=${earlierReport.id}&to=${laterReport.id}`,
        generateUrl: '/api/vicyber-reports/compare/narrative/generate',
        saveUrl: '/api/vicyber-reports/compare/narrative',
        generateBody: { from: earlierReport.id, to: laterReport.id },
        title: 'Vulnerability Scan Progress Report',
        subtitleLines: [`Client: ${resolvedClient.companyName}`, `Comparing ${earlierReport.filename} (${formatDateTime(earlierReport.uploadedAt)}) → ${laterReport.filename} (${formatDateTime(laterReport.uploadedAt)})`],
        labels: { keyFindings: 'Progress & Findings', recommendations: 'Remaining Risks / Next Steps' },
      };
    }
    if (narrativeOpts) renderNarrativeEditor(panel, narrativeOpts);
  }

  // Simplified Client Report -- own routes/own draft+edit cycle entirely
  // separate from the Technical Report above (see server.js's
  // /client-summary routes and narrative/prompts.js's
  // buildClientSummaryPrompt -- brief, non-technical, reasons/pros-cons,
  // Datto RMM-aware). Same shared renderNarrativeEditor(), just pointed at
  // different URLs/labels -- the editor mechanics are identical either way.
  function ensureClientReportPanel() {
    const panel = clientAreaEl.querySelector('#vcr-tab-client');
    if (panel.dataset.rendered) return;
    panel.dataset.rendered = 'true';
    let narrativeOpts = null;
    const labels = { keyFindings: "What We're Addressing", recommendations: 'Next Steps' };
    if (viewMode === 'report' && lastReportData) {
      const report = lastReportData.report;
      narrativeOpts = {
        fetchUrl: `/api/vicyber-reports/reports/${report.id}/client-summary`,
        generateUrl: `/api/vicyber-reports/reports/${report.id}/client-summary/generate`,
        saveUrl: `/api/vicyber-reports/reports/${report.id}/client-summary`,
        title: 'ViCyber Scan -- Client Report',
        subtitleLines: [`Client: ${resolvedClient.companyName}`, `Scan: ${report.filename} (${formatDateTime(report.uploadedAt)})`],
        labels,
      };
    } else if (viewMode === 'compare' && lastCompareData) {
      const { earlierReport, laterReport } = lastCompareData;
      narrativeOpts = {
        fetchUrl: `/api/vicyber-reports/compare/client-summary?from=${earlierReport.id}&to=${laterReport.id}`,
        generateUrl: '/api/vicyber-reports/compare/client-summary/generate',
        saveUrl: '/api/vicyber-reports/compare/client-summary',
        generateBody: { from: earlierReport.id, to: laterReport.id },
        title: 'ViCyber Scan -- Client Report',
        subtitleLines: [`Client: ${resolvedClient.companyName}`, `Comparing ${earlierReport.filename} (${formatDateTime(earlierReport.uploadedAt)}) → ${laterReport.filename} (${formatDateTime(laterReport.uploadedAt)})`],
        labels,
      };
    }
    if (narrativeOpts) renderNarrativeEditor(panel, narrativeOpts);
  }

  // ---- Single-report view -- tabs per non-empty category, then a Device/
  // Finding Type grouping toggle within whichever category is active. ----
  function renderReportViewer() {
    const viewerEl = clientAreaEl.querySelector('#vcr-tab-findings');
    const data = lastReportData;
    const available = CATEGORIES.filter((c) => (data.categories[c.key] || []).length > 0);
    if (!available.some((c) => c.key === activeCategory)) activeCategory = available[0]?.key || 'endpoint';

    viewerEl.innerHTML = `
      <p class="inline-subtext"><strong>${escapeHtml(data.report.filename)}</strong> -- uploaded ${escapeHtml(formatDateTime(data.report.uploadedAt))}${data.report.uploadedByName ? ` by ${escapeHtml(data.report.uploadedByName)}` : ''}</p>
      ${available.length === 0 ? '<p class="status">No findings in this report.</p>' : ''}
      <div id="vcr-category-tabs" class="rmmf-tabs rmmf-tabs--primary"></div>
      <div id="vcr-groupby-tabs" class="rmmf-tabs rmmf-subtabs"></div>
      <div id="vcr-results" class="results"></div>
    `;
    if (available.length === 0) return;

    const categoryTabsEl = viewerEl.querySelector('#vcr-category-tabs');
    categoryTabsEl.innerHTML = available
      .map((c) => `<button type="button" class="rmmf-tab${c.key === activeCategory ? ' rmmf-tab--active' : ''}" data-category="${c.key}">${escapeHtml(c.label)} (${data.categories[c.key].length})</button>`)
      .join('');
    categoryTabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCategory = btn.dataset.category;
        renderReportViewer();
      });
    });

    const groupByTabsEl = viewerEl.querySelector('#vcr-groupby-tabs');
    groupByTabsEl.innerHTML = `
      <button type="button" class="rmmf-tab${activeGroupBy === 'device' ? ' rmmf-tab--active' : ''}" data-groupby="device">By Device</button>
      <button type="button" class="rmmf-tab${activeGroupBy === 'title' ? ' rmmf-tab--active' : ''}" data-groupby="title">By Finding Type</button>
    `;
    groupByTabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeGroupBy = btn.dataset.groupby;
        renderReportViewer();
      });
    });

    const resultsEl = viewerEl.querySelector('#vcr-results');
    const items = data.categories[activeCategory] || [];
    const groups = groupFindings(items, activeGroupBy);
    resultsEl.innerHTML = '';
    for (const g of groups) resultsEl.appendChild(groupEl(g));
  }

  function groupFindings(items, dimension) {
    const map = new Map();
    for (const f of items) {
      const key = dimension === 'device' ? f.device : f.title;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(f);
    }
    return [...map.entries()]
      .map(([key, findings]) => ({ key, findings }))
      .sort((a, b) => b.findings.length - a.findings.length || a.key.localeCompare(b.key));
  }

  // Collapsed by default, same real .resource-group-header--toggle/
  // .toggle-arrow convention Check Client/Classification Summary already
  // use, reused rather than invented fresh.
  function groupEl(group) {
    const wrap = document.createElement('div');
    wrap.className = 'resource-group';
    const worst = highestSeverity(group.findings.map((f) => f.severity));
    const header = document.createElement('div');
    header.className = 'resource-group-header resource-group-header--toggle';
    header.innerHTML = `<span><span class="toggle-arrow">&#9656;</span>${escapeHtml(group.key)}</span><span class="count">${group.findings.length}${worst ? ` &ndash; ${severityHtml(worst)}` : ''}</span>`;
    wrap.appendChild(header);

    const body = document.createElement('div');
    body.hidden = true;
    wrap.appendChild(body);

    const arrow = header.querySelector('.toggle-arrow');
    header.addEventListener('click', () => {
      const nowOpen = body.hidden;
      body.hidden = !nowOpen;
      arrow.innerHTML = nowOpen ? '&#9662;' : '&#9656;';
      if (nowOpen && !body.innerHTML) body.innerHTML = findingsTableHtml(group.findings);
    });
    return wrap;
  }

  function findingsTableHtml(findings) {
    const sorted = [...findings].sort((a, b) => {
      const ai = SEVERITY_ORDER.indexOf((a.severity || '').toUpperCase());
      const bi = SEVERITY_ORDER.indexOf((b.severity || '').toUpperCase());
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
    return `
      <table>
        <thead><tr><th>Device</th><th>Finding</th><th>Severity</th><th>Detected</th><th></th></tr></thead>
        <tbody>
          ${sorted
            .map(
              (f) => `
            <tr>
              <td>${escapeHtml(f.device)}</td>
              <td>${escapeHtml(f.title)}</td>
              <td>${severityHtml(f.severity)}</td>
              <td>${escapeHtml(f.detectedDate)}</td>
              <td><button type="button" class="link-button vcr-detail-toggle" data-finding-id="${f.id}">Details</button></td>
            </tr>
            <tr class="vcr-finding-detail" data-finding-id="${f.id}" hidden><td colspan="5">${findingDetailHtml(f)}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  function findingDetailHtml(f) {
    const fields = [];
    if (f.recommendation) fields.push(['Recommendation', f.recommendation]);
    for (const [key, value] of Object.entries(f.details || {})) {
      if (!value) continue;
      fields.push([DETAIL_FIELD_LABELS[key] || key, value]);
    }
    if (fields.length === 0) return '<p class="inline-subtext">No further detail.</p>';
    return fields.map(([label, value]) => `<p class="vcr-detail-field"><strong>${escapeHtml(label)}:</strong><br>${escapeHtml(value).replace(/\n/g, '<br>')}</p>`).join('');
  }

  // Delegated once on the whole page container -- both the single-report
  // view and the compare view's own tables get rebuilt wholesale on every
  // render, so a per-button listener would just be discarded each time.
  container.addEventListener('click', (e) => {
    const toggleBtn = e.target.closest('.vcr-detail-toggle');
    if (!toggleBtn) return;
    const tr = toggleBtn.closest('tr').nextElementSibling;
    if (tr && tr.classList.contains('vcr-finding-detail')) tr.hidden = !tr.hidden;
  });

  // ---- Compare view -- one category tab row, then Fixed/New/Still Open
  // as 3 stacked sections for whichever category is active. ----
  function renderCompareViewer() {
    const viewerEl = clientAreaEl.querySelector('#vcr-tab-findings');
    const data = lastCompareData;
    const available = CATEGORIES.filter((c) => {
      const d = data.categories[c.key];
      return d.fixed.length + d.added.length + d.stillOpen.length > 0;
    });
    if (!available.some((c) => c.key === activeCategory)) activeCategory = available[0]?.key || 'endpoint';

    viewerEl.innerHTML = `
      <p class="inline-subtext">Comparing <strong>${escapeHtml(data.earlierReport.filename)}</strong> (${escapeHtml(formatDateTime(data.earlierReport.uploadedAt))}) &rarr; <strong>${escapeHtml(data.laterReport.filename)}</strong> (${escapeHtml(formatDateTime(data.laterReport.uploadedAt))})</p>
      ${available.length === 0 ? '<p class="status">No findings in either report.</p>' : ''}
      <div id="vcr-category-tabs" class="rmmf-tabs rmmf-tabs--primary"></div>
      <div id="vcr-groupby-tabs" class="rmmf-tabs rmmf-subtabs"></div>
      <div id="vcr-results" class="results"></div>
    `;
    if (available.length === 0) return;

    const categoryTabsEl = viewerEl.querySelector('#vcr-category-tabs');
    categoryTabsEl.innerHTML = available
      .map((c) => {
        const d = data.categories[c.key];
        return `<button type="button" class="rmmf-tab${c.key === activeCategory ? ' rmmf-tab--active' : ''}" data-category="${c.key}">${escapeHtml(c.label)} (${d.fixed.length + d.added.length + d.stillOpen.length})</button>`;
      })
      .join('');
    categoryTabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCategory = btn.dataset.category;
        renderCompareViewer();
      });
    });

    // Same shared By Device/By Finding Type toggle the single-report view
    // uses (`activeGroupBy`) -- one control for all 3 sections below, by
    // request ("For all sections allow group by device and group by
    // finding"), rather than 3 independent toggles.
    const groupByTabsEl = viewerEl.querySelector('#vcr-groupby-tabs');
    groupByTabsEl.innerHTML = `
      <button type="button" class="rmmf-tab${activeGroupBy === 'device' ? ' rmmf-tab--active' : ''}" data-groupby="device">By Device</button>
      <button type="button" class="rmmf-tab${activeGroupBy === 'title' ? ' rmmf-tab--active' : ''}" data-groupby="title">By Finding Type</button>
    `;
    groupByTabsEl.querySelectorAll('.rmmf-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeGroupBy = btn.dataset.groupby;
        renderCompareViewer();
      });
    });

    const resultsEl = viewerEl.querySelector('#vcr-results');
    const d = data.categories[activeCategory];
    resultsEl.innerHTML = '';
    resultsEl.appendChild(compareSectionEl('Fixed (no longer present)', d.fixed, 'cell-flag-green'));
    resultsEl.appendChild(compareSectionEl('New (since the earlier report)', d.added, 'cell-flag-red'));
    resultsEl.appendChild(compareSectionEl('Still Open (present in both)', d.stillOpen, null));
  }

  // Collapsed by default, by request -- same toggle convention as groupEl()
  // above, with the device/finding-type grouping (also reusing
  // groupFindings()/groupEl() directly) only built the first time a section
  // is actually opened.
  function compareSectionEl(label, findings, colorClass) {
    const wrap = document.createElement('div');
    wrap.className = 'resource-group';
    const header = document.createElement('div');
    header.className = 'resource-group-header resource-group-header--toggle';
    const labelHtml = colorClass ? `<span class="${colorClass}">${escapeHtml(label)}</span>` : escapeHtml(label);
    header.innerHTML = `<span><span class="toggle-arrow">&#9656;</span>${labelHtml}</span><span class="count">${findings.length}</span>`;
    wrap.appendChild(header);

    const body = document.createElement('div');
    body.hidden = true;
    wrap.appendChild(body);

    const arrow = header.querySelector('.toggle-arrow');
    header.addEventListener('click', () => {
      const nowOpen = body.hidden;
      body.hidden = !nowOpen;
      arrow.innerHTML = nowOpen ? '&#9662;' : '&#9656;';
      if (nowOpen && !body.dataset.rendered) {
        body.dataset.rendered = 'true';
        if (findings.length === 0) {
          body.innerHTML = '<p class="status">None.</p>';
        } else {
          for (const g of groupFindings(findings, activeGroupBy)) body.appendChild(groupEl(g));
        }
      }
    });
    return wrap;
  }
}
