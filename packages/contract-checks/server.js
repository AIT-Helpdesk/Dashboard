const express = require('express');
const { isDashboardAdmin } = require('@dashboard/shell/registry.js');
const {
  matchesWildcard,
  aestDayBoundsIso,
  getTicketUrl,
  getCompanyUrl,
  getClient,
  fetchByFieldIn,
  getPicklistLabels,
  resolveCompanyName,
  resolveSingleCompany,
  mapWithConcurrency,
  listAll,
  last12MonthKeys,
  monthKeysWindow,
} = require('@dashboard/autotask-client');
const { resolveOrganizationUrlByName } = require('@dashboard/itglue-client');
const {
  TOGGLE_FIELDS,
  setToggle,
  recordTicketActionOutcome,
  updateItemFields,
  listItemsRaw,
  listChangeEventsSince,
  listRecentlyCompleted,
  listRenewalsEligibleForBulkDone,
  getItemHistory,
  getToggleHistories,
  getHistoryCounts,
  listTemplates,
  getTemplate,
  setTemplate,
  getItem,
  listProductMappings,
  getSyncState,
} = require('./db.js');
const { findTicketsByNoteText } = require('./order-note-search.js');
const { runSync, PROCESS_TYPE, resolveTicketAutotaskIds } = require('./sync.js');

// Edit Template (below) is restricted to ADMIN_FULL_ACCESS (.env,
// packages/shell/registry.js), by request. Checked here again, not just
// in client.js's matching gate, since a client-side-only check is
// trivially bypassed by anyone hitting the API directly.

// True only for a request that reached this app AS localhost -- a direct
// dev hit (`npm start`, http://localhost:3000), never the real production
// domain, even though both ultimately land on this same Express process
// (a reverse proxy -- Caddy in production -- always sits in front either
// way). req.hostname reflects the ORIGINAL Host header the browser
// actually sent (via X-Forwarded-Host once `app.set('trust proxy', 1)` is
// in effect -- see auth.js), the same request-derived-host mechanism
// redirectUriFor()/stretyRedirectUriFor() rely on elsewhere in this app --
// so this naturally reads 'localhost' for a direct dev hit and the real
// domain in production, correctly, with zero configuration either way.
// Exact same helper/reasoning as Workshop's own isLocalDevRequest() in
// packages/workshop/server.js -- by request, nothing this page does
// should ever write to a real Autotask ticket when reached this way.
function isLocalDevRequest(req) {
  return req?.hostname === 'localhost';
}

// Saving a Ticket Note, by request, also closes out the real linked
// Autotask ticket: posts the note text as a real ticket note (title below)
// and sets the ticket's status to Complete. noteType/status are the exact
// values already confirmed safe for THIS Autotask tenant elsewhere in this
// codebase (packages/workshop/server.js's own TICKET_NOTE_TYPE/
// TICKET_NOTE_PUBLISH, and packages/completed-tickets/server.js's "status
// 5 = Complete") -- reused rather than re-verified, since the Autotask
// field-metadata endpoints (entityInformation) are returning 401 for this
// integration at the moment, so a fresh independent check isn't possible
// right now. "Internal & Co-Managed" is the closest confirmed-safe match
// this tenant has for "Internal" -- there's no plainer "Internal Only"
// option already confirmed working here (see Workshop's own comment on
// why it picked this value). Revisit if a stricter option turns out to
// exist and matters here.
// Two titles, by request -- "Write Note (Don't Close)" must be unmistakable
// in the ticket's own note list that the status was deliberately NOT
// touched, not just a shorter/differently-worded version of the close note.
const TICKET_NOTE_TITLE_CLOSING = 'Closing Ticket using Dashboard Contract Checks';
const TICKET_NOTE_TITLE_NOT_CLOSING = 'NOT Closing Ticket using Dashboard Contract Checks';
const TICKET_NOTE_TYPE = 3; // "Task Notes"
const TICKET_NOTE_PUBLISH = 4; // "Internal & Co-Managed"
const TICKET_STATUS_COMPLETE = 5;
// "Billing - Contract" -- the same confirmed status id this dashboard
// already relies on elsewhere (packages/strety-autotask-sync/metrics.js's
// own CLOSED_STATUSES, cross-referenced against packages/client-summary/
// server.js), not a fresh guess.
const TICKET_STATUS_BILLING_CONTRACT = 20;
// FIX BILLING / Needs Internal Update -- the "reopen ticket to..." choices
// on the ALL DONE untick confirmation, by request. Freshly verified (not
// reused from elsewhere) against this tenant's real live ticket status
// picklist (Tickets entityInformation/fields), which is reachable again --
// the 401 noted above for TICKET_NOTE_TYPE/TICKET_NOTE_PUBLISH was a
// temporary state at the time that comment was written, not a permanent
// block.
const TICKET_STATUS_FIX_BILLING = 50;
const TICKET_STATUS_NEEDS_INTERNAL_UPDATE = 15;
// The untick confirmation's own status choices, by request -- validated
// against this set server-side (not just left to whatever the client's
// fixed <select> happens to send) so a stray/tampered value can't set the
// ticket to an arbitrary status through this route.
const REOPEN_STATUS_CHOICES = [TICKET_STATUS_BILLING_CONTRACT, TICKET_STATUS_FIX_BILLING, TICKET_STATUS_NEEDS_INTERNAL_UPDATE];
const TICKET_STATUS_LABELS = {
  [TICKET_STATUS_BILLING_CONTRACT]: 'Billing - Contract',
  [TICKET_STATUS_FIX_BILLING]: 'FIX Billing',
  [TICKET_STATUS_NEEDS_INTERNAL_UPDATE]: 'Needs Internal Update',
};
const TICKET_NOTE_TITLE_REOPENING = 'Reopening Ticket using Dashboard Contract Checks';

// autotask-node's own Tickets.update()/patch() both PUT/PATCH to
// /Tickets/{id} -- confirmed directly against the real API this tenant
// returns a genuine 405 "does not support http method" for BOTH verbs at
// that path (not an auth/outage artifact -- reproduced through this exact
// route in production, twice, before this fix). Bypassing the library's
// own (apparently mismatched) Tickets entity entirely here, calling the
// underlying client.axios directly instead -- client.axios is the same
// authenticated axios instance the library itself uses internally
// (AutotaskClient exposes it as a public property), so this reuses the
// exact same auth/base-URL setup, just a different endpoint shape:
// Autotask's real, working convention for this tenant is PATCH to the bare
// COLLECTION endpoint with `id` in the body, not PATCH/PUT to /{entity}/{id}
// -- confirmed working in production for the Complete case.
async function setTicketStatus(ticketAutotaskId, status) {
  // Explicit logging on both sides, deliberately -- calling client.axios
  // directly (bypassing the library's own Tickets entity) also bypasses
  // whatever request logging that entity's executeRequest() wrapper
  // normally provides, confirmed against real logs: the note-posting call
  // (which DOES go through the library's own ticketNotes entity) logs a
  // full "Making request"/"Request completed" pair, this one logged
  // nothing at all either way -- no evidence of success OR failure. That
  // made a real incident impossible to diagnose after the fact.
  console.log(`Contract Checks: setting ticket ${ticketAutotaskId} to status ${status}...`);
  try {
    const client = await getClient();
    const res = await client.axios.patch('/Tickets', { id: ticketAutotaskId, status });
    console.log(`Contract Checks: ticket ${ticketAutotaskId} status update succeeded (HTTP ${res.status}).`);
    return { ok: true };
  } catch (err) {
    console.error(`Contract Checks: failed to update ticket ${ticketAutotaskId} to status ${status}:`, err.message);
    return { ok: false, error: err.message };
  }
}

// Reopening a ticket (unticking ALL DONE to any status other than "Leave as
// COMPLETE"), by request, leaves the same kind of note trail closing one
// does -- a reviewer looking at the ticket's own note history should be
// able to see it was reopened via this dashboard, by whom, when, and to
// what status, not just find the status changed with no explanation. No
// note for "Leave as COMPLETE" -- nothing actually changed on the ticket in
// that case, so there's nothing to describe.
async function postReopenNote(ticketAutotaskId, targetStatus, actor) {
  const client = await getClient();
  const statusLabel = TICKET_STATUS_LABELS[targetStatus] || `status ${targetStatus}`;
  const description = [
    `Ticket reopened -- status changed to ${statusLabel}.`,
    '',
    '-------------------------',
    `Reopened by: ${actor.name} -- ${new Date().toLocaleString()}`,
  ].join('\n');
  try {
    await client.ticketNotes.create(ticketAutotaskId, {
      title: TICKET_NOTE_TITLE_REOPENING,
      description,
      noteType: TICKET_NOTE_TYPE,
      publish: TICKET_NOTE_PUBLISH,
    });
    return { ok: true };
  } catch (err) {
    console.error(`Contract Checks: failed to post reopen note for ticket ${ticketAutotaskId}:`, err.message);
    return { ok: false, error: err.message };
  }
}

// Note-first, fail-closed -- same shape as postTicketNoteAndClose() below
// (if the note fails, don't even attempt the status change), so a reopened
// ticket never ends up with a real status change but no note explaining it.
// `req` is a trailing param used only for isLocalDevRequest() below --
// every real call site already has it in scope from its own route
// handler. `localDevSkipped: true` distinguishes this from a genuine
// success so recordTicketActionOutcome()'s own classification (both call
// sites, below) reports it honestly, not as a false "sent".
async function reopenTicketWithNote(ticketAutotaskId, targetStatus, actor, req) {
  if (isLocalDevRequest(req)) {
    return { ok: true, statusReverted: false, newStatus: targetStatus, notePosted: false, localDevSkipped: true };
  }
  const noteResult = await postReopenNote(ticketAutotaskId, targetStatus, actor);
  if (!noteResult.ok) {
    return { ok: false, statusReverted: false, newStatus: targetStatus, notePosted: false, error: `Note: ${noteResult.error}` };
  }
  const statusResult = await setTicketStatus(ticketAutotaskId, targetStatus);
  if (!statusResult.ok) {
    return { ok: false, statusReverted: false, newStatus: targetStatus, notePosted: true, error: `Status: ${statusResult.error}` };
  }
  return { ok: true, statusReverted: true, newStatus: targetStatus, notePosted: true };
}

// Best-effort is NOT the right shape here (unlike Workshop's fire-and-forget
// audit notes) -- this is a deliberate, consequential action the user is
// initiating (closing a real ticket), so it's awaited and its outcome
// reported back to the client rather than silently swallowed on failure.
// `bulkWithList` (array of strings, e.g. "T20260824.0006 (orders CH005820,
// CH005821)"), when non-empty, is a bulk-close (see POST /items/bulk-close
// below) -- adds a "Bulk Closed with:" line naming every OTHER TICKET
// closed in the same batch, by request, before the Closed by/timestamp
// line. Deliberately excludes the ticket this note is itself being posted
// to -- "closed WITH these others" reads oddly listing itself. `noteText`
// is either one order's own text (a single close, or a bulk order that's
// the only one on its ticket) or, when several selected orders share the
// same real ticket, POST /items/bulk-close pre-merges all of their own
// text into one string (each section headed "Order: <number>") before it
// ever reaches this function -- either way this function just posts
// whatever it's given as ONE note, never more than one per ticket.
// Which of the per-order checkboxes are ticked, by request -- named
// explicitly in the note so a reviewer can see what was actually confirmed
// without switching back to the dashboard. Only the ticked ones are listed
// (by request -- "no need to mention the unticked ones"); ALL DONE itself
// isn't in this list since it's the very toggle that's triggering the note.
const CHECK_FIELD_LABELS = {
  checked_contract: 'Checked Contract',
  m365_ok: 'M365 OK',
  tc_elite: 'TC ELITE',
  tc_ess: 'TC ESS',
  others: 'OTHERS',
};
function ticketChecksLine(row) {
  const ticked = Object.entries(CHECK_FIELD_LABELS)
    .filter(([field]) => row[`${field}_at`])
    .map(([, label]) => label);
  return ticked.length > 0 ? `Checks ticked: ${ticked.join(', ')}` : null;
}

// One order's own contribution to a ticket note: its Ticket Note text (or
// the same "(no note text)" fallback a blank one always got) plus which
// checkboxes are ticked on THAT order. `includeHeader` adds the "Order:
// <number>" line bulk-close needs when several orders share one note (see
// POST /items/bulk-close below) -- a single close passes false, since
// there's only ever one order in that note.
function orderNoteBody(item, { includeHeader }) {
  const parts = [];
  if (includeHeader) parts.push(`Order: ${item.order_number}`);
  parts.push(item.ticket_note || '(no note text)');
  const checksLine = ticketChecksLine(item);
  if (checksLine) parts.push(checksLine);
  return parts.join('\n');
}

// closeTicket (default true), by request -- "Write Note (Don't Close)" posts
// the same note, titled distinctly (see TICKET_NOTE_TITLE_NOT_CLOSING
// above), but deliberately skips the status change. That's a deliberate
// outcome, not a failure -- statusClosed simply stays false while ok stays
// true, so the existing "only alert the user on failure" logic on the
// client correctly stays quiet for it.
// `req` is a trailing param used only for isLocalDevRequest() below --
// every real call site (single toggle and bulk-close, both in server.js)
// already has it in scope from its own route handler. Checked before the
// single real network call this function makes (getClient()) -- a
// localhost/dev session never even authenticates against Autotask for
// this action, let alone writes to it. `localDevSkipped: true`
// distinguishes this from a genuine success so both call sites' own
// recordTicketActionOutcome() classification reports it honestly, not as
// a false "sent".
async function postTicketNoteAndClose(ticketAutotaskId, noteText, actor, bulkWithList = null, closeTicket = true, req) {
  if (isLocalDevRequest(req)) {
    return { ok: true, notePosted: false, statusClosed: false, error: null, localDevSkipped: true };
  }
  const client = await getClient();
  const result = { notePosted: false, statusClosed: false, error: null };

  // Who actually closed it (or noted it) and when, by request -- Autotask's
  // own note "created by" would otherwise just show this integration's own
  // API user, not the real staff member who clicked ALL DONE in the
  // dashboard, since the note is posted via a service account.
  const byLabel = closeTicket ? 'Closed by' : 'Noted by';
  const bulkLabel = closeTicket ? 'Bulk Closed with' : 'Bulk Noted with';

  const lines = [noteText || '(no note text)', '', '-------------------------'];
  if (bulkWithList && bulkWithList.length > 0) {
    lines.push(`${bulkLabel}: ${bulkWithList.join(', ')}`);
  }
  lines.push(`${byLabel}: ${actor.name} -- ${new Date().toLocaleString()}`);
  const description = lines.join('\n');

  try {
    await client.ticketNotes.create(ticketAutotaskId, {
      title: closeTicket ? TICKET_NOTE_TITLE_CLOSING : TICKET_NOTE_TITLE_NOT_CLOSING,
      description,
      noteType: TICKET_NOTE_TYPE,
      publish: TICKET_NOTE_PUBLISH,
    });
    result.notePosted = true;
  } catch (err) {
    console.error(`Contract Checks: failed to post ticket note for ticket ${ticketAutotaskId}:`, err.message);
    result.error = `Note: ${err.message}`;
    return { ok: false, ...result };
  }

  if (!closeTicket) {
    return { ok: true, ...result };
  }

  const statusResult = await setTicketStatus(ticketAutotaskId, TICKET_STATUS_COMPLETE);
  if (!statusResult.ok) {
    result.error = `Status: ${statusResult.error}`;
    return { ok: false, ...result };
  }
  result.statusClosed = true;

  return { ok: true, ...result };
}

// The plural mirror of calling postTicketNoteAndClose()/
// reopenTicketWithNote() once -- by request, an order's PO # can now
// link several tickets, and ALL DONE/reopen needs to act on every one of
// them, not just the first. `fn` is one of those two functions, already
// bound to everything except the ticket id (a plain arrow wrapping the
// call); every id gets its own independent attempt, in parallel. `ok`
// stays true only if EVERY ticket succeeded; on any failure, `error`
// names which ticket(s) failed and why, joined into one string -- the
// audit_log schema still has just one ticket_action_error column per
// toggle, so a partial failure needs to read as one specific message,
// not a generic "something failed".
async function applyToAllTickets(ticketIds, fn) {
  const results = await Promise.all(ticketIds.map((id) => fn(id)));
  const ok = results.every((r) => r.ok);
  const error = ok
    ? null
    : ticketIds
        .map((id, i) => (results[i].ok ? null : `Ticket ${id}: ${results[i].error}`))
        .filter(Boolean)
        .join('; ');
  return { ok, localDevSkipped: results.every((r) => r.localDevSkipped), error };
}

// snake_case DB row -> camelCase API shape. products_json is parsed back
// into the same {name, quantity} array shape Ingram Orders already uses on
// the wire, so the client's licensesCellHtml()-style rendering can be
// reused verbatim.
function shapeItem(row) {
  return {
    id: row.id,
    // Ingram's own order id (or, for a synthesized 'termination' row, a
    // SUBSCRIPTION id instead -- see sync.js's own comment on why those
    // share this column) -- exposed so the client can ask Ingram Orders'
    // existing /api/ingram-orders/detail route for this order's "copy for
    // ticket" text on demand, same id space that route already expects.
    sourceOrderId: row.source_order_id,
    processType: row.process_type,
    customerId: row.customer_id,
    orderNumber: row.order_number,
    orderType: row.order_type,
    clientName: row.client_name,
    status: row.status,
    creationDate: row.creation_date,
    provisioningDate: row.provisioning_date,
    pendingDate: row.pending_date,
    poNumber: row.po_number,
    poNumberManual: !!row.po_number_manual,
    ticketAutotaskId: row.ticket_autotask_id,
    // One entry per ticket number typed into PO # (any mix of
    // "&"/"-"/whitespace, see sync.js's own resolveTicketAutotaskIds()),
    // by request ("more than one ticket associated with an order") --
    // { ticketNumber, autotaskId }, autotaskId null for one that didn't
    // resolve. attachTicketDetails()/below mutates each entry in place
    // with its own status/title/clientName/url once fetched.
    // ticketAutotaskId above stays too, just as "the first resolved one",
    // for anything that hasn't been updated to this plural shape.
    ticketLinks: JSON.parse(row.ticket_autotask_ids_json || '[]'),
    // True when the CURRENT ticketLinks/PO # content above was written by
    // sync.js's own autoDiscoverTicketNumbers() -- found by searching
    // ticket notes for this order's own Ingram order number, rather than a
    // human typing a PO # in (po_number_manual) or Ingram's own raw PO #.
    // Drives ONLY the Autotask icon shown next to the Rewst icon in the
    // same PO # cell (client.js) -- by request, specifically NOT a second,
    // separate line of its own, since ticketLinks above already IS "the"
    // ticket either way.
    ticketAutoFound: !!row.ticket_auto_found,
    products: JSON.parse(row.products_json || '[]'),
    currentTotal: row.current_total,
    // {type: 'year'|'month', duration} -- a renewal order's own underlying
    // subscription.subscriptionPeriod (sync.js), null for every other
    // order_type. Lets the client reuse its own termType() helper, same
    // as Subscriptions Expiring already does.
    term: row.term_json ? JSON.parse(row.term_json) : null,
    checkedContractAt: row.checked_contract_at,
    checkedContractByName: row.checked_contract_by_name,
    infoQuestion: row.info_question,
    infoAnswer: row.info_answer,
    m365OkAt: row.m365_ok_at,
    m365OkByName: row.m365_ok_by_name,
    tcEliteAt: row.tc_elite_at,
    tcEliteByName: row.tc_elite_by_name,
    tcEssAt: row.tc_ess_at,
    tcEssByName: row.tc_ess_by_name,
    othersAt: row.others_at,
    othersByName: row.others_by_name,
    ticketNote: row.ticket_note,
    allDoneAt: row.all_done_at,
    allDoneByName: row.all_done_by_name,
  };
}

// Orders for these products are hidden entirely, by request -- not a
// toggleable filter, a permanent exclusion. Wildcard, not exact equality --
// confirmed against real synced data the actual name carries a trailing
// SKU/term qualifier that varies ("Windows 11 Home to Pro Upgrade for
// Microsoft 365 Business (NCE COM BAS PER 1TM)"), same "(NCE COM MTH)"-style
// suffix variance seen elsewhere in Ingram's own product names. Add more
// patterns here if another product turns out to be the same kind of noise.
const HIDDEN_PRODUCT_PATTERNS = ['Windows 11 Home to Pro Upgrade*'];
function hasHiddenProduct(o) {
  return (o.products || []).some((p) => HIDDEN_PRODUCT_PATTERNS.some((pattern) => matchesWildcard(p.name, pattern)));
}

// Mirrors packages/ingram-orders/server.js's buildReport() -- the same
// renewals/cancelled three-state gate (Show Renewals partial / Show ALL
// Renewals / Show Cancelled, including the nonRenewalClientIds trick for
// the partial mode) and client grouping, adapted to filter an array of
// already-synced local rows instead of live Ingram orders. showAllDone
// is the one gate Ingram Orders has no equivalent of (request #10) -- off
// by default, same "outer gate" shape as the others.
function buildResponse(items, { filterTerm, statusTerm, productTerm, includeRenewals, includeAllRenewals, includeCancelled, showAllDone, hideRenewalOrProcessingOnly }) {
  const nonRenewalClientIds = new Set();
  for (const o of items) {
    if (hasHiddenProduct(o)) continue;
    if (o.orderType === 'renewal') continue;
    if (!includeCancelled && o.status === 'cancelled') continue;
    if (statusTerm && !matchesWildcard(o.status || '', statusTerm)) continue;
    if (filterTerm && !matchesWildcard(o.clientName || '', filterTerm)) continue;
    nonRenewalClientIds.add(o.customerId);
  }

  const byClientMap = new Map();
  for (const o of items) {
    if (hasHiddenProduct(o)) continue;
    if (!showAllDone && o.allDoneAt) continue;
    if (o.orderType === 'renewal') {
      if (includeAllRenewals) {
        // include unconditionally
      } else if (includeRenewals && nonRenewalClientIds.has(o.customerId)) {
        // this client has another surviving order -- include the renewal too
      } else {
        continue;
      }
    }
    if (!includeCancelled && o.status === 'cancelled') continue;
    if (statusTerm && !matchesWildcard(o.status || '', statusTerm)) continue;
    if (filterTerm && !matchesWildcard(o.clientName || '', filterTerm)) continue;
    if (productTerm && !(o.products || []).some((p) => matchesWildcard(p.name, productTerm))) continue;

    const key = o.customerId || o.clientName || 'unknown';
    if (!byClientMap.has(key)) byClientMap.set(key, { customerId: o.customerId, clientName: o.clientName, orders: [] });
    byClientMap.get(key).orders.push(o);
  }

  // Client groups sorted alphabetically by request -- orders WITHIN a
  // client stay newest-first regardless (already true here for free:
  // db.js's listItemsRaw() selects with ORDER BY creation_date DESC, and
  // nothing above re-sorts, so push() above preserves that order).
  let byClient = [...byClientMap.values()]
    .map((g) => ({ ...g, count: g.orders.length }))
    .sort((a, b) => (a.clientName || '').localeCompare(b.clientName || ''));

  // Hide clients with only Type=Renewal or Status=Processing, by request --
  // a client with nothing BUT renewals/still-processing orders (among what's
  // already visible after every other filter above) has nothing actionable
  // to check right now, so the whole client group drops out. Applied after
  // every other gate (renewals/cancelled/status/product/ALL DONE), not
  // instead of them -- this only ever removes MORE, on top of what's
  // already been filtered per-order.
  if (hideRenewalOrProcessingOnly) {
    byClient = byClient.filter((g) => g.orders.some((o) => o.orderType !== 'renewal' && o.status !== 'processing'));
  }

  const matched = byClient.flatMap((g) => g.orders);
  const statusCounts = {};
  for (const o of matched) {
    const key = o.status || 'unknown';
    statusCounts[key] = (statusCounts[key] || 0) + 1;
  }

  return { totalCount: matched.length, statusCounts, byClient };
}

// Each client group's own "Open in Autotask / Open in IT Glue" choice on
// its header, by request -- same real resolveOrganizationUrlByName()/
// getCompanyUrl() pattern Client Summary and Client Activity already use
// for their own single-client header, just resolved for every distinct
// client group on this page instead of one already-known company. Unlike
// those two pages, there's no already-resolved Autotask company here to
// start from -- clientName/customerId both come from Ingram, not
// Autotask -- so the Autotask side also has to be resolved by name, via
// resolveSingleCompany()'s existing exact-companyName-match path (the
// same helper the interactive client-picker elsewhere on this dashboard
// uses, just treating anything other than a single unambiguous match as
// "couldn't resolve" rather than surfacing a picker). Best-effort and
// non-fatal either way: a name that doesn't match exactly in Autotask
// and/or IT Glue just leaves that client's name as plain text/a single
// link -- see companyLink()'s equivalent in client-summary/client.js for
// the same "only becomes a choice when there's a real second option"
// rule client.js here follows too. Cached per clientName -- Ingram's own
// customer name for a given client essentially never changes, and this
// page's own data refresh/"Check for more Orders" flow can re-request
// the same client group often.
const CLIENT_LINK_CACHE_TTL_MS = 60 * 60 * 1000;
const clientLinkCache = new Map(); // clientName -> { data: { companyUrl, itGlueOrgUrl }, expiresAt }

async function resolveClientLinks(client, clientName) {
  if (!clientName) return { companyUrl: null, itGlueOrgUrl: null };
  const cached = clientLinkCache.get(clientName);
  if (cached && Date.now() < cached.expiresAt) return cached.data;
  const [companyUrl, itGlueOrgUrl] = await Promise.all([
    resolveSingleCompany(client, clientName)
      .then((result) => (result.status === 'ok' ? getCompanyUrl(result.company.id) : null))
      .catch((err) => {
        console.error(`Contract Checks: Autotask company lookup failed for "${clientName}":`, err.message);
        return null;
      }),
    resolveOrganizationUrlByName(clientName).catch((err) => {
      console.error(`Contract Checks: IT Glue organization lookup failed for "${clientName}":`, err.message);
      return null;
    }),
  ]);
  const data = { companyUrl, itGlueOrgUrl };
  clientLinkCache.set(clientName, { data, expiresAt: Date.now() + CLIENT_LINK_CACHE_TTL_MS });
  return data;
}

// Mutates each group in `byClient` with its own companyUrl/itGlueOrgUrl --
// concurrency-limited the same conservative way every other per-item
// Autotask lookup on this dashboard is (mapWithConcurrency), since this is
// one more real lookup per DISTINCT client on the page, on top of whatever
// else a page load already does.
async function attachClientLinks(client, byClient) {
  await mapWithConcurrency(byClient, 3, async (group) => {
    const links = await resolveClientLinks(client, group.clientName);
    group.companyUrl = links.companyUrl;
    group.itGlueOrgUrl = links.itGlueOrgUrl;
  });
}

// Client/status/title for the ticket-number hover tooltip, by request --
// none of this is fetched anywhere else on this page (getTicketUrl() above
// just builds a URL from the known ticketAutotaskId, no ticket record
// lookup at all). Called AFTER buildResponse() with only the orders it's
// actually about to return, not the full pre-filter set -- fetching
// details for orders that got filtered out would be pure waste. One
// batched "id in [...]" query for every distinct linked ticket still
// visible, not one request per row. Cached for 5 minutes per ticket
// (short, deliberately -- unlike a note or a URL, a ticket's status is
// exactly the kind of thing that changes often and this tooltip's whole
// point is showing it accurately) so repeated page loads/refreshes in a
// short span don't redo the same work.
const TICKET_DETAILS_CACHE_TTL_MS = 5 * 60 * 1000;
const ticketDetailsCache = new Map(); // ticketAutotaskId -> { data, expiresAt }

// o.ticketLinks can now hold several entries, by request -- this fetches
// details for EVERY resolved one across every order (one batched query,
// same as before, just over the flattened/deduped id set), mutating each
// link object IN PLACE with its own status/title/clientName/url, rather
// than one scalar per order. o.ticketDateMismatch stays a single flag per
// order, by request ("the ? can appear just once") -- true if ANY of this
// order's linked tickets mismatches.
async function attachTicketDetails(orders) {
  const neededIds = [...new Set(orders.flatMap((o) => (o.ticketLinks || []).map((l) => l.autotaskId).filter((id) => id != null)))];
  if (neededIds.length === 0) return;

  const now = Date.now();
  const idsToFetch = neededIds.filter((id) => {
    const cached = ticketDetailsCache.get(id);
    return !cached || now >= cached.expiresAt;
  });

  if (idsToFetch.length > 0) {
    try {
      const client = await getClient();
      const [tickets, statusLabels] = await Promise.all([
        fetchByFieldIn(client.tickets, 'id', idsToFetch),
        getPicklistLabels(client.tickets, 'status'),
      ]);
      const companyIds = [...new Set(tickets.map((t) => t.companyID).filter((id) => id != null))];
      // Warms resolveCompanyName()'s own cache with bounded concurrency
      // first (same pattern Contract Services' server.js already uses),
      // rather than each ticket below awaiting its own company lookup one
      // at a time.
      await mapWithConcurrency(companyIds, 3, (id) => resolveCompanyName(client, id));
      for (const t of tickets) {
        ticketDetailsCache.set(t.id, {
          data: {
            title: t.title || null,
            status: statusLabels.get(t.status) || (t.status != null ? `Status ${t.status}` : null),
            clientName: t.companyID != null ? await resolveCompanyName(client, t.companyID) : null,
            createDate: t.createDate || null,
          },
          expiresAt: now + TICKET_DETAILS_CACHE_TTL_MS,
        });
      }
    } catch (err) {
      // Best-effort -- this tooltip is a nice-to-have, not something worth
      // failing the whole page load over. Orders whose ticket details
      // couldn't be fetched just fall back to whatever's already cached
      // (possibly nothing), same as any other cache miss.
      console.error('Contract Checks: failed to fetch ticket details for tooltip:', err.message);
    }
  }

  for (const o of orders) {
    if (!o.ticketLinks || o.ticketLinks.length === 0) continue;
    let anyMismatch = false;
    for (const link of o.ticketLinks) {
      if (link.autotaskId == null) continue;
      const cached = ticketDetailsCache.get(link.autotaskId);
      if (!cached) continue;
      link.status = cached.data.status;
      link.title = cached.data.title;
      link.clientName = cached.data.clientName;
      // The "?" icon (client.js) -- flags when a linked ticket's own
      // creation date is more than a day away from the ORDER's creation
      // date, a real sign this order's PO # might have resolved to the
      // wrong ticket (exactly the stale-subscription-PONumber issue
      // confirmed live this session). Deliberately skipped -- not just
      // hidden, not computed at all -- when poNumberManual is set: a
      // human already looked at this one and confirmed/corrected it, so
      // there's nothing left to flag.
      if (!o.poNumberManual && cached.data.createDate && o.creationDate) {
        const diffMs = Math.abs(new Date(cached.data.createDate).getTime() - new Date(o.creationDate).getTime());
        if (diffMs > 24 * 60 * 60 * 1000) anyMismatch = true;
      }
    }
    if (anyMismatch) o.ticketDateMismatch = true;
    // Singular fields kept too, from the FIRST linked ticket -- several
    // older features (the ticket-status warning banners in client.js,
    // Check Client's own read-only mirror) still read these scalars and
    // are out of scope for this change; they just see "the first ticket"
    // now instead of "the only ticket".
    const first = o.ticketLinks.find((l) => l.autotaskId != null);
    if (first) {
      o.ticketStatus = first.status;
      o.ticketTitle = first.title;
      o.ticketClientName = first.clientName;
    }
  }
}

// Flags an order's linked ticket as having a real "Rewst Automation"
// ticket note on it, by request (Contract Checks and Check Client both
// show a small icon in the PO # cell when true). Replaces the original
// "passed through 'Rewst - Stage Done' status at some point in its
// history" check, by request ("I think this is because we are check for
// the ticket passing through a Rewst related status. Please check for
// ticket note entries created by Rewst API and if found add the Rewst
// icon. Do this instead of the Status check"). Confirmed live: Rewst's own
// Autotask API user is a real Resource (firstName "Rewst", lastName
// "API", rewst.api@ambientit.com.au) -- every real automation note it
// creates carries this resource's id as TicketNotes.creatorResourceID
// (777 real notes confirmed live, every one titled "Rewst Automation").
//
// Unlike the old TicketHistory-based check (which Autotask's real API
// only allows filtering one ticket id at a time, confirmed: "you are
// required to supply one and only one ticketID equals filter" -- forcing
// one request per ticket, via mapWithConcurrency), TicketNotes CAN be
// filtered by many ticket ids in one batched query (fetchByFieldIn's own
// chunked 'in' filter) -- this is simpler AND faster, not just more
// accurate.
//
// Cached asymmetrically, deliberately -- a ticket note is append-only, so
// once a ticket is confirmed to have a Rewst Automation note that fact
// can never become false again (cached ~indefinitely, just for basic
// memory hygiene); a "no" result, by contrast, can genuinely change the
// moment Rewst next touches this ticket, so it's only cached briefly and
// gets rechecked periodically.
const REWST_FLAG_TRUE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REWST_FLAG_FALSE_CACHE_TTL_MS = 20 * 60 * 1000;
const rewstFlagCache = new Map(); // ticketAutotaskId -> { value: boolean, expiresAt }

// Resolved by name once per process (cached), not hardcoded, same
// "resolve by name, not a hardcoded id" convention this dashboard already
// follows elsewhere (e.g. getBillingCodeIdByName() in @dashboard/autotask-
// client).
let rewstApiResourceIdPromise = null;
function getRewstApiResourceId(client) {
  if (!rewstApiResourceIdPromise) {
    rewstApiResourceIdPromise = listAll(client.resources, [
      { op: 'eq', field: 'firstName', value: 'Rewst' },
      { op: 'eq', field: 'lastName', value: 'API' },
    ]).then((rows) => rows[0]?.id ?? null);
  }
  return rewstApiResourceIdPromise;
}

// Shared by attachRewstStageDoneFlags() below (the cached, batch-table
// version) and searchOrderNumber()'s own uncached one-off check (that
// route already does a fresh live query per click, so it has no cache of
// its own to populate). Returns the subset of `ticketIds` that have at
// least one real Rewst Automation note.
async function ticketIdsWithRewstNote(client, ticketIds) {
  if (ticketIds.length === 0) return new Set();
  const rewstResourceId = await getRewstApiResourceId(client);
  if (rewstResourceId == null) return new Set();
  const notes = await fetchByFieldIn(client.ticketNotes, 'ticketID', ticketIds, [{ op: 'eq', field: 'creatorResourceID', value: rewstResourceId }]);
  return new Set(notes.map((n) => n.ticketID));
}

async function attachRewstStageDoneFlags(orders) {
  const neededIds = [...new Set(orders.flatMap((o) => (o.ticketLinks || []).map((l) => l.autotaskId).filter((id) => id != null)))];
  if (neededIds.length === 0) return;

  const now = Date.now();
  const idsToFetch = neededIds.filter((id) => {
    const cached = rewstFlagCache.get(id);
    return !cached || now >= cached.expiresAt;
  });

  if (idsToFetch.length > 0) {
    try {
      const client = await getClient();
      const foundIds = await ticketIdsWithRewstNote(client, idsToFetch);
      for (const id of idsToFetch) {
        const hasRewst = foundIds.has(id);
        rewstFlagCache.set(id, { value: hasRewst, expiresAt: now + (hasRewst ? REWST_FLAG_TRUE_CACHE_TTL_MS : REWST_FLAG_FALSE_CACHE_TTL_MS) });
      }
    } catch (err) {
      // Best-effort, same reasoning as attachTicketDetails() above -- and
      // deliberately left OUT of the cache on failure (not cached as
      // false), so a transient error here doesn't get remembered as a
      // real "no" for the next 20 minutes.
      console.error('Contract Checks: failed to fetch Rewst Automation notes:', err.message);
    }
  }

  // True if ANY linked ticket has a Rewst Automation note, by request --
  // closing/working several tickets on one order is conceptually one
  // combined job, so one icon covers all of them rather than one per
  // ticket.
  for (const o of orders) {
    if (!o.ticketLinks || o.ticketLinks.length === 0) continue;
    if (o.ticketLinks.some((l) => l.autotaskId != null && rewstFlagCache.get(l.autotaskId)?.value)) o.hasRewstStageDone = true;
  }
}

// Mutates every one of shaped.ticketLinks with its own `url`.
// getTicketUrl() caches per id, so this only costs a real request the
// first time any given id is looked up.
async function attachTicketUrls(shaped) {
  for (const link of shaped.ticketLinks) {
    if (link.autotaskId != null) link.url = await getTicketUrl(link.autotaskId);
  }
}

// Pulled out of GET / below into its own function, by request -- so the new
// Check Client page (packages/check-client) can call this exact same
// DB-read-plus-enrichment step in-process (via router.loadEnrichedItems,
// attached below) instead of duplicating it. Behavior is unchanged from
// when this lived inline in the route -- getTicketUrl() caches across
// invocations (@dashboard/autotask-client), so this only costs a real
// request the first time any given ticketAutotaskId is looked up.
async function loadEnrichedItems(processType, sinceIso) {
  const rawRows = listItemsRaw(processType, sinceIso);
  const itemIds = rawRows.map((r) => r.id);
  const toggleHistories = getToggleHistories(itemIds);
  const historyCounts = getHistoryCounts(itemIds);

  return Promise.all(
    rawRows.map(async (row) => {
      const shaped = shapeItem(row);
      shaped.ticketUrl = row.ticket_autotask_id ? await getTicketUrl(row.ticket_autotask_id) : null;
      await attachTicketUrls(shaped);
      shaped.toggleHistory = toggleHistories[row.id] || {};
      shaped.historyCount = historyCounts[row.id] || 0;
      return shaped;
    })
  );
}

const router = express.Router();
router.use(express.json());

// Groups already-matched orders by client, same shape/sort buildResponse()
// itself produces for its own byClient -- shared so the Order # search
// path below returns something the client's existing rendering code
// (which only ever reads byClient/statusCounts/totalCount, never the
// filter pipeline that produced them) can display completely unchanged.
function groupByClient(matched) {
  const byClientMap = new Map();
  for (const o of matched) {
    const key = o.customerId || o.clientName || 'unknown';
    if (!byClientMap.has(key)) byClientMap.set(key, { customerId: o.customerId, clientName: o.clientName, orders: [] });
    byClientMap.get(key).orders.push(o);
  }
  const byClient = [...byClientMap.values()]
    .map((g) => ({ ...g, count: g.orders.length }))
    .sort((a, b) => (a.clientName || '').localeCompare(b.clientName || ''));
  const statusCounts = {};
  for (const o of matched) {
    const key = o.status || 'unknown';
    statusCounts[key] = (statusCounts[key] || 0) + 1;
  }
  return { totalCount: matched.length, statusCounts, byClient };
}

router.get('/', async (req, res) => {
  // Order # search ignores EVERY other filter/exclusion, by request (Dec
  // 2026, confirmed explicitly after asking: "Don't hide anything when
  // searching order #") -- including the Since/All Dates restriction (a
  // known order number should be findable regardless of when it was
  // created), so this is checked BEFORE the since/all validation below,
  // which would otherwise reject a request that (correctly, per the
  // client's own load()) sends nothing but orderNumber. This also means
  // hasHiddenProduct()'s own noise filter (normally applied everywhere
  // else on this page, unconditionally) is deliberately SKIPPED here --
  // a true "find this exact order, full stop" tool, nothing hides it.
  const orderNumberTerm = (req.query.orderNumber || '').trim();

  // "All" checkbox in the filter bar, by request -- no date restriction at
  // all, so "since" isn't required in this case (and is ignored if sent
  // anyway -- the checkbox also disables the Since input client-side).
  const allDates = req.query.all === 'true';
  const sinceDate = req.query.since;
  if (!orderNumberTerm && !allDates && (!sinceDate || !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate))) {
    return res.status(400).json({ error: 'Query param "since" is required in YYYY-MM-DD format (or pass all=true).' });
  }
  try {
    const processType = req.query.processType || PROCESS_TYPE;

    let totalCount, statusCounts, byClient, filterTerm, statusTerm, productTerm;
    let includeRenewals, includeAllRenewals, includeCancelled, showAllDone, hideRenewalOrProcessingOnly;

    if (orderNumberTerm) {
      const items = await loadEnrichedItems(processType, null); // unbounded -- ignores since/all entirely
      const matched = items.filter((o) => matchesWildcard(o.orderNumber || '', orderNumberTerm));
      ({ totalCount, statusCounts, byClient } = groupByClient(matched));
      // Reported back as "nothing excluded" -- true here, since every
      // one of these gates was skipped, not just defaulted.
      includeRenewals = true;
      includeAllRenewals = true;
      includeCancelled = true;
      showAllDone = true;
      hideRenewalOrProcessingOnly = false;
    } else {
      const startISO = allDates ? null : aestDayBoundsIso(sinceDate).startISO; // AEST midnight of the selected date, not UTC
      const items = await loadEnrichedItems(processType, startISO);

      filterTerm = req.query.client;
      statusTerm = req.query.status;
      productTerm = req.query.product;
      includeRenewals = req.query.includeRenewals === 'true';
      includeAllRenewals = req.query.includeAllRenewals === 'true';
      includeCancelled = req.query.includeCancelled === 'true';
      showAllDone = req.query.showAllDone === 'true';
      hideRenewalOrProcessingOnly = req.query.hideRenewalOrProcessingOnly === 'true';

      ({ totalCount, statusCounts, byClient } = buildResponse(items, {
        filterTerm,
        statusTerm,
        productTerm,
        includeRenewals,
        includeAllRenewals,
        includeCancelled,
        showAllDone,
        hideRenewalOrProcessingOnly,
      }));
    }
    // Only the orders actually being returned, by request -- see
    // attachTicketDetails()'s own comment for why this runs after
    // filtering, not before. Run together, not sequentially -- they hit
    // Autotask independently and don't depend on each other's results.
    // attachClientLinks() runs alongside them too -- it's scoped to
    // byClient's own groups, not the flattened orders, but is just as
    // independent of the other two.
    const client = await getClient();
    const visibleOrders = byClient.flatMap((g) => g.orders);
    await Promise.all([attachTicketDetails(visibleOrders), attachRewstStageDoneFlags(visibleOrders), attachClientLinks(client, byClient)]);

    res.json({
      asOf: new Date().toISOString(),
      sinceDate: orderNumberTerm || allDates ? null : sinceDate,
      allDates: orderNumberTerm ? true : allDates, // true here reflects reality -- the search was unbounded, not defaulted
      processType,
      orderNumberTerm: orderNumberTerm || null,
      filterTerm: filterTerm || null,
      statusTerm: statusTerm || null,
      productTerm: productTerm || null,
      includeRenewals,
      includeAllRenewals,
      includeCancelled,
      showAllDone,
      hideRenewalOrProcessingOnly,
      totalCount,
      statusCounts,
      byClient,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// "Mark Renewals as Done" popup's own data source -- see db.js's
// listRenewalsEligibleForBulkDone() for the eligibility rule (a renewal,
// not yet done, whose client has no other order at all in the synced
// dataset). Same shapeItem()/getTicketUrl()/attachTicketDetails()
// enrichment the main list already uses, so the popup's own warning-line
// logic (ticket status not "Billing - Contract") works the same way the
// existing bulk-close confirm dialog's warnings already do.
router.get('/renewals-eligible', async (req, res) => {
  try {
    const processType = req.query.processType || PROCESS_TYPE;
    const rows = listRenewalsEligibleForBulkDone(processType);
    const items = await Promise.all(
      rows.map(async (row) => {
        const shaped = shapeItem(row);
        shaped.ticketUrl = row.ticket_autotask_id ? await getTicketUrl(row.ticket_autotask_id) : null;
        await attachTicketUrls(shaped);
        return shaped;
      })
    );
    await attachTicketDetails(items);
    res.json({ items });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// The "Check for more Orders in IM" button (request #11).
router.post('/sync', async (req, res) => {
  try {
    const result = await runSync();
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// The "(IM: DD/MM/YYYY)" label next to "Hide Clients w/only Renewal &
// Pending", by request -- when sync.js (above, or the daily scheduled
// task -- see README/DEPLOYMENT.md) last actually ran, successfully or
// not, so a stale list is obvious at a glance rather than something you
// only find out by noticing nothing's changed. getSyncState() itself
// never fails (creates a fresh, all-null row on first call -- same
// bootstrap-row convention every other sync_state read already relies
// on), so lastRunAt is simply null until the very first sync this
// install has ever run.
router.get('/sync-state', (req, res) => {
  const state = getSyncState(PROCESS_TYPE);
  res.json({ lastRunAt: state.last_run_at || null });
});

// The "Change Report" popup, by request -- the real change HISTORY (which
// tick, when, and whether it actually wrote to Autotask), not a summary --
// see listChangeEventsSince()'s own comment in db.js for the full "since"-
// meaning/scoping story. `since` reuses the exact same required-YYYY-MM-DD
// + aestDayBoundsIso() validation GET / already applies to its own since
// param -- no "All" option here (unlike that route), since a report with
// no lower bound at all isn't a meaningful ask. One JSON object per audit
// event (not one per item) -- client.js groups/sorts these into Client ->
// Product -> individual events itself.
router.get('/change-report', async (req, res) => {
  const sinceDate = req.query.since;
  if (!sinceDate || !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate)) {
    return res.status(400).json({ error: 'Query param "since" is required in YYYY-MM-DD format.' });
  }
  try {
    const startISO = aestDayBoundsIso(sinceDate).startISO;
    const rows = listChangeEventsSince(PROCESS_TYPE, startISO);
    const events = rows.map((row) => ({
      auditId: row.audit_id,
      itemId: row.item_id,
      field: row.field,
      action: row.new_value ? 'on' : 'off', // same ON-if-new_value-set convention getToggleHistories() already uses
      changedAt: row.changed_at,
      changedByName: row.changed_by_name,
      ticketActionResult: row.ticket_action_result,
      ticketActionError: row.ticket_action_error,
      clientName: row.client_name,
      orderNumber: row.order_number,
      orderType: row.order_type,
      status: row.status,
      poNumber: row.po_number,
      products: JSON.parse(row.products_json || '[]'),
    }));
    res.json({ sinceDate, events });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// "Recently Terminated"/"Recently Renewed" links under the Terminating
// Annual/Terminating Monthly/Renewing Annual buttons, by request -- same
// `since` convention as Change Report above (a plain YYYY-MM-DD date,
// widened to a real AEST day boundary here via aestDayBoundsIso()), just
// windowing on when an item of the given order_type was actually marked
// ALL DONE rather than on audit_log events. orderType is 'termination' for
// both of the Terminating buttons (this page's own order data has no
// Annual/Monthly split the way Subscriptions Expiring's Autotask-sourced
// data above does) or 'renewal' for Renewing Annual.
router.get('/recently-completed', (req, res) => {
  const orderType = req.query.orderType;
  if (!['termination', 'renewal'].includes(orderType)) {
    return res.status(400).json({ error: 'Query param "orderType" must be "termination" or "renewal".' });
  }
  const sinceDate = req.query.since;
  if (!sinceDate || !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate)) {
    return res.status(400).json({ error: 'Query param "since" is required in YYYY-MM-DD format.' });
  }
  try {
    const startISO = aestDayBoundsIso(sinceDate).startISO;
    const items = listRecentlyCompleted(PROCESS_TYPE, orderType, startISO).map(shapeItem);
    res.json({ sinceDate, orderType, items });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// One checkbox, one toggle -- body { field, value }. field is validated
// against TOGGLE_FIELDS (checked_contract/m365_ok/tc_elite/tc_ess/others/
// all_done); setToggle() stamps or clears the date-time and always
// audits (see db.js's own comment on why, unlike Workshop's equipment
// checklist).
router.patch('/items/:id/toggle', async (req, res) => {
  const { field, value, closeTicket, reopenStatus } = req.body || {};
  if (!TOGGLE_FIELDS.includes(field)) {
    return res.status(400).json({ error: `field must be one of: ${TOGGLE_FIELDS.join(', ')}` });
  }

  // Validated up front, before setToggle() runs below -- rejecting a bad
  // reopenStatus AFTER the checkbox has already flipped in the DB would
  // leave the untick "successful" locally but the response reading as an
  // error, which is confusing. 'leave' means "leave the ticket as
  // COMPLETE" (by request) -- deliberately not sending any status change
  // at all, not the same as reopening it TO Complete.
  if (field === 'all_done' && !value && reopenStatus !== 'leave' && !REOPEN_STATUS_CHOICES.includes(Number(reopenStatus))) {
    return res.status(400).json({ error: `reopenStatus must be one of ${REOPEN_STATUS_CHOICES.join(', ')}, or "leave".` });
  }

  // Locked once ALL DONE is ticked, by request -- every OTHER checkbox
  // stops being editable until ALL DONE itself is unticked first. ALL DONE
  // is deliberately exempt from its own lock (otherwise there'd be no way
  // to ever unlock a row again). Checked here (not just left to the client
  // to grey out) so a stale page, or a direct API call, can't bypass it.
  if (field !== 'all_done') {
    const existing = getItem(Number(req.params.id));
    if (existing && existing.all_done_at) {
      return res.status(400).json({ error: 'Untick ALL DONE before changing any other checkbox on this order.' });
    }
  }

  const actor = { email: req.session.user.email, name: req.session.user.name };
  const { item: updated, auditLogId } = setToggle(Number(req.params.id), field, !!value, actor);
  if (!updated) return res.status(404).json({ error: 'Item not found.' });

  // Closing out the real Autotask ticket, by request -- moved here from
  // the Ticket Note save (see git history) to instead fire when ALL DONE
  // gets TICKED specifically (not unticked, and not any other toggle).
  // Posts whatever's currently saved in this item's own Ticket Note field
  // (not re-typed here -- ALL DONE is a plain checkbox, no text of its
  // own) -- skipped entirely (not an error) when there's no linked ticket,
  // same as before. `closeTicket` (default true unless explicitly false) is
  // the "Write Note (Don't Close)" option, by request -- ALL DONE still
  // gets ticked locally either way; only the real Autotask status change is
  // conditional.
  // Unticking ALL DONE, by request, asks which status to reopen the ticket
  // to (see reopenStatus validation above) instead of always sending it
  // back to "Billing - Contract" -- posts a reopen note (postReopenNote,
  // above) describing the action, then makes the status change
  // (reopenTicketWithNote) -- unlike the old behavior, which changed status
  // with no note at all. "Leave as COMPLETE" skips both the note and the
  // status change entirely -- a deliberate no-op, not a failure, so ok
  // stays true. Same skip-if-no-linked-ticket rule as the ticking-ON case.
  // updated.ticket_autotask_ids_json: PO # can now link several tickets,
  // by request -- every RESOLVED one of them (a not-found piece has no
  // autotaskId to act on) gets the note/close or reopen below, via
  // applyToAllTickets() above.
  const updatedTicketIds = JSON.parse(updated.ticket_autotask_ids_json || '[]')
    .map((l) => l.autotaskId)
    .filter((id) => id != null);
  let ticketAction = null;
  if (field === 'all_done' && updatedTicketIds.length > 0) {
    // Real incident, confirmed (by request -- Atho Group's Order
    // SO001384 / Ticket T20261012.0020: ALL DONE ticked locally, but the
    // real Autotask ticket never got the note/status change, with ZERO
    // trace anywhere). postTicketNoteAndClose()/reopenTicketWithNote()
    // only catch an Autotask HTTP failure (a clean rejection from the
    // note/status call itself) -- an unexpected throw anywhere else in
    // that path (getClient() itself failing, a transient network/auth
    // blip, ...) used to propagate straight out of this whole route
    // uncaught, past setToggle() above, which had ALREADY committed the
    // local checkbox a moment earlier. That left no audit trail at all
    // (ticket_action_result stays NULL -- indistinguishable from "no
    // linked ticket, nothing to send") and no clean response for the
    // client's own alert() to ever fire on. Caught here now so ANY
    // failure, not just an Autotask-side rejection, always ends up
    // recorded as a real 'failed' outcome with a real error message --
    // see the `if (ticketAction)` block below.
    try {
      if (value) {
        ticketAction = await applyToAllTickets(updatedTicketIds, (ticketId) =>
          postTicketNoteAndClose(ticketId, orderNoteBody(updated, { includeHeader: false }), actor, null, closeTicket !== false, req)
        );
      } else if (reopenStatus === 'leave') {
        ticketAction = { ok: true, statusReverted: false, statusLeftAsComplete: true };
      } else {
        ticketAction = await applyToAllTickets(updatedTicketIds, (ticketId) => reopenTicketWithNote(ticketId, Number(reopenStatus), actor, req));
      }
    } catch (err) {
      console.error(`Contract Checks: unexpected error during ticket action for item ${updated.id} (tickets ${updatedTicketIds.join(', ')}):`, err.message);
      ticketAction = { ok: false, error: err.message };
    }
  }

  // Stamps the real Autotask outcome onto the audit_log row setToggle()
  // already wrote above -- 'sent' (a real note/status change succeeded),
  // 'failed' (attempted, see ticketAction.error), 'skipped' (the "Leave as
  // COMPLETE" case above -- a deliberate non-send, not a failure),
  // 'local_dev_skipped' (isLocalDevRequest() -- also a deliberate
  // non-send, kept distinct from 'skipped' so the Change Report can tell
  // "chose not to reopen" apart from "never even attempted, this was a
  // dev session"). Left NULL (the no-op default) when there was nothing
  // to send at all (a non-all_done toggle, or all_done with no linked
  // ticket) -- by request, "whether it was written to Autotask" needs to
  // survive as a real report answer later (see Change Report below), not
  // just this response's own one-time ticketAction the client only ever
  // alert()s and forgets.
  if (ticketAction) {
    const result = ticketAction.localDevSkipped
      ? 'local_dev_skipped'
      : ticketAction.statusLeftAsComplete
        ? 'skipped'
        : ticketAction.ok
          ? 'sent'
          : 'failed';
    recordTicketActionOutcome(auditLogId, result, ticketAction.ok ? null : ticketAction.error);
  }

  res.json({ ok: true, ticketAction });
});

// Bulk close, by request -- client.js's row-selection checkboxes gate
// WHEN this fires (only once the last visible selected row's ALL DONE gets
// ticked), but every actual write happens here, server-side, all at once.
// Ticks ALL DONE for every item in the batch (each gets its own audit
// entry, same as an individual toggle), then for every item with a
// resolved ticket posts that item's OWN note (even if blank, same
// fallback as a single close) with a "Bulk Closed with:" line naming
// every OTHER ticket in the batch that also has one. Items without a
// resolved ticket still get ALL DONE ticked locally -- same
// skip-the-Autotask-part-only rule a single close already follows.
router.post('/items/bulk-close', async (req, res) => {
  const itemIds = Array.isArray(req.body?.itemIds) ? req.body.itemIds.map(Number).filter(Number.isInteger) : [];
  if (itemIds.length === 0) return res.status(400).json({ error: 'itemIds (a non-empty array) is required.' });
  // "Write Note (Don't Close)" (default true unless explicitly false), by
  // request -- one choice for the whole batch, since the confirm dialog
  // that produces it is only asked once per batch, not once per item.
  const closeTicket = req.body?.closeTicket !== false;

  const items = itemIds.map((id) => getItem(id)).filter(Boolean);
  if (items.length !== itemIds.length) return res.status(404).json({ error: 'One or more items were not found.' });

  const customerIds = new Set(items.map((i) => i.customer_id));
  if (customerIds.size > 1) {
    return res.status(400).json({ error: 'All selected items must belong to the same client.' });
  }

  const actor = { email: req.session.user.email, name: req.session.user.name };

  // Tick ALL DONE for every selected item regardless of ticket grouping --
  // each Ingram order is still its own row/record in this dashboard, with
  // its own independent audit trail, even when several of them share one
  // real Autotask ticket below. auditLogId tracked per item here so the
  // real Autotask outcome (only known once the ticket-grouped calls below
  // resolve) can be stamped onto the exact right audit_log row afterward --
  // same reasoning as the single-item toggle route above.
  const auditLogIdByItemId = new Map();
  for (const item of items) {
    const { auditLogId } = setToggle(item.id, 'all_done', true, actor);
    auditLogIdByItemId.set(item.id, auditLogId);
  }

  // Group by the REAL ticket, by request -- "sometimes the same ticket
  // number will be on several rows... merge the notes all into one note...
  // you only need to close each ticket once as well." One
  // postTicketNoteAndClose() call per DISTINCT ticket id, not one per
  // item, so a ticket shared by N orders gets exactly one merged note and
  // one status change, never N of each. An item linked to SEVERAL tickets
  // (by request, "more than one ticket associated with an order") lands
  // in every one of its own tickets' groups -- its own outcome is rolled
  // up across all of them afterward, not recorded once per group (see the
  // results loop below).
  const itemTicketIds = new Map(); // itemId -> ticket id[]
  const groupsByTicket = new Map(); // ticketId -> items[]
  const itemsWithoutTicket = [];
  for (const item of items) {
    // Only the RESOLVED ones -- a not-found piece has no autotaskId to
    // group/act on.
    const ticketIds = JSON.parse(item.ticket_autotask_ids_json || '[]')
      .map((l) => l.autotaskId)
      .filter((id) => id != null);
    itemTicketIds.set(item.id, ticketIds);
    if (ticketIds.length === 0) {
      itemsWithoutTicket.push(item);
      continue;
    }
    for (const ticketId of ticketIds) {
      if (!groupsByTicket.has(ticketId)) groupsByTicket.set(ticketId, []);
      groupsByTicket.get(ticketId).push(item);
    }
  }

  // "Bulk Closed with" now lists OTHER TICKETS in the batch (one entry per
  // distinct ticket, all its order numbers together), not one entry per
  // order -- orders sharing a ticket already show up together in that
  // ticket's own merged note via their own "Order:" headers, so repeating
  // them again in every other ticket's note would be redundant.
  const ticketLabels = [...groupsByTicket.entries()].map(([ticketId, groupItems]) => ({
    ticketId,
    label: `${groupItems[0].po_number} (order${groupItems.length > 1 ? 's' : ''} ${groupItems.map((i) => i.order_number).join(', ')})`,
  }));

  console.log(`Contract Checks: bulk-close starting for ${items.length} item(s) across ${groupsByTicket.size} ticket(s): ${items.map((i) => i.order_number).join(', ')}`);
  const ticketActionByTicketId = new Map();
  for (const [ticketId, groupItems] of groupsByTicket) {
    console.log(`Contract Checks: bulk-close processing ticket ${ticketId} (orders: ${groupItems.map((i) => i.order_number).join(', ')})...`);
    // Each order's own note content, prefixed with its own order number, by
    // request -- even a blank one still gets a "(no note text)" line under
    // its own header, same as a single close never silently drops an
    // order's section just because it had nothing typed. Each order's own
    // ticked checkboxes go under its own section too, not just once for the
    // whole ticket -- orders sharing a ticket can have different checks
    // ticked.
    const mergedNoteText = groupItems.map((i) => orderNoteBody(i, { includeHeader: true })).join('\n\n-------------------------\n\n');
    const bulkWithList = ticketLabels.filter((t) => t.ticketId !== ticketId).map((t) => t.label);
    // Same fix, same real incident, as the single-item toggle route's own
    // try/catch above -- an unexpected throw here used to abort this
    // WHOLE loop, leaving this ticket group AND every remaining one with
    // no audit_log outcome recorded at all, even though every item's ALL
    // DONE was already ticked locally up front (the setToggle() loop
    // above). Caught per-ticket-group now so one failure doesn't take
    // the rest of the batch down with it, and always ends up recorded.
    let ticketAction;
    try {
      ticketAction = await postTicketNoteAndClose(ticketId, mergedNoteText, actor, bulkWithList, closeTicket, req);
    } catch (err) {
      console.error(`Contract Checks: unexpected error during bulk-close ticket action for ticket ${ticketId}:`, err.message);
      ticketAction = { ok: false, error: err.message };
    }
    console.log(`Contract Checks: bulk-close result for ticket ${ticketId}:`, JSON.stringify(ticketAction));
    ticketActionByTicketId.set(ticketId, ticketAction);
  }

  // Rolls each item's own outcome up across EVERY one of its own tickets
  // (just one, for the common single-ticket case) -- ok only if all of
  // them succeeded; on any failure, error names which ticket(s) failed
  // and why, same aggregation shape as applyToAllTickets() above (the
  // single-toggle route's own equivalent), since the audit_log schema
  // still has just one ticket_action_error column per toggle.
  const results = [];
  for (const item of items) {
    const ticketIds = itemTicketIds.get(item.id);
    if (ticketIds.length === 0) {
      results.push({ itemId: item.id, orderNumber: item.order_number, ticketAction: null });
      continue;
    }
    const actions = ticketIds.map((id) => ticketActionByTicketId.get(id));
    const ok = actions.every((a) => a.ok);
    const localDevSkipped = actions.every((a) => a.localDevSkipped);
    const error = ok ? null : ticketIds.map((id, i) => (actions[i].ok ? null : `Ticket ${id}: ${actions[i].error}`)).filter(Boolean).join('; ');
    const ticketAction = { ok, localDevSkipped, error };
    const result = localDevSkipped ? 'local_dev_skipped' : ok ? 'sent' : 'failed';
    recordTicketActionOutcome(auditLogIdByItemId.get(item.id), result, ok ? null : error);
    results.push({ itemId: item.id, orderNumber: item.order_number, ticketAction });
  }
  console.log(`Contract Checks: bulk-close finished for ${items.length} item(s).`);

  res.json({ ok: true, results });
});

// The Info Q&A stamp + Ticket Note free-text fields -- body carries
// whichever of { infoQuestion, infoAnswer, ticketNote } is being saved.
router.patch('/items/:id', async (req, res) => {
  const body = req.body || {};

  // Locked once ALL DONE is ticked, by request -- same rule as the
  // checkbox toggle route above, scoped here to Info Q&A/Ticket Note only
  // (PO # correction stays allowed even on a done order -- fixing a wrong
  // ticket link isn't the kind of "still working on this order" edit ALL
  // DONE is meant to guard against).
  if ('infoQuestion' in body || 'infoAnswer' in body || 'ticketNote' in body) {
    const existing = getItem(Number(req.params.id));
    if (existing && existing.all_done_at) {
      return res.status(400).json({ error: 'Untick ALL DONE before changing Info or Ticket Note on this order.' });
    }
  }

  const fields = {};
  if ('infoQuestion' in body) fields.infoQuestion = body.infoQuestion ? String(body.infoQuestion).trim() : null;
  if ('infoAnswer' in body) fields.infoAnswer = body.infoAnswer ? String(body.infoAnswer).trim() : null;
  if ('ticketNote' in body) fields.ticketNote = body.ticketNote ? String(body.ticketNote).trim() : null;
  // Manually editing the PO # (Ticket #), by request -- re-resolves the
  // linked Autotask ticket the same way sync.js's own syncOneOrder() does,
  // so a correction here also fixes the ticket link, not just the display
  // text. async route -- this is a real Autotask lookup, not a DB read.
  if ('poNumber' in body) {
    fields.poNumber = body.poNumber ? String(body.poNumber).trim() : null;
    // Plural, by request ("more than one ticket associated with an
    // order") -- resolveTicketAutotaskIds() parses every ticket number
    // out of the field (any mix of "&"/"-"/whitespace) and resolves each
    // independently, same as sync.js's own syncOneOrder() now does. The
    // FULL list is kept (autotaskId null entries included) -- db.js
    // stores the whole thing, so client.js can still flag exactly WHICH
    // typed piece didn't resolve.
    fields.ticketLinks = await resolveTicketAutotaskIds(fields.poNumber);
  }

  const actor = { email: req.session.user.email, name: req.session.user.name };
  const updated = updateItemFields(Number(req.params.id), fields, actor);
  if (!updated) return res.status(404).json({ error: 'Item not found.' });
  res.json({ ok: true });
});

// Full audit trail for one item -- every toggle (ON and OFF) and every
// text-field edit, most recent first. Powers the shared History modal
// (packages/shell/public/styles.css's .history-modal-*, same pattern
// packages/workshop/client.js's openHistoryModal() already uses).
router.get('/items/:id/history', (req, res) => {
  const history = getItemHistory(Number(req.params.id)).map((h) => ({
    field: h.field,
    oldValue: h.old_value,
    newValue: h.new_value,
    changedAt: h.changed_at,
    changedByName: h.changed_by_name,
  }));
  res.json({ history });
});

// "Search Order Number" -- by request, replaces the Order # cell's old
// click action ("copy this order's ticket details" -- see client.js's own
// former copyOrderTicket()). Given this order's own Ingram order number
// (e.g. "CH005960"), finds every real Autotask ticket that mentions it --
// in the ticket's own TITLE, in a TicketNote's description, or in a
// TimeEntry's summaryNotes/internalNotes -- dated on or after the 1st of
// LAST calendar month (AEST), by request.
//
// Pulled out of the route below into its own function (same "testable
// without spinning up Express/auth" convention @dashboard/tc-essentials-
// seat-check's own router.buildReport uses) -- confirmed live this way
// before ever being wired to the route.
//
// TicketNotes only -- by request ("the order number will never appear in
// the title or the description. It will be in a tech note"), dropping an
// earlier draft's Tickets.title and TimeEntries search branches entirely
// rather than keeping them as unused dead weight. Not narrowed to one
// specific noteType code either -- the real confirmed match for a live
// order (CH005960) turned out to carry this account's own noteType 2
// ("Task Detail" is how this account's picklist itself labels it, not
// literally "Tech Note" -- confirmed live), so matching on
// TicketNotes.description alone, regardless of noteType, is what actually
// finds it.
async function searchOrderNumber(orderNumber) {
  const client = await getClient();
  // last12MonthKeys()'s own last entry is the current (partial) month --
  // one before that is "last calendar month"; monthKeysWindow()'s own
  // windowStart is AEST midnight on the 1st of it, as a UTC ISO instant.
  const lastMonthKey = last12MonthKeys().at(-2);
  const { windowStart } = monthKeysWindow([lastMonthKey]);

  // Same query sync.js's own per-order auto-discovery uses (order-note-
  // search.js), so the interactive popup and the automatic sync-time
  // discovery can never quietly drift apart on what counts as a match.
  const resolved = await findTicketsByNoteText(client, orderNumber, windowStart);
  const tickets =
    resolved.length > 0
      ? await (async () => {
          // Rewst Rooster icon, by request -- same ticketIdsWithRewstNote()
          // check attachRewstStageDoneFlags() uses for the main table, just
          // uncached here (this route already does a fresh live query per
          // click, so there's no existing cache to populate or read).
          const rewstTicketIds = await ticketIdsWithRewstNote(client, resolved.map((t) => t.id));
          const result = await Promise.all(
            resolved.map(async (t) => ({
              id: t.id,
              ticketNumber: t.ticketNumber,
              title: t.title,
              url: await getTicketUrl(t.id),
              hasRewstStageDone: rewstTicketIds.has(t.id),
            }))
          );
          result.sort((a, b) => (a.ticketNumber || '').localeCompare(b.ticketNumber || ''));
          return result;
        })()
      : [];

  return { orderNumber, windowStart, tickets };
}

router.get('/search-order-number', async (req, res) => {
  const orderNumber = (req.query.orderNumber || '').trim();
  if (!orderNumber) return res.status(400).json({ error: 'Query param "orderNumber" is required.' });
  try {
    res.json(await searchOrderNumber(orderNumber));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// DB-backed canned text ("Get Note Template"/"Edit Template" in the Ticket
// Note popup, client.js) -- see db.js's own comment on templates for why
// this exists (a real Autotask feature this replaced has no REST API).

// Key/name/last-updated for every template, no content -- for a future
// picker once a second template exists (only 'ticket_note' today). Not
// used by the client yet.
router.get('/templates', (req, res) => {
  res.json({
    templates: listTemplates().map((t) => ({ key: t.key, name: t.name, updatedAt: t.updated_at, updatedByName: t.updated_by_name })),
  });
});

router.get('/templates/:key', (req, res) => {
  const template = getTemplate(req.params.key);
  if (!template) return res.status(404).json({ error: 'Template not found.' });
  res.json({ key: template.key, name: template.name, content: template.content, updatedAt: template.updated_at, updatedByName: template.updated_by_name });
});

router.patch('/templates/:key', (req, res) => {
  if (!isDashboardAdmin(req)) {
    return res.status(403).json({ error: 'Editing the note template is restricted to Amber for now.' });
  }
  const { name, content } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'name (a non-empty string) is required.' });
  if (typeof content !== 'string') return res.status(400).json({ error: 'content (a string) is required.' });
  const actor = { email: req.session.user.email, name: req.session.user.name };
  const template = setTemplate(req.params.key, { name: name.trim(), content }, actor);
  res.json({ key: template.key, name: template.name, content: template.content, updatedAt: template.updated_at, updatedByName: template.updated_by_name });
});

// Attached to the router (a function, so it can carry extra named
// properties) rather than changed on module.exports itself -- the shell
// still needs `require('./server.js')` to BE the router it mounts. Lets the
// new Check Client page (packages/check-client) call this exact same
// item-loading + filter/group logic in-process, instead of duplicating it
// or making an HTTP round-trip back into this same server.
router.loadEnrichedItems = loadEnrichedItems;
router.buildResponse = buildResponse;
// Lets Check Client's own /orders route add the same Rewst - Stage Done
// icon flag, and the same ticket-details enrichment (client/status/title/
// createDate -- the last of which now also drives the "?" date-mismatch
// icon), to its own results, by request -- it calls loadEnrichedItems/
// buildResponse above directly too, bypassing this file's own GET / route
// (and therefore never running either of these on its own).
router.attachRewstStageDoneFlags = attachRewstStageDoneFlags;
router.attachTicketDetails = attachTicketDetails;
// Lets Check Client's own Microsoft 365 Tenancy section (packages/
// check-client) match each subscribed SKU against this package's own
// product_mappings reference table (see db.js) for a friendly product
// name, same in-process reuse pattern as the two lines above.
router.listProductMappings = listProductMappings;
// Exposed for direct in-process testing (confirmed live this way before
// ever being wired to the route below it), same convention as the others
// on this router.
router.searchOrderNumber = searchOrderNumber;

module.exports = router;
