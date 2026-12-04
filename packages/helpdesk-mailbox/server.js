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
    const messages = raw.map((m) => ({
      id: m.id,
      importance: m.importance || 'normal',
      receivedDateTime: m.receivedDateTime,
      fromName: m.from?.emailAddress?.name || null,
      fromAddress: m.from?.emailAddress?.address || null,
      subject: m.subject || '',
      attachmentNames: realAttachmentNames(m.attachments),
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

// Category name -> CSS colour. PRIMARY source (Dec 2026): the mailbox's
// own real master category list (graph-client.js's getMasterCategories(),
// needs MailboxSettings.Read -- not yet granted as of this writing, see
// that file's own comment), mapped through PRESET_COLOR_HEX. FALLBACK:
// HELPDESK_CATEGORY_COLOURS, a hand-maintained env var (semicolon-
// separated "Name=colour" pairs, e.g. "Escalation=#dc2626") -- originally
// transcribed from a screenshot before the live lookup existed, kept now
// as what's used whenever the live call 403s/errors, and as a manual
// override on top of it for any category Graph reports with no colour
// ("none") that should still show one. A category absent from both just
// renders with the existing neutral pill style -- never an invented
// colour.
function parseCategoryColoursEnv(raw) {
  const map = {};
  (raw || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1) return;
      const name = pair.slice(0, eq).trim();
      const colour = pair.slice(eq + 1).trim();
      if (name && colour) map[name] = colour;
    });
  return map;
}
const CATEGORY_COLOURS_ENV_OVERRIDE = parseCategoryColoursEnv(process.env.HELPDESK_CATEGORY_COLOURS);

const CATEGORY_COLOURS_CACHE_TTL_MS = 10 * 60 * 1000;
let categoryColoursCache = null; // { data, expiresAt }
async function getCategoryColours() {
  if (categoryColoursCache && Date.now() < categoryColoursCache.expiresAt) return categoryColoursCache.data;
  let map;
  try {
    const categories = await getMasterCategories();
    map = {};
    for (const c of categories) {
      const hex = PRESET_COLOR_HEX[c.color];
      if (hex) map[c.displayName] = hex;
    }
    map = { ...map, ...CATEGORY_COLOURS_ENV_OVERRIDE };
  } catch (err) {
    console.error(
      'Helpdesk Mailbox: failed to read live master categories (needs MailboxSettings.Read), falling back to HELPDESK_CATEGORY_COLOURS:',
      err.response?.data || err.message
    );
    map = CATEGORY_COLOURS_ENV_OVERRIDE;
  }
  categoryColoursCache = { data: map, expiresAt: Date.now() + CATEGORY_COLOURS_CACHE_TTL_MS };
  return map;
}

router.get('/category-colours', async (req, res) => {
  res.json({ colours: await getCategoryColours() });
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
  const { subject, fromAddress } = req.body || {};
  try {
    await moveMessageToFolder(req.params.id, destinationKey);
    const actor = actorFrom(req);
    db.recordMove({
      userEmail: actor.email,
      userName: actor.name,
      messageId: req.params.id,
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

module.exports = router;
