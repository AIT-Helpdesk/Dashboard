const axios = require('axios');

// App-only Microsoft Graph access to ONE shared mailbox (the Helpdesk
// mailbox) -- same token-cache shape as packages/invoice-intake/
// graph-mailbox-client.js's own getToken() (60s refresh-ahead), but a
// SEPARATE Entra app registration/credentials from every other
// integration here. Mail.ReadWrite, application permission, admin-
// consented, and scoped to exactly this one mailbox via an Exchange
// Online Application Access Policy -- see README.md "Setup". ReadWrite
// (not just Read) was granted ahead of need, for the planned move-to-
// folder function (see README.md "Future phase") -- but this file still
// exports no write function at all yet, so nothing in this package
// actually uses that half of the grant today.
//
// Why app-only instead of the dashboard's own sign-in app's delegated
// Graph token (the way Voice Scheduler reads/writes calendars):
// considered and reverted, Dec 2026 (see packages/shell/auth.js's own
// comment on this). A delegated Mail.Read permission can't be scoped to
// one mailbox -- it grants a token that can read whatever mailbox the
// SIGNED-IN person personally has Exchange permission on, which widens
// every technician's sign-in into "can read any mailbox they have access
// to" rather than "can read the Helpdesk mailbox." App-only + an Exchange
// Application Access Policy is the only mechanism that hard-scopes this
// to exactly one mailbox, independent of any individual's own Exchange
// permissions.
const {
  AZURE_HELPDESK_MAILBOX_CLIENTID: CLIENT_ID,
  AZURE_HELPDESK_MAILBOX_VALUE: CLIENT_SECRET,
  AZURE_HELPDESK_MAILBOX_TENANT: TENANT_ID,
  HELPDESK_MAILBOX: MAILBOX,
  // The Filing tab's own mailbox ("Autotask Ticket", at.ticket@ambientit.com.au,
  // Dec 2026) -- same app/credentials as MAILBOX above, a SECOND Exchange
  // Application Access Policy entry (same AppId, see README.md), its own
  // closed-over module constant. Same discipline as MAILBOX itself: every
  // function below that touches this mailbox takes no mailbox parameter
  // from outside this file.
  AUTO_ATTACH_MAILBOX,
  // The Filing tab's second source mailbox ("Autotask Ticket - Close",
  // Dec 2026) -- unlike MAILBOX/AUTO_ATTACH_MAILBOX above, this one has NO
  // Exchange Application Access Policy at all (confirmed live, Dec 2026:
  // Get-ApplicationAccessPolicy only ever listed the Helpdesk mailbox's
  // own entry, never one for AUTO_ATTACH_MAILBOX or this). Delegated-token
  // only, via a real Exchange "Full Access" mailbox permission grant on
  // the signed-in technician(s) -- see this package's README.md.
  AT_CLOSE_MAILBOX,
} = process.env;

function helpdeskMailboxConfigured() {
  return !!(CLIENT_ID && CLIENT_SECRET && TENANT_ID && MAILBOX);
}

function autoAttachMailboxConfigured() {
  return !!(CLIENT_ID && CLIENT_SECRET && TENANT_ID && AUTO_ATTACH_MAILBOX);
}

function atCloseMailboxConfigured() {
  return !!AT_CLOSE_MAILBOX;
}

let tokenCache = null; // { token, expiresAt }
async function getToken() {
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const res = await axios.post(
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
    new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  tokenCache = { token: res.data.access_token, expiresAt: Date.now() + (res.data.expires_in - 60) * 1000 };
  return tokenCache.token;
}

// MAILBOX is a closed-over module constant read from process.env ONCE at
// require time -- every function below builds its URL from it directly.
// Nothing in this file (or server.js, which never imports/reads it any
// other way) takes a mailbox address as a parameter or from a request, so
// there is no code path anywhere in this package that can ask Graph for a
// different mailbox, by construction -- the same "never accept the
// resource from the caller" discipline packages/voice-scheduler/server.js's
// own create-event route already follows for whose calendar gets written.
// This is a second, independent backstop to the Exchange Application
// Access Policy above, not a replacement for it: that policy is what
// stops the credential itself from reaching any OTHER mailbox even if
// this code were compromised or rewritten; this is what stops this
// package's own code from ever being asked to.
//
// baseUrlForMailbox() is the one shared place that actually builds a
// Graph base URL from an address -- private (not exported), and only
// ever called below with one of the two closed-over constants above
// (MAILBOX or AUTO_ATTACH_MAILBOX), never with anything a caller
// supplies, so the "no code path accepts a mailbox from outside this
// file" property above still holds: the exported surface is still one
// zero-argument function per mailbox (baseUrl() / the AUTO_ATTACH_*
// functions below), this just avoids duplicating every Graph call
// underneath them twice.
function baseUrlForMailbox(mailboxAddress) {
  return `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailboxAddress)}`;
}
function baseUrl() {
  return baseUrlForMailbox(MAILBOX);
}

// EVERY Inbox item, newest first (by request, Dec 2026: "Show all
// emails, not just 100") -- pages through @odata.nextLink until
// exhausted, same unbounded-loop shape packages/invoice-intake/
// graph-mailbox-client.js's own listQualifyingMessages() already uses
// for this same mailbox's Inbox. $top=50 per page keeps each response a
// reasonable size; there's no cap on how many pages it follows. $expand
// inlines each message's attachment names in the same call so the
// dashboard's Attached column needs no second round-trip per message --
// worth knowing if this mailbox's Inbox ever grows very large, since
// that means every message's attachment list is fetched on every load,
// not just the first page's.
//
// internetMessageId (the RFC 5322 Message-ID header) is selected
// alongside the real Graph `id` for one reason, by request (Dec 2026):
// Graph's own `id` is folder-scoped -- Exchange's underlying item
// identifier changes whenever a message moves between folders (Graph's
// move response below carries a brand-new id, which this package never
// reuses afterward) -- so anything meant to survive a move (server.js's
// own message_who table) is keyed on internetMessageId instead, which is
// part of the message's content, not its storage location, and so stays
// identical across a move.
async function listInboxMessages() {
  const token = await getToken();
  let url =
    `${baseUrl()}/mailFolders/inbox/messages` +
    `?$top=50&$orderby=receivedDateTime desc` +
    `&$select=id,internetMessageId,importance,receivedDateTime,from,subject,hasAttachments,categories,flag` +
    `&$expand=attachments($select=id,name,size,isInline,contentType)`;
  const all = [];
  while (url) {
    const res = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });
    all.push(...res.data.value);
    url = res.data['@odata.nextLink'] || null;
  }
  return all;
}

// Junk Mail tab (by request, Dec 2026: "let's see if we can display the
// Junk Mail on a new Tab") -- same shared mailbox/app-only credential as
// listInboxMessages() above, just Graph's own well-known "junkemail"
// folder instead of "inbox". Read-only for now (no move/categories/flag
// support yet, unlike the real Inbox), so the select list stays minimal.
async function listJunkMessages() {
  const token = await getToken();
  let url =
    `${baseUrl()}/mailFolders/junkemail/messages` +
    `?$top=50&$orderby=receivedDateTime desc` +
    `&$select=id,internetMessageId,receivedDateTime,from,toRecipients,subject,hasAttachments`;
  const all = [];
  while (url) {
    const res = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });
    all.push(...res.data.value);
    url = res.data['@odata.nextLink'] || null;
  }
  return all;
}

// Junk Mail tab's own action buttons (by request, Dec 2026). Confirmed
// live research before building any of this (Dec 2026): Graph has NO
// API at all for a mailbox's Safe/Blocked Senders list -- that's
// EWS/Exchange Online PowerShell only, so "Block Sender"/"Block Domain"
// below use an Inbox Rule (messageRule) instead, the closest real Graph
// equivalent -- and the old markAsJunk/markAsNotJunk actions are
// retired (dead since Dec 30 2025); reportMessage is their replacement.

// "Set as Not Junk" -- moves the message back to Inbox and reports it to
// Exchange's own junk filtering as not-junk in one call.
async function reportJunkMessageNotJunk(messageId) {
  const token = await getToken();
  await axios.post(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}/reportMessage`,
    { ReportAction: 'notJunk', IsMessageMoveRequested: true },
    { headers: { Authorization: `Bearer ${token}` } }
  );
}

let junkFolderIdCache = null;
async function resolveJunkFolderId() {
  if (junkFolderIdCache && Date.now() < junkFolderIdCache.expiresAt) return junkFolderIdCache.id;
  const token = await getToken();
  const res = await axios.get(`${baseUrl()}/mailFolders/junkemail?$select=id`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  junkFolderIdCache = { id: res.data.id, expiresAt: Date.now() + FOLDER_ID_CACHE_TTL_MS };
  return junkFolderIdCache.id;
}

// Shared by blockJunkSender/blockJunkDomain below -- same action either
// way (move future matching mail to Junk Email, by request, Dec 2026),
// just a different condition. `sequence` has to be unique/ascending
// across this mailbox's existing rules, so it's computed fresh each
// time rather than hardcoded.
async function createJunkBlockRule(displayName, conditions) {
  const [token, junkFolderId] = await Promise.all([getToken(), resolveJunkFolderId()]);
  const existing = await axios.get(`${baseUrl()}/mailFolders/inbox/messageRules?$select=sequence`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const maxSequence = (existing.data.value || []).reduce((max, r) => Math.max(max, r.sequence || 0), 0);
  await axios.post(
    `${baseUrl()}/mailFolders/inbox/messageRules`,
    {
      displayName: displayName.slice(0, 255),
      sequence: maxSequence + 1,
      isEnabled: true,
      conditions,
      actions: { moveToFolder: junkFolderId },
    },
    { headers: { Authorization: `Bearer ${token}` } }
  );
}

async function blockJunkSender(address) {
  await createJunkBlockRule(`Block sender: ${address}`, { fromAddresses: [{ emailAddress: { address } }] });
}

async function blockJunkDomain(domain) {
  // No dedicated "sender domain" condition in Graph's messageRule --
  // senderContains is the closest real equivalent (a substring match
  // against the From address), confirmed live research before building.
  await createJunkBlockRule(`Block domain: ${domain}`, { senderContains: [`@${domain}`] });
}

// "Also delete the current one" (by request, Dec 2026) -- a plain move
// to Deleted Items, same proven /move call shape as
// restoreMessageToInbox() above, not Graph's generic DELETE verb (whose
// exact behaviour here wasn't independently confirmed).
async function deleteJunkMessage(messageId) {
  const token = await getToken();
  await axios.post(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: 'deleteditems' },
    { headers: { Authorization: `Bearer ${token}` } }
  );
}

// Hex approximation per Graph preset slot -- Microsoft documents the NAME
// each preset maps to (Office.js's CategoryColor enum: preset0=Red,
// preset1=Orange, ... preset24=DarkCranberry -- confirmed live, Dec 2026,
// https://learn.microsoft.com/en-us/javascript/api/outlook/office.mailboxenums.categorycolor)
// but explicitly does NOT publish a fixed hex per name -- the docs say
// the rendered colour varies by Outlook client. So the NAME is
// authoritative (this is what fixes the earlier screenshot-guessing
// problem: which category has which colour SLOT is now real data, not a
// guess), but each hex below is still a reasonable approximation of that
// named colour, not an official value.
const PRESET_COLOR_HEX = {
  preset0: '#e81123', // Red
  preset1: '#f7630c', // Orange
  preset2: '#986f0b', // Brown
  preset3: '#fff100', // Yellow
  preset4: '#107c10', // Green
  preset5: '#00b7c3', // Teal
  preset6: '#7a7a3a', // Olive
  preset7: '#0078d7', // Blue
  preset8: '#b4009e', // Purple
  preset9: '#c30052', // Cranberry
  preset10: '#647687', // Steel
  preset11: '#4c5b68', // Dark Steel
  preset12: '#7a7574', // Gray
  preset13: '#5d5a58', // Dark Gray
  preset14: '#1d1d1d', // Black
  preset15: '#a80000', // Dark Red
  preset16: '#da3b01', // Dark Orange
  preset17: '#4d3a00', // Dark Brown
  preset18: '#9b8200', // Dark Yellow
  preset19: '#004b1c', // Dark Green
  preset20: '#005b70', // Dark Teal
  preset21: '#4a5100', // Dark Olive
  preset22: '#002050', // Dark Blue
  preset23: '#32145a', // Dark Purple
  preset24: '#6e0632', // Dark Cranberry
};

// The "strict guidelines" themselves (by request, Dec 2026): a FIXED
// catalog of move destinations, configured by an admin via one env var
// (HELPDESK_MOVE_TO_FOLDERS), never a freeform folder name typed
// anywhere client-side or server-side at request time. server.js's own
// POST /messages/:id/move only ever accepts a `key` from this exact
// list, so there is no code path that can move a message anywhere this
// list doesn't name.
//
// Format: semicolon-separated real folder DISPLAY names, each resolved
// directly under Inbox -- e.g. "Actioned; No Action; Checked OK;
// -- Invoices" (confirmed, Dec 2026: a literal "-- " prefix some real
// folder names here actually have, e.g. to sort them to one end of the
// folder list in Outlook -- NOT a path separator or any other marker).
// `key` is a slug derived from the label (lowercased, non-alphanumeric
// runs collapsed to one "-"), used only inside this app's own URLs/DOM,
// never shown to anyone -- the label is what's actually displayed.
function slugifyFolderName(name) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'folder'
  );
}
function parseAllowedDestinations(raw) {
  return (raw || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((label) => ({ key: slugifyFolderName(label), label, path: [label] }));
}
const ALLOWED_DESTINATIONS = parseAllowedDestinations(process.env.HELPDESK_MOVE_TO_FOLDERS);

// Resolved by folder PATH under Inbox (Graph's well-known "inbox" id as
// the root -- same "real folders live under Inbox, not as mailbox-root
// siblings" convention packages/invoice-intake/graph-mailbox-client.js's
// own ensureMailFolderPath() already established for this tenant),
// cached briefly per key. Deliberately does NOT create a missing folder
// the way that invoice-intake helper does for its own unattended job --
// this is a human clicking a button on a specific, named destination, so
// a folder that doesn't exist is a real misconfiguration that should
// surface as an error, never a silently-created surprise folder.
const FOLDER_ID_CACHE_TTL_MS = 10 * 60 * 1000;
let folderIdCache = new Map(); // key -> { id, expiresAt }
async function resolveDestinationFolderId(key) {
  const dest = ALLOWED_DESTINATIONS.find((d) => d.key === key);
  if (!dest) throw new Error(`Unknown destination folder key "${key}".`);
  const cached = folderIdCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.id;

  const token = await getToken();
  let parentId = 'inbox';
  for (const segment of dest.path) {
    const res = await axios.get(
      `${baseUrl()}/mailFolders/${parentId}/childFolders` +
        `?$filter=${encodeURIComponent(`displayName eq '${segment.replace(/'/g, "''")}'`)}&$select=id,displayName`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const match = res.data.value?.[0];
    if (!match) {
      throw new Error(
        `Folder "${dest.path.join('/')}" (under Inbox) was not found in ${MAILBOX}. Check it exists and is spelled exactly right, or fix ALLOWED_DESTINATIONS in graph-client.js.`
      );
    }
    parentId = match.id;
  }
  folderIdCache.set(key, { id: parentId, expiresAt: Date.now() + FOLDER_ID_CACHE_TTL_MS });
  return parentId;
}

async function moveMessageToFolder(messageId, destinationKey) {
  const folderId = await resolveDestinationFolderId(destinationKey);
  const token = await getToken();
  const res = await axios.post(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: folderId },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data;
}

// The one folder a message moves to once a ticket's been created from it
// (Create Ticket feature, Dec 2026) -- kept separate from
// ALLOWED_DESTINATIONS/resolveDestinationFolderId above since it's never a
// manual move-button choice, only ever reached via Create Ticket. Read
// directly from HELPDESK_MOVE_AFTER_TICKET at call time -- never
// hardcoded, by request ("Don't hard code this. use the .env value").
let moveAfterTicketFolderCache = null; // { id, expiresAt }
async function resolveMoveAfterTicketFolderId() {
  const label = (process.env.HELPDESK_MOVE_AFTER_TICKET || '').trim();
  if (!label) throw new Error('HELPDESK_MOVE_AFTER_TICKET is not set in .env.');
  if (moveAfterTicketFolderCache && Date.now() < moveAfterTicketFolderCache.expiresAt) return moveAfterTicketFolderCache.id;
  const token = await getToken();
  const res = await axios.get(
    `${baseUrl()}/mailFolders/inbox/childFolders` +
      `?$filter=${encodeURIComponent(`displayName eq '${label.replace(/'/g, "''")}'`)}&$select=id,displayName`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const match = res.data.value?.[0];
  if (!match) {
    throw new Error(`Folder "${label}" (under Inbox) was not found in ${MAILBOX}. Check HELPDESK_MOVE_AFTER_TICKET is spelled exactly right.`);
  }
  moveAfterTicketFolderCache = { id: match.id, expiresAt: Date.now() + FOLDER_ID_CACHE_TTL_MS };
  return match.id;
}

async function moveMessageToTicketFolder(messageId) {
  const folderId = await resolveMoveAfterTicketFolderId();
  const token = await getToken();
  const res = await axios.post(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: folderId },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data;
}

// Replaces a message's WHOLE category list -- Graph has no add/remove
// endpoint for this, only PATCH the full array (see server.js's own
// comment on its /messages/:id/categories route, which this backs).
async function setMessageCategories(messageId, categories) {
  const token = await getToken();
  await axios.patch(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}`,
    { categories },
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
}

// Full PLAIN-TEXT body on demand (by request, Dec 2026 -- the Subject
// hover's first attempt used the bulk-listed bodyPreview field, a ~255-
// char auto-generated snippet; real emails often start with a long
// disclaimer/security-banner before anything useful, so that snippet
// was mostly boilerplate). `Prefer: outlook.body-content-type="text"`
// asks Graph to convert the body to plain text server-side -- the
// client renders this via textContent/escapeHtml, NEVER innerHTML, since
// it's untrusted external content; getting plain text up front (rather
// than HTML we'd have to sanitize) is what makes that safe. One call per
// message, on hover -- not part of the bulk list.
//
// Also returns To/Cc (by request, Dec 2026 -- "have this content like
// From, Sent, To, CC, Subject at the top of the current email too"), so
// client.js can build a synthetic From/Sent/To/Cc/Subject header for the
// CURRENT email matching the style of a real quoted header further down
// the trail -- everything else that header needs (From, Sent, Subject)
// is already on the message object from the bulk /messages list.
async function getMessageBody(messageId) {
  const token = await getToken();
  const res = await axios.get(`${baseUrl()}/messages/${encodeURIComponent(messageId)}?$select=body,toRecipients,ccRecipients`, {
    headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' },
  });
  const toRecipient = (r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null });
  return {
    body: res.data.body?.content || '',
    toRecipients: (res.data.toRecipients || []).map(toRecipient),
    ccRecipients: (res.data.ccRecipients || []).map(toRecipient),
  };
}

// The message's own real HTML body (Dec 2026) -- NOT for rendering
// (client.js never gets raw HTML, only cleanPlainTextBody()'s plain-text
// output), just so server.js's own stripInkyBanner() can find the real
// <a name="ipw-begin-ID">...<a name="ipw-end-ID"> markers Inky's banner
// is wrapped in and work out what to strip from Graph's own plain-text
// conversion -- confirmed live (Dec 2026) that a fixed-wording regex
// breaks across this account's real banner variants (Internal/External,
// Safe/Graymail/Sensitive Content/Not Graymail, different footer link
// sets depending on classification), so detection has to read the real
// markup, not guess at English wording. No Prefer header -- the default
// is the message's own stored content type, HTML for every real-world
// case this package deals with.
async function getMessageBodyHtml(messageId) {
  const token = await getToken();
  const res = await axios.get(`${baseUrl()}/messages/${encodeURIComponent(messageId)}?$select=body`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.data.body?.content || '';
}

// The message's own raw MIME (.eml) content, base64 -- for Create
// Ticket's "attach the whole email" requirement (Dec 2026). Graph's
// `/$value` on a message returns the raw bytes directly (not JSON), so
// this needs `responseType: 'arraybuffer'` -- a plain axios.get() here
// would otherwise try to decode it as UTF-8 text and corrupt it.
async function getMessageRawMime(messageId) {
  const token = await getToken();
  const res = await axios.get(`${baseUrl()}/messages/${encodeURIComponent(messageId)}/$value`, {
    headers: { Authorization: `Bearer ${token}` },
    responseType: 'arraybuffer',
  });
  return Buffer.from(res.data).toString('base64');
}

// This ONE message's attachment list, with real Graph ids -- the bulk
// /messages list already carries attachment metadata per message, but it
// isn't retained server-side across requests, so Create Ticket (the only
// caller that needs a specific attachment's id to fetch its content) asks
// for it fresh.
async function getMessageAttachments(messageId) {
  const token = await getToken();
  const res = await axios.get(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,size,isInline,contentType`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.value || [];
}

// One real attachment's own base64 content, by its Graph attachment id
// (from the bulk /messages list's own attachments($select=id,...)) --
// Graph's fileAttachment resource already carries this as `contentBytes`
// (base64) directly in the JSON, no separate binary fetch needed the way
// the whole-message .eml export above requires. Deliberately NO
// `$select` here -- confirmed live (Dec 2026) that Graph rejects
// `$select=contentBytes`: the base `attachment` type is polymorphic
// (file/item/reference), and `contentBytes` only exists on the
// `fileAttachment` subtype, which OData won't select without an explicit
// type cast. Fetching the whole object (small for a single attachment)
// sidesteps that entirely.
async function getMessageAttachmentContent(messageId, attachmentId) {
  const token = await getToken();
  const res = await axios.get(`${baseUrl()}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.data.contentBytes || null;
}

// Single-click 3-stage cycle (by request, Dec 2026): notFlagged ->
// flagged -> complete -> notFlagged. Same PATCH-the-field shape as
// setMessageCategories above, just a different field.
async function setMessageFlag(messageId, flagStatus) {
  const token = await getToken();
  await axios.patch(
    `${baseUrl()}/messages/${encodeURIComponent(messageId)}`,
    { flag: { flagStatus } },
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
}

// Restore from Activity Log (by request, Dec 2026 -- "a button to fetch
// the email from the [destination] folder and put it back in the
// inbox", for any moved-to folder, not just Dashboard to Autotask).
// Graph's own `id` is folder-scoped (see listInboxMessages' own comment
// above) -- the id a move_log/ticket_action_log row captured is only
// ever valid in the folder it was moved TO at that moment, so finding
// the message again means searching that folder by internetMessageId
// (stable across moves) rather than reusing the stored id directly.
async function findMessageIdInFolder(folderId, internetMessageId) {
  const token = await getToken();
  const res = await axios.get(
    `${baseUrl()}/mailFolders/${folderId}/messages` +
      `?$filter=${encodeURIComponent(`internetMessageId eq '${internetMessageId.replace(/'/g, "''")}'`)}&$select=id&$top=1`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.value?.[0]?.id || null;
}

// Open Email from the Activity Log (by request, Dec 2026) -- same
// folder-scoped internetMessageId search findMessageIdInFolder already
// does to find a moved message again, just selecting webLink instead of
// its id (nothing here moves the message).
async function findMessageWebLinkInFolder(folderId, internetMessageId) {
  const token = await getToken();
  const res = await axios.get(
    `${baseUrl()}/mailFolders/${folderId}/messages` +
      `?$filter=${encodeURIComponent(`internetMessageId eq '${internetMessageId.replace(/'/g, "''")}'`)}&$select=webLink&$top=1`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.value?.[0]?.webLink || null;
}

async function restoreMessageToInbox(internetMessageId, sourceFolderId) {
  const currentId = await findMessageIdInFolder(sourceFolderId, internetMessageId);
  if (!currentId) {
    throw new Error('Message not found in that folder -- it may have already been moved, deleted, or never actually landed there.');
  }
  const token = await getToken();
  const res = await axios.post(
    `${baseUrl()}/messages/${encodeURIComponent(currentId)}/move`,
    { destinationId: 'inbox' },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  // Graph's move action responds with the FULL moved message resource,
  // under its new (Inbox-scoped) id -- returned here so the caller (the
  // Restore to Inbox route, by request Dec 2026: tag it and set Who
  // immediately on restore) can act on it without a second round trip to
  // re-find it by internetMessageId yet again.
  return { newMessageId: res.data?.id || null, categories: res.data?.categories || [] };
}

// Live categories+flag for a known set of already-loaded messages, by
// their (folder-scoped) Graph id -- the light half of HELPDESK_MAILBOX_
// AUTO_REFRESH_SECS_LOCALFIELDS' own "quick refresh" (by request, Dec
// 2026: "so users see each other's changes" without the full, heavy
// Inbox reload re-running). Graph's JSON batching endpoint bundles up to
// 20 sub-requests per HTTP call -- one round trip per 20 rows on screen,
// rather than one per row. A sub-request that errors (most likely 404,
// because the message moved out of the Inbox since this row was loaded
// -- Graph's own id is folder-scoped, see listInboxMessages' own comment
// above) is simply left out of the result; the caller keeps that row's
// existing value rather than treating it as cleared.
const GRAPH_BATCH_SIZE = 20;
async function getMessagesCategoriesAndFlagBatch(messageIds) {
  const result = {};
  if (!messageIds.length) return result;
  const token = await getToken();
  for (let i = 0; i < messageIds.length; i += GRAPH_BATCH_SIZE) {
    const chunk = messageIds.slice(i, i + GRAPH_BATCH_SIZE);
    const requests = chunk.map((id, idx) => ({
      id: String(idx),
      method: 'GET',
      url: `/users/${encodeURIComponent(MAILBOX)}/messages/${encodeURIComponent(id)}?$select=categories,flag`,
    }));
    const res = await axios.post(
      'https://graph.microsoft.com/v1.0/$batch',
      { requests },
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    );
    for (const r of res.data.responses || []) {
      if (r.status < 200 || r.status >= 300 || !r.body) continue;
      const messageId = chunk[Number(r.id)];
      result[messageId] = {
        categories: r.body.categories || [],
        flagStatus: r.body.flag?.flagStatus || 'notFlagged',
      };
    }
  }
  return result;
}

// ---- Filing tab (AUTO_ATTACH_MAILBOX, Dec 2026) ----------------------
// Deliberately a much smaller surface than the main mailbox's above --
// the Filing tab only ever needs to list, read, and move on from this
// mailbox's own Inbox, never move-to-folder/categories/flag/Who-style
// Outlook state the main page's own tabs manage.

// Every AUTO_ATTACH_* function below takes an optional trailing
// `delegatedToken` (Dec 2026 stopgap -- see packages/shell/auth.js's own
// comment on why Mail.Read delegated access was added back there): when
// given, it's used AS-IS instead of this module's own app-only
// getToken(). Exchange's Application Access Policy for AUTO_ATTACH_MAILBOX
// is still configured and could start working at any time -- once it
// does, server.js can simply stop passing a token through and these fall
// straight back to app-only, no further code change needed here.
async function autoAttachToken(delegatedToken) {
  return delegatedToken || (await getToken());
}

// ---- Filing tab's second source mailbox, at.close (Dec 2026) ----------
// Delegated-token ONLY -- confirmed live (Dec 2026) that there's no
// Exchange Application Access Policy covering this mailbox at all, unlike
// AUTO_ATTACH_MAILBOX above (which at least has a stopgap aiming at one,
// even though that policy isn't being honoured live either -- see
// autoAttachToken()'s own comment). So no app-only fallback attempt here:
// a missing delegatedToken is a real caller bug, not something to retry
// against a credential that was never going to work for this mailbox.
function atCloseToken(delegatedToken) {
  if (!delegatedToken) throw new Error('at.close mailbox access requires a signed-in technician\'s delegated token.');
  return delegatedToken;
}

// Same shape/reasoning as listAutoAttachInboxMessages() above (sinceIso
// applied as a Graph $filter, not a client-side cut) -- server.js keeps
// its own persisted cutoff for this mailbox, same pattern as
// getOrInitAutoAttachSince(). server.js passes null here for at.close
// (by request, Dec 2026 -- "get all mail", no cutoff needed once the
// inbox is kept manually curated) -- in that case skip the $filter
// entirely rather than filtering on a meaningless value.
async function listAtCloseInboxMessages(sinceIso, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  let url =
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/mailFolders/inbox/messages` +
    `?$top=50&$orderby=receivedDateTime desc` +
    `&$select=id,internetMessageId,receivedDateTime,from,toRecipients,subject` +
    (sinceIso ? `&$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}` : '');
  const all = [];
  while (url) {
    const res = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });
    all.push(...res.data.value);
    url = res.data['@odata.nextLink'] || null;
  }
  return all;
}

async function getAtCloseMessageBody(messageId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(`${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}?$select=body`, {
    headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' },
  });
  return res.data.body?.content || '';
}
async function getAtCloseMessageBodyWithRecipients(messageId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}?$select=body,toRecipients,ccRecipients`,
    { headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' } }
  );
  const toRecipient = (r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null });
  return {
    body: res.data.body?.content || '',
    toRecipients: (res.data.toRecipients || []).map(toRecipient),
    ccRecipients: (res.data.ccRecipients || []).map(toRecipient),
  };
}
async function getAtCloseMessageBodyHtml(messageId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(`${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}?$select=body`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.data.body?.content || '';
}
async function getAtCloseMessageRawMime(messageId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(`${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}/$value`, {
    headers: { Authorization: `Bearer ${token}` },
    responseType: 'arraybuffer',
  });
  return Buffer.from(res.data).toString('base64');
}
async function getAtCloseMessageAttachments(messageId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,size,isInline,contentType`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.value || [];
}
async function getAtCloseMessageAttachmentContent(messageId, attachmentId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.contentBytes || null;
}

// Move-after-processing for at.close -- AT_CLOSE_MOVE_AFTER_SEND, same
// "read the env var at call time, never hardcoded" convention as
// resolveAutoAttachMoveAfterSendFolderId() above.
let atCloseMoveFolderCache = null; // { id, expiresAt }
async function resolveAtCloseMoveAfterSendFolderId(delegatedToken) {
  const label = (process.env.AT_CLOSE_MOVE_AFTER_SEND || '').trim();
  if (!label) throw new Error('AT_CLOSE_MOVE_AFTER_SEND is not set in .env.');
  if (atCloseMoveFolderCache && Date.now() < atCloseMoveFolderCache.expiresAt) return atCloseMoveFolderCache.id;
  const token = atCloseToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/mailFolders/inbox/childFolders` +
      `?$filter=${encodeURIComponent(`displayName eq '${label.replace(/'/g, "''")}'`)}&$select=id,displayName`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  let match = res.data.value?.[0];
  if (!match) {
    // Auto-create (by request, Dec 2026: "Can you create the Filed
    // folder if it doesn't exist?") -- unlike AUTO_ATTACH_MOVE_AFTER_SEND,
    // which has always required the folder to exist by hand, this one
    // self-heals so a technician's own Full Access permission is the
    // only setup step ever needed for a new close-source mailbox.
    const createRes = await axios.post(
      `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/mailFolders/inbox/childFolders`,
      { displayName: label },
      { headers: { Authorization: `Bearer ${token}` } }
    );
    match = createRes.data;
  }
  atCloseMoveFolderCache = { id: match.id, expiresAt: Date.now() + FOLDER_ID_CACHE_TTL_MS };
  return match.id;
}
async function moveAtCloseMessageToSentFolder(messageId, delegatedToken) {
  const folderId = await resolveAtCloseMoveAfterSendFolderId(delegatedToken);
  const token = atCloseToken(delegatedToken);
  const res = await axios.post(
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: folderId },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data;
}

// Filing's own "No Action" button (by request, Dec 2026 -- "Just add the
// 'No Action' option and move the email to the Deleted Items"), against
// at.close -- same /move shape as moveAtCloseMessageToSentFolder above,
// but to Graph's well-known "deleteditems" folder name directly, same as
// deleteJunkMessage() above does for the main mailbox. No
// resolveDestinationFolderId()-style lookup needed: "deleteditems" is a
// well-known folder id Graph resolves itself, valid in any mailbox.
async function moveAtCloseMessageToDeletedItems(messageId, delegatedToken) {
  const token = atCloseToken(delegatedToken);
  const res = await axios.post(
    `${baseUrlForMailbox(AT_CLOSE_MAILBOX)}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: 'deleteditems' },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data;
}

// `sinceIso` (by request, Dec 2026: "Only look back to 'now' to ignore
// old emails in this mailbox") is applied as a Graph $filter, not a
// client-side cut after the fact -- this mailbox has real mail dating
// back to 2019, so filtering AT the query is what keeps this cheap
// (years of old mail are never even fetched), not just hidden.
// server.js's own getOrInitAutoAttachSince() computes/persists that
// timestamp once, the first time this is ever called, and reuses it
// forever after -- this function just takes whatever it's given.
async function listAutoAttachInboxMessages(sinceIso, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  let url =
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/mailFolders/inbox/messages` +
    `?$top=50&$orderby=receivedDateTime desc` +
    `&$select=id,internetMessageId,receivedDateTime,from,toRecipients,subject` +
    `&$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}`;
  const all = [];
  while (url) {
    const res = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });
    all.push(...res.data.value);
    url = res.data['@odata.nextLink'] || null;
  }
  return all;
}

// Same shape as getMessageBody() above, just against AUTO_ATTACH_MAILBOX
// -- used by Send to Ticket to build the note text (latest message only,
// not the whole trail -- see server.js's own splitLatestFromTrail()).
async function getAutoAttachMessageBody(messageId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(`${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}?$select=body`, {
    headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' },
  });
  return res.data.body?.content || '';
}

// Same shape as getMessageBody() above (body + To/Cc, for the Subject
// hover popup -- Dec 2026), just against AUTO_ATTACH_MAILBOX via the
// delegated token every other Filing route already needs. Kept
// separate from getAutoAttachMessageBody() above since that one's
// plain-string return is already relied on by Send to Ticket.
async function getAutoAttachMessageBodyWithRecipients(messageId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}?$select=body,toRecipients,ccRecipients`,
    { headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' } }
  );
  const toRecipient = (r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null });
  return {
    body: res.data.body?.content || '',
    toRecipients: (res.data.toRecipients || []).map(toRecipient),
    ccRecipients: (res.data.ccRecipients || []).map(toRecipient),
  };
}

// Same shape as getMessageBodyHtml() above, just against
// AUTO_ATTACH_MAILBOX via the delegated token -- see that function's own
// comment for why server.js needs the real HTML, not just Graph's
// plain-text conversion, to find Inky's banner.
async function getAutoAttachMessageBodyHtml(messageId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(`${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}?$select=body`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.data.body?.content || '';
}

// Same shape as getMessageRawMime() above -- the .eml Send to Ticket
// always attaches.
async function getAutoAttachMessageRawMime(messageId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(`${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}/$value`, {
    headers: { Authorization: `Bearer ${token}` },
    responseType: 'arraybuffer',
  });
  return Buffer.from(res.data).toString('base64');
}

// Same shape as getMessageAttachments()/getMessageAttachmentContent()
// above -- the email's own real (non-signature) attachments, also
// uploaded to the ticket note (by request, Dec 2026).
async function getAutoAttachMessageAttachments(messageId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,size,isInline,contentType`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.value || [];
}
async function getAutoAttachMessageAttachmentContent(messageId, attachmentId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data.contentBytes || null;
}

// Where a message goes once Send to Ticket has successfully filed it --
// AUTO_ATTACH_MOVE_AFTER_SEND, same "read directly from the env var at
// call time, never hardcoded" convention as resolveMoveAfterTicketFolderId()
// above. Confirmed with Amber, Dec 2026: the folder is "Filed", directly
// under Inbox in at.ticket@ambientit.com.au.
let autoAttachMoveFolderCache = null; // { id, expiresAt }
async function resolveAutoAttachMoveAfterSendFolderId(delegatedToken) {
  const label = (process.env.AUTO_ATTACH_MOVE_AFTER_SEND || '').trim();
  if (!label) throw new Error('AUTO_ATTACH_MOVE_AFTER_SEND is not set in .env.');
  if (autoAttachMoveFolderCache && Date.now() < autoAttachMoveFolderCache.expiresAt) return autoAttachMoveFolderCache.id;
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.get(
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/mailFolders/inbox/childFolders` +
      `?$filter=${encodeURIComponent(`displayName eq '${label.replace(/'/g, "''")}'`)}&$select=id,displayName`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const match = res.data.value?.[0];
  if (!match) {
    throw new Error(`Folder "${label}" (under Inbox) was not found in ${AUTO_ATTACH_MAILBOX}. Check AUTO_ATTACH_MOVE_AFTER_SEND is spelled exactly right.`);
  }
  autoAttachMoveFolderCache = { id: match.id, expiresAt: Date.now() + FOLDER_ID_CACHE_TTL_MS };
  return match.id;
}
async function moveAutoAttachMessageToSentFolder(messageId, delegatedToken) {
  const folderId = await resolveAutoAttachMoveAfterSendFolderId(delegatedToken);
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.post(
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: folderId },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data;
}

// Filing's own "No Action" button (by request, Dec 2026) against
// at.ticket -- see moveAtCloseMessageToDeletedItems() above for the full
// reasoning (same well-known "deleteditems" destination, no folder
// lookup needed).
async function moveAutoAttachMessageToDeletedItems(messageId, delegatedToken) {
  const token = await autoAttachToken(delegatedToken);
  const res = await axios.post(
    `${baseUrlForMailbox(AUTO_ATTACH_MAILBOX)}/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: 'deleteditems' },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return res.data;
}

// ---- My Mail tab (Dec 2026) --------------------------------------------
// The SIGNED-IN technician's own mailbox, delegated token only -- there's
// no app-only equivalent here since /me is, by definition, whoever's
// actually signed in. A quick read-only convenience view (by request:
// "Just their own Inbox/Dashboard"), not a second full Inbox tab -- no
// move/categories/flag, and no AUTO_ATTACH-style unbounded $top
// pagination either: this is meant to be a glance at what's new, not a
// full audit of years of personal mail, so it's capped to the newest 50
// messages, same $top Graph page size every other list here uses.
//
// "Inbox/Dashboard" (clarified Dec 2026 -- the original "Just their own
// Inbox/Dashboard" wording meant a specific child folder, not plain
// Inbox) -- HELPDESK_MY_MAIL_FOLDER, defaulting to "Dashboard", resolved
// fresh on every call rather than cached like
// resolveAutoAttachMoveAfterSendFolderId() above: that cache is safe
// because AUTO_ATTACH_MAILBOX is always the same one mailbox, but this is
// /me -- a module-scope cache keyed on nothing would silently hand one
// technician's folder id to whichever OTHER technician's request hits
// this function next.
async function resolveMyMailFolder(delegatedToken) {
  const folderName = (process.env.HELPDESK_MY_MAIL_FOLDER || 'Dashboard').trim();
  // Lists all child folders and matches case-insensitively/trimmed in JS,
  // rather than Graph's own $filter=displayName eq '...' (case-sensitive,
  // and an exact-casing mismatch -- e.g. a folder really named "dashboard"
  // -- would silently return zero matches, not an error, so the real
  // cause would never surface).
  const res = await axios.get(
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/childFolders?$top=100&$select=id,displayName,totalItemCount,unreadItemCount',
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  const target = folderName.toLowerCase();
  const matches = (res.data.value || []).filter((f) => (f.displayName || '').trim().toLowerCase() === target);
  if (matches.length === 0) {
    // Auto-created (Dec 2026, "Autocreate both required folders" --
    // same reasoning/mechanism already proven for the "-Filed"
    // destination folder below) rather than thrown as an error -- a
    // technician using My Mail for the first time gets a real, empty
    // folder instead of a setup error.
    const created = await axios.post(
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/childFolders',
      { displayName: folderName },
      { headers: { Authorization: `Bearer ${delegatedToken}` } }
    );
    return { id: created.data.id, displayName: folderName, totalItemCount: 0, unreadItemCount: 0 };
  }
  // Picks the one Graph itself reports a nonzero item count for, if more
  // than one folder shares this name directly under Inbox (e.g. a
  // leftover empty duplicate) -- otherwise just the first/only match.
  return matches.find((f) => f.totalItemCount > 0) || matches[0];
}
async function listMyMailInboxMessages(delegatedToken) {
  // Ensures BOTH required folders exist before listing (Dec 2026,
  // "Autocreate both required folders") -- the source folder above, and
  // the "-Filed" destination Create/Append Ticket moves into
  // (resolveMyMailMoveAfterTicketFolderId below already auto-creates it;
  // run here too, in parallel, so it's ready on first use rather than
  // only appearing the first time a ticket's actually created).
  const [folder] = await Promise.all([resolveMyMailFolder(delegatedToken), resolveMyMailMoveAfterTicketFolderId(delegatedToken)]);
  const res = await axios.get(
    `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(folder.id)}/messages` +
      `?$top=50&$orderby=receivedDateTime desc` +
      `&$select=id,internetMessageId,receivedDateTime,from,toRecipients,subject,isRead,hasAttachments,webLink` +
      `&$expand=attachments($select=id,name,size,isInline,contentType)`,
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  return {
    messages: res.data.value,
    folderName: folder.displayName,
    folderTotalItemCount: folder.totalItemCount,
    folderUnreadItemCount: folder.unreadItemCount,
  };
}

// Move-after-ticket for My Mail (Dec 2026, settled after the cross-
// mailbox copy+delete attempt above turned out to be a dead end --
// Microsoft Graph's "create message from MIME content" ALWAYS creates
// the new message as a Draft, with no supported/reliable way to clear
// that flag afterward without corrupting it, confirmed via Microsoft's
// own forums. So this is a same-mailbox move within the signed-in
// technician's own /me mailbox instead -- Source: Inbox/<
// HELPDESK_MY_MAIL_FOLDER> (e.g. "Dashboard-In"), Destination: that SAME
// name with "-Filed" appended (e.g. "Dashboard-In-Filed") -- no separate
// env var, by request, Dec 2026 ("We don't need this
// HELPDESK_MY_MAIL_MOVE_AFTER_TICKET ... just append -Filed to the end
// of the Source folder"). The one Graph operation already proven
// reliable everywhere else in this app. Matches case-insensitively/
// trimmed (same reasoning as resolveMyMailFolder() above), and NOT
// cached module-scope -- a cache keyed on nothing would hand one
// technician's folder id to whichever OTHER technician's request hits
// this next. Auto-creates the destination folder under Inbox the first
// time a given technician needs it (plain folder creation, unrelated to
// the MIME-import dead end above -- Graph's own mailFolders/childFolders
// POST is a normal, reliable operation), so nobody has to set this up by
// hand in Outlook first.
async function resolveMyMailMoveAfterTicketFolderId(delegatedToken) {
  const label = `${(process.env.HELPDESK_MY_MAIL_FOLDER || 'Dashboard').trim()}-Filed`;
  const res = await axios.get(
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/childFolders?$top=100&$select=id,displayName',
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  const target = label.toLowerCase();
  const match = (res.data.value || []).find((f) => (f.displayName || '').trim().toLowerCase() === target);
  if (match) return match.id;
  const created = await axios.post(
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/childFolders',
    { displayName: label },
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  return created.data.id;
}
async function moveMyMailMessageToTicketFolder(messageId, delegatedToken) {
  const folderId = await resolveMyMailMoveAfterTicketFolderId(delegatedToken);
  const res = await axios.post(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: folderId },
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  return res.data;
}

// My Mail's own "No Action" button (by request, Dec 2026) -- same
// well-known "deleteditems" destination as moveAutoAttachMessageToDeletedItems/
// moveAtCloseMessageToDeletedItems above, just against /me.
async function moveMyMailMessageToDeletedItems(messageId, delegatedToken) {
  const res = await axios.post(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}/move`,
    { destinationId: 'deleteditems' },
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  return res.data;
}

// Same shape as getMessageBody()/getAutoAttachMessageBodyWithRecipients()
// above, just against /me via the delegated token -- for Create/Append
// Ticket's own body-preview + To/Cc header, reused unchanged from this
// package's main Create Ticket feature (client.js's buildCurrentEmailHeader()).
async function getMyMailMessageBodyWithRecipients(messageId, delegatedToken) {
  const res = await axios.get(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}?$select=body,toRecipients,ccRecipients`,
    { headers: { Authorization: `Bearer ${delegatedToken}`, Prefer: 'outlook.body-content-type="text"' } }
  );
  const toRecipient = (r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null });
  return {
    body: res.data.body?.content || '',
    toRecipients: (res.data.toRecipients || []).map(toRecipient),
    ccRecipients: (res.data.ccRecipients || []).map(toRecipient),
  };
}
// Same shape as getMessageBodyHtml()/getAutoAttachMessageBodyHtml() above
// -- server.js's own stripInkyBanner()/cleanPlainTextBody() need the raw
// HTML to find the real signature-block cut point, same reasoning as
// those functions' own comments.
async function getMyMailMessageBodyHtml(messageId, delegatedToken) {
  const res = await axios.get(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}?$select=body`, {
    headers: { Authorization: `Bearer ${delegatedToken}` },
  });
  return res.data.body?.content || '';
}
// Same shape as getMessageRawMime()/getAutoAttachMessageRawMime() above --
// Create/Append Ticket's "attach the whole email" requirement, against
// /me instead of the shared Helpdesk mailbox or AUTO_ATTACH_MAILBOX.
async function getMyMailMessageRawMime(messageId, delegatedToken) {
  const res = await axios.get(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}/$value`, {
    headers: { Authorization: `Bearer ${delegatedToken}` },
    responseType: 'arraybuffer',
  });
  return Buffer.from(res.data).toString('base64');
}
// Same shape as getMessageAttachments() above, against /me.
async function getMyMailMessageAttachments(messageId, delegatedToken) {
  const res = await axios.get(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,size,isInline,contentType`,
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  return res.data.value || [];
}
// Same shape as getMessageAttachmentContent() above, against /me.
async function getMyMailMessageAttachmentContent(messageId, attachmentId, delegatedToken) {
  const res = await axios.get(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { headers: { Authorization: `Bearer ${delegatedToken}` } }
  );
  return res.data.contentBytes || null;
}

module.exports = {
  helpdeskMailboxConfigured,
  listInboxMessages,
  listJunkMessages,
  reportJunkMessageNotJunk,
  blockJunkSender,
  blockJunkDomain,
  deleteJunkMessage,
  getMessagesCategoriesAndFlagBatch,
  moveMessageToFolder,
  setMessageCategories,
  setMessageFlag,
  getMessageBody,
  getMessageBodyHtml,
  getMessageRawMime,
  getMessageAttachments,
  getMessageAttachmentContent,
  moveMessageToTicketFolder,
  PRESET_COLOR_HEX,
  ALLOWED_DESTINATIONS,
  MAILBOX,
  resolveDestinationFolderId,
  resolveMoveAfterTicketFolderId,
  restoreMessageToInbox,
  findMessageWebLinkInFolder,
  autoAttachMailboxConfigured,
  listAutoAttachInboxMessages,
  getAutoAttachMessageBody,
  getAutoAttachMessageBodyWithRecipients,
  getAutoAttachMessageBodyHtml,
  getAutoAttachMessageRawMime,
  getAutoAttachMessageAttachments,
  getAutoAttachMessageAttachmentContent,
  moveAutoAttachMessageToSentFolder,
  moveAutoAttachMessageToDeletedItems,
  AUTO_ATTACH_MAILBOX,
  listMyMailInboxMessages,
  getMyMailMessageBodyWithRecipients,
  getMyMailMessageBodyHtml,
  getMyMailMessageRawMime,
  getMyMailMessageAttachments,
  getMyMailMessageAttachmentContent,
  moveMyMailMessageToTicketFolder,
  moveMyMailMessageToDeletedItems,
  atCloseMailboxConfigured,
  AT_CLOSE_MAILBOX,
  listAtCloseInboxMessages,
  getAtCloseMessageBody,
  getAtCloseMessageBodyWithRecipients,
  getAtCloseMessageBodyHtml,
  getAtCloseMessageRawMime,
  getAtCloseMessageAttachments,
  getAtCloseMessageAttachmentContent,
  moveAtCloseMessageToSentFolder,
  moveAtCloseMessageToDeletedItems,
};
