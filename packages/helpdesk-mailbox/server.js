// Helpdesk Mailbox -- a dashboard page over a shared mailbox's Inbox (by
// request, Dec 2026: "First, lets create a page that displays a list of
// current items in the Inbox", later extended with move-to-folder). All
// Graph access goes through graph-client.js's own app-only credential,
// scoped to exactly one mailbox both by an Exchange Application Access
// Policy AND by this package's own code (see that file's header
// comment) -- see README.md for the Entra/Exchange admin setup this
// still needs before it works.
const express = require('express');
const db = require('./db.js');
const { getClient, fetchByFieldIn, matchesWildcard } = require('@dashboard/autotask-client');
const {
  helpdeskMailboxConfigured,
  listInboxMessages,
  moveMessageToFolder,
  setMessageCategories,
  setMessageFlag,
  getMessageBody,
  getMasterCategories,
  PRESET_COLOR_HEX,
  ALLOWED_DESTINATIONS,
  MAILBOX,
} = require('./graph-client.js');

const router = express.Router();

// ---- Inbox tabs (by request, Dec 2026) -- four cheap, deterministic
// classifications per message, NOT mutually exclusive (a message can be
// true for several at once; the client's own tabs just filter the same
// list by whichever flag, nothing here picks ONE category per message).
// "Has a Ticket" and "From Client" need no AI at all -- a regex and an
// Autotask Contacts lookup. "Monitoring" and "Critical/Urgent" are
// pattern/keyword matches, deliberately NOT an AI sentiment call -- see
// this file's own README for the fuller reasoning (confirmed with Amber:
// deterministic first, AI only if that's not good enough in practice).

// Autotask's own ticket-number format, confirmed via real examples
// elsewhere in this tenant (e.g. "T20260918.0001") -- T + an 8-digit date
// + "." + a 4-digit sequence, anywhere in the subject.
const TICKET_NUMBER_PATTERN = /T\d{8}\.\d{4}/;
function subjectHasTicketNumber(subject) {
  return TICKET_NUMBER_PATTERN.test(subject || '');
}
// The actual matched substring (the Ticket column's auto-populated
// default, by request, Dec 2026) -- '' when the subject has none.
function extractTicketNumber(subject) {
  const match = TICKET_NUMBER_PATTERN.exec(subject || '');
  return match ? match[0] : '';
}

// Whether a sender address is a known Autotask Contact (any of the 3
// email fields Contact Search's own FIELD_GROUPS already searches,
// active AND inactive -- same "a lookup shouldn't silently hide a real
// record" reasoning that page's README gives for not gating on
// isActive). Originally this bulk-fetched EVERY Contact on every load
// (cached 10 min) -- correct, but the cost scaled with the size of the
// whole Contacts table, not the Inbox, so a cold cache was slow
// regardless of how few messages were actually in the Inbox (confirmed
// live, Dec 2026: 2 messages, ~30s on a cold cache). Replaced with a
// per-ADDRESS result persisted in db.js's from_client_cache (not just an
// in-memory TTL) -- a CONFIRMED contact is never queried again, by
// request ("once assessed... keep that info and don't reprocess"). A
// "not a contact" result is NOT permanent, though (see db.js's own
// comment -- caught live: a brand new client's first-ever email would
// otherwise be marked "not a client" forever, even after they're added
// as a real Contact). db.getFromClientMap() only returns addresses it
// still considers current; this function only ever sends the ones
// MISSING from that map to Autotask, via a targeted `IN` query
// (fetchByFieldIn) scoped to just those addresses -- not a full-table
// fetch either way.
async function resolveFromClientFlags(senderAddresses) {
  const normalized = [...new Set(senderAddresses.filter(Boolean).map((a) => a.trim().toLowerCase()))];
  const known = db.getFromClientMap(normalized);
  const unknown = normalized.filter((a) => !(a in known));
  if (unknown.length > 0) {
    const client = await getClient();
    const found = new Set();
    for (const field of ['emailAddress', 'emailAddress2', 'emailAddress3']) {
      const matches = await fetchByFieldIn(client.contacts, field, unknown);
      for (const c of matches) {
        if (c[field]) found.add(c[field].trim().toLowerCase());
      }
    }
    db.setFromClientBatch(unknown.map((a) => ({ senderAddress: a, isFromClient: found.has(a) })));
    for (const a of unknown) known[a] = found.has(a);
  }
  return known; // { [lowercasedAddress]: boolean }
}

// "From Internal" tab (by request, Dec 2026: "things from
// helpdesk@ambientit.com.au and our own internal staff are not From
// Client") -- a sender is internal if it's the mailbox's own address
// (free, no lookup -- MAILBOX is a fixed constant) or a known Autotask
// Resource (staff), checked the exact same way From Client checks
// Contacts: persisted per-address cache (db.js's from_internal_cache),
// targeted `IN` query against Resources' `email` field for whatever's
// missing from that cache, never a full-table fetch.
const HELPDESK_MAILBOX_ADDRESS = (MAILBOX || '').trim().toLowerCase();
async function resolveFromInternalFlags(senderAddresses) {
  const normalized = [...new Set(senderAddresses.filter(Boolean).map((a) => a.trim().toLowerCase()))];
  const toCheck = normalized.filter((a) => a !== HELPDESK_MAILBOX_ADDRESS);
  const known = db.getFromInternalMap(toCheck);
  const unknown = toCheck.filter((a) => !(a in known));
  if (unknown.length > 0) {
    const client = await getClient();
    const matches = await fetchByFieldIn(client.resources, 'email', unknown);
    const found = new Set(matches.map((r) => (r.email || '').trim().toLowerCase()).filter(Boolean));
    db.setFromInternalBatch(unknown.map((a) => ({ senderAddress: a, isFromInternal: found.has(a) })));
    for (const a of unknown) known[a] = found.has(a);
  }
  for (const a of normalized) {
    if (a === HELPDESK_MAILBOX_ADDRESS) known[a] = true;
  }
  return known; // { [lowercasedAddress]: boolean }
}

// Sender address OR subject matches a known monitoring-tool pattern --
// semicolon-separated wildcard patterns (same "no stars -> contains"
// convention every other search box on this dashboard uses, via
// parseSemicolonList() further down in this file -- hoisted, so callable
// from up here). EMPTY by default -- these are real, tenant-specific
// sender addresses/subject formats (Datto RMM, Huntress, etc.) that
// aren't something to guess at; the Monitoring tab shows 0 until this is
// filled in with real patterns.
const MONITORING_PATTERNS = parseSemicolonList(process.env.HELPDESK_MONITORING_PATTERNS);
function isMonitoringMessage(fromAddress, subject) {
  return MONITORING_PATTERNS.some((p) => matchesWildcard(fromAddress || '', p) || matchesWildcard(subject || '', p));
}

// Subject contains a plain keyword, OR Graph's own Importance is "high"
// -- deliberately NOT an AI sentiment call (see header comment above).
// Keywords are plain generic English words (not tenant-specific secrets
// like the monitoring patterns above), so a real default list is given
// rather than left empty -- still fully overridable via the env var.
const DEFAULT_CRITICAL_KEYWORDS = ['urgent', 'asap', 'critical', 'down', 'outage', 'emergency'];
const CRITICAL_KEYWORDS = (
  process.env.HELPDESK_CRITICAL_KEYWORDS ? parseSemicolonList(process.env.HELPDESK_CRITICAL_KEYWORDS) : DEFAULT_CRITICAL_KEYWORDS
).map((k) => k.toLowerCase());
function isCriticalMessage(subject, importance) {
  if (importance === 'high') return true;
  const s = (subject || '').toLowerCase();
  return CRITICAL_KEYWORDS.some((kw) => s.includes(kw));
}

// Every route on this router runs behind the shell's own requireAuth, so
// req.session.user is always present -- same actorFrom() shape
// packages/packages-received/server.js's own helper already uses,
// resolving who's acting from the session, never from the request body.
function actorFrom(req) {
  return { email: req.session.user.email, name: req.session.user.name };
}

// Excludes two kinds of noise from the Attached column (by request, Dec
// 2026) -- neither is a real file a sender meant to send:
//  - INLINE attachments (isInline: true): referenced via cid: inside the
//    HTML body itself (banners, signature logos), not something that
//    shows up as a separate file in a real email client's attachment
//    list. Inky's own injected "external sender" warning banner is one
//    of these -- excluding every inline attachment, not just Inky's,
//    is the structurally correct fix rather than name-matching Inky
//    specifically (Graph doesn't flag "which vendor injected this").
//  - Attachments under MIN_ATTACHMENT_SIZE_BYTES: catches small tracking
//    pixels/icons that aren't marked inline for whatever reason. 3KB is
//    a starting guess, not a confirmed-correct cutoff -- tune it if a
//    real small-but-legitimate attachment (e.g. a short .txt/.vcf) ever
//    gets hidden by it, or if noise still slips through above it.
const MIN_ATTACHMENT_SIZE_BYTES = 3072;
function realAttachmentNames(attachments) {
  return (attachments || [])
    .filter((a) => !a.isInline && (a.size || 0) >= MIN_ATTACHMENT_SIZE_BYTES)
    .map((a) => a.name)
    .filter(Boolean);
}

router.get('/messages', async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Mailbox is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  try {
    const raw = await listInboxMessages();
    // Only the addresses actually in THIS Inbox load are ever looked up
    // (and only the ones not already cached -- see resolveFromClientFlags)
    // -- never the whole Contacts table. Best-effort -- an Autotask
    // hiccup shouldn't take the whole Inbox list down; isFromClient just
    // comes back false for whoever couldn't be resolved this time.
    const senderAddresses = raw.map((m) => m.from?.emailAddress?.address);
    const [fromClientMap, fromInternalMap] = await Promise.all([
      resolveFromClientFlags(senderAddresses).catch((err) => {
        console.error('Helpdesk Mailbox: failed to resolve From Client status:', err.message);
        return {};
      }),
      resolveFromInternalFlags(senderAddresses).catch((err) => {
        console.error('Helpdesk Mailbox: failed to resolve From Internal status:', err.message);
        return {};
      }),
    ]);
    // Keyed on internetMessageId, NOT Graph's own id -- that one changes
    // on every move (see graph-client.js's own comment), which would
    // silently orphan the assignment the next time this list reloads.
    const internetMessageIds = raw.map((m) => m.internetMessageId).filter(Boolean);
    const whoMap = db.getWhoMap(internetMessageIds);
    const ticketMap = db.getTicketMap(internetMessageIds);
    const messages = raw.map((m) => {
      const fromAddress = m.from?.emailAddress?.address || null;
      const subject = m.subject || '';
      const importance = m.importance || 'normal';
      const storedTicket = m.internetMessageId ? ticketMap[m.internetMessageId] : undefined;
      return {
        id: m.id,
        internetMessageId: m.internetMessageId || null,
        importance,
        receivedDateTime: m.receivedDateTime,
        fromName: m.from?.emailAddress?.name || null,
        fromAddress,
        subject,
        attachmentNames: realAttachmentNames(m.attachments),
        who: (m.internetMessageId && whoMap[m.internetMessageId]) || null,
        // storedTicket undefined -> never touched -> fall back to the
        // subject's auto-detected number. An explicit '' IS a stored
        // value (a deliberate clear) and is used as-is.
        ticket: storedTicket !== undefined ? storedTicket : extractTicketNumber(subject),
        categories: m.categories || [],
        flagStatus: m.flag?.flagStatus || 'notFlagged',
        // Inbox tabs (by request, Dec 2026) -- NOT mutually exclusive;
        // the client filters the same list by whichever of these is
        // true, a message can show under several tabs at once.
        isFromClient: !!(fromAddress && fromClientMap[fromAddress.trim().toLowerCase()]),
        isFromInternal: !!(fromAddress && fromInternalMap[fromAddress.trim().toLowerCase()]),
        hasTicket: subjectHasTicketNumber(subject),
        isMonitoring: isMonitoringMessage(fromAddress, subject),
        isCritical: isCriticalMessage(subject, importance),
      };
    });
    res.json({ mailbox: MAILBOX, messages });
  } catch (err) {
    console.error('Helpdesk Mailbox: failed to list messages:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to load the mailbox.' });
  }
});

// The fixed catalog a technician can move a message into -- "strict
// guidelines" (by request): the client only ever shows/sends one of
// these `key`s, never a freeform folder name.
router.get('/destinations', (req, res) => {
  res.json({ destinations: ALLOWED_DESTINATIONS.map(({ key, label }) => ({ key, label })) });
});

// Category data. PRIMARY source (Dec 2026): the mailbox's own real
// master category list (graph-client.js's getMasterCategories(), needs
// MailboxSettings.Read -- not yet granted as of this writing, see that
// file's own comment). FALLBACK, whenever that live call 403s/errors:
// HELPDESK_CATEGORIES, a hand-maintained env var (semicolon-separated
// real category names, transcribed from a screenshot of the mailbox's
// actual category list, Dec 2026) -- the full known set (13 as of this
// writing), including the ones with no assigned colour. Both paths are
// cached together (one shared fetch/fallback feeds both the colour map
// and the plain name list below) so there's only ever one live Graph
// call, not one per consumer.
function parseSemicolonList(raw) {
  return (raw || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}
function parseCategoryColoursEnv(raw) {
  const map = {};
  parseSemicolonList(raw).forEach((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return;
    const name = pair.slice(0, eq).trim();
    const colour = pair.slice(eq + 1).trim();
    if (name && colour) map[name] = colour;
  });
  return map;
}
// Semicolon-separated "Name=colour" pairs, e.g. "Escalation=#dc2626" --
// a manual override applied on top of whichever source produced the raw
// category list, for any category Graph reports with no colour ("none")
// that should still show one. A category absent from every source just
// renders with the existing neutral pill style -- never an invented
// colour.
const CATEGORY_COLOURS_ENV_OVERRIDE = parseCategoryColoursEnv(process.env.HELPDESK_CATEGORY_COLOURS);
const CATEGORY_NAMES_ENV_FALLBACK = parseSemicolonList(process.env.HELPDESK_CATEGORIES);

const CATEGORY_CACHE_TTL_MS = 10 * 60 * 1000;
let rawCategoriesCache = null; // { data: [{displayName, colorPreset}], expiresAt }
async function getRawCategories() {
  if (rawCategoriesCache && Date.now() < rawCategoriesCache.expiresAt) return rawCategoriesCache.data;
  let data;
  try {
    const categories = await getMasterCategories();
    data = categories.map((c) => ({ displayName: c.displayName, colorPreset: c.color }));
  } catch (err) {
    console.error(
      'Helpdesk Mailbox: failed to read live master categories (needs MailboxSettings.Read), falling back to HELPDESK_CATEGORIES/HELPDESK_CATEGORY_COLOURS:',
      err.response?.data || err.message
    );
    const names = new Set([...CATEGORY_NAMES_ENV_FALLBACK, ...Object.keys(CATEGORY_COLOURS_ENV_OVERRIDE)]);
    data = [...names].map((displayName) => ({ displayName, colorPreset: null }));
  }
  rawCategoriesCache = { data, expiresAt: Date.now() + CATEGORY_CACHE_TTL_MS };
  return data;
}

async function getCategoryColours() {
  const raw = await getRawCategories();
  const map = {};
  for (const c of raw) {
    const hex = c.colorPreset ? PRESET_COLOR_HEX[c.colorPreset] : null;
    if (hex) map[c.displayName] = hex;
  }
  return { ...map, ...CATEGORY_COLOURS_ENV_OVERRIDE };
}

async function getAllCategoryNames() {
  const raw = await getRawCategories();
  return raw.map((c) => c.displayName);
}

router.get('/category-colours', async (req, res) => {
  res.json({ colours: await getCategoryColours() });
});

// The full known category list -- the checklist a "Set Categories"
// popup offers (by request, Dec 2026). Same live-else-env-fallback
// source as the colours above.
router.get('/categories', async (req, res) => {
  res.json({ categories: await getAllCategoryNames() });
});

// Which categories "require action" (by request, Dec 2026, naming the
// exact set from a screenshot of the Set Categories popup with those six
// ticked) -- these get a toned-down background fill on the main table's
// category pills, unlike every other category (outline only). A
// separate, hand-maintained env var rather than inferred from the "N. "
// ordering prefix -- the prefix doesn't line up cleanly with this set
// (both "4. {PERSON}" (in) and "4. Filing" (not in) share the same
// number), so this is an explicit list, not a derived one.
const ACTION_REQUIRED_CATEGORIES = new Set(parseSemicolonList(process.env.HELPDESK_ACTION_CATEGORIES));
router.get('/action-categories', (req, res) => {
  res.json({ categories: [...ACTION_REQUIRED_CATEGORIES] });
});

// subject/fromAddress are supplied by the client straight off the row it
// already has in memory, for the audit log ONLY (what a technician saw
// themselves move) -- never used to decide the Graph call itself, which
// is driven only by the message id (from the URL) and destinationKey
// (validated against ALLOWED_DESTINATIONS below). A caller lying about
// subject/fromAddress can only make its OWN audit row inaccurate, never
// move a different message or reach a different folder.
router.post('/messages/:id/move', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Mailbox is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const destinationKey = req.body?.destinationKey;
  const dest = ALLOWED_DESTINATIONS.find((d) => d.key === destinationKey);
  if (!dest) {
    return res.status(400).json({ error: `destinationKey must be one of: ${ALLOWED_DESTINATIONS.map((d) => d.key).join(', ')}.` });
  }
  const { subject, fromAddress, internetMessageId } = req.body || {};
  try {
    await moveMessageToFolder(req.params.id, destinationKey);
    const actor = actorFrom(req);
    db.recordMove({
      userEmail: actor.email,
      userName: actor.name,
      messageId: req.params.id,
      internetMessageId: internetMessageId || null,
      subject: subject || null,
      fromAddress: fromAddress || null,
      destinationKey: dest.key,
      destinationLabel: dest.label,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Mailbox: failed to move message:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to move the message.' });
  }
});

// Graph has no "add"/"remove" endpoint for a message's categories, only
// PATCH-the-whole-array -- so this always replaces the full set with
// whatever the client sends, never adds to or subtracts from what's
// already there. The client's own "Set Categories" popup is built around
// that: it shows every known category pre-ticked for whichever ones are
// currently on the message, and Save sends back the complete resulting
// list. Not validated against ALLOWED-anything here (unlike move's
// destinationKey) -- an arbitrary category name is harmless (Graph just
// creates it on the mailbox's own master list if it's new), so this
// trusts the array as given rather than rejecting anything not already
// known.
router.post('/messages/:id/categories', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Mailbox is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const categories = req.body?.categories;
  if (!Array.isArray(categories) || !categories.every((c) => typeof c === 'string')) {
    return res.status(400).json({ error: 'Body must be { categories: [string, ...] }.' });
  }
  try {
    await setMessageCategories(req.params.id, categories);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Mailbox: failed to set categories:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to set categories.' });
  }
});

// Single-click 3-stage cycle (by request, Dec 2026): "turn the flag on,
// Complete, and clear". Only these 3 real Graph flagStatus values are
// ever accepted -- the client is the one deciding which comes next in
// the cycle, this route just persists whichever one it's told.
const FLAG_STATUSES = new Set(['notFlagged', 'flagged', 'complete']);
router.post('/messages/:id/flag', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Mailbox is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const flagStatus = req.body?.flagStatus;
  if (!FLAG_STATUSES.has(flagStatus)) {
    return res.status(400).json({ error: `Body must be { flagStatus: ${[...FLAG_STATUSES].join('|')} }.` });
  }
  try {
    await setMessageFlag(req.params.id, flagStatus);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Mailbox: failed to set flag:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to set flag.' });
  }
});

// Strips artifacts of security tooling that leak into Graph's plain-text
// conversion but mean nothing to a human reading a preview (by request,
// Dec 2026, "leave out all the gobbledygook"): Inky's own inline-image
// placeholders (e.g. "[cid:inky-injection-inliner-...]"), and the
// <https://...> form a plain-text link renders as, which for a
// SafeLinks-rewrapped link is an enormous encoded tracking URL -- the
// visible anchor text right before it already says what it was. Doesn't
// touch the rest of the body; a real, non-wrapped URL a sender typed out
// in plain text is left alone (it was never inside <...>).
function cleanPlainTextBody(text) {
  if (!text) return text;
  return text
    .replace(/\[cid:[^\]]*\]/gi, '')
    .replace(/<(?:https?|mailto):[^>]*>/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Full plain-text body, on demand (Subject hover popup) -- NOT part of
// the bulk /messages list; see graph-client.js's own comment on why a
// per-message call replaced the earlier bulk bodyPreview field.
router.get('/messages/:id/body', async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Mailbox is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  try {
    const result = await getMessageBody(req.params.id);
    res.json({ body: cleanPlainTextBody(result.body), toRecipients: result.toRecipients, ccRecipients: result.ccRecipients });
  } catch (err) {
    console.error('Helpdesk Mailbox: failed to load message body:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to load the email body.' });
  }
});

// "Who" is purely this dashboard's own bookkeeping -- never written to
// the mailbox via Graph, see db.js's own comment on message_who. A
// blank/missing `who` clears the assignment (db.setWho() deletes the
// row) rather than storing an empty string. Keyed on internetMessageId
// (so the assignment survives a move), NOT the :id path param -- that
// stays in the URL only for REST-shape consistency with the move/
// categories routes above, which genuinely do need the current Graph
// id for their own Graph calls; this route makes no Graph call at all.
// Falls back to the Graph id only if a caller somehow has no
// internetMessageId to send (shouldn't happen for anything /messages
// itself returned), so the feature degrades rather than hard-fails.
router.post('/messages/:id/who', express.json(), (req, res) => {
  const who = typeof req.body?.who === 'string' ? req.body.who : '';
  const key = req.body?.internetMessageId || req.params.id;
  const actor = actorFrom(req);
  const saved = db.setWho(key, who, { userEmail: actor.email, userName: actor.name });
  res.json({ ok: true, who: saved });
});

// Ticket column (by request, Dec 2026) -- same shape as /who above,
// except an explicit blank is stored (not deleted) -- see db.js's own
// comment on why.
router.post('/messages/:id/ticket', express.json(), (req, res) => {
  const ticket = typeof req.body?.ticket === 'string' ? req.body.ticket : '';
  const key = req.body?.internetMessageId || req.params.id;
  const actor = actorFrom(req);
  const saved = db.setTicket(key, ticket, { userEmail: actor.email, userName: actor.name });
  res.json({ ok: true, ticket: saved });
});

module.exports = router;
