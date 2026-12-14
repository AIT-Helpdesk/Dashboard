require('dotenv').config({ path: require('path').resolve(__dirname, '..', '..', '.env') });

const path = require('path');
const fs = require('fs');

// Re-read the root .env every 15 minutes, by request -- so a value edited in
// the file (e.g. ENFORCE_ROTATE_LIMIT_LOWER/_UPPER above, rotate-limits.js)
// takes effect without a full server restart. dotenv's config() never
// overwrites an already-set process.env value by default, so this needs
// override:true to actually pick up a CHANGED value rather than just fill in
// one that happened to be missing the first time. Every .env-backed setting
// on this dashboard already reads process.env fresh on each use (e.g.
// showReadmeNames(), resolveRotateLimit()) rather than caching it into a
// local const at require time, so this alone is enough to make all of them
// live-reloadable -- a setting read into a top-level const here instead
// (PORT, HOST below) is the one exception, and stays fixed for the life of
// the process regardless, same as always. Never UNSETS a key that's been
// deleted from the file entirely -- dotenv only sets/overwrites -- a
// genuinely retired setting still needs a real restart. `.unref()`'d so this
// timer alone never keeps the process alive (same convention today-things'
// own cache-warming interval already uses) -- the real Express listener does
// that already.
const ROOT_ENV_PATH = path.resolve(__dirname, '..', '..', '.env');
setInterval(() => {
  require('dotenv').config({ path: ROOT_ENV_PATH, override: true });
}, 15 * 60 * 1000).unref();
const express = require('express');
const { getClient } = require('@dashboard/autotask-client');
const { exchangeCodeForTokens, BASE_URL: STRETY_BASE_URL, getPersonalClient } = require('@dashboard/strety-client');
// A wholly separate Strety connection, deliberately -- its own limited-
// access account, own OAuth client id/secret (packages/strety-autotask-
// sync/.env, not the repo-root .env every other package shares), own token
// file. See that package's README for why. Requiring this module has the
// side effect of loading ITS .env into process.env (same pattern as this
// file's own dotenv.config() call above), which is what makes
// STRETY_AUTOMATION_CLIENT_ID below resolve correctly.
const stretyAutomationClient = require('@dashboard/strety-autotask-sync/client.js');
const { registerAuthRoutes, requireAuth } = require('./auth');
const access4SmsWebhook = require('@dashboard/access4-sms/server.js');
const { canShowReadmeInHelp } = require('./show-readme-permissions.js');
const { rotateLimits } = require('./rotate-limits.js');
const { listFavoritePageIds, addFavorite, removeFavorite } = require('./favorites-db.js');
const { recordEvent: recordActivityEvent } = require('./activity-log-db.js');
// Requiring this has the side effect of creating/reseeding the
// udf_system_matches table (see that file's own comment) -- no routes of
// its own yet, just makes sure it exists and stays in sync with its own
// seed list on every server start, same as every other db.js on this
// dashboard.
require('./udf-system-matches-db.js');

const PORT = process.env.PORT || 3000;

// Page discovery + the live, mutable `pages` array, page visibility gating,
// nav-layout.json read/write, and the one-person dashboard-admin check all
// now live in ./registry.js -- split out so a page's own server.js (e.g.
// external-page-builder, ticket-info-tabs) can reach the same shared state
// and register a brand-new page package at runtime with no process
// restart. See that module's own comment for the full reasoning.
const {
  pages,
  pageVisibleTo,
  readNavLayout,
  writeNavLayout,
  readPageHelpText,
  writePageHelpText,
  isDashboardAdmin,
  categoryAccessFor,
  setMountPageRouterImpl,
  mountPageRouter,
} = require('./registry.js');

// The sidebar (drag-and-drop reorder AND right-click hide/unhide, both in
// app.js) is only editable by the one dashboard-admin account
// (isDashboardAdmin, registry.js) -- by request, replacing an earlier
// localhost-only gate (reachable only from a local dev copy, or by RDP'ing
// into the production box itself to hit its own localhost:3000 directly)
// entirely rather than layering this on top of it. Deliberate trade-off,
// already reasoned through: this now works from the real public domain
// too, for this one account specifically, not just from behind physical/
// RDP access to the box.

// Drops any `hidden: true` node (page or category) from a nav tree before
// it's sent to a non-admin browser -- not just visually filtered client
// side, so a hidden item's very existence never reaches anyone else's
// network tab. A surviving category also has its own children filtered the
// same way. The admin's (ADMIN_FULL_ACCESS's) own browser always gets the
// RAW tree (see /api/nav-layout below) so they can find and unhide
// something.
//
// A category with its OWN access rule configured (categoryAccessFor,
// registry.js -- e.g. .env's MENUCATEGORY_TESTING or
// MENUCATEGORY_TRACKERS_COMPLETE) is handled differently: that rule
// REPLACES the hidden:true check for that one category entirely, rather
// than adding to it -- an explicit rule is a stronger, more specific
// signal than the generic hidden flag. This is what makes every shape
// work correctly: "testing" (hidden:true, now opened back up to whoever
// MENUCATEGORY_TESTING lists, on top of Amber), "trackers-complete" (NOT
// hidden, now newly restricted down to only whoever
// MENUCATEGORY_TRACKERS_COMPLETE lists, having previously been visible to
// everyone), a blank-valued MENUCATEGORY_<ID> (open to everyone, never
// hidden, no individual lockdown needed), and a HIDE-valued one (excluded
// from a non-admin's sidebar exactly like plain hidden:true -- but
// pageVisibleTo, registry.js, still leaves the underlying page/API fully
// open, unlike a real name-restricted or ADMIN ONLY rule -- see
// categoryAccessFor's own comment for why that distinction exists: a
// category whose pages are also reachable through their own "-tabs"
// wrapper page needs its sidebar entry hidden without breaking that
// wrapper's own tabs, which load by hitting those same pages' APIs
// directly). A category's own children still get the plain hidden:true
// check regardless -- an access rule is a CATEGORY-level concept.
function stripHiddenForUser(tree, user) {
  return (tree || [])
    .filter((node) => {
      if (node.type === 'category') {
        const access = categoryAccessFor(node.id);
        if (access) {
          if (access.hide) return false;
          if (access.open) return true;
          const name = user?.name?.trim().toLowerCase();
          return !!name && access.names.includes(name);
        }
      }
      return !node.hidden;
    })
    .map((node) => {
      if (node.type !== 'category') return node;
      const shaped = { ...node, children: node.children.filter((c) => !c.hidden) };
      // A category admitted via its own access rule is no longer
      // "hidden" from THIS viewer's point of view -- strip the flag so
      // app.js's renderCategory() doesn't render it dimmed with a
      // "(hidden)" badge, which reads as a broken/admin-leftover artifact
      // to someone who was actually just explicitly granted access.
      // CONFIRMED the hard way against a real account (Dechen): the
      // category correctly passed the filter above (the right people got
      // let in), but the raw node still carried hidden:true through to
      // the client, which renderCategory() had only ever expected to see
      // on an ADMIN's own tree (see its own comment there) -- nobody else
      // was ever supposed to receive hidden:true at all before category
      // access rules existed, so this case was never handled.
      if (categoryAccessFor(node.id) !== null) delete shaped.hidden;
      return shaped;
    });
}

const app = express();

// Session + /auth/login, /auth/callback, /auth/logout, /api/me -- mounted
// first so sign-in itself is reachable while signed out. Everything
// registered after requireAuth() below (static files, pages-registry.js,
// per-page client.js, every /api/<page> router) requires a signed-in
// Microsoft 365 account from the tenant configured in .env.
registerAuthRoutes(app);

// Access4 SMS inbound webhook -- mounted here, BEFORE requireAuth below,
// same reasoning as /auth/* above: Access4's own server-to-server call
// (forwardToUrl, see packages/access4-sms/README.md's "Why this page
// doesn't receive real texts yet") can't do an interactive Microsoft 365
// login, so this can't sit behind the dashboard's normal session gate.
// Secured with its own shared secret instead (ACCESS4_SMS_WEBHOOK_SECRET
// in .env) -- read fresh on every request, not cached into a top-level
// const, so rotating it takes effect without a server restart (same
// live-.env-reload reasoning as the comment at the top of this file).
// Accepts the secret as a query param (?secret=...) since Access4's own
// "Forward to URL" setting is a plain URL field with no custom-header
// option, plus an X-Webhook-Secret header as a fallback for any other
// caller that can set one. Always answers 200 (even when the payload
// couldn't be understood) so an unrecognized/unconfirmed payload shape
// never triggers Access4 into a retry storm -- see
// handleInboundWebhookPayload()'s own comment for why that shape is
// still unconfirmed.
//
// BOTH a GET and a POST route (confirmed by Access4 support, Dec 2026):
// SASBOSS's own default callback is a GET with receivedAt/mobile/
// response/toMobile as query params, NOT the POST this was originally
// built against -- switching to a JSON POST needs "#json" appended to
// the callback URL configured on Access4's own side (see
// access4-sms/server.js's webhookUrlFor()). The GET route stays as a
// fallback for any reply that still lands on an older forwardToUrl
// registered before that suffix was added, or if Access4's own "#json"
// switch doesn't take for some reason -- real behavior from a
// third-party vendor whose docs didn't cover this, so this isn't
// trusted to hold until it's actually seen working in the logs.
function handleAccess4SmsWebhook(payload, req, res) {
  const configuredSecret = process.env.ACCESS4_SMS_WEBHOOK_SECRET;
  if (!configuredSecret) {
    console.error('[access4-sms webhook] ACCESS4_SMS_WEBHOOK_SECRET is not set in .env -- rejecting until it is configured.');
    return res.status(503).json({ error: 'Webhook not configured.' });
  }
  const provided = req.query.secret || req.get('X-Webhook-Secret');
  if (provided !== configuredSecret) {
    console.warn('[access4-sms webhook] rejected a request with a missing or incorrect secret.');
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  try {
    const result = access4SmsWebhook.handleInboundWebhookPayload(payload);
    if (!result.ok) console.warn('[access4-sms webhook]', result.reason);
  } catch (err) {
    console.error('[access4-sms webhook] failed to process payload:', err);
  }
  res.status(200).json({ ok: true });
}
app.post('/webhooks/access4-sms', express.json({ limit: '1mb' }), (req, res) => handleAccess4SmsWebhook(req.body, req, res));
app.get('/webhooks/access4-sms', (req, res) => handleAccess4SmsWebhook(req.query, req, res));

app.use(requireAuth);

// Every Strety connect/callback route below (three separate connections --
// shared, personal, automation) used to just res.send() a bare line of
// text on success/failure, leaving whoever just finished the real browser
// OAuth round trip with no way back to the dashboard except the browser's
// own back button. By request: a real "Return to Dashboard" button,
// wrapped around whatever plain message each call site already had.
// Plain <a>, not a JS reload -- navigating back to "/" is itself already a
// full fresh page load, so whichever page they land on (the shell's
// default) re-mounts and re-fetches live, no separate "refresh" step
// needed on top of the navigation itself.
// req.query.error/.error_description (used below) come straight off the
// OAuth redirect's own query string -- attacker-craftable, unlike every
// other message passed to stretyConnectPage() below, which are all
// hardcoded strings. Escaped before ever reaching stretyConnectPage()'s
// raw HTML interpolation.
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stretyConnectPage(message, returnHref = '/#whats-on') {
  // Lands specifically on What's On (#whats-on), not a bare "/" -- this is
  // a full browser navigation (not a SPA-internal route change), so it
  // resets every module-level JS variable client.js has, including
  // lastData/lastTodayTomorrowData. Landing on What's On this way means
  // its own mount() naturally re-fetches BOTH Scorecards and Today &
  // Tomorrow (including My Strety Tasks) fresh, correctly reflecting
  // whichever Strety connection was just (re)authorized -- by request, no
  // separate refresh-coupling code needed for that at all. A bare "/"
  // would instead land on whatever page happens to be first in the
  // sidebar (app.js's currentPageId() fallback), not necessarily this one.
  //
  // `returnHref`, when the caller passes one (the personal connect flow's
  // success case does), adds a real query flag on top of that --
  // confirmed necessary against real testing: Today & Tomorrow's own
  // /today-tomorrow response is cached server-side for 10 minutes per
  // email, so a plain fresh mount() still served the STALE
  // personalNotConnected result fetched before this connect happened,
  // even though the client-side reset alone was working correctly. See
  // whats-on/client.js's own handling of `?strety_connected=1`, which
  // force-bypasses that cache for this one load.
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Strety</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1.5rem; text-align: center;">
  <p>${message}</p>
  <a href="${returnHref}" style="display: inline-block; padding: 0.6rem 1.4rem; background: #2563eb; color: white; border-radius: 6px; text-decoration: none; font-weight: 600;">Return to Dashboard</a>
</body>
</html>`;
}

// Strety connection -- a separate, occasional admin-level action (connect
// the shared Strety integration this dashboard's Strety-backed pages use),
// distinct from the dashboard's own Microsoft 365 sign-in above. Mounted
// AFTER requireAuth (unlike the dashboard's own /auth/* routes, which have
// to work while signed out) -- only an already-signed-in dashboard user can
// (re)connect Strety. Confirmed against the real API that Strety has no
// client_credentials grant, so this real browser round-trip is the only way
// to obtain a token at all, not just a nicety.
function stretyRedirectUriFor(req) {
  // Same request-derived-host reasoning as auth.js's redirectUriFor() --
  // works from localhost during dev and the real domain in production
  // without a fixed env var, as long as each host's own callback URL is
  // separately registered with Strety.
  return `${req.protocol}://${req.get('host')}/auth/strety/callback`;
}

app.get('/auth/strety/connect', (req, res) => {
  if (!process.env.STRETY_CLIENT_ID) {
    return res.status(500).send('STRETY_CLIENT_ID is not configured in .env.');
  }
  const url = new URL(`${STRETY_BASE_URL}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', process.env.STRETY_CLIENT_ID);
  url.searchParams.set('redirect_uri', stretyRedirectUriFor(req));
  // Both scopes, not just `read` -- confirmed the token this connection had
  // been issuing was read-only: a real write attempt (POST a check-in) got
  // a 403 INVALID_SCOPE, "re-authorize the app with the required scopes."
  // What's On only ever reads, but this connection is shared account-wide
  // (see this package's own README), so a page that DOES need to write
  // (a one-time Autotask -> Strety check-in write) needs the token itself
  // to carry write access too.
  url.searchParams.set('scope', 'read write');
  // A hint, not a hard requirement -- Strety's own login page uses whatever
  // Strety session is already active in the browser doing the reconnect
  // (real, confirmed behavior: a browser already signed into strety.com as
  // a personal account reuses that session instead of prompting fresh), so
  // this connection's `connectedAs` can end up recording a real employee's
  // personal login rather than the shared helpdesk account, purely by
  // accident of whichever browser/session did the reconnecting. `login_hint`
  // is the standard OAuth2/OIDC convention for "please pre-fill this
  // address" -- NOT independently confirmed against Strety's own OAuth
  // implementation (this is a browser-rendered login page, not something
  // scriptable to verify), but a standards-compliant provider either honors
  // it or silently ignores an unrecognized param -- no working case gets
  // worse either way. Doesn't override an existing active session by
  // itself; logging out of Strety (or using a private window) first is
  // still the reliable way to guarantee a fresh prompt.
  url.searchParams.set('login_hint', 'helpdesk@ambientit.com.au');
  res.redirect(url.toString());
});

app.get('/auth/strety/callback', async (req, res) => {
  if (req.query.error) {
    return res.status(403).send(stretyConnectPage(`Strety authorization failed: ${escapeHtml(req.query.error_description || req.query.error)}`));
  }
  try {
    await exchangeCodeForTokens(req.query.code, stretyRedirectUriFor(req));
    res.send(stretyConnectPage('Strety connected successfully.'));
  } catch (err) {
    console.error('Strety OAuth callback failed:', err);
    res.status(500).send(stretyConnectPage('Strety connection failed. Check server logs.'));
  }
});

// The signed-in dashboard user's OWN personal Strety connection -- see
// @dashboard/strety-client's getPersonalClient() for the full "why a
// second connection at all" story. Unlike /auth/strety/connect above
// (one shared connection, same for everyone), THIS one's whole point is
// that it's per-person: the callback below has to know WHICH dashboard
// user just authorized, so it can store the resulting token under their
// own file rather than one shared one. That comes from req.session.user
// itself, not a query param -- both routes only ever run inside the same
// signed-in browser session that started the redirect round trip (mounted
// after requireAuth below, same as /auth/strety/connect), so there's
// nothing to pass through Strety and back.
function stretyPersonalRedirectUriFor(req) {
  return `${req.protocol}://${req.get('host')}/auth/strety-personal/callback`;
}

app.get('/auth/strety-personal/connect', (req, res) => {
  if (!process.env.STRETY_CLIENT_ID) {
    return res.status(500).send('STRETY_CLIENT_ID is not configured in .env.');
  }
  const url = new URL(`${STRETY_BASE_URL}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', process.env.STRETY_CLIENT_ID);
  url.searchParams.set('redirect_uri', stretyPersonalRedirectUriFor(req));
  // 'read write', not just 'read' -- this connection was read-only when
  // every personal-data feature it powered (My Strety Tasks, Today &
  // Tomorrow, Personal scorecards) only ever read. What's On's own manual
  // check-in feature (the scorecards' Update icon) now writes through
  // this same per-user connection -- confirmed the hard way (a real
  // 403 INVALID_SCOPE, "re-authorize the app with the required scopes")
  // that a token issued under the old read-only scope can't be upgraded
  // just by refreshing it; a fresh browser re-authorization via this
  // route is what's actually needed, same fix the shared connection's own
  // /auth/strety/connect already went through above.
  url.searchParams.set('scope', 'read write');
  // Hints Strety's login page toward the CURRENT dashboard user's own
  // email, so the right account is pre-filled -- same "hint, not a hard
  // requirement" caveat as the shared connection's own login_hint above
  // (an already-active Strety session in that browser gets reused
  // regardless). Unlike that one, this hint is genuinely correct for
  // whoever's clicking it, not a fixed guess.
  url.searchParams.set('login_hint', req.session.user.email);
  res.redirect(url.toString());
});

app.get('/auth/strety-personal/callback', async (req, res) => {
  if (req.query.error) {
    return res.status(403).send(stretyConnectPage(`Strety authorization failed: ${escapeHtml(req.query.error_description || req.query.error)}`));
  }
  try {
    await getPersonalClient(req.session.user.email).exchangeCodeForTokens(req.query.code, stretyPersonalRedirectUriFor(req));
    res.send(stretyConnectPage('Your Strety account is connected.', '/?strety_connected=1#whats-on'));
  } catch (err) {
    console.error('Strety personal OAuth callback failed:', err);
    res.status(500).send(stretyConnectPage('Strety connection failed. Check server logs.'));
  }
});

// The Autotask -> Strety automation's OWN connect/callback pair -- same
// shape as /auth/strety/connect above, just pointed at the automation's
// separate client id/token file (see stretyAutomationClient, above). Lives
// here (on this already-running, already-HTTPS-terminated server) rather
// than in packages/strety-autotask-sync itself, because the automation's
// own code is a periodic standalone script with no server of its own to
// catch an OAuth redirect with -- this one-time browser round-trip needs a
// real running endpoint, and this server already is one.
function stretyAutomationRedirectUriFor(req) {
  return `${req.protocol}://${req.get('host')}/auth/strety-automation/callback`;
}

// CONFIRMED root cause (2026-08-28), not just a theoretical risk: this
// route being reachable by any signed-in dashboard user, surfaced via a
// "Reconnect" link on What's On to everyone, is exactly how the shared
// automation connection ended up authorized as a real employee (Melissa)
// instead of helpdesk@ -- she clicked a "fix the stale numbers" banner on
// her own Helpdesk/Personal Scorecards view, and Strety's login page
// silently reused her own already-active session rather than the
// login_hint below. Every automated check-in since then was correctly,
// faithfully attributed to her -- there was no bug in what Strety recorded,
// only in who was allowed to trigger the reconnect. Gated to ADMIN_FULL_
// ACCESS (isDashboardAdmin, registry.js -- both here and its matching
// visibility gate in packages/whats-on/server.js's canSeeAutomationStatus)
// while a permanent design gets decided. This token store
// (packages/strety-autotask-sync/.tokens.json, via stretyAutomationClient)
// is read ONLY by sync.js's scheduled writes -- confirmed nothing
// dashboard-facing requires this module anywhere else, so reconnecting it
// here never affects what Strety data any user's own dashboard session
// sees.

// The admin gate above (isDashboardAdmin) fixed "wrong PERSON
// triggers the reconnect" -- it does NOT fix "the right person's own
// browser happens to already have a different Strety session active",
// which is a second, separate way this has gone wrong (Strety's login page
// silently reuses whatever session is already active, ignoring
// login_hint). By request, a real interstitial page now sits in front of
// the actual redirect -- shown by default; the redirect itself only fires
// from THIS page's own "Continue to Strety" link (`?go=1`), never directly
// from a bookmark/banner link straight into Strety. Also surfaces the
// currently-connected identity (connectedIdentity() -- a plain file read,
// works even mid-outage) so whoever's here can see at a glance whether
// it's already wrong, and a direct "Disconnect Only" link/route (below)
// for forcing it off without needing production file-system access.
function stretyAutomationConnectInterstitialPage() {
  const connectedAs = stretyAutomationClient.connectedIdentity();
  const currentLine = connectedAs
    ? `<p>Currently connected as: <strong>${escapeHtml(connectedAs)}</strong></p>`
    : `<p>Not currently connected.</p>`;
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Strety</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1.5rem; text-align: center;">
  <h2>Reconnect Helpdesk Automation</h2>
  ${currentLine}
  <p style="text-align: left; background: #fef3c7; border: 1px solid #f59e0b; border-radius: 6px; padding: 0.75rem 1rem;">
    <strong>Before continuing:</strong> make sure THIS browser is not already logged into Strety as
    anyone else -- Strety's own login page silently reuses whatever Strety session is already
    active, regardless of which account this tries to hint at. Log out of Strety first, or use a
    private/incognito window, then log in as <strong>helpdesk@ambientit.com.au</strong> when
    prompted.
  </p>
  <p>
    <a href="/auth/strety-automation/connect?go=1" style="display: inline-block; padding: 0.6rem 1.4rem; background: #2563eb; color: white; border-radius: 6px; text-decoration: none; font-weight: 600; margin: 0.3rem;">Continue to Strety</a>
    <a href="/auth/strety-automation/disconnect" style="display: inline-block; padding: 0.6rem 1.4rem; background: #b91c1c; color: white; border-radius: 6px; text-decoration: none; font-weight: 600; margin: 0.3rem;">Disconnect Only</a>
  </p>
  <p><a href="/#whats-on">Return to Dashboard</a></p>
</body>
</html>`;
}

app.get('/auth/strety-automation/connect', (req, res) => {
  if (!isDashboardAdmin(req)) {
    return res.status(403).send(stretyConnectPage('Reconnecting the Helpdesk automation account is restricted to Amber for now.'));
  }
  if (!process.env.STRETY_AUTOMATION_CLIENT_ID) {
    return res.status(500).send('STRETY_AUTOMATION_CLIENT_ID is not configured in packages/strety-autotask-sync/.env.');
  }
  if (req.query.go !== '1') {
    return res.send(stretyAutomationConnectInterstitialPage());
  }
  const url = new URL(`${STRETY_BASE_URL}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', process.env.STRETY_AUTOMATION_CLIENT_ID);
  url.searchParams.set('redirect_uri', stretyAutomationRedirectUriFor(req));
  url.searchParams.set('scope', 'read write');
  // A hint, not a hard requirement -- Strety's login page reuses whatever
  // Strety session is already active in the connecting browser regardless
  // of this hint. Doesn't override an existing active session by itself;
  // logging out of Strety (or using a private window) first is still the
  // reliable way to guarantee helpdesk@ gets prompted fresh. The admin gate
  // above is what actually prevents the wrong PERSON from reconnecting this
  // -- this hint alone never was that guarantee, which is exactly how it
  // went wrong last time.
  url.searchParams.set('login_hint', 'helpdesk@ambientit.com.au');
  res.redirect(url.toString());
});

app.get('/auth/strety-automation/callback', async (req, res) => {
  // Same admin gate as /connect above, checked again here rather than
  // trusted from that earlier request -- STRETY_AUTOMATION_CLIENT_ID isn't
  // treated as a secret (it's a plain OAuth query param, visible in this
  // very URL), so someone could in principle reach this callback with a
  // real code without ever passing through our own /connect route.
  if (!isDashboardAdmin(req)) {
    return res.status(403).send(stretyConnectPage('Reconnecting the Helpdesk automation account is restricted to Amber for now.'));
  }
  if (req.query.error) {
    return res.status(403).send(stretyConnectPage(`Strety authorization failed: ${escapeHtml(req.query.error_description || req.query.error)}`));
  }
  try {
    await stretyAutomationClient.exchangeCodeForTokens(req.query.code, stretyAutomationRedirectUriFor(req));
    // Names the identity it actually just connected as, by request -- the
    // whole point of the interstitial above is checking this BEFORE
    // authorizing; this closes the loop by confirming it AFTER, so a wrong
    // reconnect (the browser's own Strety session wasn't actually helpdesk@,
    // despite the warning) is caught immediately rather than discovered
    // later from a wrongly-attributed check-in.
    const connectedAs = stretyAutomationClient.connectedIdentity();
    res.send(
      stretyConnectPage(
        connectedAs
          ? `Strety (Autotask sync automation account) connected successfully, as ${escapeHtml(connectedAs)}.`
          : 'Strety (Autotask sync automation account) connected successfully.'
      )
    );
  } catch (err) {
    console.error('Strety automation OAuth callback failed:', err);
    res.status(500).send(stretyConnectPage('Strety automation connection failed. Check server logs.'));
  }
});

// A real "Disconnect" action, by request -- the only previous way to force
// a stale/wrong-account connection off was deleting .tokens.json by hand on
// the production box. Same admin gate as connect/callback above. The
// scheduled sync (sync.js) will start failing on its next run until
// reconnected -- that's the point, not a side effect: better a loud,
// visible failure on What's On than continuing to write as the wrong
// account.
app.get('/auth/strety-automation/disconnect', (req, res) => {
  if (!isDashboardAdmin(req)) {
    return res.status(403).send(stretyConnectPage('Disconnecting the Helpdesk automation account is restricted to Amber for now.'));
  }
  stretyAutomationClient.clearTokens();
  res.send(
    `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Strety</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1.5rem; text-align: center;">
  <p>Helpdesk automation account disconnected. The scheduled sync will fail (visibly, on What's On) until reconnected.</p>
  <p>
    <a href="/auth/strety-automation/connect" style="display: inline-block; padding: 0.6rem 1.4rem; background: #2563eb; color: white; border-radius: 6px; text-decoration: none; font-weight: 600; margin: 0.3rem;">Reconnect Now</a>
    <a href="/#whats-on" style="display: inline-block; padding: 0.6rem 1.4rem; background: #6b7280; color: white; border-radius: 6px; text-decoration: none; font-weight: 600; margin: 0.3rem;">Return to Dashboard</a>
  </p>
</body>
</html>`
  );
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/pages-registry.js', (req, res) => {
  const entries = pages
    .filter((p) => pageVisibleTo(p, req.session.user))
    .map(
      (p) =>
        `  { id: ${JSON.stringify(p.id)}, label: ${JSON.stringify(p.label)}, external: ${JSON.stringify(!!p.external)}, tabbed: ${JSON.stringify(!!p.tabbed)}, module: () => import('/pages/${p.id}/client.js') },`
    )
    .join('\n');
  // Never cached, by request (a real incident -- a page's own client.js was
  // edited/fixed on disk, but a browser that only ever clicked that page's
  // own in-app "Refresh" button, never a real page reload, kept running the
  // STALE dynamically-imported module indefinitely; Express's default
  // sendFile/send Cache-Control still lets a browser serve a disk-cached
  // copy without even a revalidation round trip in some cases). These two
  // routes are the ENTIRE page-loading mechanism (the module list, and
  // every page's own client.js), so a normal page reload must always see
  // the current file, not a cached one.
  res.set('Cache-Control', 'no-store');
  res.type('application/javascript').send(`export const pages = [\n${entries}\n];\n`);
});

app.get('/pages/:id/client.js', (req, res) => {
  const page = pages.find((p) => p.id === req.params.id);
  if (!page || !page.client || !pageVisibleTo(page, req.session.user)) return res.status(404).end();
  // See /pages-registry.js's own comment above -- same "never cached"
  // reasoning, same incident.
  res.set('Cache-Control', 'no-store');
  res.type('application/javascript').sendFile(path.join(page.root, page.client));
});

// Every real page id currently placed SOMEWHERE in the tree -- a root
// entry, or a child of some category. One level of recursion only,
// same assumption every other tree walk in this codebase already
// makes (categories never nest). Deliberately does NOT look inside any
// tabbed page's own tab list -- being shown as a TAB is a separate,
// page-local concept from being IN THE SHARED MENU, by request ("every
// page should exist in the menu somewhere... add them even if they are
// in a tab page").
function collectMenuPlacedPageIds(tree) {
  const ids = new Set();
  for (const node of tree) {
    if (node.type === 'page') ids.add(node.id);
    else if (node.type === 'category' && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child.type === 'page') ids.add(child.id);
      }
    }
  }
  return ids;
}

// Reserved id for the "Missing Pages" category below -- this is the one
// place that needs to agree with itself on what it's called, including
// matching a REAL category someone made by hand (e.g. via .env's own
// MENUCATEGORY_MISSING_PAGES, exactly what this was built to recognise
// -- see the GET route's own comment for why that's merged into rather
// than treated as a collision).
const MISSING_PAGES_CATEGORY_ID = 'missing-pages';

app.get('/api/nav-layout', (req, res) => {
  const admin = isDashboardAdmin(req);
  const rawTree = readNavLayout() || [];
  // Computed fresh on every read -- a safety net, by request, so a real
  // page can never silently become unreachable from the sidebar just
  // because nobody filed it anywhere yet. Admin-only (hidden: true when
  // created fresh below -- stripped from a non-admin's own tree by
  // stripHiddenForUser below either way, so there's no point computing
  // this for them at all) and only appended when there's actually at
  // least one orphaned page -- an always-empty category permanently
  // cluttering the admin's sidebar would defeat the point.
  //
  // If a REAL "Missing Pages" category already exists (same id/label --
  // e.g. hand-made via .env's own MENUCATEGORY_MISSING_PAGES, by
  // request, specifically so it can carry its own access/hide rule the
  // same way "Testing"/"Trackers - Complete" etc already do), the
  // computed orphans are appended into THAT one instead of a second,
  // colliding node. Deliberately NOT stripped back out on save (PUT,
  // below) -- if the admin saves without first dragging an orphan
  // elsewhere, it simply becomes a real, persisted member of this
  // category from then on, which is a perfectly good outcome (it's now
  // genuinely filed, just into this category specifically), not a bug
  // to guard against. Next read, collectMenuPlacedPageIds() already
  // counts it as placed (this category's own children count, same as
  // any other), so it's never computed as missing again either way --
  // the whole thing self-stabilizes with no special-casing needed on
  // the write side.
  let tree = rawTree;
  if (admin) {
    const placedIds = collectMenuPlacedPageIds(rawTree);
    const missingPages = pages.filter((p) => !placedIds.has(p.id));
    if (missingPages.length > 0) {
      const missingNodes = missingPages.map((p) => ({ type: 'page', id: p.id }));
      const existingIndex = rawTree.findIndex((n) => n.type === 'category' && n.id === MISSING_PAGES_CATEGORY_ID);
      tree =
        existingIndex !== -1
          ? rawTree.map((n, i) => (i === existingIndex ? { ...n, children: [...n.children, ...missingNodes] } : n))
          : [...rawTree, { type: 'category', id: MISSING_PAGES_CATEGORY_ID, label: 'Missing Pages', hidden: true, children: missingNodes }];
    }
  }
  res.json({ tree: admin ? tree : stripHiddenForUser(tree, req.session.user), editable: admin });
});

app.put('/api/nav-layout', express.json(), (req, res) => {
  // Enforced here too, not just hidden in the UI (a hidden drag handle is
  // not access control) -- a request to save a layout from anyone other
  // than the one admin account is rejected outright, regardless of what
  // the client sent.
  if (!isDashboardAdmin(req)) {
    return res.status(403).json({ error: 'Only Amber can edit the sidebar layout.' });
  }
  if (!Array.isArray(req.body?.tree)) {
    return res.status(400).json({ error: 'Body must be { tree: [...] }.' });
  }
  // No special-casing needed for "Missing Pages" here -- see GET
  // above's own comment for why saving it as a real category (if the
  // admin doesn't drag an orphan elsewhere first) is a fine outcome,
  // not something to strip back out.
  writeNavLayout(req.body.tree);
  res.json({ ok: true });
});

// "My Favourites" -- a per-user (not per-browser, not the shared nav tree)
// list of sidebar page ids, by request: persists across sessions, devices,
// and browsers for the same signed-in person, unlike Rotate (app.js's own
// localStorage-only rotateIds). Keyed by the session's own lowercased
// email (auth.js), same per-identity key announcements/db.js's own
// acknowledgements table already uses. Open to every signed-in user, not
// admin-gated -- anyone can keep their own favourites list, same as
// anyone can already use Rotate.
app.get('/api/favorites', (req, res) => {
  res.json({ pageIds: listFavoritePageIds(req.session.user.email) });
});

app.post('/api/favorites/:pageId', (req, res) => {
  if (!pages.some((p) => p.id === req.params.pageId)) {
    return res.status(400).json({ error: 'Unknown page id.' });
  }
  addFavorite(req.session.user.email, req.params.pageId);
  res.json({ ok: true });
});

app.delete('/api/favorites/:pageId', (req, res) => {
  removeFavorite(req.session.user.email, req.params.pageId);
  res.status(204).end();
});

// Staff activity tracking -- by request (Nov 2026). Open to every signed-in
// user (anyone needs to be able to log their OWN navigation/actions), never
// gated by a page's own restrictedTo -- deliberately registered here
// alongside /api/favorites rather than inside packages/activity-log's own
// server.js, whose restrictedTo: [] (admin-only) would otherwise block a
// non-admin from ever reaching it. The identity recorded is always THIS
// session's own (req.session.user), never anything the client claims --
// same "never trust client-submitted identity" rule every other write
// route on this dashboard already follows. Fire-and-forget from the
// client's own point of view (app.js never awaits this before continuing
// navigation) -- a failure here must never block or visibly disrupt
// normal use of the dashboard.
app.post('/api/activity-log/track', express.json(), (req, res) => {
  const { eventType, pageId, visitId, details } = req.body || {};
  if (!eventType) return res.status(400).json({ error: 'eventType is required.' });
  try {
    recordActivityEvent({
      email: req.session.user.email,
      name: req.session.user.name,
      eventType: String(eventType).slice(0, 100),
      pageId: pageId ? String(pageId).slice(0, 200) : null,
      visitId: visitId ? String(visitId).slice(0, 100) : null,
      details: details ? String(details).slice(0, 2000) : null,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Activity log: failed to record event:', err.message);
    res.status(500).json({ error: 'Could not record this event.' });
  }
});

// Dashboard-wide Help button (bottom-right "?", every page --
// packages/shell/public/app.js's openHelpModal()) -- just a boolean, not
// sensitive on its own, so no gate beyond requireAuth above. Lets the
// client decide whether to render the "Show README" button at all without
// guessing from a hidden 403 on the real content route below.
app.get('/api/help/can-show-readme', (req, res) => {
  res.json({ allowed: canShowReadmeInHelp(req) });
});

// Rotate time enforcement -- just two numbers (or null), not sensitive on
// their own, so no gate beyond requireAuth above. See rotate-limits.js for
// the full reasoning; app.js's setRotateTime() fetches this once and caches
// it, same "fetched once, can't change mid-session without a restart anyway"
// convention can-show-readme above already follows.
app.get('/api/rotate-limits', (req, res) => {
  res.json(rotateLimits());
});

// The actual README content -- gated here too, not just hidden client-side
// (same "never trust a client-side hide alone" reasoning CONTRACT_MANAGER's
// own write route uses), since a page's README can carry internal
// implementation detail not meant for every signed-in user. `pages` already
// carries each page's own real absolute `root` path (registry.js's
// discoverPages()) -- no path-construction guesswork needed. A page with no
// README.md at all (several real ones don't -- client-info-tabs,
// ticket-info-tabs, service-actions, ...) 404s with a plain message rather
// than a 500, since that's an expected, not exceptional, case.
app.get('/api/help/readme/:pageId', (req, res) => {
  if (!canShowReadmeInHelp(req)) {
    return res.status(403).json({ error: 'Only specific people can view a page README from Help.' });
  }
  const page = pages.find((p) => p.id === req.params.pageId);
  if (!page) return res.status(404).json({ error: 'Unknown page.' });
  fs.readFile(path.join(page.root, 'README.md'), 'utf8', (err, text) => {
    if (err) {
      if (err.code === 'ENOENT') return res.status(404).json({ error: 'No README available for this page.' });
      console.error(err);
      return res.status(500).json({ error: err.message });
    }
    res.json({ text });
  });
});

// End-user-visible Help text for a page (app.js's openHelpModal(), shown
// ABOVE the gated "Show README" section above -- by request, "maintain
// user help on the help page... Show Readme... only to get to that
// technical detail"). Visible to everyone signed in (no gate on the GET,
// same as the six "-tabs" pages' own analogous /help-text GET in
// tab-page-server.js), editable only by the dashboard admin (same
// isDashboardAdmin gate /api/nav-layout's own PUT uses above) -- this is
// the SAME editing capability Amber already has for those six tabbed
// pages' own Help tab, just extended dashboard-wide via one shared file
// (registry.js's readPageHelpText()/writePageHelpText()) instead of one
// per tabbed page.
app.get('/api/help/text/:pageId', (req, res) => {
  res.json({ text: readPageHelpText(req.params.pageId), editable: isDashboardAdmin(req) });
});

app.put('/api/help/text/:pageId', express.json(), (req, res) => {
  if (!isDashboardAdmin(req)) {
    return res.status(403).json({ error: 'Only Amber can edit page help text.' });
  }
  if (typeof req.body?.text !== 'string') {
    return res.status(400).json({ error: 'Body must be { text: string }.' });
  }
  writePageHelpText(req.params.pageId, req.body.text);
  res.json({ ok: true });
});

app.get('/api/health', async (req, res) => {
  try {
    const client = await getClient();
    const ok = await client.testConnection();
    res.json({ ok });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// The actual /api/<id> router-mount logic -- registered here (once) as
// registry.js's mountPageRouterImpl, so registerPage() (called by a page
// created at RUNTIME, e.g. External Page Builder, Tab Page Builder) can
// trigger this same mounting for a brand-new page too, not just the ones
// discovered at startup below. Same restrictedTo check as the
// page-serving routes above -- otherwise a page hidden from the
// sidebar/client.js would still leak its real data to anyone who guessed
// its /api/<id> path.
setMountPageRouterImpl((page) => {
  if (!page.server) return;
  const router = require(path.join(page.root, page.server));
  app.use(`/api/${page.id}`, (req, res, next) => {
    if (!pageVisibleTo(page, req.session.user)) return res.status(404).json({ error: 'Not found.' });
    next();
  }, router);
});
for (const page of pages) mountPageRouter(page);

// Bound to localhost-only, not every network interface -- the intended path
// in is always through a reverse proxy (Caddy in production, terminating
// real HTTPS) in front of this port, never this raw HTTP port directly.
// HOST is overridable via env var for the rare case that's not true (e.g. a
// container where the proxy is a separate host), but 127.0.0.1 is the safe
// default so a firewall misconfiguration doesn't expose plain-HTTP sign-in
// straight to the internet.
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`Dashboard shell running at http://${HOST}:${PORT}`);
  console.log(`Pages loaded: ${pages.map((p) => p.id).join(', ') || '(none)'}`);
});