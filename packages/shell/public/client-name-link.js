// Shared "choice of Autotask or IT Glue" client-name-link rendering, by
// request (Dec 2026) -- "wherever a click on a client name opens Autotask
// or IT Glue... a choice", rolled out dashboard-wide. Same convention
// Contract Checks/Orders Manager already established for this (and each
// still keeps its own local copy, untouched -- this shared module is for
// every OTHER page adopting the pattern, so it isn't reimplemented a
// dozen more times): a real choice (data-name-menu, wired via
// wireNameMenus() below) only when BOTH an Autotask companyUrl and an IT
// Glue org url resolved, a plain direct link when just one did, plain
// text when neither did.
//
// Imported the same way Live Reports/Live Health Scores already import
// /report-widgets.js -- a plain absolute path, served from this same
// shell/public directory.

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function clientNameLinkHtml(name, companyUrl, itGlueOrgUrl) {
  const text = escapeHtml(name || '—');
  if (!companyUrl && !itGlueOrgUrl) return text;
  if (companyUrl && itGlueOrgUrl) {
    return `<a class="client-name-link" href="${escapeHtml(companyUrl)}" data-name-menu="1" data-autotask-url="${escapeHtml(companyUrl)}" data-itglue-url="${escapeHtml(itGlueOrgUrl)}">${text}</a>`;
  }
  const url = companyUrl || itGlueOrgUrl;
  return `<a class="client-name-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${text}</a>`;
}

// Wires every data-name-menu link rendered within `container` -- a no-op
// where clientNameLinkHtml() above rendered the plain-link or plain-text
// variant instead. Attribute-driven (reads the urls straight back off the
// link itself), so it needs no access to whatever data the caller used to
// build the HTML.
export function wireNameMenus(container) {
  container.querySelectorAll('a[data-name-menu]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      window.showNavContextMenu(e.clientX, e.clientY, [
        { label: 'Autotask', onClick: () => window.open(link.dataset.autotaskUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
        { label: 'IT Glue', onClick: () => window.open(link.dataset.itglueUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
      ], { compact: true });
    });
  });
}
