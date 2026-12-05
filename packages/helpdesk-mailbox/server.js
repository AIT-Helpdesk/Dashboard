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
const {
  helpdeskMailboxConfigured,
  listInboxMessages,
  moveMessageToFolder,
  setMessageCategories,
  getMasterCategories,
  PRESET_COLOR_HEX,
  ALLOWED_DESTINATIONS,
  MAILBOX,
} = require('./graph-client.js');

const router = express.Router();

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
    // Keyed on internetMessageId, NOT Graph's own id -- that one changes
    // on every move (see graph-client.js's own comment), which would
    // silently orphan the assignment the next time this list reloads.
    const whoMap = db.getWhoMap(raw.map((m) => m.internetMessageId).filter(Boolean));
    const messages = raw.map((m) => ({
      id: m.id,
      internetMessageId: m.internetMessageId || null,
      importance: m.importance || 'normal',
      receivedDateTime: m.receivedDateTime,
      fromName: m.from?.emailAddress?.name || null,
      fromAddress: m.from?.emailAddress?.address || null,
      subject: m.subject || '',
      attachmentNames: realAttachmentNames(m.attachments),
      who: (m.internetMessageId && whoMap[m.internetMessageId]) || null,
      categories: m.categories || [],
      flagStatus: m.flag?.flagStatus || 'notFlagged',
    }));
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

module.exports = router;
