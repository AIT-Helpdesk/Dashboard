export const id = 'announcements';
export const label = 'Announcements';

// Same "survive a remount instantly, still refresh in the background"
// module-scope caching convention most pages here use (see check-
// client/client.js's own activeRenderers for the fuller writeup) --
// whichever mount() is CURRENTLY on screen registers its own render
// function in activeRender.
let lastAnnouncements = null;
let hasLoadedOnce = false;
let activeRender = null;
let includeRetired = false;

const TEAM_OPTIONS = [
  { value: 'serviceDesk', label: 'Service Desk' },
  { value: 'professionalServices', label: 'Professional Services' },
  { value: 'leadership', label: 'Leadership Team' },
];
const SEVERITY_LABELS = { info: 'Info', warning: 'Warning', critical: 'Critical' };

// Screenshot paste -- same FileReader + resizeImageDataUrl round-trip
// @dashboard/updates' own row editor uses, by request ("put a small
// screenshot on the Announcements"). Capped on its longest side and
// re-encoded as JPEG before it's ever saved, so a full-screen capture on
// a high-DPI display doesn't land in the db as several raw MB.
const MAX_IMAGE_DIMENSION = 1400;
const IMAGE_JPEG_QUALITY = 0.82;

function resizeImageDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
        const scale = MAX_IMAGE_DIMENSION / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY));
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

function dataUrlByteLength(dataUrl) {
  const base64 = dataUrl.split(',')[1] || '';
  try {
    return atob(base64).length;
  } catch {
    return Math.round((base64.length * 3) / 4);
  }
}

// notAckCount/notAckNames come from the server (GET /api/announcements),
// already resolved against real Autotask eligibility -- this just renders
// what it's given. null means the server couldn't resolve it this time
// (e.g. an Autotask hiccup); 0 is a real, confirmed "everyone's acked".
function noAckCellHtml(a) {
  if (a.notAckCount === null) {
    return `<td class="ann-no-ack-cell">${a.notAckError ? '<span class="status error">Error</span>' : '…'}</td>`;
  }
  const title = a.notAckNames && a.notAckNames.length ? ` title="${escapeHtml(a.notAckNames.join('\n'))}"` : '';
  const pendingClass = a.notAckCount > 0 ? ' ann-no-ack-cell--pending' : '';
  return `<td class="ann-no-ack-cell${pendingClass}"${title}>${a.notAckCount}</td>`;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function targetsLabel(targets) {
  if (!targets || targets.length === 0) return 'Everyone';
  return targets
    .map((t) => (TEAM_OPTIONS.find((o) => o.value === t.value) || { label: t.value }).label)
    .join(', ');
}

function windowLabel(a) {
  if (!a.startAt && !a.endAt) return 'Always';
  const from = a.startAt ? new Date(a.startAt).toLocaleString('en-AU') : 'now';
  const to = a.endAt ? new Date(a.endAt).toLocaleString('en-AU') : 'no end';
  return `${from} → ${to}`;
}

// <input type="datetime-local"> wants/returns local-time "YYYY-MM-DDTHH:mm"
// with no timezone suffix -- new Date() correctly treats that as local time
// both ways, so this is a plain round-trip through the browser's own
// timezone (AEST for this team), no manual offset math needed.
function toDatetimeLocalValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromDatetimeLocalValue(value) {
  if (!value) return null;
  return new Date(value).toISOString();
}

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>Announcements</h1>
      <div class="date-form">
        <button type="button" id="ann-add-button" class="button-link button-link--small">Add Announcement</button>
        <button type="button" id="ann-refresh-button" class="button-link button-link--small refresh-button--emphasis">Refresh</button>
      </div>
    </header>
    <p class="status">Shown as a pop-up to everyone on dashboard open/refresh, filtered to whatever currently applies to them -- anyone can add one; editing, archiving, or deleting is limited to its creator or the dashboard admin.</p>
    <label class="inline-checkbox-label"><input type="checkbox" id="ann-show-retired-input" /> Show archived</label>
    <p id="ann-status" class="status">Loading...</p>
    <div id="ann-table-wrap"></div>
  `;

  const addButton = container.querySelector('#ann-add-button');
  const refreshButton = container.querySelector('#ann-refresh-button');
  const showRetiredInput = container.querySelector('#ann-show-retired-input');
  const statusEl = container.querySelector('#ann-status');
  const tableWrapEl = container.querySelector('#ann-table-wrap');

  showRetiredInput.checked = includeRetired;
  refreshButton.addEventListener('click', () => load());
  addButton.addEventListener('click', () => openAnnouncementModal(null));
  showRetiredInput.addEventListener('change', () => {
    includeRetired = showRetiredInput.checked;
    load();
  });

  async function load() {
    refreshButton.disabled = true;
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Loading...';
    try {
      const data = await fetchJson(`/api/announcements?includeRetired=${includeRetired ? '1' : '0'}`, 'GET');
      lastAnnouncements = data.announcements;
      hasLoadedOnce = true;
      statusEl.hidden = true;
      activeRender(lastAnnouncements);
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  }

  // `canManage` (creator or dashboard admin) comes per-row from the server
  // and gates Edit/Archive; `canDelete` is separate and narrower (admin
  // only, by request: "the creator can Archive but not delete"). Ack's --
  // by request -- is open to everyone, gated only on the row actually
  // requiring acknowledgement, not on canManage/canDelete. The actions
  // column itself only appears when at least one visible row has ANY of
  // these; a row with none still gets a blank filler cell so every row
  // keeps the same column count as its header.
  function render(announcements) {
    if (!announcements || announcements.length === 0) {
      tableWrapEl.innerHTML = `<p class="status">No${includeRetired ? '' : ' active'} announcements yet.</p>`;
      return;
    }
    const anyActionable = announcements.some((a) => a.canManage || a.canDelete || a.ackRequired);
    // "No Ack" column -- by request, a count of who hasn't acknowledged yet
    // (hover lists them by name), right after the action buttons. Only
    // ack-required announcements carry notAckCount/notAckNames at all (see
    // server.js's GET / ), so the whole column is hidden when nothing in
    // the current view requires acknowledgement, same convention as
    // anyActionable above.
    const anyAckRequired = announcements.some((a) => a.ackRequired);
    const table = document.createElement('table');
    table.className = 'ann-table';
    table.innerHTML = `
      <thead>
        <tr class="shaded-row">
          <th>Title</th>
          <th></th>
          <th>Severity</th>
          <th>Window</th>
          <th>Targets</th>
          <th>Status</th>
          ${anyActionable ? '<th></th>' : ''}
          ${anyAckRequired ? '<th class="ann-no-ack-cell">No Ack</th>' : ''}
        </tr>
      </thead>
      <tbody></tbody>
    `;
    const tbody = table.querySelector('tbody');
    tbody.innerHTML = announcements
      .map((a) => {
        const retired = !!a.retiredAt;
        const rowActionable = a.canManage || a.canDelete || a.ackRequired;
        const actionsCell = rowActionable
          ? `<td class="ann-actions-cell">
               ${a.canManage ? `<button type="button" class="button-link button-link--small ann-edit-button" data-id="${a.id}">Edit</button>` : ''}
               ${a.canManage ? `<button type="button" class="button-link button-link--small ann-retire-button" data-id="${a.id}">${retired ? 'Restore' : 'Archive'}</button>` : ''}
               ${a.canDelete ? `<button type="button" class="button-link button-link--small ann-delete-button" data-id="${a.id}">Delete</button>` : ''}
               ${a.ackRequired ? `<button type="button" class="button-link button-link--small ann-ack-view-button" data-id="${a.id}">Ack's</button>` : ''}
             </td>`
          : anyActionable
          ? '<td></td>'
          : '';
        const noAckCell = anyAckRequired ? (a.ackRequired ? noAckCellHtml(a) : '<td></td>') : '';
        return `
          <tr>
            <td>${escapeHtml(a.title)}</td>
            <td>${a.imageDataUrl ? `<img src="${escapeHtml(a.imageDataUrl)}" class="ann-thumb ann-list-thumb" alt="" />` : ''}</td>
            <td><span class="ann-badge ann-severity-${a.severity}">${SEVERITY_LABELS[a.severity] || a.severity}</span></td>
            <td>${escapeHtml(windowLabel(a))}</td>
            <td>${escapeHtml(targetsLabel(a.targets))}</td>
            <td>${retired ? 'Archived' : 'Active'}</td>
            ${actionsCell}
            ${noAckCell}
          </tr>
        `;
      })
      .join('');
    tbody.querySelectorAll('.ann-list-thumb').forEach((img) => {
      img.addEventListener('click', () => window.openImageLightbox(img.src));
    });
    // Buttons only ever exist inside an actionable row's own .ann-actions-cell
    // (never the blank filler <td> above), so wiring these up unconditionally
    // is safe -- querySelectorAll on an empty set is just a no-op.
    tbody.querySelectorAll('.ann-edit-button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = lastAnnouncements.find((x) => x.id === Number(btn.dataset.id));
        if (a) openAnnouncementModal(a);
      });
    });
    tbody.querySelectorAll('.ann-ack-view-button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = lastAnnouncements.find((x) => x.id === Number(btn.dataset.id));
        if (a) openAcknowledgementsModal(a);
      });
    });
    tbody.querySelectorAll('.ann-retire-button').forEach((btn) => {
      btn.addEventListener('click', () => toggleRetire(Number(btn.dataset.id)));
    });
    tbody.querySelectorAll('.ann-delete-button').forEach((btn) => {
      btn.addEventListener('click', () => deleteAnnouncement(Number(btn.dataset.id)));
    });
    tableWrapEl.innerHTML = '';
    tableWrapEl.appendChild(table);
  }

  async function toggleRetire(annId) {
    const a = lastAnnouncements.find((x) => x.id === annId);
    if (!a) return;
    try {
      await fetchJson(`/api/announcements/${annId}/${a.retiredAt ? 'unretire' : 'retire'}`, 'POST');
      await load();
    } catch (err) {
      alert(`Error: ${err.message}`);
    }
  }

  async function deleteAnnouncement(annId) {
    const a = lastAnnouncements.find((x) => x.id === annId);
    if (!a) return;
    if (!confirm(`Delete "${a.title}"? This can't be undone.`)) return;
    try {
      await fetchJson(`/api/announcements/${annId}`, 'DELETE');
      await load();
    } catch (err) {
      alert(`Error deleting: ${err.message}`);
    }
  }

  // Who's acknowledged a given announcement -- same shared .history-modal-*
  // overlay/panel shell as openAnnouncementModal below, just a read-only list.
  async function openAcknowledgementsModal(announcement) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel ann-modal-panel">
        <div class="history-modal-panel-header">
          <span>Acknowledgements -- ${escapeHtml(announcement.title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <p class="status ann-ack-status">Loading...</p>
          <div class="ann-ack-list-wrap"></div>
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

    const statusEl = overlay.querySelector('.ann-ack-status');
    const listWrapEl = overlay.querySelector('.ann-ack-list-wrap');
    try {
      const data = await fetchJson(`/api/announcements/${announcement.id}/acknowledgements`, 'GET');
      const acks = data.acknowledgements || [];
      statusEl.hidden = true;
      const ackedTableHtml = acks.length === 0
        ? '<p class="status">No one has acknowledged this yet.</p>'
        : `
        <table class="ann-table">
          <thead>
            <tr class="shaded-row">
              <th>Name</th>
              <th>Email</th>
              <th>Acknowledged</th>
            </tr>
          </thead>
          <tbody>
            ${acks
              .map(
                (ack) => `
              <tr>
                <td>${escapeHtml(ack.name || '')}</td>
                <td>${escapeHtml(ack.email)}</td>
                <td>${escapeHtml(new Date(ack.acknowledgedAt).toLocaleString('en-AU'))}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>`;
      // notAcknowledged -- who's actually expected to see this announcement
      // (its real targeted team(s), or everyone if untargeted) but hasn't
      // acked it yet. null means the server's own Autotask lookup for that
      // failed -- shown as a plain note rather than hiding the section,
      // since the acked list above still loaded fine.
      let notAckedHtml;
      if (data.notAcknowledged === null) {
        notAckedHtml = `<p class="status error">Couldn't load who hasn't acknowledged yet: ${escapeHtml(data.notAcknowledgedError || 'unknown error')}</p>`;
      } else if (!data.notAcknowledged || data.notAcknowledged.length === 0) {
        notAckedHtml = '<p class="status">Everyone it applies to has acknowledged.</p>';
      } else {
        notAckedHtml = `
        <table class="ann-table">
          <thead>
            <tr class="shaded-row">
              <th>Name</th>
              <th>Email</th>
            </tr>
          </thead>
          <tbody>
            ${data.notAcknowledged
              .map(
                (u) => `
              <tr>
                <td>${escapeHtml(u.name || '')}</td>
                <td>${escapeHtml(u.email)}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>`;
      }
      listWrapEl.innerHTML = `
        ${ackedTableHtml}
        <h3 class="ann-ack-subheading">Hasn't acknowledged yet</h3>
        ${notAckedHtml}
      `;
    } catch (err) {
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${err.message}`;
    }
  }

  // Add (announcement === null) or Edit (the real row) -- same shared
  // .history-modal-* overlay/panel shell every other popup on this
  // dashboard uses (product-mappings/client.js's own openMappingModal()
  // is the direct model).
  function openAnnouncementModal(announcement) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    const title = announcement ? `Edit -- ${announcement.title}` : 'Add Announcement';
    const existingTargets = announcement ? announcement.targets.map((t) => t.value) : [];
    overlay.innerHTML = `
      <div class="history-modal-panel ann-modal-panel">
        <div class="history-modal-panel-header">
          <span>${escapeHtml(title)}</span>
          <button type="button" class="history-modal-close" aria-label="Close">✕</button>
        </div>
        <div class="history-modal-body">
          <div class="pm-form-field">
            <label for="ann-f-title">Title *</label>
            <input type="text" id="ann-f-title" class="wsp-field" maxlength="150" value="${escapeHtml(announcement ? announcement.title : '')}" />
          </div>
          <div class="pm-form-field">
            <label for="ann-f-body">Body</label>
            <textarea id="ann-f-body" class="wsp-field" rows="5">${escapeHtml(announcement ? announcement.body : '')}</textarea>
          </div>
          <div class="pm-form-field">
            <label>Screenshot (optional)</label>
            <div class="updates-image-preview ann-image-preview" tabindex="0" title="Click here, then paste (Ctrl+V) a screenshot">
              ${announcement?.imageDataUrl ? `<img src="${escapeHtml(announcement.imageDataUrl)}" alt="" />` : '<span class="updates-image-placeholder">Click, then paste a screenshot</span>'}
            </div>
            <button type="button" class="link-button ann-image-remove-btn" ${announcement?.imageDataUrl ? '' : 'hidden'}>Remove image</button>
          </div>
          <div class="pm-form-field">
            <label for="ann-f-severity">Severity</label>
            <select id="ann-f-severity" class="wsp-field">
              ${['info', 'warning', 'critical']
                .map((s) => `<option value="${s}"${announcement && announcement.severity === s ? ' selected' : ''}>${SEVERITY_LABELS[s]}</option>`)
                .join('')}
            </select>
          </div>
          <div class="pm-form-field">
            <label for="ann-f-start">Starts (optional)</label>
            <input type="datetime-local" id="ann-f-start" class="wsp-field" value="${toDatetimeLocalValue(announcement && announcement.startAt)}" />
          </div>
          <div class="pm-form-field">
            <label for="ann-f-end">Ends (optional)</label>
            <input type="datetime-local" id="ann-f-end" class="wsp-field" value="${toDatetimeLocalValue(announcement && announcement.endAt)}" />
          </div>
          <div class="pm-form-field">
            <label>Targeted teams (none = everyone)</label>
            ${TEAM_OPTIONS.map(
              (o) => `
              <label class="inline-checkbox-label ann-team-label">
                <input type="checkbox" class="ann-f-team" value="${o.value}" ${existingTargets.includes(o.value) ? 'checked' : ''} /> ${escapeHtml(o.label)}
              </label>`
            ).join('')}
          </div>
          <label class="inline-checkbox-label">
            <input type="checkbox" id="ann-f-ack" ${(announcement ? announcement.ackRequired : true) ? 'checked' : ''} /> Requires Acknowledge to dismiss
          </label>
          <p class="status error ann-modal-error" hidden></p>
          <div class="wsp-form-actions ann-form-actions">
            <button type="button" class="ann-cancel-button">Cancel</button>
            <button type="button" class="button-link ann-save-button">Save</button>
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
    overlay.querySelector('.ann-cancel-button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    const imagePreview = overlay.querySelector('.ann-image-preview');
    const removeImageBtn = overlay.querySelector('.ann-image-remove-btn');
    let currentImageDataUrl = announcement?.imageDataUrl || null;
    imagePreview.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items || [];
      const imageItem = [...items].find((item) => item.type.startsWith('image/'));
      if (!imageItem) return;
      e.preventDefault();
      const file = imageItem.getAsFile();
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        let src = reader.result;
        try {
          const resized = await resizeImageDataUrl(reader.result);
          if (dataUrlByteLength(resized) < file.size) src = resized;
        } catch {
          // Best-effort -- fall through with the original, un-shrunk data: URL.
        }
        currentImageDataUrl = src;
        imagePreview.innerHTML = `<img src="${escapeHtml(src)}" alt="" />`;
        removeImageBtn.hidden = false;
      };
      reader.readAsDataURL(file);
    });
    removeImageBtn.addEventListener('click', () => {
      currentImageDataUrl = null;
      imagePreview.innerHTML = '<span class="updates-image-placeholder">Click, then paste a screenshot</span>';
      removeImageBtn.hidden = true;
    });

    async function save() {
      const errorEl = overlay.querySelector('.ann-modal-error');
      errorEl.hidden = true;
      const targets = Array.from(overlay.querySelectorAll('.ann-f-team:checked')).map((el) => ({ type: 'team', value: el.value }));
      const body = {
        title: overlay.querySelector('#ann-f-title').value.trim(),
        body: overlay.querySelector('#ann-f-body').value,
        severity: overlay.querySelector('#ann-f-severity').value,
        ackRequired: overlay.querySelector('#ann-f-ack').checked,
        startAt: fromDatetimeLocalValue(overlay.querySelector('#ann-f-start').value),
        endAt: fromDatetimeLocalValue(overlay.querySelector('#ann-f-end').value),
        targets,
        imageDataUrl: currentImageDataUrl,
      };
      try {
        if (announcement) {
          await fetchJson(`/api/announcements/${announcement.id}`, 'PUT', body);
        } else {
          await fetchJson('/api/announcements', 'POST', body);
        }
        close();
        await load();
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = `Error: ${err.message}`;
      }
    }
    overlay.querySelector('.ann-save-button').addEventListener('click', save);
    overlay.querySelector('#ann-f-title').focus();
  }

  activeRender = render;
  if (hasLoadedOnce) {
    statusEl.hidden = true;
    render(lastAnnouncements);
    load();
  } else {
    load();
  }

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
}
