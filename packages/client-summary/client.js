export const id = "client-summary";
export const label = "Client Summary";

// Module-scope, not inside mount() -- the shell fully tears down and re-mounts a
// page's DOM on every navigation away and back, but the dynamically-imported
// module itself is cached by the browser and stays alive for the session, so a
// module-level variable survives across re-mounts and lets the last result
// restore instantly instead of coming back blank.
let lastQuery = null; // { client }
let lastData = null;

// True for the whole span between load() starting and finishing --
// survives a remount same as lastQuery/lastData above (module-scope, not
// inside mount()). By request ("keep loaded data ... not stop the
// loading") -- switching tabs away mid-search never cancels the fetch
// (nothing here ever did), but mount() used to have no way to tell a
// load was still running, so coming back showed the pristine "Type a
// client name..." form -- indistinguishable from never having searched,
// which is what made it LOOK stopped and prompted re-running it. mount()
// checks this now (see its own bottom) and resumes showing "Loading..."
// instead.
let loadInFlight = false;

// Whichever mount() is CURRENTLY on screen registers its own render()/
// setLoading() here. Fixes a real bug: load()'s render(data) call is a
// closure over THAT mount's own statusEl/resultsEl -- if you navigate away
// before a search resolves and come back before it actually finishes, the
// old mount's load() still runs to completion and would otherwise call its
// own (now detached, invisible) render(), so the currently-visible new
// mount never shows the result. Routing load()'s render/setLoading calls
// through these instead means whichever mount is actually visible always
// receives them.
let activeRender = null;
let activeSetLoading = null;

export function mount(container) {
  container.innerHTML = `
    <header class="page-header">
      <h1>Client Summary</h1>
      <form id="filter-form" class="date-form">
        <label for="client-input">Client</label>
        <input type="text" id="client-input" name="client" placeholder="e.g. Cloud King Hosting" required />
        <button type="submit" id="search-button">Search</button>
      </form>
    </header>
    <p id="status" class="status">Type a client name (wildcards with *) and click Search. This is a single-client, at-a-glance summary, so a wildcard must match exactly one company.</p>
    <div id="results" class="results"></div>
  `;

  const form = container.querySelector('#filter-form');
  const clientInput = container.querySelector('#client-input');
  const searchButton = container.querySelector('#search-button');
  const statusEl = container.querySelector('#status');
  const resultsEl = container.querySelector('#results');

  if (lastQuery) clientInput.value = lastQuery.client;

  // This mount is now the active one -- see activeRender's own comment
  // up top.
  activeRender = render;
  activeSetLoading = setLoading;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    load(clientInput.value);
  });

  // Disables Search and shows "Loading..." (isLoading) or hands back
  // control (!isLoading, render() itself re-shows/hides statusEl per the
  // result it got) -- split out of load() so mount() below can call it
  // directly too, to resume into the same look when returning to a tab
  // whose load is still running.
  function setLoading(isLoading) {
    searchButton.disabled = isLoading;
    if (isLoading) {
      statusEl.hidden = false;
      statusEl.className = 'status';
      statusEl.textContent = 'Loading...';
      resultsEl.innerHTML = '';
    }
  }

  async function load(clientName, companyId) {
    loadInFlight = true;
    activeSetLoading(true);

    try {
      const params = new URLSearchParams({ client: clientName });
      if (companyId) params.set('companyId', companyId);
      const res = await fetch(`/api/client-summary?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      lastQuery = { client: clientName };
      lastData = data;
      activeRender(data);
    } catch (err) {
      // Not persisted to lastData -- an error is shown live only to
      // whoever's watching right now, same as before this change; a
      // later remount falls back to the last good result (or pristine),
      // not a stale error.
      activeRender({ status: 'fetch-error', message: err.message });
    } finally {
      loadInFlight = false;
      activeSetLoading(false);
    }
  }

  function render(data) {
    if (data.status === 'fetch-error') {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = `Error: ${data.message}`;
      resultsEl.innerHTML = '';
      return;
    }
    if (data.status === 'not-found') {
      statusEl.hidden = false;
      statusEl.className = 'status error';
      statusEl.textContent = `No client found matching "${data.client}".`;
      resultsEl.innerHTML = '';
      return;
    }
    if (data.status === 'ambiguous') {
      statusEl.hidden = false;
      statusEl.className = 'status';
      statusEl.textContent = `"${data.client}" matched ${data.matches.length} clients -- pick one:`;
      resultsEl.innerHTML = '';

      const list = document.createElement('div');
      list.className = 'resource-group client-match-list';
      list.innerHTML = `
        <table>
          <tbody>
            ${data.matches
              .map((m) => `<tr><td><button type="button" class="link-button${m.isActive ? '' : ' link-button--inactive'}" data-company-id="${m.id}">${matchLabelHtml(m)}</button></td></tr>`)
              .join('')}
          </tbody>
        </table>
      `;
      list.querySelectorAll('button[data-company-id]').forEach((btn) => {
        btn.addEventListener('click', () => load(data.client, btn.dataset.companyId));
      });
      resultsEl.appendChild(list);
      return;
    }

    // Through render() (not load()) so it always lands on the CURRENTLY
    // visible mount's own input -- same reason load()'s render call is
    // indirected at all, see activeRender's own comment up top.
    clientInput.value = data.companyName;
    statusEl.hidden = true;
    resultsEl.innerHTML = '';

    resultsEl.appendChild(renderHeader(data));
    resultsEl.appendChild(renderInstalledServiceBadges(data.companyId, data.activeContracts));
    const nameMatchingSection = renderClientNameMatching(data.nameMatchingUdfs, data.companyId);
    if (nameMatchingSection) resultsEl.appendChild(nameMatchingSection);
    resultsEl.appendChild(renderActiveContracts(data.activeContracts));
    resultsEl.appendChild(renderRecentTickets(data.recentTickets));
    resultsEl.appendChild(renderSecurityAlerts(data.companyId));
  }

  // --- Company details header --------------------------------------------
  function renderHeader(data) {
    const wrap = document.createElement('div');
    wrap.className = 'resource-group';

    const addressParts = [data.address.line1, data.address.line2, [data.address.city, data.address.state, data.address.postalCode].filter(Boolean).join(' ')].filter(Boolean);
    const addressHtml = addressParts.length ? escapeHtml(addressParts.join(', ')) : '<span class="muted">--</span>';

    const activeBadge = data.isActive
      ? '<span class="client-summary-service-badge client-summary-service-badge--yes">Active</span>'
      : '<span class="client-summary-service-badge client-summary-service-badge--no">Inactive</span>';

    const udfRows = data.contactUdfs
      .map((u) => `<div><span class="muted">${escapeHtml(u.name)}:</span> ${u.value ? escapeHtml(u.value) : '<span class="muted">--</span>'}</div>`)
      .join('');

    wrap.innerHTML = `
      <div class="resource-group-header">
        <span><strong>${companyLink(data)}</strong> ${activeBadge}${classificationHtml(data.classification)}</span>
      </div>
      <div class="client-summary-header-grid">
        <div>
          <div><span class="muted">Address:</span> ${addressHtml}</div>
          <div><span class="muted">Phone:</span> ${data.phone ? escapeHtml(data.phone) : '<span class="muted">--</span>'}</div>
        </div>
        <div>
          <div><span class="muted">Primary Contact:</span> ${contactHtml(data.primaryContact)}</div>
          <div><span class="muted">Main Billing Contact:</span> ${contactHtml(data.billingContact)}</div>
        </div>
        <div>
          ${udfRows}
        </div>
      </div>
    `;
    wireNameMenu(wrap, data);
    return wrap;
  }

  // Tech Cover Elite / Tech Cover Essentials get their own colour, by
  // request -- same purple TC Elite Rollout's own "Issue" status already
  // uses dashboard-wide (.cell-flag-purple), not a new one-off shade.
  // Every other classification stays plain text, same as before this
  // change.
  function classificationHtml(classification) {
    if (!classification) return '';
    const cls = classification === 'Tech Cover Elite' ? 'cell-flag-green' : classification === 'Tech Cover Essentials' ? 'cell-flag-purple' : null;
    const label = escapeHtml(classification);
    return ` -- ${cls ? `<span class="${cls}">${label}</span>` : label}`;
  }

  function contactHtml(contact) {
    if (!contact || !contact.name) return '<span class="muted">--</span>';
    const parts = [escapeHtml(contact.name)];
    if (contact.email) parts.push(`(${escapeHtml(contact.email)})`);
    return parts.join(' ');
  }

  // --- Client Name Matching ----------------------------------------------
  // Any "Name:*" Companies UDF that actually has a value -- e.g.
  // "Name:TPP", "Name:Ingram Client" -- written via @dashboard/data-
  // matching's own "Update" button. By request, the whole section is
  // omitted entirely (not shown empty) when there's nothing to list.
  function renderClientNameMatching(nameMatchingUdfs, companyId) {
    if (!nameMatchingUdfs || nameMatchingUdfs.length === 0) return null;

    const section = document.createElement('div');
    section.innerHTML = `<h2 class="client-summary-section-heading">Client Name Matching</h2>`;

    const wrap = document.createElement('div');
    wrap.className = 'resource-group client-summary-compact-table';
    wrap.innerHTML = `
      <table>
        <thead><tr class="shaded-row"><th>UDF Name:</th><th>Value</th></tr></thead>
        <tbody>
          ${nameMatchingUdfs.map((u) => nameMatchingRowHtml(u)).join('')}
        </tbody>
      </table>
    `;
    // "TPP" specifically (by request, Dec 2026) opens this company's IT
    // Glue domains -- the UDF's own VALUE (a TPP account-reference code)
    // plays no part in that lookup, see renderItGlueDomainsModal()'s own
    // comment.
    wrap.querySelectorAll('.client-summary-tpp-row').forEach((row) => {
      row.addEventListener('click', () => openItGlueDomainsModal(companyId));
    });
    section.appendChild(wrap);
    return section;
  }

  function nameMatchingRowHtml(u) {
    const strippedName = u.name.replace(/^name:\s*/i, '');
    const isTpp = strippedName.trim().toLowerCase() === 'tpp';
    const rowAttrs = isTpp ? ' class="client-summary-tpp-row" title="Click to view this client\'s IT Glue domains"' : '';
    return `<tr${rowAttrs}><td>${escapeHtml(strippedName)}</td><td>${escapeHtml(u.value)}</td></tr>`;
  }

  // Same .history-modal-* shell/overlay/dismiss convention as
  // packages/packages-received/client.js's own openHistoryModal() (click
  // outside, the close button, or Escape all dismiss it; no action on
  // dismiss).
  async function openItGlueDomainsModal(companyId) {
    const overlay = document.createElement('div');
    overlay.className = 'history-modal-overlay';
    overlay.innerHTML = `
      <div class="history-modal-panel">
        <div class="history-modal-panel-header">
          <span>IT Glue Domains</span>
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
      const res = await fetch(`/api/client-summary/itglue-domains?companyId=${companyId}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (data.status === 'not-found') {
        body.innerHTML = '<p class="status">No matching organisation found in IT Glue.</p>';
      } else if (data.status === 'ambiguous') {
        body.innerHTML = '<p class="status error">More than one IT Glue organisation matches this client’s name -- can’t tell which one.</p>';
      } else if (!data.domains || data.domains.length === 0) {
        body.innerHTML = '<p class="status">No domains on file in IT Glue for this client.</p>';
      } else {
        body.innerHTML = `
          <ul class="client-summary-domains-list">
            ${data.domains
              .map(
                (d) =>
                  `<li>${
                    d.isPrimary
                      ? '<span class="client-summary-domain-primary-tick" title="Primary domain">&#10003;</span>'
                      : '<span class="client-summary-domain-primary-spacer"></span>'
                  }${escapeHtml(d.name)}</li>`
              )
              .join('')}
          </ul>
        `;
      }
    } catch (err) {
      body.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
    }
  }

  // --- Active contracts ------------------------------------------------
  function renderActiveContracts(activeContracts) {
    const { rows: contracts, warnings } = activeContracts;
    const section = document.createElement('div');
    section.innerHTML = `<h2 class="client-summary-section-heading">Active Contracts <span class="inline-subtext">(${contracts.length})</span></h2>`;

    // Orange "worth a look, nothing's actually broken" warnings, by
    // request -- missing T&M default contract (every client), plus a
    // missing matching Tech Cover Elite/Essentials contract when the
    // client's own classification says it should have one. Same
    // .status.warn amber this dashboard already uses for this exact
    // "needs a look" meaning elsewhere (Meeting Prep's own
    // needsAttention banner), not a new one-off color.
    for (const warning of warnings) {
      section.insertAdjacentHTML('beforeend', `<p class="status warn">⚠ ${escapeHtml(warning)}</p>`);
    }

    if (contracts.length === 0) {
      section.insertAdjacentHTML('beforeend', '<p class="status">No active contracts.</p>');
      return section;
    }

    const wrap = document.createElement('div');
    wrap.className = 'resource-group';
    wrap.innerHTML = `
      <table>
        <thead><tr class="shaded-row"><th>Contract</th><th>Type</th><th>Start</th><th>End</th><th>Next Billing</th></tr></thead>
        <tbody>
          ${contracts
            .map(
              (c) => `
            <tr>
              <td>${contractLink(c)}</td>
              <td>${escapeHtml(c.contractType)}</td>
              <td class="ticket-number">${formatDate(c.startDate)}</td>
              <td class="ticket-number">${isPastDate(c.endDate) ? `<span class="cell-flag-red">${formatDate(c.endDate)}</span>` : formatDate(c.endDate)}</td>
              <td class="ticket-number">${c.nextBillingDate ? formatDate(c.nextBillingDate) : '<span class="muted">--</span>'}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    section.appendChild(wrap);
    return section;
  }

  // --- Installed Services -- a row of green/red pill badges, by request,
  // placed right under the company header rather than as its own table
  // section further down. Detail (seats/agents/locations) is a native
  // title= tooltip on hover -- plenty for a one-line fact, no reason for a
  // custom hover widget. "installed" null (Datto EDR's/AutoElevate's/
  // Huntress's own "not-configured" status) is its own grey/muted third
  // state, same reasoning as the earlier table version had: SaaS
  // Protection's/Datto EDR's/AutoElevate's/Huntress's own "installed: false"
  // doesn't distinguish "genuinely not a client" from "name didn't match
  // confidently" either (see server.js's own comments on each findX()) --
  // shown as a plain red "not installed" either way, same as every other
  // not-installed badge, since this page has no way to tell those two
  // apart.
  // The vendor checks below, fetched independently (GET .../service-check)
  // so the row fills in pill-by-pill as each vendor answers, rather than
  // waiting on the slowest one -- by request, after a real case where SaaS
  // Alerts alone could take 60-70+ seconds (see server.js's own comment on
  // why this is no longer part of the main /api/client-summary response at
  // all). Cached at module scope once a company's full row has loaded, same
  // "remount restores instantly" convention lastData above already uses --
  // without it, navigating away and back would re-query every vendor again
  // for no reason.
  const SERVICE_CHECKS = [
    { key: 'saasAlerts', label: 'SaaS Alerts' },
    { key: 'saasProtection', label: 'SaaS Backups' },
    { key: 'inky', label: 'Inky' },
    { key: 'dattoEdr', label: 'Datto EDR' },
    { key: 'autoElevate', label: 'AutoElevate' },
    { key: 'huntress', label: 'Huntress' },
    { key: 'rewst', label: 'Rewst' },
    { key: 'easyDmarc', label: 'EasyDMARC' },
    { key: 'darkWeb', label: 'Dark Web ID' },
    { key: 'bullphish', label: 'Bullphish ID' },
  ];
  let installedServicesCache = null; // { companyId, items: { [key]: item } }

  // Shapes one vendor's own raw check result into the {label, installed,
  // detail} shape pillElementForItem() below understands -- same per-key
  // logic the old single combined response used, just one key at a time now.
  function buildServiceItem(key, label, result) {
    switch (key) {
      case 'saasAlerts':
        return { label, installed: result.installed };
      case 'saasProtection':
        return {
          label,
          installed: result.installed,
          detail: result.installed
            ? [result.billableSeatCount != null ? `${result.billableSeatCount} billable seats` : null, result.backupPercentage != null ? `${result.backupPercentage}% backed up` : null]
                .filter(Boolean)
                .join(', ')
            : null,
        };
      case 'inky':
        return result.status === 'not-configured'
          ? { label, installed: null }
          : { label, installed: result.installed, detail: result.inkyTeamLabel ? `Inky: ${result.inkyTeamLabel}` : null };
      case 'dattoEdr':
        return result.status === 'not-configured'
          ? { label, installed: null }
          : { label, installed: result.installed, detail: result.installed ? `${result.locationCount} location${result.locationCount === 1 ? '' : 's'}` : null };
      case 'autoElevate':
        return result.status === 'not-configured' ? { label, installed: null } : { label, installed: result.installed };
      case 'huntress':
        return result.status === 'not-configured'
          ? { label, installed: null }
          : result.status === 'ambiguous'
            ? { label, installed: 'ambiguous', detail: `${result.candidateCount} matching Huntress organizations -- check manually` }
            : { label, installed: result.installed, detail: result.agentsCount != null ? `${result.agentsCount} agent${result.agentsCount === 1 ? '' : 's'}` : null };
      // Detail is just the matched Rewst customer's own name, not a real
      // connected-integrations list -- that data isn't available from the
      // one Rewst workflow this reuses (see server.js's own comment).
      case 'rewst':
        return result.status === 'not-configured' ? { label, installed: null } : { label, installed: result.installed, detail: result.rewstCompanyName ? `Rewst: ${result.rewstCompanyName}` : null };
      // EasyDMARC itself has no concept of a customer name, only domains --
      // domain resolution is @dashboard/itglue-client's own
      // resolvePrimaryDomain(company name) -- IT Glue's native Domain
      // Tracker, not Companies.webAddress (see installed-services.js's own
      // findEasyDmarcMatch() comment for why that was wrong). "ambiguous"
      // (company name matches more than one real IT Glue organisation) is
      // its own orange state, same as Huntress/Dark Web ID below; "no-domain"
      // covers both no IT Glue organisation match at all AND one with no
      // resolvable primary domain.
      case 'easyDmarc':
        return result.status === 'not-configured' || result.status === 'no-domain'
          ? { label, installed: null, detail: result.status === 'no-domain' ? 'No resolvable domain in IT Glue' : null }
          : result.status === 'ambiguous'
            ? { label, installed: 'ambiguous', detail: `${result.candidateCount} matching IT Glue organizations -- check manually` }
            : { label, installed: result.installed, detail: result.domain ? `EasyDMARC: ${result.domain}` : null };
      // Dark Web ID and Bullphish ID share ONE organization match on the
      // server (see installed-services.js's own findDarkWebOrganizationMatch()) --
      // same "ambiguous" treatment as Huntress above for a name matching
      // more than one real Dark Web ID organization. domainCount is null
      // when it wasn't fetched at all (TC Services' own bulk fan-out, see
      // buildInstalledServices()'s includeDomainMonitorCount), not just
      // when it's genuinely zero -- only show the count when it's a real
      // number.
      case 'darkWeb':
        return result.status === 'not-configured'
          ? { label, installed: null }
          : result.status === 'ambiguous'
            ? { label, installed: 'ambiguous', detail: `${result.candidateCount} matching Dark Web ID organizations -- check manually` }
            : { label, installed: result.installed, detail: result.domainCount != null ? `${result.domainCount} domain${result.domainCount === 1 ? '' : 's'} monitored` : null };
      // Bullphish's own subscription flags (simulation/training) ride on
      // the SAME matched organization Dark Web ID above already found --
      // see buildBullphishResult()'s own comment.
      case 'bullphish':
        return result.status === 'not-configured'
          ? { label, installed: null }
          : result.status === 'ambiguous'
            ? { label, installed: 'ambiguous', detail: `${result.candidateCount} matching Dark Web ID organizations -- check manually` }
            : {
                label,
                installed: result.installed,
                detail: result.installed ? [result.simulation ? 'Simulation' : null, result.training ? 'Training' : null].filter(Boolean).join(' + ') || null : null,
              };
      default:
        return { label, installed: null };
    }
  }

  // "ambiguous" (orange/yellow -- multiple real matches, not a plain
  // pass/fail) sits between --unknown (grey, vendor not configured at all,
  // OR a check that timed out -- by request, a timeout is "unknown", never
  // a red "not installed") and --yes/--no, by request ("show these as our
  // Orangy-Yellow colour" -- see huntress.js's own findOrganizationMatch()).
  function pillElementForItem(item) {
    const cls =
      item.installed === null
        ? 'client-summary-service-badge--unknown'
        : item.installed === 'ambiguous'
          ? 'client-summary-service-badge--warn'
          : item.installed
            ? 'client-summary-service-badge--yes'
            : 'client-summary-service-badge--no';
    const title = item.installed === null ? item.detail || 'Not yet connected' : item.installed === 'ambiguous' ? item.detail : item.detail ? item.detail : item.installed ? 'Installed' : 'Not installed';
    const span = document.createElement('span');
    span.className = `client-summary-service-badge ${cls}`;
    span.title = title;
    span.textContent = item.label;
    return span;
  }

  async function fetchServiceItem(companyId, key, label) {
    try {
      const res = await fetch(`/api/client-summary/service-check?companyId=${companyId}&service=${encodeURIComponent(key)}`);
      const data = await res.json();
      if (!res.ok || data.timedOut) return { label, installed: null, detail: "This check didn't complete in time -- try refreshing the page." };
      return buildServiceItem(key, label, data.result);
    } catch {
      return { label, installed: null, detail: "This check didn't complete in time -- try refreshing the page." };
    }
  }

  // --- Installed Services -- a row of green/red pill badges, by request,
  // placed right under the company header rather than as its own table
  // section further down. Detail (seats/agents/locations) is a native
  // title= tooltip on hover -- plenty for a one-line fact, no reason for a
  // custom hover widget. "installed" null (Datto EDR's/AutoElevate's/
  // Huntress's own "not-configured" status) is its own grey/muted third
  // state, same reasoning as the earlier table version had: SaaS
  // Protection's/Datto EDR's/AutoElevate's/Huntress's own "installed: false"
  // doesn't distinguish "genuinely not a client" from "name didn't match
  // confidently" either (see server.js's own comments on each findX()) --
  // shown as a plain red "not installed" either way, same as every other
  // not-installed badge, since this page has no way to tell those two
  // apart.
  function renderInstalledServiceBadges(companyId, activeContracts) {
    // 2 "contract pills", by request -- which active contract (if any)
    // is this client's billing default, and which (if any) is its "Tech
    // Cover Elite*" OR "Tech Cover Essentials*" contract (same wildcard-
    // prefix matches Active Contracts' own orange warnings below already
    // use). Default's own pill shows just the matched contract's own NAME
    // as its label (no "Default: " caption, by request) and stays blue
    // either way -- the Tech Cover pill instead keeps a fixed, short
    // label ("Tech Cover Elite"/"Tech Cover Essentials", whichever one
    // was actually found) when a match IS found (full contract name moved
    // to the hover tooltip only, since real names here -- "Tech Cover
    // Elite - Managed Support Plan" -- are long enough to otherwise widen
    // the pill row a lot), but turns RED with the label "No Tech Cover
    // Contract" when NEITHER an active "Tech Cover Elite*" nor "Tech
    // Cover Essentials*" contract is found, by request -- same red
    // .client-summary-service-badge--no every other "not installed" pill
    // on this page already uses. A client with BOTH active at once (by
    // request, should never happen -- a client is only ever meant to be
    // on one tier) gets its own big red warning banner below instead of
    // just one quietly-wrong pill. Same 2 pills TC Elite Services shows
    // for every TC Elite client at once, by request (that page's own
    // Elite-only half of this rule, unchanged).
    const defaultContractTitle = activeContracts.defaultContractName ? `Default: ${activeContracts.defaultContractName}` : 'Default: None';
    const defaultContractPill = pillHtml('client-summary-service-badge--info', activeContracts.defaultContractName || 'None', defaultContractTitle, activeContracts.defaultContractUrl);

    const techCoverName = activeContracts.eliteContractName || activeContracts.essentialsContractName || null;
    const techCoverLabel = activeContracts.eliteContractName ? 'Tech Cover Elite' : activeContracts.essentialsContractName ? 'Tech Cover Essentials' : 'No Tech Cover Contract';
    const techCoverUrl = activeContracts.eliteContractName ? activeContracts.eliteContractUrl : activeContracts.essentialsContractUrl;
    const techCoverCls = techCoverName ? 'client-summary-service-badge--info' : 'client-summary-service-badge--no';
    const techCoverTitle = techCoverName
      ? `${techCoverLabel}: ${techCoverName}`
      : 'No active contract starting with "Tech Cover Elite" or "Tech Cover Essentials" was found.';
    const techCoverPill = pillHtml(techCoverCls, techCoverLabel, techCoverTitle, techCoverUrl);

    const contractPillsHtml = defaultContractPill + techCoverPill;

    const wrap = document.createElement('div');
    wrap.className = 'client-summary-service-badges';
    wrap.innerHTML = contractPillsHtml;

    if (installedServicesCache && installedServicesCache.companyId === companyId) {
      // Already fetched everything for this company this session (e.g. a
      // remount after navigating away and back) -- show instantly, no
      // "Loading..." message, no re-querying every vendor again.
      SERVICE_CHECKS.forEach(({ key }) => wrap.appendChild(pillElementForItem(installedServicesCache.items[key])));
    } else {
      installedServicesCache = null;
      const items = {};
      const loadingEl = document.createElement('span');
      loadingEl.className = 'status loading client-summary-service-checks-loading';
      loadingEl.textContent = 'Loading Service checks...';
      wrap.appendChild(loadingEl);

      let remaining = SERVICE_CHECKS.length;
      SERVICE_CHECKS.forEach(({ key, label }) => {
        fetchServiceItem(companyId, key, label).then((item) => {
          items[key] = item;
          wrap.insertBefore(pillElementForItem(item), loadingEl);
          remaining -= 1;
          if (remaining === 0) {
            loadingEl.remove();
            installedServicesCache = { companyId, items };
          }
        });
      });
    }

    if (!activeContracts.bothTechCoverTiersActive) return wrap;

    // Big red warning, by request -- a client should never be on both
    // Tech Cover tiers at once. Same solid-red/white-text/centered
    // convention Tickets' own "Overdue tickets" banner already uses for
    // an alarming count (.tickets-dashboard-overdue-banner), not a new
    // one-off style.
    const container = document.createElement('div');
    const banner = document.createElement('div');
    banner.className = 'client-summary-tech-cover-conflict-banner';
    banner.textContent = `Both Tech Cover Elite (${activeContracts.eliteContractName}) and Tech Cover Essentials (${activeContracts.essentialsContractName}) are active at once -- this client should only ever be on one tier.`;
    container.appendChild(banner);
    container.appendChild(wrap);
    return container;
  }

  // --- Recent Tickets ------------------------------------------
  function renderRecentTickets(tickets) {
    const section = document.createElement('div');
    section.innerHTML = `<h2 class="client-summary-section-heading">Recent Tickets <span class="inline-subtext">(${tickets.openCount} open, ${tickets.closedCount} closed in the last 7 days)</span></h2>`;

    if (tickets.recent.length === 0) {
      section.insertAdjacentHTML('beforeend', '<p class="status">No tickets to show.</p>');
      return section;
    }

    const wrap = document.createElement('div');
    wrap.className = 'resource-group';
    wrap.innerHTML = `
      <table>
        <thead><tr><th>Ticket #</th><th>Title</th><th>Status</th><th>Allocated</th><th>Last Activity</th></tr></thead>
        <tbody>
          ${tickets.recent
            .map(
              (t) => `
            <tr>
              <td class="ticket-number">${ticketLink(t)}</td>
              <td>${escapeHtml(t.title)}</td>
              <td>${statusCell(t)}</td>
              <td>${allocatedCell(t)}</td>
              <td class="ticket-number">${formatDateTime(t.lastActivityDate)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    section.appendChild(wrap);
    return section;
  }

  // Status 5 (Complete) green, status 20 (Billing - Contract) blue -- same
  // #16a34a/var(--accent) convention as .cell-flag-green/.cell-flag-blue
  // elsewhere on this dashboard; every open status stays plain text.
  function statusCell(t) {
    const flagClass = t.statusId === 5 ? ' class="cell-flag-green"' : t.statusId === 20 ? ' class="cell-flag-blue"' : '';
    return `<span${flagClass}>${escapeHtml(t.status)}</span>`;
  }

  function allocatedCell(t) {
    const primary = t.primaryResource ? escapeHtml(t.primaryResource) : '<span class="muted">--</span>';
    const secondary = t.secondaryResources && t.secondaryResources.length > 0
      ? `<span class="cell-subtext">${escapeHtml(t.secondaryResources.join(', '))}</span>`
      : '';
    return `${primary}${secondary}`;
  }

  // --- Security Alerts -------------------------------------------------
  // Confirmed the single slowest section on this page (SaaS Alerts' own API
  // has a documented real case of 60-70+ second responses, and this section
  // made several fresh, uncached calls to it on every page load) -- by
  // request, no longer auto-loads at all. Just the heading + a period
  // picker + "Show Summary" button; GET .../security-alerts is only ever
  // called when that button is clicked.
  const SECURITY_ALERTS_PERIODS = [
    { value: 'today', label: 'Today' },
    { value: '7days', label: 'Last 7 Days' },
    { value: '1month', label: 'Last Month' },
    { value: '1year', label: 'Last Year' },
  ];

  function renderSecurityAlerts(companyId) {
    const section = document.createElement('div');
    section.innerHTML = `
      <h2 class="client-summary-section-heading">Security Alerts</h2>
      <div class="client-summary-security-alerts-controls">
        <select class="client-summary-security-alerts-period">
          ${SECURITY_ALERTS_PERIODS.map((p) => `<option value="${p.value}"${p.value === '7days' ? ' selected' : ''}>${p.label}</option>`).join('')}
        </select>
        <button type="button" class="button-link button-link--small refresh-button--emphasis client-summary-security-alerts-button">Show Summary</button>
      </div>
      <div class="client-summary-security-alerts-result"></div>
    `;

    const periodSelect = section.querySelector('.client-summary-security-alerts-period');
    const button = section.querySelector('.client-summary-security-alerts-button');
    const resultEl = section.querySelector('.client-summary-security-alerts-result');

    button.addEventListener('click', async () => {
      button.disabled = true;
      periodSelect.disabled = true;
      resultEl.innerHTML = '<p class="status loading">Loading Security Alerts summary...</p>';
      try {
        const res = await fetch(`/api/client-summary/security-alerts?companyId=${companyId}&period=${encodeURIComponent(periodSelect.value)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        resultEl.innerHTML = '';
        resultEl.appendChild(renderSecurityAlertsResult(data));
      } catch (err) {
        resultEl.innerHTML = `<p class="status error">Error: ${escapeHtml(err.message)}</p>`;
      } finally {
        button.disabled = false;
        periodSelect.disabled = false;
      }
    });

    return section;
  }

  function renderSecurityAlertsResult(alerts) {
    if (!alerts.monitored) {
      const p = document.createElement('p');
      p.className = 'status';
      p.textContent = "This client isn't mapped to a SaaS Alerts customer.";
      return p;
    }

    const wrap = document.createElement('div');
    wrap.className = 'resource-group';
    if (alerts.totalCount === 0) {
      wrap.innerHTML = `<p class="status" style="margin: 0.75rem;">No medium/critical alerts from ${formatDate(alerts.periodStart)} to ${formatDate(alerts.periodEnd)}.</p>`;
      return wrap;
    }

    wrap.innerHTML = `
      <div class="resource-group-header">
        <span><strong>${alerts.totalCount}</strong> alert${alerts.totalCount === 1 ? '' : 's'} (<span class="cell-flag-red">${alerts.criticalCount} critical</span>, <span class="cell-flag-blue">${alerts.mediumCount} medium</span>) from ${formatDate(alerts.periodStart)} to ${formatDate(alerts.periodEnd)}</span>
      </div>
      <table>
        <thead><tr><th>Alert</th><th class="ticket-number">Count</th></tr></thead>
        <tbody>
          ${alerts.topEvents.map((e) => `<tr><td>${escapeHtml(e.name)}</td><td class="ticket-number">${e.count}</td></tr>`).join('')}
        </tbody>
      </table>
    `;
    return wrap;
  }

  // A load still in flight wins over a stale finished result -- see
  // loadInFlight's own comment up top.
  if (loadInFlight) setLoading(true);
  else if (lastData) render(lastData);

  // Plain popup-window Autotask link, same convention this page's own
  // invoice/ticket links (and every other Autotask/IT Glue link on this
  // dashboard) use -- UNLESS an IT Glue organisation also resolved for
  // this Client (data.itGlueOrgUrl), in which case this renders as a
  // data-name-menu link instead, by request ("clicking on the Client
  // Name title should give the options of opening in Autotask or IT
  // Glue"); renderHeader() below wires its actual click handler (a real
  // click position is needed to place the menu, which doesn't exist yet
  // at template-build time here). Same "only becomes a choice when
  // there's a real second option" rule the 2 contract pills below
  // already follow -- plain direct link when there's nothing to choose
  // between.
  function companyLink(data) {
    const label = escapeHtml(data.companyName);
    if (!data.companyUrl) return label;
    if (!data.itGlueOrgUrl) {
      return `<a class="client-summary-name-link" href="${escapeHtml(data.companyUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>`;
    }
    return `<a class="client-summary-name-link" href="${escapeHtml(data.companyUrl)}" data-name-menu="1">${label}</a>`;
  }

  // Wires the Client Name's own "Open in Autotask / Open in IT Glue"
  // choice, by request -- reuses app.js's own window.showNavContextMenu()
  // (the exact same small menu the sidebar's own right-click uses) rather
  // than building a second popup-menu implementation. Only present at all
  // when companyLink() above rendered the data-name-menu variant (both
  // URLs resolved); a no-op otherwise.
  function wireNameMenu(wrap, data) {
    const nameLink = wrap.querySelector('a[data-name-menu]');
    if (!nameLink) return;
    nameLink.addEventListener('click', (e) => {
      e.preventDefault();
      window.showNavContextMenu(e.clientX, e.clientY, [
        { label: 'Open in Autotask', onClick: () => window.open(data.companyUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
        { label: 'Open in IT Glue', onClick: () => window.open(data.itGlueOrgUrl, '_blank', 'noopener,noreferrer,width=1200,height=900') },
      ]);
    });
  }

  function contractLink(c) {
    const label = escapeHtml(c.contractName);
    if (!c.contractUrl) return label;
    return `<a href="${escapeHtml(c.contractUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>`;
  }

  // The 2 contract pills click through to their own matched contract in
  // Autotask, by request -- same real popup-window convention
  // contractLink() above already uses. Renders as a plain <span> (not
  // clickable) when there's no contract to link to -- the "None"/"No
  // Tech Cover Contract" case.
  function pillHtml(cls, text, title, url) {
    const safeText = escapeHtml(text);
    const safeTitle = escapeHtml(title);
    if (!url) return `<span class="client-summary-service-badge ${cls}" title="${safeTitle}">${safeText}</span>`;
    return `<a class="client-summary-service-badge ${cls}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="${safeTitle}" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${safeText}</a>`;
  }

  function ticketLink(t) {
    const label = escapeHtml(t.ticketNumber);
    if (!t.ticketUrl) return label;
    // A real popup window, not just a new tab -- specifying window features
    // (width/height/etc.) is what signals that to the browser. Same pattern
    // as Service Calls' own ticket links. target/rel kept as a fallback for
    // JS-disabled or a manual middle-click/right-click "open in new tab".
    return `<a href="${escapeHtml(t.ticketUrl)}" target="_blank" rel="noopener noreferrer" onclick="window.open(this.href, '_blank', 'noopener,noreferrer,width=1200,height=900'); return false;">${label}</a>`;
  }

  function formatDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString();
  }

  // Active Contracts' own End date, by request -- red when it's already
  // passed, flags a contract still showing "In Effect" (status 1) in
  // Autotask despite its own end date already lapsing. No end date at all
  // (open-ended contract) is never flagged -- nothing to compare.
  function isPastDate(iso) {
    if (!iso) return false;
    return new Date(iso).getTime() < Date.now();
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString();
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Classification + Active/Inactive after the name on every client-picker
  // list on this dashboard, by request -- same convention this page's own
  // header badge already uses for a single resolved client. Laid out as
  // three fixed-width columns (Name/Status/Classification) rather than one
  // run-on line, by request ("make them look like columns so they line up
  // nicely") -- see .client-match-list .link-button in styles.css, same
  // "button styled as a grid with literal column widths" convention
  // Classification Summary's own .bar-row buttons already use so every
  // row's columns land in the same place regardless of each row's own
  // content length.
  function matchLabelHtml(m) {
    const statusBadge = m.isActive ? '<span class="cell-flag-green">Active</span>' : '<span class="cell-flag-red">Inactive</span>';
    return `<span class="cml-name" title="${escapeHtml(m.companyName)}">${escapeHtml(m.companyName)}</span><span class="cml-status">${statusBadge}</span><span class="cml-classification">${m.classification ? escapeHtml(m.classification) : ''}</span>`;
  }
}
