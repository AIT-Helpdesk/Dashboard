// Microsoft 365 (Entra ID / Azure AD) sign-in, via OpenID Connect -- gates
// every page and every /api/* route behind a signed-in account from your own
// tenant. See ../../README.md "Securing the dashboard" for the Entra admin
// center setup this depends on (app registration, client secret, redirect URI).
const os = require('os');
const session = require('express-session');
const { ConfidentialClientApplication } = require('@azure/msal-node');
const { isDashboardAdmin } = require('./registry.js');
const { recordEvent: recordActivityEvent } = require('./activity-log-db.js');

const {
  AUTH_CLIENT_ID,
  AUTH_CLIENT_SECRET,
  AUTH_TENANT_ID,
  // Optional extra narrowing on top of the tenant restriction below -- a
  // comma-separated allowlist of exact M365 email addresses. Leave unset to
  // allow anyone who can sign in to the tenant (still gate-kept by Entra's
  // own "Assignment required" toggle on the app registration, if you use it).
  AUTH_ALLOWED_USERS,
  SESSION_SECRET,
} = process.env;

const REQUIRED = { AUTH_CLIENT_ID, AUTH_CLIENT_SECRET, AUTH_TENANT_ID, SESSION_SECRET };
for (const [name, value] of Object.entries(REQUIRED)) {
  if (!value) {
    throw new Error(
      `Missing required env var ${name} -- see README.md "Securing the dashboard" for Entra ID setup.`
    );
  }
}

const scopes = ['openid', 'profile', 'email', 'User.Read', 'Calendars.ReadWrite', 'Mail.ReadWrite.Shared'];

// Resource (Graph) scopes ONLY -- used for acquireTokenSilent below, which
// requests an access token for a specific resource. openid/profile/email
// aren't resource scopes (they only shape the ID token from the initial
// sign-in), so they're deliberately left out here; including them in a
// silent-token request is invalid.
const graphScopes = ['User.Read', 'Calendars.ReadWrite', 'Mail.ReadWrite.Shared'];

// Mail.ReadWrite.Shared WAS deliberately left out here for the Helpdesk Inbound page
// (considered, then reverted, Dec 2026): a DELEGATED Graph permission can't
// be scoped to one mailbox -- it grants the app a token that can read
// whatever mailbox the SIGNED-IN user personally has Exchange permission
// on, which is never just the one shared mailbox a page wants. That
// reasoning still holds for the MAIN Helpdesk mailbox (packages/helpdesk-
// mailbox's own app-only Entra app registration + Exchange Application
// Access Policy, same shape as Invoice Intake's, is what actually enforces
// "only this one mailbox," independent of what any individual technician
// can reach).
//
// It's added back here anyway (Dec 2026) as a STOPGAP specifically for the
// Filing tab's second mailbox (AUTO_ATTACH_MAILBOX, at.ticket@ambientit.
// com.au): the equivalent Exchange Application Access Policy for that
// mailbox has been correctly configured (confirmed via Test-
// ApplicationAccessPolicy and three separate control-mailbox tests) but
// still isn't being honoured by live Graph calls, for reasons that could
// not be diagnosed or fixed from this side -- Microsoft support's own
// turnaround on this is measured in days/weeks, not acceptable while this
// feature is needed now. Delegated access sidesteps that stuck Exchange
// policy entirely: Filing's own routes (packages/helpdesk-mailbox/
// server.js) pass getGraphTokenForSession(req)'s token into graph-client.
// js's AUTO_ATTACH_* functions, which use it in place of their own app-
// only token when one is supplied. This DOES reintroduce the blast-radius
// widening described above, scoped to whoever is signed in and has real
// Exchange permission on AUTO_ATTACH_MAILBOX -- accepted as a deliberate,
// known trade-off for now (confirmed with Amber), not a permanent
// replacement for the app-only+policy approach once Exchange's side starts
// working. Mail.ReadWrite.Shared, not plain Mail.ReadWrite -- confirmed
// live, Dec 2026: the PLAIN (non-.Shared) delegated scope only ever
// covers the signed-in user's OWN mailbox (/me), regardless of real
// Exchange Full Access permission on another mailbox -- a live attempt
// against AUTO_ATTACH_MAILBOX with plain Mail.ReadWrite came back
// ErrorAccessDenied/ODataAuthorizationException from Exchange itself, not
// from the dashboard's own code. ".Shared" is Microsoft's own distinct
// scope specifically for a mailbox other than the signed-in user's own
// that they've been granted Exchange permission on (Full Access, in this
// case) -- also covers write/move, so one scope covers Send to Ticket's
// move-to-Filed step too, same as plain Mail.ReadWrite would have for
// /me. Every already-signed-in session needs a fresh sign-out/sign-in to
// actually pick up this new scope -- MSAL's cached refresh token from
// before this change was added was never consented for it.

// Derived from the CURRENT request's own Host header, not a single fixed
// env var -- this app is reachable at more than one address at once
// (localhost:3000 directly, and the real dashboard domain via Caddy), and
// each needs its own matching Redirect URI, both already registered in
// Entra. A fixed redirectUri (the original design) meant signing in from
// localhost still got redirected to the production URL by Microsoft --
// breaking anything (like the sidebar-editing feature) that depends on
// actually staying on localhost through a full sign-in. `req.protocol`
// reflects `X-Forwarded-Proto` when behind Caddy (trust proxy is enabled
// below) so this comes out `https://dashboard...` in production and
// `http://localhost:3000` for a direct local hit, automatically.
function redirectUriFor(req) {
  return `${req.protocol}://${req.get('host')}/auth/callback`;
}

const msalClient = new ConfidentialClientApplication({
  auth: {
    clientId: AUTH_CLIENT_ID,
    authority: `https://login.microsoftonline.com/${AUTH_TENANT_ID}`,
    clientSecret: AUTH_CLIENT_SECRET,
  },
});

const allowedUsers = AUTH_ALLOWED_USERS
  ? new Set(
      AUTH_ALLOWED_USERS.split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    )
  : null;

// Blocks anything mounted after it in server.js until the session has a
// signed-in user. API calls get a plain 401 (the frontend's fetch wrapper in
// public/app.js turns that into a redirect to /auth/login) rather than a
// redirect, since a redirect response to a fetch() call would just hand the
// page back as unexpected JSON and break every page's error handling.
function requireAuth(req, res, next) {
  if (req.session.user) return next();
  if (req.path.startsWith('/api/')) {
    // sessionExpired: true marks THIS as the dashboard's own "you're not
    // signed in at all" 401 -- the one case public/app.js's global fetch
    // wrapper should force a full re-login redirect for. Real bug,
    // confirmed live: a page's OWN route can also legitimately return a
    // 401 for a narrower reason (e.g. helpdesk-mailbox's Filing/My Mail
    // tabs, when their own delegated Microsoft token specifically has
    // expired -- see their own routes' 401 bodies, which carry no such
    // flag) -- the global wrapper used to treat EVERY 401 identically and
    // force a dashboard-wide re-login even though the real session was
    // completely fine, bouncing the whole page back to its default tab.
    return res.status(401).json({ error: 'Not signed in.', sessionExpired: true });
  }
  req.session.postLoginRedirect = req.originalUrl;
  res.redirect('/auth/login');
}

// Mounts the session middleware and the /auth/* routes -- called BEFORE
// app.use(requireAuth) in server.js so sign-in itself is reachable while
// signed out, and BEFORE express.static so no page or asset is served to an
// unauthenticated request.
function registerAuthRoutes(app) {
  app.set('trust proxy', 1); // needed for `cookie.secure` to work correctly if this ever sits behind a reverse proxy/load balancer
  app.use(
    session({
      secret: SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        maxAge: 8 * 60 * 60 * 1000, // 8-hour session -- an internal work tool, not a long-lived login
        // 'auto' rather than a fixed true/false -- same reasoning as
        // redirectUriFor() above: this app is reached over both plain HTTP
        // (localhost:3000 directly) and real HTTPS (the production domain,
        // via Caddy) at once. 'auto' sets Secure per-request from
        // `req.secure` (which respects trust proxy / X-Forwarded-Proto
        // below), rather than a single startup-time decision that would
        // either break the localhost cookie (marked Secure, so the browser
        // silently refuses to send it over plain HTTP) or weaken the
        // production one.
        secure: 'auto',
        sameSite: 'lax',
      },
    })
  );

  app.get('/auth/login', async (req, res) => {
    try {
      const url = await msalClient.getAuthCodeUrl({ scopes, redirectUri: redirectUriFor(req) });
      res.redirect(url);
    } catch (err) {
      console.error('Failed to build Microsoft login URL:', err);
      res.status(500).send('Failed to start sign-in. Check server logs.');
    }
  });

  app.get('/auth/callback', async (req, res) => {
    if (req.query.error) {
      // User cancelled, or admin consent is missing, etc. -- Microsoft's own
      // description is the most useful thing to show here.
      return res.status(403).send(`Sign-in failed: ${req.query.error_description || req.query.error}`);
    }
    try {
      // Recomputed from THIS request, not passed through from /auth/login --
      // but it comes out identical, because Microsoft only ever lands the
      // browser back here BY navigating it to the exact redirect_uri /auth/login
      // sent, so the browser's current host at this exact moment always
      // matches what was requested.
      const tokenResponse = await msalClient.acquireTokenByCode({ code: req.query.code, scopes, redirectUri: redirectUriFor(req) });
      const email = (tokenResponse.account.username || '').toLowerCase();

      // Defense-in-depth on top of the app registration already being
      // single-tenant in Entra: reject any token that somehow isn't from
      // this exact tenant, and (if configured) narrow further to an
      // explicit email allowlist.
      if (tokenResponse.account.tenantId !== AUTH_TENANT_ID) {
        return res.status(403).send('Wrong Microsoft 365 organization.');
      }
      if (allowedUsers && !allowedUsers.has(email)) {
        return res.status(403).send('Your Microsoft 365 account is not authorized for this dashboard.');
      }

      req.session.user = { name: tokenResponse.account.name, email: tokenResponse.account.username };
      // A fresh real sign-in (the express-session cookie was empty or
      // expired before this callback) -- by request (Nov 2026), staff
      // activity tracking's own "login" event. Recorded here, not from a
      // client-side call, so it's captured even if app.js's own JS hasn't
      // loaded yet, and can never be spoofed by anything the browser sends.
      try {
        recordActivityEvent({ email, name: tokenResponse.account.name, eventType: 'login' });
      } catch (err) {
        console.error('Activity log: failed to record login event:', err.message);
      }
      // homeAccountId, not the token itself -- MSAL's own token cache (see
      // getGraphTokenForSession below) already holds the real access/refresh
      // tokens, keyed by account; the session only needs to remember WHICH
      // account is this browser's, so a later request can look its own
      // tokens back up and silently renew them via MSAL rather than this
      // app managing raw tokens/expiry itself.
      req.session.msalHomeAccountId = tokenResponse.account.homeAccountId;
      const redirectTo = req.session.postLoginRedirect || '/';
      delete req.session.postLoginRedirect;
      res.redirect(redirectTo);
    } catch (err) {
      console.error('Microsoft sign-in callback failed:', err);
      res.status(500).send('Sign-in failed. Check server logs.');
    }
  });

  app.get('/auth/logout', (req, res) => {
    // Same request-derived origin as sign-in -- signing out from localhost
    // lands back on localhost, signing out from the real domain lands back
    // there, rather than always bouncing to one fixed address.
    const origin = `${req.protocol}://${req.get('host')}`;
    req.session.destroy(() => {
      // Also ends the Microsoft session, not just this app's -- otherwise
      // "sign out" silently signs back in immediately via the still-live
      // Microsoft SSO session on shared/kiosk machines.
      const logoutUrl = `https://login.microsoftonline.com/${AUTH_TENANT_ID}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(origin)}`;
      res.redirect(logoutUrl);
    });
  });

  // Lets the frontend show who's signed in / render a Sign out link without
  // guessing -- returns null rather than 401 so it's safe to call before the
  // requireAuth guard below is even relevant. `hostname` (by request --
  // small text under the sidebar logo, so it's visible which real machine
  // is serving the data currently open, e.g. distinguishing a local dev
  // copy from the real production box) rides along on this same response
  // rather than a separate endpoint, since app.js already fetches this
  // once on load anyway. `isAdmin` (ADMIN_FULL_ACCESS, registry.js) rides
  // along too -- the one shared place any page's own client.js can ask
  // "am I an admin" without hardcoding/comparing an email itself (see TC
  // Elite Rollout's and Contract Checks' own client.js for the pattern).
  app.get('/api/me', (req, res) => {
    res.json({ user: req.session.user || null, hostname: os.hostname(), isAdmin: isDashboardAdmin(req) });
  });
}

// Returns a fresh Microsoft Graph access token for whoever is ACTUALLY
// signed in on this session, scoped to graphScopes -- for any page that
// needs to call Graph as the real signed-in user (e.g. Voice Scheduler
// writing to /me/events). Delegated, not app-only: the token Microsoft
// hands back is bound to this one account server-side -- there is no
// "which mailbox" parameter a caller could pass wrong, so a page built on
// this can never reach another person's data no matter what its own code
// does. acquireTokenSilent renews transparently from MSAL's own in-memory
// cache (populated at /auth/callback above via the account it stored) --
// no page needs its own refresh-token handling.
//
// Returns null when there's nothing to renew from -- no homeAccountId on
// this session, or the process restarted since this person signed in (the
// in-memory MSAL cache, like the in-memory session store, doesn't survive
// that). Callers should treat null as "this person needs to sign in
// again", not surface a raw Graph 401.
async function getGraphTokenForSession(req) {
  const homeAccountId = req.session.msalHomeAccountId;
  if (!homeAccountId) return null;
  try {
    const account = await msalClient.getTokenCache().getAccountByHomeId(homeAccountId);
    if (!account) return null;
    const result = await msalClient.acquireTokenSilent({ account, scopes: graphScopes });
    return result.accessToken;
  } catch (err) {
    console.error('Silent Graph token acquisition failed:', err);
    return null;
  }
}

module.exports = { registerAuthRoutes, requireAuth, getGraphTokenForSession };
