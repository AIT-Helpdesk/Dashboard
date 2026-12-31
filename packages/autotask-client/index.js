const { AutotaskClient } = require('autotask-node');
const axios = require('axios');

// Turns a search term into an Autotask filter op + value. The dashboard-wide
// wildcard convention: '*' anchors the match: 'Email*' -> beginsWith, '*Email'
// -> endsWith, '*Email*' (or no stars at all) -> contains.
function parseWildcard(term) {
  if (!term) return null;
  const startsWithStar = term.startsWith('*');
  const endsWithStar = term.endsWith('*');
  let value = term;
  if (startsWithStar) value = value.slice(1);
  if (endsWithStar) value = value.slice(0, -1);
  value = value.trim();
  if (!value) return null;
  if (startsWithStar && endsWithStar) return { op: 'contains', value };
  if (endsWithStar) return { op: 'beginsWith', value };
  if (startsWithStar) return { op: 'endsWith', value };
  return { op: 'contains', value };
}

// Local (JS-side) counterpart to parseWildcard()'s Autotask filter op, for
// matching a resolved value (e.g. a picklist label) that isn't itself queryable
// via the Autotask API filter -- e.g. Companies.classification is stored as an
// integer code, so "matches this wildcard" has to be evaluated against the
// resolved label in application code, not sent to Autotask as a filter.
function matchesWildcard(value, term) {
  const parsed = parseWildcard(term);
  if (!parsed) return true;
  const v = (value || '').toLowerCase();
  const needle = parsed.value.toLowerCase();
  if (parsed.op === 'beginsWith') return v.startsWith(needle);
  if (parsed.op === 'endsWith') return v.endsWith(needle);
  return v.includes(needle);
}

// "Monitoring Alert" tickets (issueType 14) are excluded dashboard-wide, by
// request, from every ticket-listing page. Confirmed against real data this
// CANNOT be done as a `{ op: 'noteq', field: 'issueType', value: 14 }`
// Autotask query filter, even though five separate pages were doing exactly
// that: Autotask's REST API applies standard SQL three-valued-logic NULL
// semantics to `noteq` -- `NULL != 14` evaluates to unknown, not true, so a
// ticket whose issueType has never been set (very common right after
// creation, before triage -- confirmed against real data: 6 of 10 tickets
// created on one real day had a null issueType) gets silently dropped by
// the query itself, not just hidden by mistake in application code. A real
// production undercount (60% of that one real day's tickets) traced back to
// exactly this. Fixed by NOT filtering issueType in the Autotask query at
// all -- fetch normally, then exclude client-side in plain JS, where
// `null !== 14` behaves the way anyone reading the code would expect.
function excludeMonitoringAlerts(tickets) {
  return tickets.filter((t) => t.issueType !== 14);
}

// A raw error from ANY of this dashboard's external API integrations
// (Autotask, IT Glue, Ingram, SaaS Alerts, Strety -- all axios-based)
// carries the full outgoing request, including the real auth
// headers/secrets, on `error.config`/`error.request` (and, for Autotask
// specifically, re-attached as `originalError` on the SDK's own wrapped
// error). Confirmed the hard way: a plain `console.error(err)` -- the
// convention every route on this dashboard uses -- printed a real
// ApiIntegrationCode/UserName/Secret in plaintext to a log file once an
// Autotask call failed. Sanitized HERE, once, rather than at every one of
// the ~28 pages' own catch blocks, so no route needs to remember this.
// Idempotent (checks a marker before attaching) since this same function
// gets called on the shared bare axios singleton, which multiple modules
// could in principle patch.
// Selective redaction (deleting just the auth-related keys off the
// headers object, tried first) turned out NOT to be reliably safe:
// confirmed the hard way, with a real round-trip test, that even after
// successfully deleting 'Secret'/'ApiIntegrationCode'/'UserName' off
// error.config.headers (an AxiosHeaders instance) AND blanking
// error.request._header (the pre-rendered wire-format header string),
// the real secret value STILL showed up in a full console.error()-style
// dump -- traced to Node's raw http.ClientRequest, which caches the
// outgoing headers AGAIN internally under its own non-public symbol
// (`Symbol(kOutHeaders)`, visible in the very first leaked dump this bug
// produced), entirely separate from `_header`. Enumerating and
// stripping every internal copy Node's HTTP implementation happens to
// keep isn't a stable target to chase. Wholesale REPLACEMENT is instead:
// swap out the entire config/request/response.config objects for a
// small, definitely-safe summary (just method + URL, still useful for
// debugging) rather than trying to selectively clean a structure that
// keeps redundant internal copies of the sensitive data.
function safeConfigSummary(config) {
  if (!config) return config;
  return { method: config.method, url: config.url, baseURL: config.baseURL };
}
// Autotask's own 429 (rate limited) has NO retry anywhere in this file up
// to now -- every call site (the ~5 req/s concurrency cap mapWithConcurrency()
// documents above, and every page's own internal sequencing) only ever
// reduces how much gets fired at once; none of that helps once the account-
// wide limit still gets tripped by something ELSE happening on the account
// at the same moment (confirmed live: "429 errors everywhere" even after
// Check-Up's own per-feature concurrency/caching fixes -- a manual retry a
// few seconds later always just worked, meaning the account-wide window
// had simply reset by then). Same exponential-backoff-with-jitter shape
// @dashboard/saas-protection's own dattoGet() already proves out for a
// different API's 429, honoring a real Retry-After header when the
// response sends one, otherwise falling back to a capped exponential
// schedule. 6 attempts, same cap dattoGet() uses.
const AUTOTASK_429_MAX_ATTEMPTS = 6;

function installErrorSanitizer(axiosInstance) {
  if (!axiosInstance || axiosInstance.__errorSanitizerInstalled) return;
  axiosInstance.__errorSanitizerInstalled = true;
  axiosInstance.interceptors.response.use(
    (response) => response,
    async (error) => {
      // Retry BEFORE any sanitizing below -- replaying the request needs
      // the real, unredacted error.config (headers, body, baseURL intact),
      // and this has to happen first every time regardless of which
      // call site eventually sees the final rejection.
      if (error?.response?.status === 429 && error.config) {
        const attempt = (error.config.__autotask429RetryCount || 0) + 1;
        if (attempt <= AUTOTASK_429_MAX_ATTEMPTS) {
          error.config.__autotask429RetryCount = attempt;
          const retryAfterHeader = error.response.headers?.['retry-after'];
          const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : null;
          const backoffMs = retryAfterMs ?? Math.min(1000 * 2 ** (attempt - 1), 15000) + Math.random() * 500;
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          return axiosInstance.request(error.config);
        }
      }
      try {
        if (error?.config) error.config = safeConfigSummary(error.config);
        if (error?.response?.config) error.response.config = safeConfigSummary(error.response.config);
        // The raw Node http.ClientRequest -- never genuinely needed by
        // any caller here, and (per the comment above) carries the
        // sensitive headers redundantly across several internal fields
        // that aren't practical to enumerate and strip individually.
        if (error?.request) error.request = '[redacted -- raw ClientRequest removed, carried auth headers internally]';
        if (error?.response?.request) error.response.request = '[redacted -- raw ClientRequest removed, carried auth headers internally]';
      } catch {
        // Best-effort only -- sanitizing must never itself throw and mask the real underlying error.
      }
      return Promise.reject(error);
    }
  );
}

// Global, PROCESS-WIDE concurrency gate on the one shared client.axios
// instance (by request, Dec 2026, after a real, repeated "API Threshold
// exceeded" email storm). Root cause, confirmed by reading the actual
// code: Today Things' own warmCache() fires 6 things concurrently via
// one Promise.all, one of which (buildThisWeek()) calls straight into
// Coming Soon's buildAllSections(), which fires its OWN Promise.all
// across 2 sections, one of which fires its OWN
// mapWithConcurrency(ids, 3, ...) for contract quantities. Every one of
// those LOCAL throttles correctly caps itself at 3 -- but none of them
// know about each other, so on a cold cache the REAL concurrent request
// count at the network level can spike well past 3 when several of
// these batches happen to overlap. mapWithConcurrency() above only ever
// reduces what ONE call site fires; this is the complementary, GLOBAL
// layer underneath all of them: no matter how many different features,
// pages, or background warmers try to fire Autotask calls at the same
// moment, the actual outgoing HTTP request count across the WHOLE
// process never exceeds Autotask's own real thread limit. Implemented
// as axios interceptors (request acquires a slot, response/error always
// releases it) rather than touching every call site, so it automatically
// protects any future code that calls through getClient() too, not just
// what's fixed today. Registered AFTER installErrorSanitizer (both are
// response interceptors) deliberately -- a 429 retry there replays the
// request as a brand-new one that acquires its own fresh slot, while the
// ORIGINAL request's slot is only released once that whole retry chain
// finally settles; worst case this holds a slot slightly longer during a
// rare 429-retry storm (fewer available slots for other work briefly),
// never longer than that and never the other way around (the gate is
// never bypassed, only ever conservative).
// Lowered from 3 to 2, Dec 2026 -- a real, under-our-control lever while
// investigating Create Ticket's own CHECK-constraint race (completedDate
// populated by a SEPARATE Autotask-side async step, a few hundred ms
// after insert, sometimes losing its own internal race against the
// constraint check on this tenant). Today Things' cache warmer alone
// already fires real, sustained Autotask traffic every 8 minutes, all
// day (see the comment above) -- previously confirmed to have caused a
// genuine "API Threshold exceeded" storm. Whether sustained background
// load on this account is part of why that race is lost more often
// lately is NOT confirmed, but it's a real, checkable, ours-to-control
// variable, worth trying before concluding there's nothing left to try
// on our side.
const AUTOTASK_GLOBAL_CONCURRENCY_LIMIT = 2;
function installConcurrencyGate(axiosInstance, limit) {
  if (!axiosInstance || axiosInstance.__concurrencyGateInstalled) return;
  axiosInstance.__concurrencyGateInstalled = true;
  let inFlight = 0;
  const queue = [];
  function acquire() {
    if (inFlight < limit) {
      inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => queue.push(resolve));
  }
  function release() {
    inFlight -= 1;
    const next = queue.shift();
    if (next) {
      inFlight += 1;
      next();
    }
  }
  axiosInstance.interceptors.request.use(async (config) => {
    await acquire();
    return config;
  });
  axiosInstance.interceptors.response.use(
    (response) => {
      release();
      return response;
    },
    (error) => {
      release();
      return Promise.reject(error);
    }
  );
}
// Patches the bare axios module itself (the default export every OTHER
// external client on this dashboard -- ingram-client/itglue-client/
// saasalerts-client/strety-client -- calls directly via axios.get/post(),
// none of them create their own dedicated axios.create() instance). Done
// here, at module load, rather than in each of those four packages
// individually, since @dashboard/autotask-client is a dependency of
// effectively every page already -- one file to patch instead of five.
installErrorSanitizer(axios);

let clientPromise = null;
function getClient() {
  if (!clientPromise) {
    clientPromise = AutotaskClient.create(
      {
        username: process.env.AUTOTASK_USERNAME,
        secret: process.env.AUTOTASK_SECRET,
        integrationCode: process.env.AUTOTASK_INTEGRATION_CODE,
      },
      // Autotask's API does not handle gzip-encoded POST bodies well; the SDK's
      // compression option gzips request bodies, which breaks POST /query calls.
      { enableCompression: false }
    ).then((client) => {
      // autotask-node's own AutotaskClient.create() builds a SEPARATE,
      // dedicated axios.create() instance internally (not the bare
      // module patched above) -- confirmed by reading its own source.
      // Instances created via axios.create() do NOT inherit interceptors
      // from the default axios export, so this needs its own explicit
      // patch call.
      installErrorSanitizer(client.axios);
      // Registered AFTER installErrorSanitizer -- see installConcurrencyGate()'s
      // own header comment for why that order matters.
      installConcurrencyGate(client.axios, AUTOTASK_GLOBAL_CONCURRENCY_LIMIT);
      // autotask-node ties RESPONSE decompression to the same enableCompression
      // flag we set to false above (it passes `decompress: enableCompression`
      // to axios.create()) -- so disabling REQUEST gzip (the actual fix needed,
      // per the comment above) silently also disabled decompressing gzip
      // RESPONSE bodies. That was invisible for a long time because Autotask
      // wasn't gzip-compressing responses -- until 2026-11-04/05, when it
      // started doing so (apparently a new CDN/edge layer in front of their
      // API, visible in response headers), and every query-based page on this
      // dashboard (Companies, Service Calls, Resources, everything through
      // listAll()) started silently getting back 0 rows: axios handed back the
      // raw, still-gzipped bytes as `response.data`, which don't have an
      // `.items` property. Confirmed live -- manually gunzipping a real
      // /Companies/query response body once produced valid JSON. Turned back
      // on here, independently of the request-side fix above.
      client.axios.defaults.decompress = true;
      return client;
    });
  }
  return clientPromise;
}

// Autotask rate-limits to ~5 req/s by default; firing a large Promise.all burst of
// lookups causes silent failures under load, so resolution is capped at low concurrency.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const resourceNameCache = new Map();
async function resolveResourceName(client, id) {
  if (!id) return null;
  if (resourceNameCache.has(id)) return resourceNameCache.get(id);
  try {
    const res = await client.resources.get(id);
    const r = res.data || {};
    const name = [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || `Resource #${id}`;
    resourceNameCache.set(id, name);
    return name;
  } catch (err) {
    console.error(`Failed to resolve resource ${id}:`, err.message);
    const fallback = `Resource #${id}`;
    resourceNameCache.set(id, fallback);
    return fallback;
  }
}

// Maps the signed-in user's Entra email (from the dashboard's own auth
// session) to their Autotask Resource ID -- lets a page single out "my"
// rows without the user having to pick themselves from a technician list.
// Cached per email (lowercased -- Autotask's own match is effectively
// case-insensitive but the cache key shouldn't rely on that) since the
// mapping is stable for the life of the server process, same rationale as
// every other resolve*/get* cache in this file.
const resourceIdByEmailCache = new Map();
async function resolveResourceIdByEmail(client, email) {
  if (!email) return null;
  const key = email.toLowerCase();
  if (resourceIdByEmailCache.has(key)) return resourceIdByEmailCache.get(key);
  const matches = await listAll(client.resources, [{ op: 'eq', field: 'email', value: email }]);
  const id = matches.length > 0 ? matches[0].id : null;
  resourceIdByEmailCache.set(key, id);
  return id;
}

// Real department ids for this tenant, confirmed live against the API --
// see @dashboard/times' own README "Team selector" section for the full
// investigation (no Autotask entity is literally called "Workgroups";
// Departments was the closest real fit, and Service Desk/Professional
// Services were created specifically for that page's own Team selector,
// Leadership Team pre-existed). Shared here, not duplicated per-package,
// since @dashboard/about-me now needs the exact same real membership to
// scope its own resource picker -- one place to fix if these ids are ever
// wrong, rather than two.
const DEPARTMENT_SERVICE_DESK_ID = 29683489;
const DEPARTMENT_PROFESSIONAL_SERVICES_ID = 29683490;
const DEPARTMENT_LEADERSHIP_TEAM_ID = 29683488;

// Real active ResourceRoleDepartments rows for just these 3 departments --
// confirmed against real data (see @dashboard/times' own README): Service
// Desk 5 members, Professional Services 3, Leadership Team 3 (Damon
// Kirkpatrick, Melissa Tannock, Amber Worth). A resource can hold more
// than one active row (a role per department), so membership here means
// ANY active row for that department, not just their isDefault/primary
// one.
async function fetchServiceDeskAndProfessionalServicesMembership(client) {
  const rows = await listAll(client.resourceRoleDepartments, [
    { op: 'in', field: 'departmentID', value: [DEPARTMENT_LEADERSHIP_TEAM_ID, DEPARTMENT_SERVICE_DESK_ID, DEPARTMENT_PROFESSIONAL_SERVICES_ID] },
    { op: 'eq', field: 'isActive', value: true },
  ]);
  const serviceDesk = new Set();
  const professionalServices = new Set();
  const leadership = new Set();
  for (const row of rows) {
    if (row.departmentID === DEPARTMENT_SERVICE_DESK_ID) serviceDesk.add(row.resourceID);
    if (row.departmentID === DEPARTMENT_PROFESSIONAL_SERVICES_ID) professionalServices.add(row.resourceID);
    if (row.departmentID === DEPARTMENT_LEADERSHIP_TEAM_ID) leadership.add(row.resourceID);
  }
  return { serviceDesk, professionalServices, leadership };
}

// ---- Real Leave/Time Off billing codes -- shared across Times, Shifts and
// Schedules, What's On, and About Me, since all four need the exact same
// real definition of "which internal billing codes count as Leave" and
// must never quietly disagree with each other.
//
// Configured in .env (`LEAVE_TYPES`, a comma-separated list of exact real
// `BillingCodes.name` values), not hardcoded here -- by request, after
// Autotask's own "Display In Time Off" checkbox (on the Internal Time
// admin screen) turned out to have no REST API equivalent at all
// (confirmed live: not a field on BillingCodes -- the full real field
// list was pulled via `/entityInformation/fields` and checked, 15 real
// fields, nothing close; no UserDefinedFields either; no separate
// "Internal Time" entity anywhere in the SDK). Amber's own real
// LEAVE_TYPES list, read directly off that admin screen, is the
// authoritative source instead -- kept in .env rather than a JS array so
// it can be updated there, with no code change or redeploy, if that real
// list is ever changed in Autotask.
//
// Real confirmed value at the time this was written: "Vacation, Unpaid,
// RDO, Sick Time, Personal Time, Jury Duty, Holiday, Floating Holiday,
// Bereavement Leave" -- 9 names, matching (and superseding) the earlier
// useType===3 ("Internal")-based guess @dashboard/times' own README
// documents in full, including the original bug story (a real approved
// "Unpaid" leave request wasn't showing in Leave Hours at all, because
// Unpaid in this tenant mirrors into a TimeEntries row shaped like
// ticket/task work -- timeEntryType 10 CompanyTask, a real taskID -- not
// like the other leave types).
//
// Resolved to real billing code ids by NAME every call, not cached, so a
// renamed code in Autotask (or an edited LEAVE_TYPES value) takes effect
// immediately, without a server restart -- same "don't bake in a number
// that lives in Autotask" reasoning every other named-lookup on this
// dashboard already follows.
async function resolveLeaveBillingCodeIds(client) {
  const names = (process.env.LEAVE_TYPES || '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return [];
  const codes = await listAll(client.billingCodes, [{ op: 'in', field: 'name', value: names }]);
  return codes.map((c) => c.id);
}

// ---- Real Leave, sourced directly from TimeOffRequests -- shared across
// Shifts and Schedules, What's On, and About Me (NOT Times, which keeps
// the `resolveLeaveBillingCodeIds()`/TimeEntries approach above for its
// own numeric Leave Hours total -- see below for why).
//
// Superseded (for these three calendar/schedule pages only) the
// TimeEntries-based approach above after a real bug report: Damon
// Kirkpatrick's real 19-23 Oct Vacation request wasn't showing on
// "Shifts and Schedules" at all. Root cause: his real TimeOffRequests
// rows sat at real `status: 2` (Submitted) -- confirmed live, Autotask
// only mirrors a Time Off Request into a matching plain TimeEntries row
// once it's actually Approved (`status: 3`), so a real pending request
// has no TimeEntries row to find yet, no matter how the TimeEntries
// query is tuned. Querying TimeOffRequests directly sidesteps the whole
// mirroring question, and lets real pending leave show up too, by
// request ("can we display the Unapproved data with the right colour but
// with stripes or something so that it's obviously different").
//
// Real confirmed `status` picklist: 1 Unsubmitted, 2 Submitted, 3
// Approved, 4 Rejected, 5 Canceled, 6 Partially Approved. Only Approved
// and Submitted are fetched here -- Unsubmitted/Rejected/Canceled are
// never real, actionable leave. Partially Approved is treated the same
// as Submitted (`approved: false`) since its own `hours` isn't confirmed
// to reflect just the approved portion rather than the full original
// request, and no real example exists in this tenant to confirm which;
// callers use the returned `approved` boolean to render Approved rows
// solid and Submitted/Partially-Approved rows differently (e.g. striped).
//
// `resourceId` is optional -- omit it for an unscoped, company-wide fetch
// (Shifts and Schedules/What's On's own Team Shifts excerpt, same
// deliberate "show every real leave entry, don't guess who belongs to
// this team" reasoning `@dashboard/teams-shifts`' own README already
// documents), or pass one to scope to a single resource (About Me).
const TIME_OFF_REQUEST_STATUS_APPROVED = 3;
const TIME_OFF_REQUEST_STATUS_SUBMITTED = 2;
const TIME_OFF_REQUEST_STATUS_PARTIALLY_APPROVED = 6;

async function resolveLeaveTimeOffRequestTypeIds(client) {
  const names = (process.env.LEAVE_TYPES || '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return [];
  const nameSet = new Set(names);
  const labels = await getPicklistLabels(client.timeOffRequests, 'timeOffRequestType');
  const ids = [];
  for (const [value, label] of labels) {
    if (nameSet.has(label)) ids.push(value);
  }
  return ids;
}

async function fetchLeaveTimeOffRequests(client, startISO, endISO, resourceId) {
  const typeIds = await resolveLeaveTimeOffRequestTypeIds(client);
  if (typeIds.length === 0) return [];
  const filters = [
    { op: 'gte', field: 'requestDate', value: startISO },
    { op: 'lt', field: 'requestDate', value: endISO },
    { op: 'in', field: 'timeOffRequestType', value: typeIds },
    { op: 'in', field: 'status', value: [TIME_OFF_REQUEST_STATUS_APPROVED, TIME_OFF_REQUEST_STATUS_SUBMITTED, TIME_OFF_REQUEST_STATUS_PARTIALLY_APPROVED] },
  ];
  if (resourceId !== null && resourceId !== undefined) filters.push({ op: 'eq', field: 'resourceID', value: resourceId });
  const requests = await listAll(client.timeOffRequests, filters);
  if (requests.length === 0) return [];
  const typeLabels = await getPicklistLabels(client.timeOffRequests, 'timeOffRequestType');
  return requests.map((r) => ({
    id: r.id,
    resourceID: r.resourceID,
    dayKey: (r.requestDate || '').slice(0, 10),
    displayName: typeLabels.get(r.timeOffRequestType) || 'Leave',
    hoursWorked: r.hours || 0,
    approved: r.status === TIME_OFF_REQUEST_STATUS_APPROVED,
  }));
}

// ---- Chargeable $ value of a TimeEntries row -- shared across About Me
// (previously)/Times/Ticket Times/Completed Tickets, since every page
// asking "what's this time worth" needs the exact same real formula, by
// request ("use these data sources and formulas for 'awaiting approve and
// post', posted and invoiced to show the dollar value of the times
// shown").
//
// Confirmed against real data (100% match, ZERO mismatches, across 1,863
// real posted labour BillingItems in this tenant): a posted/invoiced
// entry's real dollar amount always traces back to exactly
//   rate = Roles.hourlyRate[entry.roleID], adjusted by
//          WorkTypeModifiers[entry.billingCodeID] (a real entity keyed
//          1:1 with BillingCodes.id, NOT the multi-currency-only
//          PriceListWorkTypeModifiers, which this tenant can't even query
//          -- confirmed live, "This entity is only available if
//          Multi-Currency functionality is enabled"):
//            modifierType 0 (or no row at all) -> rate unchanged
//            modifierType 1 -> rate = base + modifierValue (flat add-on;
//              confirmed real: "Onsite Support" is +$40 on every role)
//            modifierType 3 -> rate = modifierValue OUTRIGHT, base
//              ignored (confirmed real: "Emergency" bills flat $270
//              regardless of the resource's own role)
//   value = rate * hoursToBill (confirmed real BillingItems.quantity
//           always matches TimeEntries.hoursToBill, NOT hoursWorked --
//           these can genuinely differ, e.g. 0.15h worked billed as
//           0.25h).
// This tenant has ZERO ContractRoleCosts rows -- no per-contract rate
// overrides exist here, which is exactly why the formula above matched
// every single real case with nothing left unexplained.
async function fetchRoleHourlyRates(client) {
  const roles = await listAll(client.roles, [{ op: 'gt', field: 'id', value: 0 }]);
  return new Map(roles.map((r) => [r.id, r.hourlyRate || 0]));
}

async function fetchWorkTypeModifiers(client, billingCodeIds) {
  const ids = [...new Set(billingCodeIds.filter((id) => id !== null && id !== undefined))];
  if (ids.length === 0) return new Map();
  const mods = await fetchByFieldIn(client.workTypeModifiers, 'id', ids);
  return new Map(mods.map((m) => [m.id, m]));
}

function resolveChargeableRate(roleID, billingCodeID, roleRatesById, workTypeModifiersById) {
  const base = roleRatesById.get(roleID);
  if (base === undefined || base === null) return null; // unknown/deleted role -- no rate to derive from, not a real $0
  const mod = workTypeModifiersById.get(billingCodeID);
  if (!mod || mod.modifierType === 0 || mod.modifierValue === null || mod.modifierValue === undefined) return base;
  if (mod.modifierType === 1) return base + mod.modifierValue;
  if (mod.modifierType === 3) return mod.modifierValue;
  return base; // an unrecognized modifierType has never been seen in real data -- fall back to the base rate rather than silently guess at a new one
}

// Real BillingItems rows keyed by their own source TimeEntry id -- the
// only reliable way to tell "already posted" (a row exists here) from
// "still awaiting Approve and Post" (none does), confirmed necessary the
// hard way: TimeEntries.billingApprovalDateTime does NOT track this in
// this tenant (a real, fully-invoiced time entry's own
// billingApprovalDateTime was still null).
async function fetchBillingItemsByTimeEntryId(client, timeEntryIds) {
  const ids = [...new Set(timeEntryIds.filter(Boolean))];
  if (ids.length === 0) return new Map();
  const items = await fetchByFieldIn(client.billingItems, 'timeEntryID', ids);
  return new Map(items.map((i) => [i.timeEntryID, i]));
}

// The one real chargeable-$ figure for a single TimeEntries row, sourced
// correctly for whichever of the three real states it's actually in: a
// REAL posted/invoiced dollar amount (BillingItems.extendedPrice) when a
// BillingItems row already exists for it, or a computed T&M list-price
// ESTIMATE (resolveChargeableRate() * hoursToBill) for one still awaiting
// Approve and Post.
//
// A BillingItems row flagged `nonBillable: 1` resolves to $0 regardless of
// its own extendedPrice -- found the hard way against a real user report
// (a real ticket showing $142.50 when only $95 had actually been
// invoiced): Autotask DOES populate a real, non-zero extendedPrice on a
// nonBillable-flagged item (confirmed real: $47.50, `invoiceID: 0`,
// created from a TimeEntries row itself flagged isNonBillable -- an
// internal cost-tracking figure Autotask keeps for its own reporting, not
// something that will ever reach a real invoice) -- trusting that number
// as "chargeable" overstated what the client was actually being charged
// by exactly the missing amount. The nonBillable flag is Autotask's own
// explicit "this will not be billed" signal; that's authoritative over
// its own extendedPrice for this figure's whole purpose. An awaiting
// (not-yet-posted) entry is likewise forced to $0 when isNonBillable,
// same reasoning -- an estimate for time that's flagged non-billable and
// has no real posted value yet would be equally misleading.
function resolveChargeableValue(entry, billingItemByTimeEntryId, roleRatesById, workTypeModifiersById) {
  const billingItem = billingItemByTimeEntryId.get(entry.id);
  if (billingItem) {
    if (billingItem.nonBillable === 1) return { state: 'posted-non-billable', value: 0 };
    return { state: billingItem.invoiceID > 0 ? 'invoiced' : 'posted', value: billingItem.extendedPrice || 0 };
  }
  if (entry.isNonBillable) return { state: 'awaiting', value: 0 };
  const rate = resolveChargeableRate(entry.roleID, entry.billingCodeID, roleRatesById, workTypeModifiersById);
  const hours = entry.hoursToBill ?? entry.hoursWorked ?? 0;
  return { state: 'awaiting', value: rate !== null ? rate * hours : null };
}

// ---------------------------------------------------------------------------
// Company UDF value -> company name maps -- shared by any page needing to
// resolve an external system's own client reference (TPP's account code,
// Ingram's customer name, etc.) back to the real Autotask company it was
// matched to by hand via a Companies UDF (e.g. "Name:TPP" -- see
// @dashboard/coming-soon's README for how that UDF came to exist and how
// it's populated). A full company scan, cached per UDF name with a TTL,
// same "build the whole map once rather than look up per row" convention
// @dashboard/m365-environment's own getOrgMap() already uses. Confirmed
// live: the bulk list/query endpoint DOES return `userDefinedFields` by
// default, no special include-param needed.
//
// Started life as a Coming-Soon-local helper; pulled up here once Data
// Matching needed the exact same "Name:TPP" map for a second, independent
// purpose (finding domains that AREN'T in it) -- one real implementation
// for both, rather than two copies quietly drifting apart. Still short of
// the full @dashboard/client-name-map package discussed-but-not-built (that
// one would add a human "fix the match" UI and persisted review state,
// which neither consumer needs yet) -- this is just the read side.
// ---------------------------------------------------------------------------
const COMPANY_UDF_MAP_TTL_MS = 20 * 60 * 1000;
const companyUdfMapCache = new Map(); // udfName -> { data: Map<value, companyName>, expiresAt }
const companyUdfMapInFlight = new Map();

// Drops a UDF's cached map -- called right after a write to that UDF
// (Data Matching's own "Update" button) so the NEXT read (Coming Soon's
// Domains table, or this same page's own report cache, independently
// invalidated by its caller) picks up the fresh value instead of serving
// a stale map for up to the remaining TTL.
// Reverse of the map above -- companyId -> that company's own current UDF
// value, rather than value -> companyName. By request (Data Matching's own
// fuzzy-match suggestions): a "possible match" chip needs to know whether
// the SUGGESTED company already has something in this UDF (so the UI can
// flag it red and show what's already there, rather than the person
// clicking it and only finding out from the server's own already-set
// refusal afterward). Its own cache/in-flight map, separate full company
// scan from the byValue map above -- a second scan per UDF name costs
// nothing extra in practice (same 20-min TTL, and Data Matching's own
// report builders already do more than one full company scan per load),
// and keeping the two maps structurally independent means neither
// function's return shape has to change for the other's sake.
const companyUdfByCompanyIdCache = new Map(); // udfName -> { data: Map<companyId, value>, expiresAt }
const companyUdfByCompanyIdInFlight = new Map();

function invalidateCompanyUdfMap(udfName) {
  companyUdfMapCache.delete(udfName);
  companyUdfByCompanyIdCache.delete(udfName);
}

async function getCompanyUdfValueToNameMap(client, udfName) {
  const cached = companyUdfMapCache.get(udfName);
  if (cached && Date.now() < cached.expiresAt) return cached.data;
  if (!companyUdfMapInFlight.has(udfName)) {
    const promise = (async () => {
      const companies = await listAll(client.companies, [{ op: 'gte', field: 'id', value: 0 }]);
      const map = new Map();
      for (const c of companies) {
        const udf = (c.userDefinedFields || []).find((u) => u.name === udfName);
        const value = udf?.value?.trim();
        if (!value) continue;
        // Split on ";" -- a UDF value can now hold more than one entry
        // (e.g. a client with two TPP accounts, "TEM-291;TEM-456"), by
        // request (data-matching's own "append... separated by a
        // semi-colon" write path). Splitting here, once, in the one shared
        // map-building function, means every consumer of this map
        // (Coming Soon, Data Matching, Domain/IT Glue Gaps) keeps matching
        // on each individual value with zero changes of its own -- a
        // plain single-value UDF just splits into one piece, unchanged
        // behaviour.
        for (const piece of value.split(';').map((v) => v.trim()).filter(Boolean)) {
          map.set(piece, c.companyName);
        }
      }
      companyUdfMapCache.set(udfName, { data: map, expiresAt: Date.now() + COMPANY_UDF_MAP_TTL_MS });
      return map;
    })().finally(() => companyUdfMapInFlight.delete(udfName));
    companyUdfMapInFlight.set(udfName, promise);
  }
  return companyUdfMapInFlight.get(udfName);
}

async function getCompanyUdfValueByCompanyId(client, udfName) {
  const cached = companyUdfByCompanyIdCache.get(udfName);
  if (cached && Date.now() < cached.expiresAt) return cached.data;
  if (!companyUdfByCompanyIdInFlight.has(udfName)) {
    const promise = (async () => {
      const companies = await listAll(client.companies, [{ op: 'gte', field: 'id', value: 0 }]);
      const map = new Map();
      for (const c of companies) {
        const udf = (c.userDefinedFields || []).find((u) => u.name === udfName);
        const value = udf?.value?.trim();
        if (value) map.set(c.id, value);
      }
      companyUdfByCompanyIdCache.set(udfName, { data: map, expiresAt: Date.now() + COMPANY_UDF_MAP_TTL_MS });
      return map;
    })().finally(() => companyUdfByCompanyIdInFlight.delete(udfName));
    companyUdfByCompanyIdInFlight.set(udfName, promise);
  }
  return companyUdfByCompanyIdInFlight.get(udfName);
}

const companyNameCache = new Map();
async function resolveCompanyName(client, id) {
  if (id === null || id === undefined) return 'Unknown';
  if (companyNameCache.has(id)) return companyNameCache.get(id);
  if (id === 0) {
    // Not a real company -- Autotask's own convention for "internal" --
    // so this is a permanent, deterministic mapping, unlike the error
    // fallback below, and safe to cache.
    const fallback = 'Ambient IT (internal)';
    companyNameCache.set(id, fallback);
    return fallback;
  }
  try {
    const res = await client.companies.get(id);
    const name = res.data?.companyName || `Company #${id}`;
    companyNameCache.set(id, name);
    return name;
  } catch (err) {
    // Deliberately NOT cached -- a transient failure (rate limit,
    // network blip) must not permanently poison this company's name for
    // the rest of the server process's life. Confirmed the hard way: a
    // real rate-limit hit during testing left a stale "Company #2271"
    // fallback that would otherwise have stuck around forever, showing
    // the wrong client on every page resolving that company (Workshop's
    // board included) until the whole process was restarted.
    console.error(`Failed to resolve company ${id}:`, err.message);
    return `Company #${id}`;
  }
}

// A real production hit: Autotask's own API gateway occasionally returns a
// bare 500 with a Json.NET parse-error body ("Unterminated string. Expected
// delimiter...") on an otherwise-ordinary query -- confirmed NOT caused by
// anything this dashboard sends (this is the one shared function every
// Autotask query on the whole dashboard funnels through; it only ever hands
// axios a plain {filter, MaxRecords} object, which axios's own JSON.stringify
// cannot mis-escape regardless of what's in the data). That error class is
// gateway-side and has been confirmed to clear on a bare retry of the exact
// same request. 4xx is never retried here -- a validation error is real and
// retrying it just wastes a round trip for the same rejection.
const QUERY_RETRY_DELAY_MS = 400;
async function postQueryWithRetry(axiosInstance, url, body) {
  try {
    return await axiosInstance.post(url, body);
  } catch (err) {
    const status = err.response?.status;
    if (!status || status < 500) throw err;
    await new Promise((resolve) => setTimeout(resolve, QUERY_RETRY_DELAY_MS));
    return axiosInstance.post(url, body);
  }
}

// Autotask's REST API paginates POST /query results via a `pageDetails.nextPageUrl`
// cursor in the response body -- NOT via a `page` number in the request, despite the
// SDK's `.list()` wrapper accepting a `page` option (it silently ignores it and
// re-returns page 1 every time, and also strips `pageDetails` from its return value).
// This talks to the entity's underlying axios instance directly to do real pagination.
// `entity.axios` / `entity.endpoint` are TypeScript "protected" but plain runtime
// properties, so they're reachable from JS.
async function listAll(entity, filter) {
  const all = [];
  const body = { filter, MaxRecords: 500 };
  let response = await postQueryWithRetry(entity.axios, `${entity.endpoint}/query`, body);
  all.push(...(response.data?.items || []));
  let nextUrl = response.data?.pageDetails?.nextPageUrl || null;
  // Safety cap in case Autotask ever returns a cursor that doesn't terminate.
  for (let i = 0; i < 100 && nextUrl; i++) {
    response = await postQueryWithRetry(entity.axios, nextUrl, body);
    all.push(...(response.data?.items || []));
    nextUrl = response.data?.pageDetails?.nextPageUrl || null;
  }
  return all;
}

// Autotask's `in` filter caps how many values a single request can carry, so any
// lookup scoped to a large ID/value set (company IDs, contract IDs, etc.) has to
// page across multiple requests. Shared here since Contract Services, Client
// Details, and Client Contacts all do this exact chunked "in" fetch.
const IN_FILTER_CHUNK = 450;
async function fetchByFieldIn(entity, field, values, extraFilter = []) {
  const all = [];
  for (let i = 0; i < values.length; i += IN_FILTER_CHUNK) {
    const chunk = values.slice(i, i + IN_FILTER_CHUNK);
    const part = await listAll(entity, [{ op: 'in', field, value: chunk }, ...extraFilter]);
    all.push(...part);
  }
  return all;
}

// Expands an already-matched set of Companies to also include each match's
// Parent Account relationship, both directions, so a client-name search
// also surfaces "associated" companies it otherwise wouldn't:
//   - forward: any company whose parentCompanyID points at one of the
//     given matches (searching a PARENT's name also finds its children).
//   - reverse: the parent (if any) of each given match, PLUS that parent's
//     other children -- the full sibling group (searching a CHILD's name
//     also finds its parent and siblings).
// Real example confirmed live: Autotask company #1198 "AK Gas and
// Plumbing" is the parent of "All Kind Earthmoving" and "All Kind Air &
// Electrical" -- searching "AK Gas" or "All Kind" now both return the
// same full family of 3 companies either way.
//
// Deliberately NOT folded into resolveSingleCompany() below -- that
// function is also called by pages this expansion was never requested for
// (Helpdesk Mailbox, Live Reports, Contract Checks, Data Matching, SAAS
// Protection); callers that DO want this call it explicitly instead, each
// on whatever company list their own search already produced.
async function expandCompanyMatchesByParent(client, matches) {
  if (matches.length === 0) return matches;
  const parentIds = [...new Set(matches.map((c) => c.parentCompanyID).filter((id) => id != null))];
  const parentRecords = (
    await Promise.all(
      parentIds.map(async (id) => {
        try {
          const res = await client.companies.get(id);
          return res.data || null;
        } catch {
          return null; // a parent id that no longer resolves shouldn't fail the whole search
        }
      })
    )
  ).filter(Boolean);
  const expandIds = [...new Set([...matches.map((c) => c.id), ...parentRecords.map((c) => c.id)])];
  const childMatches = expandIds.length > 0 ? await fetchByFieldIn(client.companies, 'parentCompanyID', expandIds) : [];
  const byId = new Map();
  for (const c of [...matches, ...parentRecords, ...childMatches]) byId.set(c.id, c);
  return [...byId.values()];
}

// Resolves a client-name wildcard to exactly one Company -- shared by any
// single-client report page (Client Financials, Client Activity). Mixing
// several companies' data into one single-client report would misstate every
// number, so more than one match is reported back rather than silently picked
// or merged. `companyId`, when given, bypasses the wildcard entirely and
// resolves that exact company directly -- used when the caller already picked
// one off an earlier `ambiguous` match list.
async function resolveSingleCompany(client, clientSearch, companyId) {
  if (companyId) {
    const res = await client.companies.get(companyId);
    if (!res.data) return { status: 'not-found' };
    return { status: 'ok', company: res.data };
  }
  const wildcard = parseWildcard(clientSearch);
  const matchFilter = wildcard
    ? [{ op: wildcard.op, field: 'companyName', value: wildcard.value }]
    : [{ op: 'eq', field: 'companyName', value: clientSearch }];
  const matches = await listAll(client.companies, matchFilter);
  return shapeCompanyMatches(client, matches);
}

// The not-found/ok/ambiguous shaping resolveSingleCompany() above applies to
// its own (unexpanded) matches -- pulled out so a caller that first runs its
// OWN match query and its own expandCompanyMatchesByParent() (e.g. any page
// also matching Parent Account Name) can still get this exact same
// ambiguous-list shape back, rather than re-implementing it.
async function shapeCompanyMatches(client, matches) {
  if (matches.length === 0) return { status: 'not-found' };
  if (matches.length > 1) {
    // Classification/Active-Status looked up only on this (rare) ambiguous
    // path, never on the common single-match path -- by request, every
    // client-picker list on the dashboard shows each candidate's
    // Classification and Status so the right one can be told apart at a
    // glance, same convention as Client Summary's own header.
    const classificationLabels = await getPicklistLabels(client.companies, 'classification');
    // Tiered, by request -- Active-with-a-Classification first, then
    // Active-with-no-Classification, then every Inactive (regardless of its
    // own Classification) last; alphabetical by company name within each
    // tier. A flat list, not sectioned/headed -- the tiering is purely the
    // sort order client.js renders straight down one table.
    function tierOf(c) {
      if (!c.isActive) return 2;
      return c.classification ? 0 : 1;
    }
    return {
      status: 'ambiguous',
      matches: matches
        .map((c) => ({
          id: c.id,
          companyName: c.companyName,
          classification: classificationLabels.get(c.classification) || null,
          isActive: c.isActive,
        }))
        .sort((a, b) => tierOf(a) - tierOf(b) || a.companyName.localeCompare(b.companyName)),
    };
  }
  return { status: 'ok', company: matches[0] };
}

// Ambient iT operates out of Queensland, which does NOT observe daylight
// saving time -- AEST (UTC+10) year-round, never AEDT. That makes a fixed
// 10-hour offset correct and safe here, unlike most of the rest of
// Australia (NSW, VIC, etc.), which would need real DST-aware timezone
// handling since their offset changes twice a year. Every "which calendar
// day/week/month does this fall in" computation across the dashboard is
// anchored to AEST via these helpers, not UTC and not the server's own
// local clock -- by request, so a ticket/invoice/contract-period near a day
// or month boundary lands on the day the business actually considers it to
// be, not whatever day UTC happens to be showing at that exact instant.
const AEST_OFFSET_MS = 10 * 60 * 60 * 1000;

// Shifts a real instant (a Date, or anything `new Date()` accepts) forward
// by the AEST offset, so that reading the result's UTC-labeled fields
// (getUTCFullYear(), getUTCMonth(), getUTCDate(), getUTCDay(), ...) gives
// AEST wall-clock values instead of UTC ones -- e.g. an instant that's
// genuinely 2am UTC on the 1st is 12pm AEST on the 1st; toAest(that)
// .getUTCHours() reads 12, not 2. This is the one primitive every other
// AEST helper below builds on.
function toAest(instant) {
  return new Date(new Date(instant).getTime() + AEST_OFFSET_MS);
}

// The real UTC instant that a given AEST wall-clock moment represents --
// e.g. aestToUtcIso(2026, 8, 1) (AEST midnight, August 1st) is
// "2026-07-31T14:00:00.000Z". This is what actually gets sent to Autotask's
// API as a gte/lt date-field boundary: Autotask's date fields are real
// instants, so a boundary meant to mean "AEST midnight" has to be the UTC
// instant AEST midnight actually falls at, not written as if AEST midnight
// and UTC midnight were the same moment (they're 10 hours apart). The
// (year, month, day) args accept overflow (day 32, month 13, ...) the same
// way `Date.UTC` does, so callers can just add days/months without their
// own rollover logic.
function aestToUtcIso(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms) - AEST_OFFSET_MS).toISOString();
}

// [startISO, endISO) UTC bounds for one AEST calendar day ("YYYY-MM-DD") --
// the shared version of what Completed Tickets, Tickets Created, and Asked
// for Review each used to compute independently (and incorrectly, against
// UTC midnight instead of AEST midnight).
function aestDayBoundsIso(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { startISO: aestToUtcIso(y, m, d), endISO: aestToUtcIso(y, m, d + 1) };
}

const WEEKDAY_LABELS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// The Monday (as {year, month, day} AEST calendar fields) of the week
// containing `dateStr`. Day-of-week is pure calendar arithmetic -- it
// doesn't depend on time zone as long as the computation itself doesn't
// cross a day boundary, so Date.UTC() is used here purely as a neutral
// calendar calculator, not to mean "UTC" in the AEST-vs-UTC sense; the
// AEST-specific part only starts once this calendar day gets converted to a
// real UTC instant for querying, via aestToUtcIso(). getUTCDay() is
// Sunday=0..Saturday=6, so `(day + 6) % 7` is how many days back from
// `dateStr` Monday falls (0 when `dateStr` already is a Monday). Shared by
// Asked for Review and Security Alerts -- both group a day into "the week
// containing it, Monday-Sunday".
function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const asCalendar = new Date(Date.UTC(y, m - 1, d));
  const back = (asCalendar.getUTCDay() + 6) % 7;
  asCalendar.setUTCDate(asCalendar.getUTCDate() - back);
  return { year: asCalendar.getUTCFullYear(), month: asCalendar.getUTCMonth() + 1, day: asCalendar.getUTCDate() };
}

// `days` calendar dates ("YYYY-MM-DD") starting at `monday` (as returned by
// mondayOf()) -- the default 7 is one Monday..Sunday week; a caller wanting
// multiple consecutive weeks (e.g. "this week plus the one before it") just
// passes a multiple of 7, still starting from a real Monday. Pure calendar
// arithmetic, same Date.UTC()-as-neutral-calculator rationale as mondayOf().
function weekDatesFrom(monday, days = 7) {
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(Date.UTC(monday.year, monday.month - 1, monday.day + i));
    return d.toISOString().slice(0, 10);
  });
}

// "YYYY-MM-DD" for a real timestamp, in AEST -- e.g. bucketing a ticket's
// completedDate, or a SaaS Alerts event's time, into the AEST day it
// actually happened on, not the UTC day.
function isoDateAest(instant) {
  return toAest(instant).toISOString().slice(0, 10);
}

// AEST "YYYY-MM-DD" for right now -- e.g. a date-picker's default value.
function todayAestKey() {
  const d = toAest(new Date());
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// Last 12 calendar months (as "YYYY-MM" keys, oldest first), ending with the
// current (partial) month -- shared moving-window shape for any page reporting
// a rolling year (Client Financials, Client Activity). Recomputed from the
// current date on every call, so it stays correct as time passes. Anchored
// to AEST "now", not UTC "now" -- otherwise the window's own idea of
// "the current month" flips a day early/late for roughly the first/last 10
// hours of any given AEST day, most consequentially right at a month
// boundary (e.g. still showing July as "current" for the first 10 hours of
// August AEST, because UTC hadn't reached August yet).
function last12MonthKeys() {
  const now = toAest(new Date());
  const keys = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}
// Buckets a real timestamp (e.g. an invoice's invoiceDateTime) into the
// AEST month it actually falls in, not the UTC month -- otherwise a real
// AEST-morning event within ~10 hours of midnight gets bucketed into the
// wrong (previous) month whenever UTC hasn't rolled over yet.
function monthKeyOf(dateStr) {
  const d = toAest(dateStr);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'Australia/Brisbane' });
}
// [windowStart, windowEnd) UTC-instant bounds covering a set of "YYYY-MM"
// AEST month keys (assumed contiguous, oldest first) -- windowEnd is AEST
// midnight on the 1st of the month AFTER the last key, so the range is a
// clean half-open interval for `gte`/`lt` date filters, expressed as the
// real UTC instants those AEST month boundaries fall at.
function monthKeysWindow(monthKeys) {
  const [y0, m0] = monthKeys[0].split('-').map(Number);
  const windowStart = aestToUtcIso(y0, m0, 1);
  const [y, m] = monthKeys[monthKeys.length - 1].split('-').map(Number);
  const windowEnd = aestToUtcIso(y, m + 1, 1);
  return { windowStart, windowEnd };
}

// Picklist fields (e.g. Companies.classification) store an integer code, not the
// label shown in Autotask's UI -- this resolves the code -> label map via the
// entity's own field metadata endpoint. Cached per entity+field since picklist
// definitions are effectively static configuration, not per-record data.
const picklistLabelCache = new Map(); // `${endpoint}:${fieldName}` -> Map(code -> label)
async function getPicklistLabels(entity, fieldName) {
  const cacheKey = `${entity.endpoint}:${fieldName}`;
  if (picklistLabelCache.has(cacheKey)) return picklistLabelCache.get(cacheKey);
  const res = await entity.axios.get(`${entity.endpoint}/entityInformation/fields`);
  const field = (res.data?.fields || []).find((f) => f.name === fieldName);
  const labels = new Map();
  for (const pv of field?.picklistValues || []) {
    labels.set(Number(pv.value), pv.label);
  }
  picklistLabelCache.set(cacheKey, labels);
  return labels;
}

// Every USER DEFINED field actually configured on an entity -- a different
// endpoint from /entityInformation/fields above (which only covers Autotask's
// own built-in fields), confirmed live against the real Companies entity:
// `GET /Companies/entityInformation/userDefinedFields` returns `{ fields:
// [...] }`, each with its own `name`/`label`/`type`/etc, same shape as a
// regular field's metadata. By request (Data Matching's own "include any
// UDF Name:{thing} types" dropdown entries): lets a page discover every
// "Name:*" UDF that EXISTS on Companies right now, including ones created
// by hand in Autotask's own UI after this dashboard was last updated to
// know about them by name, rather than only ever recognizing a fixed,
// hardcoded list. Cached forever per entity (no TTL) -- same "effectively
// static configuration, not per-record data" reasoning getPicklistLabels()
// above already uses for field metadata; a newly-added UDF only needs a
// dev server restart to be picked up, not a cache expiry.
const udfDefinitionsCache = new Map(); // entity.endpoint -> [{name, label, ...}]
const udfDefinitionsInFlight = new Map(); // entity.endpoint -> Promise, cleared on failure so a transient error can be retried
async function getUserDefinedFieldDefinitions(entity) {
  if (udfDefinitionsCache.has(entity.endpoint)) return udfDefinitionsCache.get(entity.endpoint);
  if (!udfDefinitionsInFlight.has(entity.endpoint)) {
    const promise = entity.axios
      .get(`${entity.endpoint}/entityInformation/userDefinedFields`)
      .then((res) => {
        const fields = res.data?.fields || [];
        udfDefinitionsCache.set(entity.endpoint, fields);
        return fields;
      })
      .finally(() => udfDefinitionsInFlight.delete(entity.endpoint));
    udfDefinitionsInFlight.set(entity.endpoint, promise);
  }
  return udfDefinitionsInFlight.get(entity.endpoint);
}

// Resolves a BillingCode's internal ID from its exact `name` (what Autotask's UI
// labels "Material Code" on a Charge / BillingItem line) -- cached per name since
// billing codes are effectively static configuration, not per-record data. Returns
// null if no billing code with that exact name exists, so callers can fail open
// (treat nothing as matching) rather than throw.
const billingCodeIdCache = new Map(); // name -> id | null
async function getBillingCodeIdByName(client, name) {
  if (billingCodeIdCache.has(name)) return billingCodeIdCache.get(name);
  const matches = await listAll(client.billingCodes, [{ op: 'eq', field: 'name', value: name }]);
  const id = matches.length > 0 ? matches[0].id : null;
  billingCodeIdCache.set(name, id);
  return id;
}

// Reads one User Defined Field's value off a Ticket (or any entity) by its
// Autotask UDF label -- the API includes `userDefinedFields` as an array of
// `{name, value}` pairs on every ticket by default, no extra request needed.
// Returns null when the UDF has never been set (present with value: null) or
// is absent entirely (older records created before the UDF existed). Shared
// by any page that reads a specific UDF (Completed Tickets' "Review?" column,
// Asked for Review) so the lookup logic doesn't drift between them.
function getTicketUdf(ticket, udfName) {
  const udf = (ticket.userDefinedFields || []).find((f) => f.name === udfName);
  return udf ? udf.value : null;
}

// The zoneInformation endpoint (unauthenticated besides the username query param)
// returns the web portal's base URL alongside the API URL -- fetched once and
// cached rather than hardcoded, so ticket links stay correct if the account's zone
// ever changes.
let webUrlPromise = null;
async function getWebUrl() {
  if (!webUrlPromise) {
    webUrlPromise = axios
      .get('https://webservices.autotask.net/ATServicesRest/V1.0/zoneInformation', {
        params: { user: process.env.AUTOTASK_USERNAME },
      })
      .then((res) => res.data.webUrl.replace(/\/$/, ''));
  }
  return webUrlPromise;
}

// Deep link to a ticket in the Autotask web UI. Takes the internal numeric ticket
// `id` (not the human-readable `ticketNumber` like "T20260730.0020").
async function getTicketUrl(ticketId) {
  if (!ticketId) return null;
  const webUrl = await getWebUrl();
  return `${webUrl}/Mvc/ServiceDesk/TicketDetail.mvc?workspace=False&ids%5B0%5D=${ticketId}&ticketId=${ticketId}`;
}

// Deep link to a contract's Summary page via Autotask's documented ExecuteCommand
// API (not the regular web UI routes, which are versioned/unstable) -- takes the
// internal numeric contract `id`.
async function getContractUrl(contractId) {
  if (!contractId) return null;
  const webUrl = await getWebUrl();
  return `${webUrl}/Autotask/AutotaskExtend/ExecuteCommand.aspx?Code=OpenContract&ContractID=${contractId}`;
}

// Deep link to a company's Detail page via Autotask's documented ExecuteCommand
// API. The command is named "OpenAccount" in Autotask's own docs -- "Account" is
// the database/API term for what the UI calls "Company" -- with parameter
// AccountID, not CompanyID.
async function getCompanyUrl(companyId) {
  if (!companyId) return null;
  const webUrl = await getWebUrl();
  return `${webUrl}/Autotask/AutotaskExtend/ExecuteCommand.aspx?Code=OpenAccount&AccountID=${companyId}`;
}

// Deep link to an invoice's viewer page. Unlike tickets/contracts/companies,
// there's no documented ExecuteCommand for invoices -- this route was confirmed
// directly against a real Autotask invoice URL rather than guessed.
async function getInvoiceUrl(invoiceId) {
  if (!invoiceId) return null;
  const webUrl = await getWebUrl();
  return `${webUrl}/Mvc/Contracts/InvoiceViewer.mvc?invoiceId=${invoiceId}`;
}

module.exports = {
  getClient,
  excludeMonitoringAlerts,
  mapWithConcurrency,
  resolveResourceName,
  resolveCompanyName,
  resolveResourceIdByEmail,
  getCompanyUdfValueToNameMap,
  getCompanyUdfValueByCompanyId,
  getUserDefinedFieldDefinitions,
  invalidateCompanyUdfMap,
  fetchServiceDeskAndProfessionalServicesMembership,
  resolveLeaveBillingCodeIds,
  fetchLeaveTimeOffRequests,
  fetchRoleHourlyRates,
  fetchWorkTypeModifiers,
  resolveChargeableRate,
  fetchBillingItemsByTimeEntryId,
  resolveChargeableValue,
  listAll,
  getTicketUrl,
  getContractUrl,
  getCompanyUrl,
  getInvoiceUrl,
  getBillingCodeIdByName,
  getTicketUdf,
  parseWildcard,
  matchesWildcard,
  getPicklistLabels,
  fetchByFieldIn,
  resolveSingleCompany,
  shapeCompanyMatches,
  expandCompanyMatchesByParent,
  last12MonthKeys,
  monthKeyOf,
  monthLabel,
  monthKeysWindow,
  toAest,
  aestToUtcIso,
  aestDayBoundsIso,
  todayAestKey,
  WEEKDAY_LABELS,
  mondayOf,
  weekDatesFrom,
  isoDateAest,
};