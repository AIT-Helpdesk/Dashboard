# @dashboard/saasalerts-smartview

Dashboard page: groups SaaS Alerts' individually-noisy alerts into scored
"stories" per client/user, so a tech sees a pattern (an account-takeover
chain, a mass-download binge, a phishing wave hitting several users) instead
of a flat alert list. A **fourth** SaaS Alerts package -- doesn't touch
`@dashboard/saasalerts-alerts` or `@dashboard/saasalerts-customers`, only
reuses their shared `@dashboard/saasalerts-client` API wrapper.

- `db.js` - `node:sqlite` persistence (own `data.db`, gitignored like every
  other feature package's): `events` (the ingested cache, ~40 flattened
  columns + `raw_json` fallback), `sync_state`, `scoring_config` (admin-
  tunable weights, JSON-encoded override rows over code-level defaults),
  `patterns` + `pattern_history` (mirrors Helpdesk Mailbox's Learned Rules
  shape exactly), `suppressions` (per-client-per-alert-type, kept local to
  this package since it's only ever read by this feature's own scoring).
- `sync.js` - backfill (default 30 days) + incremental poll (default every
  15 minutes) against the live SaaS Alerts API, self-rescheduling via
  `setTimeout(...).unref()` so a changed poll interval takes effect on the
  next run with no restart. Recursive bisecting fetch handles the vendor's
  undocumented ~10k-row-per-call ceiling (count first, split the range in
  half if over it). Unlike `saasalerts-alerts`, this also pulls `low`
  severity -- the "800 downloads" story is exactly a low/medium pattern
  that only matters once grouped.
- `scoring.js` - pure functions, no fetching/writing: groups cached events
  by (customer, user) and scores four lenses -- **chain** (distinct alert
  types in a short window), **repetition** (one type firing repeatedly),
  **spread** (one type across many users at a client), **threat intel**
  (real IP reputation data already on every event -- VPN/Tor/known-
  attacker flags, trust/threat scores). A 2x/3x multiplier applies when
  multiple lenses fire together. Nothing here is persisted -- a story is
  always computed fresh relative to "now", so retuning `scoring_config`
  is reflected on the very next request.
- `patterns.js` - attaches a human-readable name/explanation/suggested-
  checks to an already-scored story by walking the pattern library
  (`matchPattern`). Never affects whether/how high something scores --
  a brand-new, unnamed alert type still scores correctly and falls
  through to the always-present "Generic fallback" pattern.
- `server.js` - Express router (`/api/saasalerts-smartview`, own
  `express.json()` -- the shell mounts every page's router bare):
  clients/stories/story-detail, alert-type browsing, cross-client Top
  Stories (short TTL cache), pattern CRUD (open to any signed-in tech,
  same as Learned Rules), suppression CRUD, scoring-config (admin-only
  to edit, gated by `isDashboardAdmin(req)`), sync status/manual trigger.
- `client.js` - frontend module: 4 tabs (`.rmmf-tabs`) -- Client View
  (client picker -> ranked stories, inline expand for reasons/timeline/
  pattern/links), Alert View (alert-type picker -> related events table),
  Top Stories (cross-client ranked list, same row/expand shape), Patterns
  & Exceptions (Pattern Library CRUD, Suppressed Alerts list+add,
  Scoring Weights -- editable for the admin, read-only otherwise).

## Corrections to the original brief, confirmed live before building

- **IP/location data is real and already rich on every event** -- a top-
  level `ip` plus a full `location` object (country/city/region/lat-lng
  AND IP threat-intelligence: `is_vpn`/`is_known_attacker`/`is_tor`/
  vpn_score/proxy_score/threat_score/trust_score/ASN). No external
  geolocation lookup is needed; it's already on the alert.
- **No alert history was stored anywhere before this page** -- the two
  existing SaaS Alerts pages are 100% live-API, and a single
  `/reports/events` call silently returns ZERO rows above an undocumented
  ~10-12k ceiling. This page's own local cache (`events` table) exists so
  cross-client "Top Stories" and reliable repetition counting work past
  that ceiling.

## Two deliberate adjustments from the design-agent's first pass

1. **Poll interval 15 minutes, not 5** -- `@dashboard/saas-protection`
   has a documented lesson from exactly this kind of always-on poller: a
   prior always-on warmer forcing a full recompute every 15 minutes ended
   up re-hitting a handful of permanently-failing customers on every
   cycle. This job is lighter (incremental window, not a full recompute)
   but it's a brand-new always-on caller against an API with no
   documented rate limit, so starting conservative is safer.
2. **Per-severity retention, not one flat number** -- low-severity volume
   is real and large (~93k events/24h account-wide, confirmed live,
   dominated by routine file-open/modify noise) vs. medium (~100/day) and
   critical (rare). `events_retention_days_low` defaults to 21,
   `events_retention_days_medium_critical` to 180 -- a daily prune applies
   both.

## Production deployment note

`data.db` is gitignored (same convention as every other feature package's
local SQLite database) -- a `git pull` on production never touches it.
Production's own `sync.js` will run its own fresh 30-day backfill
automatically the first time its server process loads this page. To avoid
that duplicate live backfill, copy this package's already-backfilled
`data.db` (checkpoint the WAL first) to the same path on production
*before* its server process starts up with this page wired in -- a manual
one-off file copy, not a git action, never repeated afterward.
