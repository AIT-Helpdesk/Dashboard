// Helpdesk Inbound -- a dashboard page over a shared mailbox's Inbox (by
// request, Dec 2026: "First, lets create a page that displays a list of
// current items in the Inbox", later extended with move-to-folder). All
// Graph access goes through graph-client.js's own app-only credential,
// scoped to exactly one mailbox both by an Exchange Application Access
// Policy AND by this package's own code (see that file's header
// comment) -- see README.md for the Entra/Exchange admin setup this
// still needs before it works.
const express = require('express');
const cheerio = require('cheerio');
const db = require('./db.js');
const {
  getClient,
  listAll,
  fetchByFieldIn,
  matchesWildcard,
  resolveSingleCompany,
  getTicketUrl,
  resolveResourceIdByEmail,
  fetchServiceDeskAndProfessionalServicesMembership,
} = require('@dashboard/autotask-client');
// Filing tab stopgap (Dec 2026) -- see packages/shell/auth.js's own
// comment on why. The signed-in user's own delegated Graph token, used
// in place of AUTO_ATTACH_MAILBOX's app-only credential while Exchange's
// Application Access Policy for that mailbox isn't being honoured live.
const { getGraphTokenForSession } = require('@dashboard/shell/auth.js');
const {
  helpdeskMailboxConfigured,
  listInboxMessages,
  listJunkMessages,
  reportJunkMessageNotJunk,
  blockJunkSender,
  blockJunkDomain,
  deleteJunkMessage,
  getMessagesCategoriesAndFlagBatch,
  moveMessageToFolder,
  moveMessageToTicketFolder,
  setMessageCategories,
  setMessageFlag,
  getMessageBody,
  getMessageBodyHtml,
  getMessageRawMime,
  getMessageAttachments,
  getMessageAttachmentContent,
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
} = require('./graph-client.js');

// Sentinel destinationKey for the Activity Log's Restore button on a
// create-ticket/add-to-ticket row -- the "Dashboard to Autotask" folder
// isn't one of ALLOWED_DESTINATIONS' own keys (it's never a manual move-
// button choice), so it needs its own marker rather than colliding with
// a real destination key.
const TICKET_FOLDER_RESTORE_KEY = '__ticket_folder__';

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

// Companies.companyType picklist id for "Vendor" -- confirmed live
// against this tenant's real picklist (Dec 2026).
const VENDOR_COMPANY_TYPE = 7;
// Companies.companyCategoryID for the category Autotask's admin UI calls
// "Supplier" -- NOT directly confirmed by a label lookup (this field is a
// reference to a separate CompanyCategory lookup, which doesn't expose
// labels through this tenant's available tooling). Inferred instead from
// every real Vendor-type company in this tenant (Dell, Telstra, Ingram
// Micro, Ingram Micro, Synnex, Kaseya, etc.) sharing category id 101,
// one of them literally named "CopyLink Office Products Depot
// (Vendor/Supplier Account)". Flag to Amber if Autotask's own category
// list shows a different id for "Supplier".
const SUPPLIER_COMPANY_CATEGORY_ID = 101;

// Treat specific Vendor-classified domains as Client instead (by request,
// Dec 2026 -- "we may have an incoming email address that identifies as
// a Vendor that we want to treat as a client"). Semicolon-separated list
// of domains in .env (HELPDESK_TREAT_VENDOR_AS_CLIENT) -- only ever
// upgrades 'vendor' to 'client', never downgrades a real 'client' domain
// or touches 'none'. parseSemicolonList is defined further down this
// file, but it's a function declaration, hoisted -- safe to call here.
const TREAT_VENDOR_AS_CLIENT_DOMAINS = new Set(parseSemicolonList(process.env.HELPDESK_TREAT_VENDOR_AS_CLIENT).map((d) => d.toLowerCase()));

function extractDomain(address) {
  const at = (address || '').lastIndexOf('@');
  return at === -1 ? '' : address.slice(at + 1).trim().toLowerCase();
}

// "From Client"/"From Vendor" tabs (Dec 2026, replacing the old
// exact-address From Client check) -- classifies a SENDER'S DOMAIN, not
// just one address, by finding every real Autotask Contact whose email
// address ends with that domain (same 3-field check the old exact-match
// version used), then checking the owning Compan(ies)' own companyType/
// companyCategoryID. A domain is 'vendor' only if EVERY company it
// matches is a Vendor/Supplier; if it matches at least one regular
// company too, it's 'client' (by request: "If the domain happened to
// appear on both types, put it on From Client just in case"). Persisted
// per-domain in db.js's domain_category_cache, same "confirmed result
// never re-queried, a 'none' re-checked periodically" reasoning the old
// From Client cache used -- see that file's own comment.
async function resolveDomainCategoryFlags(senderAddresses) {
  const domains = [...new Set(senderAddresses.filter(Boolean).map(extractDomain).filter(Boolean))];
  const known = db.getDomainCategoryMap(domains);
  const unknown = domains.filter((d) => !(d in known));
  if (unknown.length > 0) {
    const client = await getClient();
    const companyIdsByDomain = new Map();
    for (const field of ['emailAddress', 'emailAddress2', 'emailAddress3']) {
      const filter = [{ op: 'or', items: unknown.map((d) => ({ op: 'endsWith', field, value: `@${d}` })) }];
      const matches = await listAll(client.contacts, filter);
      for (const c of matches) {
        const addr = (c[field] || '').trim().toLowerCase();
        const domain = extractDomain(addr);
        if (!domain || !unknown.includes(domain) || !c.companyID) continue;
        if (!companyIdsByDomain.has(domain)) companyIdsByDomain.set(domain, new Set());
        companyIdsByDomain.get(domain).add(c.companyID);
      }
    }
    const allCompanyIds = [...new Set([...companyIdsByDomain.values()].flatMap((s) => [...s]))];
    const companies = allCompanyIds.length > 0 ? await fetchByFieldIn(client.companies, 'id', allCompanyIds) : [];
    const companyById = new Map(companies.map((c) => [c.id, c]));
    const classifyCompany = (companyId) => {
      const c = companyById.get(companyId);
      if (!c) return null;
      return c.companyType === VENDOR_COMPANY_TYPE || c.companyCategoryID === SUPPLIER_COMPANY_CATEGORY_ID ? 'vendor' : 'client';
    };
    const entries = [];
    for (const d of unknown) {
      const ids = companyIdsByDomain.get(d);
      let classification = 'none';
      if (ids && ids.size > 0) {
        const classes = new Set([...ids].map(classifyCompany).filter(Boolean));
        classification = classes.has('client') ? 'client' : classes.has('vendor') ? 'vendor' : 'none';
      }
      entries.push({ domain: d, classification });
      known[d] = classification;
    }
    db.setDomainCategoryBatch(entries);
  }
  return known; // { [domain]: 'client' | 'vendor' | 'none' }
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
// The MSP's own mail domain (e.g. "ambientit.com.au") -- derived from the
// helpdesk mailbox's own address rather than a separate env var, since
// it's always the same domain the helpdesk mailbox itself lives on. Used
// by resolveContactForAddresses below to recognise a sender address as
// "ours", not a client's, by domain alone -- My Mail's own Create Ticket
// flow (by request, Dec 2026 -- a colleague's @ambientit.com.au address
// is near-guaranteed to resolve to SOME real Autotask Contact, so domain
// alone, not just "did it fail to match a Contact", is what has to rule
// the sender out before falling through to the "to" recipients).
const INTERNAL_MAIL_DOMAIN = extractDomain(HELPDESK_MAILBOX_ADDRESS);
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

// Case-insensitive/trimmed real-category membership check (same
// reasoning as HIDDEN_CATEGORIES' own matching below) -- used by
// isFyiDiscuss/isUrgentCategory above.
function hasCategory(categories, name) {
  const target = name.toLowerCase();
  return (categories || []).some((c) => (c || '').trim().toLowerCase() === target);
}

// Learned Rules (by request, Dec 2026) -- extends the deterministic
// MONITORING_PATTERNS/CRITICAL_KEYWORDS matching above with a UI-managed,
// per-rule, multi-field matcher (db.js's learned_rules table), ADDITIVELY
// -- isMonitoring/isCritical further down are true if EITHER the
// original env-based check OR a learned rule matches, never instead of
// it, so nothing already working changes. Deliberately NOT auto-moving/
// auto-ticketing anything -- confirmed: "our actions as a result of
// these recognitions ... will only relate to which tab they appear on
// and how we might colour or flag the item ... human oversight will
// still apply".
//
// `*` is a wildcard ANYWHERE in a pattern (not just the edges, unlike
// matchesWildcard() above) -- confirmed real example: a subject like
// "Bootable Screenshot for AH-VM-PC01 on AspleyHornets (208810b6d9f0)
// SUCCEEDED" needs to generalize to "Bootable Screenshot for * SUCCEEDED",
// wildcard in the MIDDLE. Built as a case-insensitive regex, literal text
// escaped, `*` -> `.*?`; tested UNANCHORED (a real subject can carry a
// "RE:"/"FW:" prefix Outlook added, so requiring an exact start/end match
// would be too brittle). A pattern with no `*` at all is just a plain
// substring/"contains" match, same convention as every other search box
// on this dashboard.
function patternToRegex(pattern) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '*' ? '\u0000' : `\\${ch}`));
  const withWildcards = escaped.split('\u0000').join('.*?');
  return new RegExp(withWildcards, 'i');
}
function matchesPattern(value, pattern) {
  if (!pattern) return true; // unset field -- not a constraint, always "matches"
  return patternToRegex(pattern).test(value || '');
}

// Cheap fields are already in every inbox listing (sender name/address,
// subject); recipient/body need one extra per-message Graph call (see
// getMessageBody() -- it already returns both together), so a rule is
// only ever "expensive" if it sets recipientPattern and/or bodyPattern.
function ruleIsExpensive(rule) {
  return !!(rule.recipientPattern || rule.bodyPattern);
}
function ruleCheapFieldsMatch(rule, fromName, fromAddress, subject) {
  return matchesPattern(fromName, rule.senderNamePattern) && matchesPattern(fromAddress, rule.senderAddressPattern) && matchesPattern(subject, rule.subjectPattern);
}
function ruleExpensiveFieldsMatch(rule, recipients, body) {
  const recipientMatch = !rule.recipientPattern || recipients.some((r) => matchesPattern(r.address, rule.recipientPattern) || matchesPattern(r.name, rule.recipientPattern));
  return recipientMatch && matchesPattern(body, rule.bodyPattern);
}

// Learned Rules self-check (by request, Dec 2026 -- "a little process to
// verify the Learned Rules checking for overlaps and errors and messages
// containing data that should probably be *"). Deliberately NOT a formal
// proof of every possible regex overlap (patternToRegex's own `.*?`
// wildcards make that an undecidable rabbit hole in general) -- this is a
// pragmatic heuristic pass, every finding worded as "worth checking", not
// "definitely wrong", good enough to point a human at the handful of
// rules actually worth a second look instead of reading all of them.
const RULE_PATTERN_FIELDS = ['senderNamePattern', 'senderAddressPattern', 'recipientPattern', 'subjectPattern', 'bodyPattern'];
const RULE_FIELD_LABELS = {
  senderNamePattern: 'Sender Name',
  senderAddressPattern: 'Sender Address',
  recipientPattern: 'Recipient',
  subjectPattern: 'Subject',
  bodyPattern: 'Body',
};

// A pattern that's blank, or made of nothing but `*`/whitespace, imposes
// no real constraint -- same "unset field -- not a constraint" rule
// matchesPattern() above already applies for a genuinely blank pattern,
// extended here to also catch a pattern someone typed as literally just
// "*" (functionally identical, but easy to miss as "this field still
// restricts something" when skimming the rules list).
function isBlankOrWildcard(pattern) {
  if (!pattern) return true;
  return pattern.split('*').join('').trim() === '';
}

// The literal text a pattern actually requires, wildcards stripped out,
// case/whitespace-insensitive -- used only for the subsumption heuristic
// below, never for real matching (matchesPattern/patternToRegex remain
// the one real matcher, this is a cheap approximation on top of it).
function literalCore(pattern) {
  return (pattern || '').split('*').join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

// "Does ruleA's constraint on this one field already cover every message
// ruleB's own pattern on that field could match?" True when A imposes no
// constraint at all, or when A and B's literal cores are the same, or
// when B's literal core contains A's as a substring (A is the more
// general, "wildcarded-out" version of what B spells out exactly) -- an
// approximation, not a proof, by design (see header comment above).
function fieldSubsumes(patternA, patternB) {
  if (isBlankOrWildcard(patternA)) return true;
  if (isBlankOrWildcard(patternB)) return false;
  const coreA = literalCore(patternA);
  const coreB = literalCore(patternB);
  return coreA === coreB || coreB.includes(coreA);
}
function ruleSubsumes(ruleA, ruleB) {
  return RULE_PATTERN_FIELDS.every((f) => fieldSubsumes(ruleA[f], ruleB[f]));
}
function ruleIsIdenticalTo(ruleA, ruleB) {
  return RULE_PATTERN_FIELDS.every((f) => literalCore(ruleA[f]) === literalCore(ruleB[f]));
}

// Literal substrings that look like they were captured from ONE real
// example email rather than generalized -- the exact problem this
// dashboard's own patternToRegex() comment already documents ("Bootable
// Screenshot for AH-VM-PC01 on AspleyHornets (208810b6d9f0) SUCCEEDED"
// needing to become "...for * SUCCEEDED"). Flags a candidate; never
// rewrites a pattern itself -- a human still decides whether that
// specific token is genuinely one-off or actually the whole point of the
// rule (e.g. a specific client name IS sometimes intentional).
const SUSPICIOUS_TOKEN_CHECKS = [
  { label: 'a long hex/GUID-like ID', re: /\b[0-9a-f]{8,}\b/i },
  { label: 'a long digit run (ticket/serial/timestamp number)', re: /\b\d{6,}\b/ },
  { label: 'an IP address', re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/ },
  { label: 'an ISO-style date', re: /\b\d{4}-\d{2}-\d{2}\b/ },
  { label: 'what looks like a specific device/hostname', re: /\b[a-z]+-[a-z0-9]*\d[a-z0-9-]*\b/i },
];

function verifyLearnedRules() {
  const rules = db.listRules();
  const issues = [];

  for (const rule of rules) {
    if (rule.active && RULE_PATTERN_FIELDS.every((f) => isBlankOrWildcard(rule[f]))) {
      issues.push({
        severity: 'error',
        ruleIds: [rule.id],
        message: `Rule #${rule.id} (${rule.targetTab}) has no real match criteria on any field -- as written, it matches every message.`,
      });
    }
    for (const field of RULE_PATTERN_FIELDS) {
      const pattern = rule[field];
      if (!pattern) continue;
      for (const check of SUSPICIOUS_TOKEN_CHECKS) {
        const match = check.re.exec(pattern);
        if (!match) continue;
        issues.push({
          severity: 'suggestion',
          ruleIds: [rule.id],
          message: `Rule #${rule.id}'s ${RULE_FIELD_LABELS[field]} pattern "${pattern}" contains ${check.label} ("${match[0]}") -- consider replacing it with * so this rule still matches future similar messages.`,
        });
      }
    }
  }

  const byTab = new Map();
  for (const rule of rules) {
    if (!rule.active) continue;
    if (!byTab.has(rule.targetTab)) byTab.set(rule.targetTab, []);
    byTab.get(rule.targetTab).push(rule);
  }
  for (const tabRules of byTab.values()) {
    const sorted = [...tabRules].sort((a, b) => a.id - b.id);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i];
        const b = sorted[j];
        if (ruleIsIdenticalTo(a, b)) {
          issues.push({
            severity: 'error',
            ruleIds: [a.id, b.id],
            message: `Rule #${a.id} and Rule #${b.id} (both ${a.targetTab}) have identical match criteria -- Rule #${b.id} can never behave differently from Rule #${a.id} and will never actually be reached first.`,
          });
        } else if (ruleSubsumes(a, b)) {
          issues.push({
            severity: 'overlap',
            ruleIds: [a.id, b.id],
            message: `Rule #${a.id} and Rule #${b.id} (both ${a.targetTab}) may overlap -- Rule #${a.id} may always match before Rule #${b.id} is ever reached, since #${a.id}'s own criteria are equal to or broader than #${b.id}'s on every field it checks. Worth confirming #${b.id} is still actually firing as expected.`,
          });
        }
      }
    }
  }

  return issues;
}

// Cap on how many messages get an expensive (body/recipient) check per
// Inbox load -- a rule using recipient/body is a real, deliberate choice
// (the rule-editing UI says so plainly), but a single huge inbox load
// shouldn't trigger dozens of extra Graph calls; this is a safety
// ceiling, not a design target. Concurrency-limited, same "don't hammer
// the API" carefulness as this dashboard's Autotask calls elsewhere.
const LEARNED_RULE_EXPENSIVE_CHECK_CAP = 40;
const LEARNED_RULE_EXPENSIVE_CONCURRENCY = 4;

// SMS-via-email rows on the main Inbound tab (by request, Dec 2026) --
// Access4's own SMS-to-email gateway (see packages/access4-sms's own
// README on the "real inbound receiving is not built yet" state of that
// unrelated package -- this is a DIFFERENT thing, a plain forwarded
// email with this exact subject shape, confirmed live off real .eml
// samples: "SMS Received From <number> -  - <date> <time>"). Blue by
// default; red instead when it's a SaaS Alerts notification specifically.
//
// Confirmed live against 4 real samples from the same SaaS Alerts alert
// chain (all texted within 8 seconds of each other): only the first
// ("SaaS Alerts rule ... triggered for GFA Wealth (Azari Financial
// Advice Pty Ltd); account ams@gfawealth.com.au") and the opt-in
// confirmation literally say "SaaS Alerts" in the body -- the "Respond
// action taken ... on account ..." and "Remediation Status ... action(s)
// have completed" messages in the SAME chain say neither "SaaS Alerts"
// nor "account" consistently, only a manage.saasalerts.com link. So this
// checks for the saasalerts.com domain (any link) as well as the literal
// phrase, not the phrase alone -- a literal-phrase-only check misses 2 of
// the 4 real messages in one single alert's own chain.
const SMS_SUBJECT_RE = /^SMS Received From /i;
const SMS_SAAS_ALERTS_RE = /saas\s*alerts/i;
// "triggered for X; account Y" / "... on account Y" -- confirmed live,
// only the "rule ... triggered for" message carries a client name; the
// "Respond action taken"/"Remediation Status" follow-ups in the same
// chain carry at most the account email, sometimes neither. Extraction
// is best-effort per message, by design ("if found").
const SMS_CLIENT_RE = /triggered for ([^;]+)/i;
const SMS_ACCOUNT_RE = /\baccount\s+([\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/i;
const SMS_ENRICH_CAP = 40;
const SMS_ENRICH_CONCURRENCY = 4;
// Fetches the body ONLY for messages whose subject already matches the
// SMS format (almost always a small fraction of an Inbox load) -- never
// the bulk bodyPreview field graph-client.js's own comment explains was
// removed for performance, just this package's existing "per-message
// call for a small subset" idiom (see matchLearnedRulesForTab() above).
async function enrichSmsMessages(candidates) {
  const result = new Map();
  const smsCandidates = candidates.filter((m) => SMS_SUBJECT_RE.test(m.subject));
  const capped = smsCandidates.slice(0, SMS_ENRICH_CAP);
  if (smsCandidates.length > capped.length) {
    console.error(
      `Helpdesk Inbound: SMS body-enrichment cap (${SMS_ENRICH_CAP}) reached -- ${smsCandidates.length - capped.length} SMS message(s) were not checked for SaaS Alerts content this load.`
    );
  }
  let i = 0;
  async function worker() {
    while (i < capped.length) {
      const m = capped[i++];
      try {
        const { body } = await getMessageBody(m.id);
        const clientMatch = body.match(SMS_CLIENT_RE);
        const accountMatch = body.match(SMS_ACCOUNT_RE);
        result.set(m.id, {
          isSaasAlerts: SMS_SAAS_ALERTS_RE.test(body),
          clientName: clientMatch ? clientMatch[1].trim() : null,
          accountEmail: accountMatch ? accountMatch[1].trim() : null,
        });
      } catch (err) {
        console.error(`Helpdesk Inbound: failed to fetch body for SMS enrichment on message ${m.id}:`, err.message);
      }
    }
  }
  await Promise.all(Array.from({ length: SMS_ENRICH_CONCURRENCY }, worker));
  return result;
}

// Evaluates ONE target tab's active rules against every message in one
// Inbox load. Rule order = priority -- the FIRST rule (by id) whose
// cheap fields match AND (if it has one) whose expensive check passes
// is "the" match for that message.
//
// Real bug, caught live Dec 2026 (a real Resolution rule "isn't being
// recognised" even though its own fields clearly matched the real
// email): this used to stop checking a message's rules at the FIRST
// cheap-field match, full stop -- so two rules sharing the same cheap
// fields but a different bodyPattern (exactly what a Failure/Resolution
// pair naturally looks like, e.g. "Monitor Alert Notification" vs.
// "Monitor Alert AUTO-RESOLUTION Notice") meant only the FIRST one (by
// id) was EVER tried for a given message; if its own expensive check
// then failed, the message was simply unmatched -- the second rule,
// which would have actually matched, was never even attempted. Fixed:
// an expensive rule's cheap-field match is now only a CANDIDATE, not a
// final stop -- every cheap-matching rule for a message is collected
// (stopping only at an inexpensive rule, which is always immediately
// final), and the expensive ones are tried in rule order until one
// actually passes.
// Returns messageId -> {ruleId, outcome, note, probableAction, defaultCategories}.
function ruleMatchResult(rule) {
  return { ruleId: rule.id, outcome: rule.outcome, note: rule.note, probableAction: rule.probableAction, defaultCategories: rule.defaultCategories || [] };
}
async function matchLearnedRulesForTab(candidates, targetTab) {
  const rules = db.listActiveRulesFor(targetTab);
  const result = new Map();
  if (rules.length === 0) return result;

  // messageId -> ordered list of candidate (expensive) rules still to
  // try for that message, built up before any Graph calls are made.
  const expensiveCandidatesByMessage = new Map();
  for (const m of candidates) {
    for (const rule of rules) {
      if (!ruleCheapFieldsMatch(rule, m.fromName, m.fromAddress, m.subject)) continue;
      if (!ruleIsExpensive(rule)) {
        result.set(m.id, ruleMatchResult(rule));
        break; // inexpensive -- always a final match, no need to look further
      }
      let list = expensiveCandidatesByMessage.get(m.id);
      if (!list) {
        list = [];
        expensiveCandidatesByMessage.set(m.id, list);
      }
      list.push(rule);
      // Deliberately NOT breaking here -- see this function's own header
      // comment above.
    }
  }

  // Capped per MESSAGE (one extra Graph call each), not per candidate
  // rule -- a message matching 2 expensive rules' cheap fields still
  // only ever needs the one body/recipient fetch.
  const expensiveCandidates = [];
  let messagesOverCap = 0;
  for (const m of candidates) {
    const rulesForMessage = expensiveCandidatesByMessage.get(m.id);
    if (!rulesForMessage) continue;
    if (expensiveCandidates.length < LEARNED_RULE_EXPENSIVE_CHECK_CAP) {
      expensiveCandidates.push({ message: m, rules: rulesForMessage });
    } else {
      messagesOverCap += 1;
    }
  }
  if (messagesOverCap > 0) {
    console.error(`Helpdesk Inbound: learned-rule expensive-check cap (${LEARNED_RULE_EXPENSIVE_CHECK_CAP}) reached for "${targetTab}" -- ${messagesOverCap} message(s) were not checked against recipient/body rules this load.`);
  }

  let i = 0;
  async function worker() {
    while (i < expensiveCandidates.length) {
      const { message, rules: candidateRules } = expensiveCandidates[i++];
      try {
        const { body, toRecipients, ccRecipients } = await getMessageBody(message.id);
        const recipients = [...toRecipients, ...ccRecipients];
        for (const rule of candidateRules) {
          if (ruleExpensiveFieldsMatch(rule, recipients, body)) {
            result.set(message.id, ruleMatchResult(rule));
            break; // first FULLY matching rule wins, in rule order
          }
        }
      } catch (err) {
        console.error(`Helpdesk Inbound: failed to fetch body for learned-rule check on message ${message.id}:`, err.message);
      }
    }
  }
  await Promise.all(Array.from({ length: LEARNED_RULE_EXPENSIVE_CONCURRENCY }, worker));
  return result;
}

// Default Categories (by request, Dec 2026 -- "add the ability to add
// default categories when the Learned Rule is applied"): the ONE real
// action a Learned Rule can take on the actual mailbox (every other
// effect -- tab membership, badge, outcome, note, probable action -- is
// classification-only, never touches the real email). Guarded exactly
// as asked: "should only apply ... if no modification has been made by
// a user ... applies when user modifies Category, Who, or Ticket" --
// checked against this dashboard's own existing records for each (the
// SAME "has a technician explicitly set this" signal Who/Ticket already
// use elsewhere on this page), not just "does it currently look empty"
// (a message that already carries Categories for some OTHER reason --
// e.g. an Outlook-side rule -- is equally left alone, since the point
// is never fighting whatever's already there, from any source).
// Attributed to a synthetic actor, not whoever happened to load the
// Inbox when the rule fired -- this is the RULE's own action, not a
// choice that technician made.
const LEARNED_RULE_CATEGORY_CONCURRENCY = 4;
const LEARNED_RULE_ACTOR = { userEmail: 'learned-rules@system', userName: 'Learned Rule' };
// Real bug, caught live Dec 2026 ("when a Learned Rule is applied, the
// ticket Categories aren't being updated" -- the badge/probable-action
// hint showed fine, Default Categories silently never did): this used
// to take ONLY the actionHelper map, even though the SAME shared rule
// form lets Default Categories be set regardless of which classify
// (Monitoring/Critical/To Delete/Action Helper) is chosen. Now takes
// all 4 maps and applies whichever matched rule's defaultCategories,
// same delete > monitoring > critical > actionHelper precedence
// learnedBadgeHtml()/actionHelperHintHtml() (client.js) already use, so
// all 3 (badge, hint, categories) always agree on which rule "is" the
// match for a given message.
async function applyLearnedRuleDefaultCategories(raw, monitoringMap, criticalMap, deleteMap, actionHelperMap, whoMap, ticketMap) {
  const candidates = [];
  for (const m of raw) {
    const match = deleteMap.get(m.id) || monitoringMap.get(m.id) || criticalMap.get(m.id) || actionHelperMap.get(m.id);
    if (!match || !match.defaultCategories || match.defaultCategories.length === 0) continue;
    if (m.internetMessageId && whoMap[m.internetMessageId]) continue; // Who already set
    if (m.internetMessageId && ticketMap[m.internetMessageId] !== undefined) continue; // Ticket already explicitly set/corrected
    if ((m.categories || []).length > 0) continue; // Category already set, from any source
    candidates.push({ message: m, categories: match.defaultCategories });
  }
  if (candidates.length === 0) return;

  let i = 0;
  async function worker() {
    while (i < candidates.length) {
      const { message, categories } = candidates[i++];
      try {
        await setMessageCategories(message.id, categories);
        message.categories = categories; // reflected in THIS response immediately, not just on the next load
        db.recordCategoryFlagChange({
          userEmail: LEARNED_RULE_ACTOR.userEmail,
          userName: LEARNED_RULE_ACTOR.userName,
          messageId: message.id,
          internetMessageId: message.internetMessageId || null,
          subject: message.subject || null,
          fromAddress: message.from?.emailAddress?.address || null,
          action: 'categories',
          before: '(none)',
          after: categories.join(', '),
          categories,
        });
      } catch (err) {
        console.error(`Helpdesk Inbound: learned rule failed to apply default categories to message ${message.id}:`, err.response?.data || err.message);
      }
    }
  }
  await Promise.all(Array.from({ length: LEARNED_RULE_CATEGORY_CONCURRENCY }, worker));
}

// Every route on this router runs behind the shell's own requireAuth, so
// req.session.user is always present -- same actorFrom() shape
// packages/packages-received/server.js's own helper already uses,
// resolving who's acting from the session, never from the request body.
function actorFrom(req) {
  return { email: req.session.user.email, name: req.session.user.name };
}
// db.js's audit-trail functions (setTicket/setWho/recordMove, and now
// the Learned Rules ones below) all take {userEmail, userName}, not
// actorFrom()'s own {email, name} shape -- every existing call site
// remaps this inline (e.g. `{ userEmail: actor.email, userName: actor.name }`);
// this is that same remap, factored out since the Learned Rules routes
// call it four times.
function dbActor(req) {
  const actor = actorFrom(req);
  return { userEmail: actor.email, userName: actor.name };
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
function realAttachments(attachments) {
  return (attachments || []).filter((a) => !a.isInline && (a.size || 0) >= MIN_ATTACHMENT_SIZE_BYTES);
}
function realAttachmentNames(attachments) {
  return realAttachments(attachments)
    .map((a) => a.name)
    .filter(Boolean);
}

// Tags an email with which kind of ticket action it just went through
// (by request, Dec 2026 -- "Sent to EXISTING" for Add to Existing
// Ticket, "Sent to NEW" for Create Ticket). Graph has no add/remove
// endpoint for categories, only replace-the-whole-array (same
// constraint applyLearnedRuleDefaultCategories() above already works
// around), so this appends to whatever categories the client already
// had loaded rather than overwriting them. Best-effort, never blocks
// the rest of either route -- a failed category tag is a lot less
// important than the ticket itself already existing.
async function tagMessageWithTicketAction(messageId, currentCategories, category) {
  const categories = Array.isArray(currentCategories) ? currentCategories : [];
  if (categories.includes(category)) return;
  try {
    await setMessageCategories(messageId, [...categories, category]);
  } catch (err) {
    console.error(`Helpdesk Inbound: failed to tag message ${messageId} with category "${category}":`, err.response?.data || err.message);
  }
}

router.get('/messages', async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  try {
    const raw = await listInboxMessages();
    // Only the domains/addresses actually in THIS Inbox load are ever
    // looked up (and only the ones not already cached -- see
    // resolveDomainCategoryFlags) -- never the whole Contacts table.
    // Best-effort -- an Autotask hiccup shouldn't take the whole Inbox
    // list down; isFromClient/isFromVendor just come back false for
    // whoever couldn't be resolved this time.
    const senderAddresses = raw.map((m) => m.from?.emailAddress?.address);
    const [domainCategoryMap, fromInternalMap] = await Promise.all([
      resolveDomainCategoryFlags(senderAddresses).catch((err) => {
        console.error('Helpdesk Inbound: failed to resolve From Client/From Vendor status:', err.message);
        return {};
      }),
      resolveFromInternalFlags(senderAddresses).catch((err) => {
        console.error('Helpdesk Inbound: failed to resolve From Internal status:', err.message);
        return {};
      }),
    ]);
    // Keyed on internetMessageId, NOT Graph's own id -- that one changes
    // on every move (see graph-client.js's own comment), which would
    // silently orphan the assignment the next time this list reloads.
    const internetMessageIds = raw.map((m) => m.internetMessageId).filter(Boolean);
    const whoMap = db.getWhoMap(internetMessageIds);
    const ticketMap = db.getTicketMap(internetMessageIds);
    // Learned Rules (by request, Dec 2026) -- evaluated once per Inbox
    // load, additively alongside the env-based checks above (see
    // matchLearnedRulesForTab()'s own header comment).
    const ruleCandidates = raw.map((m) => ({
      id: m.id,
      fromName: m.from?.emailAddress?.name || null,
      fromAddress: m.from?.emailAddress?.address || null,
      subject: m.subject || '',
    }));
    const [learnedMonitoringMap, learnedCriticalMap, learnedDeleteMap, learnedActionHelperMap] = await Promise.all([
      matchLearnedRulesForTab(ruleCandidates, 'monitoring').catch((err) => {
        console.error('Helpdesk Inbound: failed to evaluate learned Monitoring rules:', err.message);
        return new Map();
      }),
      matchLearnedRulesForTab(ruleCandidates, 'critical').catch((err) => {
        console.error('Helpdesk Inbound: failed to evaluate learned Critical rules:', err.message);
        return new Map();
      }),
      matchLearnedRulesForTab(ruleCandidates, 'delete').catch((err) => {
        console.error('Helpdesk Inbound: failed to evaluate learned Delete rules:', err.message);
        return new Map();
      }),
      matchLearnedRulesForTab(ruleCandidates, 'actionHelper').catch((err) => {
        console.error('Helpdesk Inbound: failed to evaluate learned Action Helper rules:', err.message);
        return new Map();
      }),
    ]);
    // SMS-via-email row colouring (by request, Dec 2026) -- see
    // enrichSmsMessages()'s own header comment.
    const smsInfoMap = await enrichSmsMessages(ruleCandidates).catch((err) => {
      console.error('Helpdesk Inbound: failed to evaluate SMS body enrichment:', err.message);
      return new Map();
    });
    // Default Categories (by request, Dec 2026) -- the one real mailbox
    // action a Learned Rule can take, see this function's own header
    // comment. Mutates raw[].categories in place for anything it writes,
    // so the response below reflects it immediately.
    await applyLearnedRuleDefaultCategories(raw, learnedMonitoringMap, learnedCriticalMap, learnedDeleteMap, learnedActionHelperMap, whoMap, ticketMap).catch((err) => {
      console.error('Helpdesk Inbound: failed to apply learned-rule default categories:', err.message);
    });
    const messages = raw.map((m) => {
      const fromAddress = m.from?.emailAddress?.address || null;
      const subject = m.subject || '';
      const importance = m.importance || 'normal';
      const storedTicket = m.internetMessageId ? ticketMap[m.internetMessageId] : undefined;
      // HELPDESK_TREAT_VENDOR_AS_CLIENT override -- see its own comment
      // above TREAT_VENDOR_AS_CLIENT_DOMAINS.
      const fromDomain = fromAddress ? extractDomain(fromAddress) : '';
      const rawDomainCategory = domainCategoryMap[fromDomain];
      const effectiveDomainCategory =
        rawDomainCategory === 'vendor' && TREAT_VENDOR_AS_CLIENT_DOMAINS.has(fromDomain) ? 'client' : rawDomainCategory;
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
        // true, a message can show under several tabs at once. From
        // Internal takes precedence over From Client/From Vendor
        // specifically, though (caught live, Dec 2026: an internal staff
        // address can ALSO be registered as an Autotask Contact
        // somewhere, which made the two tabs overlap) -- an internal
        // sender should never also read as "a client"/"a vendor",
        // regardless of what Contacts says.
        isFromClient: !!(fromAddress && effectiveDomainCategory === 'client' && !fromInternalMap[fromAddress.trim().toLowerCase()]),
        isFromVendor: !!(fromAddress && effectiveDomainCategory === 'vendor' && !fromInternalMap[fromAddress.trim().toLowerCase()]),
        isFromInternal: !!(fromAddress && fromInternalMap[fromAddress.trim().toLowerCase()]),
        hasTicket: subjectHasTicketNumber(subject),
        isMonitoring: isMonitoringMessage(fromAddress, subject) || learnedMonitoringMap.has(m.id),
        isCritical: isCriticalMessage(subject, importance) || learnedCriticalMap.has(m.id),
        // FYI/Discuss tab (Dec 2026) -- purely category-driven (the real
        // category/categories, not a keyword/importance heuristic like
        // Monitoring/Critical above), matched case-insensitively/trimmed
        // (same reasoning as HIDDEN_CATEGORIES below). Split (Dec 2026,
        // "I've split FYI/Discuss into 2 Categories") into two separate
        // real Outlook categories, "FYI" and "Discuss" -- the TAB stays
        // named "FYI/Discuss" and shows either one (by request, "Keep the
        // tab named FYI/Discuss and show both categories in there"), this
        // flag is just true if the message carries either. isUrgentCategory
        // is the real "URGENT" category specifically (distinct from
        // isCritical's own keyword/importance/learned-rule heuristic) --
        // used by messageMatchesTab()'s own FYI/Discuss-suppression rule
        // client-side ("show it only on that tab unless it is also
        // flagged as URGENT, then show it also on Critical/Urgent").
        isFyiDiscuss: hasCategory(m.categories, 'FYI') || hasCategory(m.categories, 'Discuss'),
        isUrgentCategory: hasCategory(m.categories, 'URGENT'),
        // Classification-only, same as Monitoring/Critical -- NEVER
        // actually deletes anything itself (by request, Dec 2026: "just
        // mark an email to be deleted"), just tags it for a technician
        // to review and delete themselves.
        isMarkedForDeletion: learnedDeleteMap.has(m.id),
        // Which learned rule matched (if any) + its outcome/note, for the
        // Monitoring tab's own badge/colour (by request, Dec 2026 --
        // "recognise monitoring items as success notifications" etc.)
        // and so a technician can see WHY something's flagged.
        monitoringRule: learnedMonitoringMap.get(m.id) || null,
        criticalRule: learnedCriticalMap.get(m.id) || null,
        deleteRule: learnedDeleteMap.get(m.id) || null,
        // Label-only (by request, Dec 2026) -- no tab of its own, but
        // still gets a badge (by request, same day: "Action Helper rules
        // with no default categories set will have nowhere to show
        // their Probable Action note ... needs an icon in the Learned
        // column"), lowest precedence of the 4 below.
        actionHelperRule: learnedActionHelperMap.get(m.id) || null,
        // SMS-via-email row colouring (by request, Dec 2026) -- see
        // enrichSmsMessages()'s own header comment.
        isSms: SMS_SUBJECT_RE.test(subject),
        smsInfo: smsInfoMap.get(m.id) || null,
      };
    });
    res.json({ mailbox: MAILBOX, messages });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to list messages:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to load the mailbox.' });
  }
});

// Junk Mail tab (by request, Dec 2026: "let's see if we can display the
// Junk Mail on a new Tab") -- same shared mailbox as the real Inbox
// above, Graph's own "junkemail" folder. Deliberately minimal for now --
// display only, no Who/Categories/Flag/Move/Ticket actions yet.
router.get('/junk-messages', async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  try {
    const raw = await listJunkMessages();
    const messages = raw.map((m) => ({
      id: m.id,
      internetMessageId: m.internetMessageId || null,
      receivedDateTime: m.receivedDateTime,
      fromName: m.from?.emailAddress?.name || null,
      fromAddress: m.from?.emailAddress?.address || null,
      toRecipients: (m.toRecipients || []).map((r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null })),
      subject: m.subject || '',
      hasAttachments: !!m.hasAttachments,
    }));
    res.json({ mailbox: MAILBOX, messages });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to list Junk Mail:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to load the Junk Mail folder.' });
  }
});

// Junk Mail's own action buttons (by request, Dec 2026) -- see
// graph-client.js's own header comment on what's genuinely achievable
// via Graph here vs. what it flatly can't do (no Safe/Blocked Senders
// API at all -- "Never Block" was dropped for exactly that reason).
router.post('/junk-messages/:id/not-junk', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({ error: 'Helpdesk Inbound is not configured.' });
  }
  try {
    await reportJunkMessageNotJunk(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to report Junk message as not junk:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to mark as not junk.' });
  }
});

// Block Sender/Block Domain both also delete the CURRENT message (by
// request, Dec 2026 -- "Also delete the current one"), on top of
// creating the Inbox Rule that routes FUTURE matching mail to Junk.
router.post('/junk-messages/:id/block-sender', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({ error: 'Helpdesk Inbound is not configured.' });
  }
  const fromAddress = String(req.body?.fromAddress || '').trim();
  if (!fromAddress) return res.status(400).json({ error: 'fromAddress is required.' });
  try {
    await blockJunkSender(fromAddress);
    await deleteJunkMessage(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to block sender:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to block sender.' });
  }
});

// Bulk delete (by request, Dec 2026 -- "multi-select and delete") --
// a plain delete, same deleteJunkMessage() move-to-Deleted-Items Block
// Sender/Block Domain already use on the current message, just exposed
// on its own so a batch can be cleared without blocking anyone.
router.post('/junk-messages/:id/delete', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({ error: 'Helpdesk Inbound is not configured.' });
  }
  try {
    await deleteJunkMessage(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to delete Junk message:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to delete the message.' });
  }
});

router.post('/junk-messages/:id/block-domain', express.json(), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({ error: 'Helpdesk Inbound is not configured.' });
  }
  const fromAddress = String(req.body?.fromAddress || '').trim();
  const domain = extractDomain(fromAddress);
  if (!domain) return res.status(400).json({ error: 'Could not determine a domain from that sender address.' });
  try {
    await blockJunkDomain(domain);
    await deleteJunkMessage(req.params.id);
    res.json({ ok: true, domain });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to block domain:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || 'Failed to block domain.' });
  }
});

// The fixed catalog a technician can move a message into -- "strict
// guidelines" (by request): the client only ever shows/sends one of
// these `key`s, never a freeform folder name.
router.get('/destinations', (req, res) => {
  res.json({ destinations: ALLOWED_DESTINATIONS.map(({ key, label }) => ({ key, label })) });
});

// Auto-refresh interval, in minutes (by request, Dec 2026) -- 0/unset
// disables it. A plain sync route, not folded into /ticket-config,
// since that one resolves company names against the live Autotask API
// and this needs to be available the moment the page first loads, not
// only once a ticket modal is opened.
const MAILBOX_AUTO_REFRESH_MINUTES = Number(process.env.HELPDESK_MAILBOX_AUTO_REFRESH_MINS) || 0;
// The much faster, lighter-weight "quick refresh" interval, in seconds
// (by request, Dec 2026 -- "so users see each other's changes" to
// Who/Categories/Flag/Ticket between two technicians sharing this same
// Inbox, without waiting for or paying the cost of the full reload
// above). 0/unset disables it.
const MAILBOX_QUICK_REFRESH_SECONDS = Number(process.env.HELPDESK_MAILBOX_AUTO_REFRESH_SECS_LOCALFIELDS) || 0;
// Tabs to hide by default (by request, Dec 2026) -- semicolon-separated
// exact tab LABELS (HDM_TABS' own display text, e.g. "Has a Ticket", or
// "Filing" for that one-off tab), matched client-side against HDM_TABS/
// the Filing tab's hardcoded labels. Hiding is cosmetic only -- a hidden
// tab's data is still loaded/counted exactly as before, and the existing
// "Show all tabs" checkbox (client.js) still reveals it, same as it
// already does for an empty tab.
const HELPDESK_TABS_HIDER = parseSemicolonList(process.env.HELPDESK_TABS_HIDER);
// Tabs that stay visible even at a count of (0) (by request, Dec 2026) --
// same semicolon-separated exact-label shape as HELPDESK_TABS_HIDER
// above, generalising what was previously a hardcoded "All never hides"
// exception (client.js) into something configurable, and covering
// Filing/My Mail's own separate empty-hiding rules too.
const HELPDESK_TABS_NEVER_HIDE = parseSemicolonList(process.env.HELPDESK_TABS_NEVER_HIDE);
// Filing's own automatic Send to Ticket on refresh (Dec 2026) -- off
// unless explicitly turned on (by request: "should only occur if .env
// has AUTO_ATTACH_AUTO_FILING=ON"), so an environment that hasn't
// deliberately opted in keeps the old manual-only behaviour.
const AUTO_ATTACH_AUTO_FILING_ENABLED = (process.env.AUTO_ATTACH_AUTO_FILING || '').trim().toUpperCase() === 'ON';
router.get('/mailbox-config', (req, res) => {
  res.json({
    autoRefreshMinutes: MAILBOX_AUTO_REFRESH_MINUTES,
    quickRefreshSeconds: MAILBOX_QUICK_REFRESH_SECONDS,
    hiddenTabLabels: HELPDESK_TABS_HIDER,
    neverHideTabLabels: HELPDESK_TABS_NEVER_HIDE,
    autoFilingEnabled: AUTO_ATTACH_AUTO_FILING_ENABLED,
  });
});

// ---- Filing tab (multiple source mailboxes, Dec 2026) ------------------
// Originally AUTO_ATTACH_MAILBOX only; extended (Dec 2026, "we are going
// to need to know which emails are from which mailbox") to merge in
// at.close@ambientit.com.au as a second source, each row tagged with
// which mailbox it came from. Adding a third mailbox later is meant to be
// just one more entry here, not new branching logic scattered through
// every route below -- every :id route resolves its source from the
// composite id (buildFilingId/parseFilingId) and calls through this
// config, never a hardcoded AUTO_ATTACH_*/AT_CLOSE_* function directly.
//
// isCloseSource marks the one real behavioural difference (Dec 2026):
// "If a ticket number is present ... different rules for at.close" -- an
// email from this source, once filed/added to a ticket, also closes that
// ticket, but ONLY when its sender is internal (@ambientit.com.au) --
// "An auto-close email must come from an @ambientit.com.au email
// address." A non-internal sender falls back to a normal add-only (no
// close), flagged in the response so the UI can show a warning instead of
// silently doing less than expected.
const FILING_SOURCES = {
  'at.ticket': {
    key: 'at.ticket',
    label: 'AT Ticket',
    envHint: 'AUTO_ATTACH_MAILBOX',
    sinceSettingKey: 'auto_attach_since',
    configured: autoAttachMailboxConfigured,
    mailbox: () => AUTO_ATTACH_MAILBOX,
    list: listAutoAttachInboxMessages,
    getBody: getAutoAttachMessageBody,
    getBodyWithRecipients: getAutoAttachMessageBodyWithRecipients,
    getBodyHtml: getAutoAttachMessageBodyHtml,
    getRawMime: getAutoAttachMessageRawMime,
    getAttachments: getAutoAttachMessageAttachments,
    getAttachmentContent: getAutoAttachMessageAttachmentContent,
    moveToSentFolder: moveAutoAttachMessageToSentFolder,
    moveToDeletedItems: moveAutoAttachMessageToDeletedItems,
    moveAfterSendEnvHint: 'AUTO_ATTACH_MOVE_AFTER_SEND',
    isCloseSource: false,
  },
  'at.close': {
    key: 'at.close',
    label: 'AT Close',
    envHint: 'AT_CLOSE_MAILBOX',
    sinceSettingKey: 'at_close_since',
    configured: atCloseMailboxConfigured,
    mailbox: () => AT_CLOSE_MAILBOX,
    list: listAtCloseInboxMessages,
    getBody: getAtCloseMessageBody,
    getBodyWithRecipients: getAtCloseMessageBodyWithRecipients,
    getBodyHtml: getAtCloseMessageBodyHtml,
    getRawMime: getAtCloseMessageRawMime,
    getAttachments: getAtCloseMessageAttachments,
    getAttachmentContent: getAtCloseMessageAttachmentContent,
    moveToSentFolder: moveAtCloseMessageToSentFolder,
    moveToDeletedItems: moveAtCloseMessageToDeletedItems,
    moveAfterSendEnvHint: 'AT_CLOSE_MOVE_AFTER_SEND',
    isCloseSource: true,
    noCutoff: true,
  },
};
const FILING_SOURCE_LIST = Object.values(FILING_SOURCES);
const FILING_ID_SEPARATOR = '::';
function buildFilingId(sourceKey, rawId) {
  return `${sourceKey}${FILING_ID_SEPARATOR}${rawId}`;
}
function parseFilingId(compositeId) {
  const idx = (compositeId || '').indexOf(FILING_ID_SEPARATOR);
  const sourceKey = idx === -1 ? null : compositeId.slice(0, idx);
  const source = sourceKey && FILING_SOURCES[sourceKey];
  if (!source) throw new Error(`Unrecognized Filing message id "${compositeId}".`);
  return { source, rawId: compositeId.slice(idx + FILING_ID_SEPARATOR.length) };
}
// "Only look back to 'now' to ignore old emails in this mailbox" -- a
// fixed cutoff per source, computed ONCE (the first time that source is
// ever listed) and persisted in db.js's settings table, never recomputed
// from "now" on every server restart (that would silently widen the
// window back out every time the dev server restarts).
function getOrInitFilingSince(source) {
  let since = db.getSetting(source.sinceSettingKey);
  if (!since) {
    since = new Date().toISOString();
    db.setSetting(source.sinceSettingKey, since);
  }
  return since;
}

router.get('/filing-messages', async (req, res) => {
  const configuredSources = FILING_SOURCE_LIST.filter((s) => s.configured());
  if (configuredSources.length === 0) {
    return res.status(500).json({
      error: 'The Filing tab is not configured -- see .env.example (AUTO_ATTACH_MAILBOX/AT_CLOSE_MAILBOX) and this package\'s README.md.',
    });
  }
  // Stopgap (Dec 2026, see packages/shell/auth.js): delegated token for
  // whoever is signed in, used in place of an app-only credential. Needs
  // real Exchange permission on each source mailbox to actually work --
  // a signed-in technician with none gets a real 403 from Graph below,
  // same as if they opened the mailbox in Outlook without access.
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  try {
    const perSource = await Promise.all(
      configuredSources.map(async (source) => {
        // at.close has no "since" cutoff (by request, Dec 2026 -- "get
        // all mail", after manually curating the inbox down to just what
        // should show) -- unlike at.ticket, which has years of real
        // history and genuinely needs one.
        const sinceIso = source.noCutoff ? null : getOrInitFilingSince(source);
        const raw = await source.list(sinceIso, delegatedToken);
        return { source, sinceIso, raw };
      })
    );
    const allRaw = perSource.flatMap(({ source, raw }) => raw.map((m) => ({ m, source })));
    const internetMessageIds = allRaw.map(({ m }) => m.internetMessageId).filter(Boolean);
    // Who/Ticket are the SAME local SQLite tables the main Inbox tab
    // uses (message_who/message_ticket, keyed on internetMessageId, not
    // tied to any one mailbox) -- reused as-is, no new storage needed.
    const whoMap = db.getWhoMap(internetMessageIds);
    const ticketMap = db.getTicketMap(internetMessageIds);
    const messages = allRaw
      .map(({ m, source }) => {
        const subject = m.subject || '';
        const storedTicket = m.internetMessageId ? ticketMap[m.internetMessageId] : undefined;
        return {
          id: buildFilingId(source.key, m.id),
          mailbox: source.key,
          mailboxLabel: source.label,
          isCloseSource: source.isCloseSource,
          internetMessageId: m.internetMessageId || null,
          receivedDateTime: m.receivedDateTime,
          fromName: m.from?.emailAddress?.name || null,
          fromAddress: m.from?.emailAddress?.address || null,
          toRecipients: (m.toRecipients || []).map((r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null })),
          subject,
          who: (m.internetMessageId && whoMap[m.internetMessageId]) || null,
          ticket: storedTicket !== undefined ? storedTicket : extractTicketNumber(subject),
        };
      })
      .sort((a, b) => new Date(b.receivedDateTime) - new Date(a.receivedDateTime));
    // Client column (by request, Dec 2026 -- "Filing and My Mail tabs
    // only"). Best-effort: a failure here shouldn't take down the whole
    // Filing tab, just leave every row's client blank.
    let clientMap;
    try {
      clientMap = await resolveClientForMessages(messages);
    } catch (err) {
      console.error('Helpdesk Inbound: failed to resolve Filing clients:', err.response?.data || err.message);
      clientMap = new Map();
    }
    for (const m of messages) m.client = clientMap.get(m.id) || null;
    res.json({
      mailboxes: configuredSources.map((s) => ({ key: s.key, label: s.label, address: s.mailbox() })),
      messages,
    });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to list Filing messages:', err.response?.data || err.message);
    // Delegated-access stopgap (Dec 2026) -- the Graph error CODE matters
    // more than its message while this is being debugged (ErrorAccessDenied
    // vs. ErrorInvalidUser vs. Authorization_RequestDenied are different
    // root causes), so it's surfaced right in the Filing tab's own error
    // text, not just the server console -- no need to hunt through the
    // rest of this process's noisy stdout to see it.
    const graphCode = err.response?.data?.error?.code;
    const graphMessage = err.response?.data?.error?.message || err.message || 'Failed to load the Filing mailbox.';
    res.status(502).json({ error: graphCode ? `[${graphCode}] ${graphMessage}` : graphMessage });
  }
});

// Full plain-text body, on demand (Filing tab's own Subject hover popup,
// Dec 2026) -- same shape as the main Inbox tab's own /messages/:id/body,
// just against whichever Filing source mailbox this id belongs to
// (parseFilingId), via the delegated token the rest of this Filing
// section already needs.
router.get('/filing-messages/:id/body', async (req, res) => {
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(req.params.id));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  try {
    const [result, html] = await Promise.all([source.getBodyWithRecipients(rawId, delegatedToken), source.getBodyHtml(rawId, delegatedToken)]);
    res.json({ body: cleanPlainTextBody(result.body, html), toRecipients: result.toRecipients, ccRecipients: result.ccRecipients });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load Filing message body:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to load the email body.' });
  }
});

// Filing's own "No Action" button (by request, Dec 2026 -- "Just add the
// 'No Action' option and move the email to the Deleted Items"). Deletes
// the message outright (a move to Graph's well-known Deleted Items
// folder in whichever of the two Filing source mailboxes it's actually
// in -- see FILING_SOURCES' own moveToDeletedItems above), not a
// mailbox-specific "no action" folder the way the main Inbound tab's own
// "NO Act" button has -- neither Filing source mailbox has one of those,
// and nothing here was asked to add one.
router.post('/filing-messages/:id/delete', async (req, res) => {
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(req.params.id));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  try {
    await source.moveToDeletedItems(rawId, delegatedToken);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to delete Filing message:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to delete the message.' });
  }
});

// Filing's own "Open Email" button (by request, Dec 2026) -- same .eml
// download shape as the main Inbound tab's own /messages/:id/eml (see
// safeEmlFilename() below), just via whichever Filing source mailbox
// this id belongs to and its own getRawMime(), through the delegated
// token the rest of this Filing section already needs.
router.get('/filing-messages/:id/eml', async (req, res) => {
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(req.params.id));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  try {
    const rawMime = await source.getRawMime(rawId, delegatedToken);
    const buffer = Buffer.from(rawMime, 'base64');
    const filename = safeEmlFilename(req.query.subject, req.params.id);
    res.setHeader('Content-Type', 'message/rfc822');
    res.setHeader('Content-Disposition', contentDispositionHeader(filename));
    res.send(buffer);
  } catch (err) {
    console.error('Helpdesk Inbound: failed to download Filing .eml:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to download the email.' });
  }
});

// ---- My Mail tab (Dec 2026) --------------------------------------------
// The signed-in technician's own Inbox -- delegated token only (see
// packages/shell/auth.js's own comment: the base Mail.ReadWrite.Shared
// scope already granted for the Filing tab also covers the signed-in
// user's own mail, so no separate consent/app registration is needed
// here). Read-only, no Who/Ticket/categories concepts -- this is a quick
// "what's in my own inbox" glance, not a second Helpdesk queue.

// Confirmed live (Dec 2026): a session whose cached delegated token
// predates a Graph scope being added (see packages/shell/auth.js's own
// comment on Mail.ReadWrite.Shared) makes every My Mail Graph call fail
// with Microsoft's own raw "Current authenticated context is not valid
// for this request... /me requires a signed-in user" BadRequest -- not a
// real outage, just a stale token. A fresh sign-out/sign-in reissues the
// token under the current scope and clears it, but Microsoft's own
// wording gives no hint of that, so every My Mail route appends a plain
// follow-up instruction whenever this exact shape of error is seen.
function myMailReauthHint(err) {
  const graphCode = err.response?.data?.error?.code;
  const graphMessage = err.response?.data?.error?.message || '';
  return graphCode === 'BadRequest' && /signed-in user/i.test(graphMessage)
    ? ' Please sign out (bottom left corner) then sign in again to fix this authentication.'
    : '';
}

router.get('/my-mail-messages', async (req, res) => {
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired. Please sign out and back in, then try again.' });
  }
  try {
    const result = await listMyMailInboxMessages(delegatedToken);
    // Ticket column (Dec 2026, "Add columns for ... Ticket") -- reuses the
    // exact same message_ticket table/db.getTicketMap() the main Inbox and
    // Filing already use, keyed on internetMessageId, which is mailbox-
    // agnostic -- no schema change needed for My Mail to share it.
    const internetMessageIds = result.messages.map((m) => m.internetMessageId).filter(Boolean);
    const ticketMap = db.getTicketMap(internetMessageIds);
    const messages = result.messages.map((m) => ({
      id: m.id,
      internetMessageId: m.internetMessageId || null,
      receivedDateTime: m.receivedDateTime,
      fromName: m.from?.emailAddress?.name || null,
      fromAddress: m.from?.emailAddress?.address || null,
      toRecipients: (m.toRecipients || []).map((r) => ({ name: r.emailAddress?.name || null, address: r.emailAddress?.address || null })),
      subject: m.subject || '',
      isRead: !!m.isRead,
      hasAttachments: !!m.hasAttachments,
      attachmentNames: realAttachmentNames(m.attachments),
      webLink: m.webLink || null,
      ticket: (m.internetMessageId && ticketMap[m.internetMessageId] !== undefined) ? ticketMap[m.internetMessageId] : extractTicketNumber(m.subject),
    }));
    // Client column (by request, Dec 2026 -- "Filing and My Mail tabs
    // only"). Best-effort: a failure here shouldn't take down the
    // whole My Mail tab, just leave every row's client blank.
    let clientMap;
    try {
      clientMap = await resolveClientForMessages(messages);
    } catch (err) {
      console.error('Helpdesk Inbound: failed to resolve My Mail clients:', err.response?.data || err.message);
      clientMap = new Map();
    }
    for (const m of messages) m.client = clientMap.get(m.id) || null;
    res.json({
      messages,
      folderName: result.folderName,
      folderTotalItemCount: result.folderTotalItemCount,
      folderUnreadItemCount: result.folderUnreadItemCount,
    });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to list My Mail messages:', err.response?.data || err.message);
    const graphCode = err.response?.data?.error?.code;
    const graphMessage = err.response?.data?.error?.message || err.message || 'Failed to load your mailbox.';
    res.status(502).json({ error: `${graphCode ? `[${graphCode}] ${graphMessage}` : graphMessage}${myMailReauthHint(err)}` });
  }
});

// Body preview (Dec 2026) -- same shape as the Filing tab's own
// /filing-messages/:id/body above, against /me instead of
// AUTO_ATTACH_MAILBOX, for My Mail's own Create/Append Ticket feature
// (client.js's getBodyPreviewText()/buildCurrentEmailHeader()).
router.get('/my-mail-messages/:id/body', async (req, res) => {
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired. Please sign out and back in, then try again.' });
  }
  try {
    const [result, html] = await Promise.all([
      getMyMailMessageBodyWithRecipients(req.params.id, delegatedToken),
      getMyMailMessageBodyHtml(req.params.id, delegatedToken),
    ]);
    res.json({ body: cleanPlainTextBody(result.body, html), toRecipients: result.toRecipients, ccRecipients: result.ccRecipients });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load My Mail message body:', err.response?.data || err.message);
    res.status(502).json({ error: `${err.response?.data?.error?.message || err.message || 'Failed to load the email body.'}${myMailReauthHint(err)}` });
  }
});

// My Mail's own "No Action" button -- same shape/reasoning as Filing's
// own /filing-messages/:id/delete above, just against /me (the signed-in
// technician's own mailbox) via moveMyMailMessageToDeletedItems().
router.post('/my-mail-messages/:id/delete', async (req, res) => {
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired. Please sign out and back in, then try again.' });
  }
  try {
    await moveMyMailMessageToDeletedItems(req.params.id, delegatedToken);
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to delete My Mail message:', err.response?.data || err.message);
    res.status(502).json({ error: `${err.response?.data?.error?.message || err.message || 'Failed to delete the message.'}${myMailReauthHint(err)}` });
  }
});

// My Mail's own "Open Email" button -- same .eml download shape as the
// main Inbound tab's own /messages/:id/eml and Filing's own
// /filing-messages/:id/eml above, just against /me via
// getMyMailMessageRawMime().
router.get('/my-mail-messages/:id/eml', async (req, res) => {
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired. Please sign out and back in, then try again.' });
  }
  try {
    const rawMime = await getMyMailMessageRawMime(req.params.id, delegatedToken);
    const buffer = Buffer.from(rawMime, 'base64');
    const filename = safeEmlFilename(req.query.subject, req.params.id);
    res.setHeader('Content-Type', 'message/rfc822');
    res.setHeader('Content-Disposition', contentDispositionHeader(filename));
    res.send(buffer);
  } catch (err) {
    console.error('Helpdesk Inbound: failed to download My Mail .eml:', err.response?.data || err.message);
    res.status(502).json({ error: `${err.response?.data?.error?.message || err.message || 'Failed to download the email.'}${myMailReauthHint(err)}` });
  }
});

// Send to Ticket (by request, Dec 2026): adds a note to the ticket
// containing ONLY the latest email (not the whole trail) plus a comment
// naming the trail size, attaches the whole original email (.eml) and
// its own real (non-signature) attachments, then moves the email to
// AUTO_ATTACH_MOVE_AFTER_SEND ("Filed"). Deliberately much simpler than
// /messages/:id/add-to-ticket above -- no presets, no status/priority/
// due-date changes, no Additional Note -- this route does exactly the
// one thing Filing's own Send to Ticket button is for.
router.post('/filing-messages/:id/send-to-ticket', express.json(), async (req, res) => {
  const messageId = req.params.id;
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(messageId));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const body = req.body || {};
  const ticketNumber = String(body.ticketNumber || '').trim();
  if (!TICKET_NUMBER_EXACT_PATTERN.test(ticketNumber)) {
    return res.status(400).json({ error: 'Not a validly formatted ticket number.' });
  }
  // Defense in depth -- client.js already won't call this with auto:
  // true unless /mailbox-config said autoFilingEnabled, but a stale page
  // or a direct request shouldn't be able to run the automatic path
  // behind that setting's back.
  if (body.auto === true && !AUTO_ATTACH_AUTO_FILING_ENABLED) {
    return res.status(403).json({ error: 'Automatic Send to Ticket is disabled (AUTO_ATTACH_AUTO_FILING is not ON).' });
  }
  // Stopgap (Dec 2026, see packages/shell/auth.js): delegated token for
  // whoever is signed in, used in place of the app-only credential.
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  try {
    const client = await getClient();
    // Automatic pass (by request, Dec 2026: "on a refresh ... can the WHO
    // be Dashboard and the Action be Autofiled to Ticket") -- client.js's
    // own autoFileValidFilingTickets() sends `auto: true`; the manual
    // button never does, so a human click still records as that
    // technician, same as always.
    const isAuto = body.auto === true;
    const actor = isAuto ? { email: '', name: 'Dashboard' } : actorFrom(req);
    const matches = await listAll(client.tickets, [{ op: 'eq', field: 'ticketNumber', value: ticketNumber }]);
    if (matches.length === 0) return res.status(404).json({ error: `No ticket found with number "${ticketNumber}".` });
    const ticketId = matches[0].id;

    // at.close source only (Dec 2026, "An auto-close email must come from
    // an @ambientit.com.au email address") -- decided up front, off the
    // fromAddress the caller already has from the row, so the note text
    // below can document the outcome from the start rather than after
    // the fact.
    const closeEligible = source.isCloseSource && !!body.fromAddress && extractDomain(body.fromAddress) === INTERNAL_MAIL_DOMAIN;
    const closeSkippedReason = source.isCloseSource && !closeEligible ? 'external_sender' : null;

    const [rawBody, rawHtml] = await Promise.all([source.getBody(rawId, delegatedToken), source.getBodyHtml(rawId, delegatedToken)]);
    const { latest, trailCount } = splitLatestFromTrail(cleanPlainTextBody(rawBody, rawHtml));
    let noteText = `${latest || '(No content)'}\n\n(This email is part of a trail of ${trailCount} message${trailCount === 1 ? '' : 's'}.)`;
    if (closeEligible) {
      noteText += `\n\nThis ticket is being CLOSED automatically (received via ${source.label} from an internal sender).`;
    } else if (closeSkippedReason === 'external_sender') {
      noteText += `\n\nNOTE: This was sent via the ${source.label} address but NOT from an internal (@${INTERNAL_MAIL_DOMAIN}) sender, so the ticket was NOT automatically closed. Review and close manually if appropriate.`;
    }
    noteText = truncateForAutotask(noteText);
    // Autotask's create response is just {itemId: <id>}, same shape
    // proven for tickets (see createTicketWithCompleteRaceRetry below) --
    // the note's own itemId is what the attachment upload below needs.
    const noteResult = await client.ticketNotes.create(ticketId, {
      title: 'Email filed via Helpdesk Inbound - Filing',
      description: noteText,
      noteType: TICKET_NOTE_TYPE_ID,
      publish: TICKET_ATTACHMENT_PUBLISH_ID,
    });
    const noteId = noteResult.data?.itemId;

    // Best-effort, same "never all-or-nothing" reasoning as
    // uploadEmailAttachmentsToTicket() above -- the note itself is
    // already safely on the ticket by this point either way.
    // Attached to the NOTE, not the ticket (by request, Dec 2026) --
    // confirmed live against a real test ticket/note that Autotask's
    // real endpoint for this is POST /TicketNotes/{noteId}/Attachments,
    // NOT /Tickets/{ticketId}/Notes/{noteId}/Attachments (404) and NOT
    // the flat /TicketNoteAttachments the SDK's own .d.ts suggests (also
    // 404) -- no ticketNoteID body field needed, same body shape as the
    // ticket-level upload otherwise.
    const attachmentResults = { uploaded: 0, failed: [] };
    async function uploadAttachment(attTitle, fullPath, contentType, data) {
      try {
        await client.ticketAttachments.axios.post(`/TicketNotes/${noteId}/Attachments`, {
          title: attTitle.slice(0, 255),
          fullPath,
          contentType,
          data,
          publish: TICKET_ATTACHMENT_PUBLISH_ID,
          attachmentType: 'FILE_ATTACHMENT',
        });
        attachmentResults.uploaded += 1;
      } catch (err) {
        console.error(`Helpdesk Inbound: Filing -- failed to attach "${fullPath}" to note ${noteId} (ticket ${ticketId}):`, err.response?.data || err.message);
        attachmentResults.failed.push({ name: fullPath, error: err.response?.data?.error?.message || err.message });
      }
    }
    try {
      const rawMime = await source.getRawMime(rawId, delegatedToken);
      await uploadAttachment(`Original Email - ${ticketNumber}`, `${ticketNumber}.eml`, 'message/rfc822', rawMime);
    } catch (err) {
      console.error(`Helpdesk Inbound: Filing -- failed to fetch raw MIME for ticket ${ticketId}:`, err.response?.data || err.message);
      attachmentResults.failed.push({ name: 'Original email (.eml)', error: err.message });
    }
    try {
      const rawAttachments = realAttachments(await source.getAttachments(rawId, delegatedToken));
      for (const a of rawAttachments) {
        const contentBytes = await source.getAttachmentContent(rawId, a.id, delegatedToken).catch((err) => {
          console.error(`Helpdesk Inbound: Filing -- failed to fetch content for attachment "${a.name}":`, err.message);
          return null;
        });
        if (!contentBytes) {
          attachmentResults.failed.push({ name: a.name, error: 'Could not fetch attachment content.' });
          continue;
        }
        await uploadAttachment(a.name, a.name, a.contentType || 'application/octet-stream', contentBytes);
      }
    } catch (err) {
      console.error('Helpdesk Inbound: Filing -- failed to load attachments:', err.message);
    }

    // Close the ticket (Dec 2026, "different rules for at.close" -- see
    // FILING_SOURCES' own comment) -- the same proven-working PATCH to
    // the bare /Tickets collection endpoint used everywhere else in this
    // file for an EXISTING ticket's status (autotask-node's own
    // Tickets.update() PATCHes /Tickets/{id}, which this tenant rejects).
    let closed = false;
    if (closeEligible) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, ...AT_CLOSE_PATCH_FIELDS });
        closed = true;
      } catch (err) {
        console.error(`Helpdesk Inbound: Filing -- filed to ticket ${ticketNumber} via ${source.label} but failed to close it:`, err.response?.data || err.message);
      }
    }

    // No other field is ever touched on an EXISTING ticket here (by
    // request, Dec 2026 -- "If a ticket number is present, the only
    // value that will be set will be status=5 to close the ticket for
    // CLOSE items. TICKET items with a Ticket Number will only add the
    // email note and attachments.") -- the Contact auto-set below only
    // ever applies to a BRAND NEW ticket, in create-and-send-to-ticket's
    // own route, never here.

    const ticketColumnKey = body.internetMessageId || messageId;
    db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });
    db.recordTicketAction({
      userEmail: actor.email,
      userName: actor.name,
      messageId,
      internetMessageId: body.internetMessageId || null,
      subject: body.subject || null,
      fromAddress: body.fromAddress || null,
      action: isAuto ? 'auto-send-to-ticket' : 'send-to-ticket',
      ticketNumber,
      detail: isAuto
        ? `Email auto-filed to ticket ${ticketNumber} via Helpdesk Inbound's Filing tab (${source.label}) on refresh. Trail size: ${trailCount}.${closed ? ' Ticket closed.' : ''}`
        : `Email filed to ticket ${ticketNumber} via Helpdesk Inbound's Filing tab (${source.label}) by ${actor.name} (${actor.email}). Trail size: ${trailCount}.${closed ? ' Ticket closed.' : ''}`,
    });

    let moved = true;
    try {
      await source.moveToSentFolder(rawId, delegatedToken);
    } catch (err) {
      moved = false;
      console.error(`Helpdesk Inbound: Filing -- filed to ticket ${ticketNumber} but failed to move the email to ${source.moveAfterSendEnvHint}:`, err.message);
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, closed, closeSkippedReason });
  } catch (err) {
    console.error('Helpdesk Inbound: Filing -- failed to send to ticket:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to send to ticket.' });
  }
});

// Filing's own Create Ticket (by request -- Send to Ticket above only
// ever attaches to an already-existing ticket number; this is the same
// Create/Append Ticket window the main Inbox/My Mail tabs use, so a
// brand-new ticket can be created straight from Filing too). Same
// ticket-creation logic as /messages/:id/create-ticket and My Mail's own
// version above (shares every Autotask-side helper), the only real
// difference again being WHICH mailbox the email lives in: AUTO_ATTACH_MAILBOX
// via the signed-in technician's own delegated token (same as Filing's
// Send to Ticket/list routes above), not the shared Helpdesk mailbox's
// app-only access or My Mail's /me -- so it needs its own
// getAutoAttachMessage* Graph fetchers and moves the email the same way
// Send to Ticket above does (moveAutoAttachMessageToSentFolder, to
// AUTO_ATTACH_MOVE_AFTER_SEND). No category tagging, same simplification
// as My Mail's own version.
router.post('/filing-messages/:id/create-ticket', express.json({ limit: '15mb' }), async (req, res) => {
  const messageId = req.params.id;
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(messageId));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  const body = req.body || {};
  const companyId = body.companyId !== null && body.companyId !== undefined && body.companyId !== '' ? Number(body.companyId) : TICKET_FALLBACK_COMPANY_ID;
  if (companyId === null || companyId === undefined || Number.isNaN(companyId)) {
    return res.status(400).json({ error: 'No company resolved/picked, and HELPDESK_TICKET_FALLBACK_COMPANY_ID is not configured.' });
  }
  const title = String(body.title || '').trim().slice(0, 255);
  if (!title) return res.status(400).json({ error: 'Title is required.' });
  const priority = Number(body.priority);
  const status = Number(body.status);
  if (!priority || !status) return res.status(400).json({ error: 'Priority and status are required.' });
  const note = truncateForAutotask(String(body.note || ''));
  const additionalNote = truncateForAutotask(String(body.additionalNote || ''));
  const includeAdditionalNoteInDescription = body.includeAdditionalNoteInDescription === true;
  const includeAdditionalNoteInResolution = body.includeAdditionalNoteInResolution === true;
  const description = truncateForAutotask(includeAdditionalNoteInDescription && additionalNote ? `${boldDividerBlock(additionalNote, actorFrom(req))}\n\n${note}` : note, 8000);

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    const queueId = body.queue !== undefined && body.queue !== null && body.queue !== '' ? Number(body.queue) : TICKET_QUEUE_ID;
    const sourceId = body.source !== undefined && body.source !== null && body.source !== '' ? Number(body.source) : TICKET_SOURCE_ID;
    const requestedStatus = status;
    // at.close's own close (by request, Dec 2026 -- Create Ticket closes
    // too, same as Send to Ticket/Add to Ticket) -- same CHECK-constraint
    // race as the "Close" ticket preset elsewhere in this file, so it
    // always creates at a safe interim status first regardless of the
    // requested status, then PATCHes to AT_CLOSE_PATCH_FIELDS right after.
    const closeEligible = source.isCloseSource && !!body.fromAddress && extractDomain(body.fromAddress) === INTERNAL_MAIL_DOMAIN;
    const closeSkippedReason = source.isCloseSource && !closeEligible ? 'external_sender' : null;
    const createStatus = closeEligible || requestedStatus === TICKET_COMPLETE_STATUS_ID ? TICKET_SAFE_INTERIM_STATUS_ID : requestedStatus;
    const ticketFields = {
      companyID: companyId,
      title,
      description,
      'Process/Instructions': note || title,
      priority,
      status: createStatus,
    };
    if (includeAdditionalNoteInResolution && additionalNote) ticketFields.resolution = truncateForAutotask(boldDividerBlock(additionalNote, actor), 32000);
    if (body.contactId) ticketFields.contactID = Number(body.contactId);
    if (queueId) ticketFields.queueID = queueId;
    if (sourceId) ticketFields.source = sourceId;
    if (body.category) ticketFields.ticketCategory = Number(body.category);
    if (body.assignedResourceId) {
      ticketFields.assignedResourceID = Number(body.assignedResourceId);
      ticketFields.assignedResourceRoleID = TICKET_ASSIGNED_RESOURCE_ROLE_ID;
    }
    if (body.dueDate) {
      const due = new Date(body.dueDate);
      if (!isNaN(due.getTime())) ticketFields.dueDateTime = due.toISOString();
    }
    // Issue Type/Sub-Type -- see the shared-mailbox route's own comment.
    if (body.issueTypeId) {
      ticketFields.issueType = Number(body.issueTypeId);
      if (body.subIssueTypeId) ticketFields.subIssueType = Number(body.subIssueTypeId);
    }

    const created = await createTicketWithCompleteRaceRetry(client, ticketFields);
    const ticketId = created.data?.itemId;
    if (!ticketId) throw new Error('Autotask did not return a new ticket id.');

    // Same "created at a safe interim status first" race as every other
    // close call in this file -- apply the real close fields now, or (if
    // not close-eligible) just correct back to whatever status was
    // actually requested.
    let statusCorrectionError = null;
    let closed = false;
    if (closeEligible) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, ...AT_CLOSE_PATCH_FIELDS });
        closed = true;
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketId} created via ${source.label} but failed to close it:`, err.response?.data || err.message);
        statusCorrectionError = err.response?.data?.error?.message || err.message || 'Failed to close the ticket.';
      }
    } else if (createStatus !== requestedStatus) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, status: requestedStatus });
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketId} created but failed to correct its status to ${requestedStatus}:`, err.response?.data || err.message);
        statusCorrectionError = err.response?.data?.error?.message || err.message || 'Failed to set the ticket to the requested status.';
      }
    }

    const ticketRes = await client.tickets.get(ticketId);
    const ticketNumber = ticketRes.data?.ticketNumber || null;

    let emailNoteId = null;
    if (note) {
      try {
        const emailNoteResult = await client.ticketNotes.create(ticketId, {
          title: `Email added via Helpdesk Inbound`,
          description: note,
          noteType: TICKET_NOTE_TYPE_ID,
          publish: TICKET_ATTACHMENT_PUBLISH_ID,
        });
        emailNoteId = emailNoteResult.data?.itemId || null;
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the note:`, err.response?.data || err.message);
      }
    }

    try {
      const fieldOptions = await getTicketFieldOptions();
      const labelFor = (list, id) => (id ? list.find((o) => o.value === id)?.label || `Unknown (${id})` : null);
      const [companyName, contactName, assignedResourceName, issueTypeLabels] = await Promise.all([
        getCompanyName(client, companyId),
        body.contactId ? getContactName(client, Number(body.contactId)) : Promise.resolve(null),
        ticketFields.assignedResourceID ? getResourceName(client, ticketFields.assignedResourceID) : Promise.resolve(null),
        getIssueTypeSubIssueTypeLabels(ticketFields.issueType || null, ticketFields.subIssueType || null),
      ]);
      const summaryLines = [
        `Ticket created via Helpdesk Inbound (Filing) by ${actor.name} (${actor.email}).`,
        '',
        `Preset used: ${String(body.presetUsed || '').trim() || '(none)'}`,
        `Issue Type preset used: ${String(body.issuePresetUsed || '').trim() || '(none)'}`,
        '',
        'Fields set:',
        `- Company: ${companyName ? `${companyName} (#${companyId})` : `#${companyId}`}`,
        `- Contact: ${contactName ? `${contactName} (#${ticketFields.contactID})` : '(none selected)'}`,
        `- Title: ${title}`,
        `- Priority: ${labelFor(fieldOptions.priorities, priority) || priority}`,
        `- Status: ${labelFor(fieldOptions.statuses, status) || status}`,
        `- Queue: ${ticketFields.queueID ? labelFor(fieldOptions.queues, ticketFields.queueID) || ticketFields.queueID : '(default)'}`,
        `- Source: ${ticketFields.source ? labelFor(fieldOptions.sources, ticketFields.source) || ticketFields.source : '(default)'}`,
        `- Category: ${ticketFields.ticketCategory ? labelFor(fieldOptions.categories, ticketFields.ticketCategory) || ticketFields.ticketCategory : '(none)'}`,
        `- Issue Type: ${issueTypeLabels.issueType || '(none)'}`,
        `- Sub-Type: ${issueTypeLabels.subIssueType || '(none)'}`,
        `- Due Date: ${ticketFields.dueDateTime ? formatDateForNote(ticketFields.dueDateTime) : '(none)'}`,
        `- Assigned To: ${assignedResourceName || '(unassigned)'}`,
        `- Include attachments: ${body.includeAttachments === false ? 'No' : 'Yes'}`,
        `- Additional Note added to top of Description: ${includeAdditionalNoteInDescription && additionalNote ? 'Yes' : 'No'}`,
        `- Additional Note added to top of Resolution: ${includeAdditionalNoteInResolution && additionalNote ? 'Yes' : 'No'}`,
        ...(closeEligible ? [`- Closed automatically (received via ${source.label} from an internal sender).`] : []),
        ...(closeSkippedReason === 'external_sender' ? [`- NOTE: Sent via the ${source.label} address but NOT from an internal (@${INTERNAL_MAIL_DOMAIN}) sender, so NOT automatically closed.`] : []),
      ];
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'create-ticket',
        ticketNumber,
        detail: summaryLines.join('\n'),
        categories: [],
      });
      await client.ticketNotes.create(ticketId, {
        title: `Ticket Created via Helpdesk Inbound`,
        description: summaryLines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    if (additionalNote) {
      await client.ticketNotes.create(ticketId, {
        title: `Additional Note - Helpdesk Inbound`,
        description: additionalNote,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      }).catch((err) => {
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the additional note:`, err.response?.data || err.message);
      });
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(
      client,
      ticketId,
      rawId,
      { title, ticketNumber, includeAttachments: body.includeAttachments, noteId: emailNoteId },
      {
        getRawMime: (id) => source.getRawMime(id, delegatedToken),
        getAttachments: (id) => source.getAttachments(id, delegatedToken),
        getAttachmentContent: (id, attId) => source.getAttachmentContent(id, attId, delegatedToken),
      }
    );

    if (ticketNumber) {
      const ticketColumnKey = body.internetMessageId || messageId;
      db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });
    } else {
      console.error(`Helpdesk Inbound: ticket ${ticketId} created but no ticketNumber came back -- Ticket column left untouched.`);
    }

    // Same reasoning as the shared-mailbox route's own fix -- never move
    // the email when the status correction above failed, so a ticket
    // stuck at the interim status doesn't also vanish from Filing.
    let moved = true;
    if (statusCorrectionError) {
      moved = false;
    } else {
      try {
        await source.moveToSentFolder(rawId, delegatedToken);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created (Filing) but failed to move the email to ${source.moveAfterSendEnvHint}:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, statusCorrectionError, closed, closeSkippedReason });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to create ticket (Filing):', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to create ticket.' });
  }
});

// Filing's own bulk "no ticket yet" case (Dec 2026, by request) -- a row
// with a resolved Client (resolveClientForMessages) but no ticket number
// gets a brand-new ticket created here, instead of attached to an
// existing one like Send to Ticket above. No modal -- companyId/
// contactId come straight from client.js's own Client column
// resolution, every other field from AT_CLOSE_CREATE_PRESET/
// AT_TICKET_CREATE_PRESET (by this message's own source mailbox), since
// this runs as part of a BULK action across many different clients at
// once, with no room for a per-row form. Title is the email's own
// Subject; description/note is the SAME latest-message-from-trail text
// Send to Ticket above already extracts for an existing ticket.
router.post('/filing-messages/:id/create-and-send-to-ticket', express.json(), async (req, res) => {
  const messageId = req.params.id;
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(messageId));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  const body = req.body || {};
  const companyId = body.companyId !== null && body.companyId !== undefined && body.companyId !== '' ? Number(body.companyId) : null;
  if (!companyId) return res.status(400).json({ error: 'No resolved client for this email -- cannot create a ticket.' });
  const preset = source.isCloseSource ? AT_CLOSE_CREATE_PRESET : AT_TICKET_CREATE_PRESET;
  const priority = Number(preset.priority);
  const requestedStatus = Number(preset.status);
  if (!priority || !requestedStatus) {
    return res.status(500).json({
      error: `${source.isCloseSource ? 'HELPDESK_AT_CLOSE_CREATE_PRESET' : 'HELPDESK_AT_TICKET_CREATE_PRESET'} is not configured with a priority/status -- see .env.example.`,
    });
  }
  const title = String(body.subject || `Email via ${source.label}`).trim().slice(0, 255);

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    // Same as Send to Ticket/Create Ticket above -- only at.close + an
    // internal sender ever auto-closes; at.ticket never does, whatever
    // the preset's own status says.
    const closeEligible = source.isCloseSource && !!body.fromAddress && extractDomain(body.fromAddress) === INTERNAL_MAIL_DOMAIN;
    const closeSkippedReason = source.isCloseSource && !closeEligible ? 'external_sender' : null;
    const createStatus = closeEligible || requestedStatus === TICKET_COMPLETE_STATUS_ID ? TICKET_SAFE_INTERIM_STATUS_ID : requestedStatus;

    const [rawBody, rawHtml] = await Promise.all([source.getBody(rawId, delegatedToken), source.getBodyHtml(rawId, delegatedToken)]);
    const { latest, trailCount } = splitLatestFromTrail(cleanPlainTextBody(rawBody, rawHtml));
    const description = truncateForAutotask(latest || '(No content)', 8000);

    const ticketFields = {
      companyID: companyId,
      title,
      description,
      'Process/Instructions': description,
      priority,
      status: createStatus,
    };
    if (body.contactId) ticketFields.contactID = Number(body.contactId);
    if (TICKET_QUEUE_ID) ticketFields.queueID = TICKET_QUEUE_ID;
    if (TICKET_SOURCE_ID) ticketFields.source = TICKET_SOURCE_ID;
    if (preset.category) ticketFields.ticketCategory = Number(preset.category);
    // Same "today" conversion client.js's own applyPreset()/
    // applyAppendPreset() already do for every OTHER preset's dueDate --
    // there's no modal here to do it client-side, so it's done here
    // instead, the same way.
    if (preset.dueDate === 'today') ticketFields.dueDateTime = new Date(new Date().toISOString().slice(0, 10)).toISOString();

    const created = await createTicketWithCompleteRaceRetry(client, ticketFields);
    const ticketId = created.data?.itemId;
    if (!ticketId) throw new Error('Autotask did not return a new ticket id.');

    // Same "created at a safe interim status first" race as Create
    // Ticket above.
    let statusCorrectionError = null;
    let closed = false;
    if (closeEligible) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, ...AT_CLOSE_PATCH_FIELDS });
        closed = true;
      } catch (err) {
        console.error(`Helpdesk Inbound: Filing -- ticket ${ticketId} created but failed to close it:`, err.response?.data || err.message);
        statusCorrectionError = err.response?.data?.error?.message || err.message || 'Failed to close the ticket.';
      }
    } else if (createStatus !== requestedStatus) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, status: requestedStatus });
      } catch (err) {
        console.error(`Helpdesk Inbound: Filing -- ticket ${ticketId} created but failed to correct its status to ${requestedStatus}:`, err.response?.data || err.message);
        statusCorrectionError = err.response?.data?.error?.message || err.message || 'Failed to set the ticket to the requested status.';
      }
    }

    const ticketRes = await client.tickets.get(ticketId);
    const ticketNumber = ticketRes.data?.ticketNumber || null;

    let noteId = null;
    try {
      const noteResult = await client.ticketNotes.create(ticketId, {
        title: 'Email filed via Helpdesk Inbound - Filing',
        description: `${description}\n\n(This email is part of a trail of ${trailCount} message${trailCount === 1 ? '' : 's'}.)`,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
      noteId = noteResult.data?.itemId || null;
    } catch (err) {
      console.error(`Helpdesk Inbound: Filing -- ticket ${ticketNumber} created but failed to add the email note:`, err.response?.data || err.message);
    }

    try {
      const [companyName, contactName] = await Promise.all([
        getCompanyName(client, companyId),
        body.contactId ? getContactName(client, Number(body.contactId)) : Promise.resolve(null),
      ]);
      const summaryLines = [
        `Ticket created via Helpdesk Inbound (Filing bulk Send to Ticket, ${source.label}) by ${actor.name} (${actor.email}).`,
        '',
        'Fields set (from the preset for this mailbox -- no form, this was a bulk action):',
        `- Company: ${companyName ? `${companyName} (#${companyId})` : `#${companyId}`}`,
        `- Contact: ${contactName ? `${contactName} (#${ticketFields.contactID})` : '(none resolved -- Client column matched by domain only, not a specific person)'}`,
        `- Title: ${title}`,
        `- Priority: ${priority}`,
        `- Status: ${requestedStatus}`,
        `- Category: ${ticketFields.ticketCategory || '(none)'}`,
        ...(closeEligible ? [`- Closed automatically (received via ${source.label} from an internal sender).`] : []),
        ...(closeSkippedReason === 'external_sender' ? [`- NOTE: Sent via the ${source.label} address but NOT from an internal (@${INTERNAL_MAIL_DOMAIN}) sender, so NOT automatically closed.`] : []),
      ];
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'bulk-create-and-send-to-ticket',
        ticketNumber,
        detail: summaryLines.join('\n'),
      });
      await client.ticketNotes.create(ticketId, {
        title: 'Ticket Created via Helpdesk Inbound',
        description: summaryLines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: Filing -- ticket ${ticketNumber} created but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(
      client,
      ticketId,
      rawId,
      { title, ticketNumber, includeAttachments: true, noteId },
      {
        getRawMime: (id) => source.getRawMime(id, delegatedToken),
        getAttachments: (id) => source.getAttachments(id, delegatedToken),
        getAttachmentContent: (id, attId) => source.getAttachmentContent(id, attId, delegatedToken),
      }
    );

    if (ticketNumber) {
      const ticketColumnKey = body.internetMessageId || messageId;
      db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });
    } else {
      console.error(`Helpdesk Inbound: Filing -- ticket ${ticketId} created but no ticketNumber came back -- Ticket column left untouched.`);
    }

    // Same "never move when the status correction failed" reasoning as
    // Create Ticket above.
    let moved = true;
    if (statusCorrectionError) {
      moved = false;
    } else {
      try {
        await source.moveToSentFolder(rawId, delegatedToken);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: Filing -- ticket ${ticketNumber} created but failed to move the email to ${source.moveAfterSendEnvHint}:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, statusCorrectionError, closed, closeSkippedReason });
  } catch (err) {
    console.error('Helpdesk Inbound: Filing -- failed to create-and-send ticket:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to create ticket.' });
  }
});

// Filing's own Add to Existing Ticket -- same reasoning/simplification
// as My Mail's own version above (no category tagging; move-after-
// ticket DOES apply here too, to AUTO_ATTACH_MOVE_AFTER_SEND, same as
// Filing's own Create Ticket/Send to Ticket above).
router.post('/filing-messages/:id/add-to-ticket', express.json({ limit: '15mb' }), async (req, res) => {
  const messageId = req.params.id;
  let source, rawId;
  try {
    ({ source, rawId } = parseFilingId(messageId));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!source.configured()) {
    return res.status(500).json({
      error: `The Filing tab's ${source.label} mailbox is not configured -- see .env.example (${source.envHint}) and this package's README.md.`,
    });
  }
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired for the Filing tab. Please sign out and back in, then try again.' });
  }
  const body = req.body || {};
  const ticketNumber = String(body.ticketNumber || '').trim();
  if (!TICKET_NUMBER_EXACT_PATTERN.test(ticketNumber)) {
    return res.status(400).json({ error: 'Not a validly formatted ticket number.' });
  }
  const note = truncateForAutotask(String(body.note || ''));
  const additionalNote = truncateForAutotask(String(body.additionalNote || ''));
  const includeAdditionalNoteInDescription = body.includeAdditionalNoteInDescription === true;
  const includeAdditionalNoteInResolution = body.includeAdditionalNoteInResolution === true;
  const appendStatus = body.status ? Number(body.status) : null;
  const appendPriority = body.priority ? Number(body.priority) : null;
  const appendAssignedResourceId = body.assignedResourceId ? Number(body.assignedResourceId) : null;
  let appendDueDateIso = null;
  if (body.dueDate) {
    const due = new Date(body.dueDate);
    if (!isNaN(due.getTime())) appendDueDateIso = due.toISOString();
  }
  // Issue Type/Sub-Type -- see the shared-mailbox route's own comment.
  const appendIssueTypeId = body.issueTypeId ? Number(body.issueTypeId) : null;
  const appendSubIssueTypeId = appendIssueTypeId && body.subIssueTypeId ? Number(body.subIssueTypeId) : null;

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    const matches = await listAll(client.tickets, [{ op: 'eq', field: 'ticketNumber', value: ticketNumber }]);
    if (matches.length === 0) return res.status(404).json({ error: `No ticket found with number "${ticketNumber}".` });
    const ticketId = matches[0].id;

    let emailNoteId = null;
    if (note) {
      const emailNoteResult = await client.ticketNotes.create(ticketId, {
        title: `Email added via Helpdesk Inbound`,
        description: note,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
      emailNoteId = emailNoteResult.data?.itemId || null;
    }
    const patchFields = { id: ticketId };
    let hasPatch = false;
    // Ticket Title (by request, Dec 2026 -- "like the Create Ticket has")
    // -- renames the EXISTING ticket, so only patched when actually
    // changed from what's already there.
    const newTitle = String(body.title || '').trim().slice(0, 255);
    if (newTitle && newTitle !== String(matches[0].title || '').trim()) {
      patchFields.title = newTitle;
      hasPatch = true;
    }
    if (additionalNote && includeAdditionalNoteInDescription) {
      const current = String(matches[0].description || '').trim();
      const block = boldDividerBlock(additionalNote, actor);
      patchFields.description = truncateForAutotask(current ? `${block}\n\n${current}` : block, 8000);
      hasPatch = true;
    }
    if (additionalNote && includeAdditionalNoteInResolution) {
      const current = String(matches[0].resolution || '').trim();
      const block = boldDividerBlock(additionalNote, actor);
      patchFields.resolution = truncateForAutotask(current ? `${block}\n\n${current}` : block, 32000);
      hasPatch = true;
    }
    if (appendStatus) { patchFields.status = appendStatus; hasPatch = true; }
    if (appendPriority) { patchFields.priority = appendPriority; hasPatch = true; }
    if (appendAssignedResourceId) {
      patchFields.assignedResourceID = appendAssignedResourceId;
      patchFields.assignedResourceRoleID = TICKET_ASSIGNED_RESOURCE_ROLE_ID;
      hasPatch = true;
    }
    if (appendDueDateIso) { patchFields.dueDateTime = appendDueDateIso; hasPatch = true; }
    if (appendIssueTypeId) {
      patchFields.issueType = appendIssueTypeId;
      if (appendSubIssueTypeId) patchFields.subIssueType = appendSubIssueTypeId;
      hasPatch = true;
    }
    // at.close source only (Dec 2026, "An auto-close email must come
    // from an @ambientit.com.au email address") -- see FILING_SOURCES'
    // own comment and the Send to Ticket route above for the same logic.
    // Takes priority over any status the technician picked in the modal
    // (unlikely to be set together in practice) -- closing is this
    // route's whole reason for existing on an at.close row.
    const closeEligible = source.isCloseSource && !!body.fromAddress && extractDomain(body.fromAddress) === INTERNAL_MAIL_DOMAIN;
    const closeSkippedReason = source.isCloseSource && !closeEligible ? 'external_sender' : null;
    if (closeEligible) {
      Object.assign(patchFields, AT_CLOSE_PATCH_FIELDS);
      hasPatch = true;
    }
    let fieldUpdateError = null;
    if (hasPatch) {
      try {
        await client.axios.patch('/Tickets', patchFields);
      } catch (err) {
        console.error(`Helpdesk Inbound: added note to ticket ${ticketNumber} but failed to update it:`, err.response?.data || err.message);
        fieldUpdateError = err.response?.data?.error?.message || err.message || 'Failed to update the ticket.';
      }
    }

    try {
      const [statusLabels, priorityLabels] = await Promise.all([getAllTicketStatusLabels(), getAllTicketPriorityLabels()]);
      const prevStatusId = Number(matches[0].status);
      const prevPriorityId = matches[0].priority ? Number(matches[0].priority) : null;
      const prevAssignedId = matches[0].assignedResourceID ? Number(matches[0].assignedResourceID) : null;
      const prevDueDate = matches[0].dueDateTime || null;
      const prevIssueTypeId = matches[0].issueType ? Number(matches[0].issueType) : null;
      const prevSubIssueTypeId = matches[0].subIssueType ? Number(matches[0].subIssueType) : null;
      const [prevAssignedName, newAssignedName, prevIssueLabels, newIssueLabels] = await Promise.all([
        prevAssignedId ? getResourceName(client, prevAssignedId) : Promise.resolve(null),
        appendAssignedResourceId ? getResourceName(client, appendAssignedResourceId) : Promise.resolve(null),
        getIssueTypeSubIssueTypeLabels(prevIssueTypeId, prevSubIssueTypeId),
        appendIssueTypeId ? getIssueTypeSubIssueTypeLabels(appendIssueTypeId, appendSubIssueTypeId) : Promise.resolve(null),
      ]);
      const lines = [
        `Email added to ticket ${ticketNumber} via Helpdesk Inbound (Filing${source.isCloseSource ? ` - ${source.label}` : ''}) by ${actor.name} (${actor.email}).`,
        '',
        `Preset used: ${String(body.presetUsed || '').trim() || '(none)'}`,
        `Issue Type preset used: ${String(body.issuePresetUsed || '').trim() || '(none)'}`,
        '',
        'Fields:',
      ];
      lines.push(
        appendStatus
          ? `- Status: ${statusLabels.get(prevStatusId) || prevStatusId} -> ${statusLabels.get(appendStatus) || appendStatus}`
          : `- Status: unchanged (${statusLabels.get(prevStatusId) || prevStatusId})`
      );
      lines.push(
        appendPriority
          ? `- Priority: ${prevPriorityId ? priorityLabels.get(prevPriorityId) || prevPriorityId : '(none)'} -> ${priorityLabels.get(appendPriority) || appendPriority}`
          : `- Priority: unchanged${prevPriorityId ? ` (${priorityLabels.get(prevPriorityId) || prevPriorityId})` : ''}`
      );
      lines.push(
        appendAssignedResourceId
          ? `- Assigned To: ${prevAssignedName || '(unassigned)'} -> ${newAssignedName || appendAssignedResourceId}`
          : `- Assigned To: unchanged${prevAssignedName ? ` (${prevAssignedName})` : ''}`
      );
      lines.push(
        appendDueDateIso
          ? `- Due Date: ${prevDueDate ? formatDateForNote(prevDueDate) : '(none)'} -> ${formatDateForNote(appendDueDateIso)}`
          : `- Due Date: unchanged${prevDueDate ? ` (${formatDateForNote(prevDueDate)})` : ''}`
      );
      lines.push(
        appendIssueTypeId
          ? `- Issue Type / Sub-Type: ${prevIssueLabels.issueType || '(none)'} / ${prevIssueLabels.subIssueType || '(none)'} -> ${newIssueLabels.issueType || '(none)'} / ${newIssueLabels.subIssueType || '(none)'}`
          : `- Issue Type / Sub-Type: unchanged${prevIssueLabels.issueType ? ` (${prevIssueLabels.issueType} / ${prevIssueLabels.subIssueType || '(none)'})` : ''}`
      );
      lines.push(`- Note also added to top of Description: ${additionalNote && includeAdditionalNoteInDescription ? 'Yes' : 'No'}`);
      lines.push(`- Note also added to top of Resolution: ${additionalNote && includeAdditionalNoteInResolution ? 'Yes' : 'No'}`);
      lines.push(`- Include attachments: ${body.includeAttachments === false ? 'No' : 'Yes'}`);
      if (closeEligible) {
        lines.push(`- Ticket CLOSED automatically (received via ${source.label} from an internal sender).`);
      } else if (closeSkippedReason === 'external_sender') {
        lines.push(`- NOT auto-closed: sent via ${source.label} but not from an internal (@${INTERNAL_MAIL_DOMAIN}) sender. Review and close manually if appropriate.`);
      }
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'add-to-ticket',
        ticketNumber,
        detail: lines.join('\n'),
        categories: [],
      });
      await client.ticketNotes.create(ticketId, {
        title: `Added to Ticket via Helpdesk Inbound`,
        description: lines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: added to ticket ${ticketNumber} but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    if (additionalNote) {
      await client.ticketNotes.create(ticketId, {
        title: `Additional Note - Helpdesk Inbound`,
        description: additionalNote,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(
      client,
      ticketId,
      rawId,
      { title: ticketNumber, ticketNumber, includeAttachments: body.includeAttachments, noteId: emailNoteId },
      {
        getRawMime: (id) => source.getRawMime(id, delegatedToken),
        getAttachments: (id) => source.getAttachments(id, delegatedToken),
        getAttachmentContent: (id, attId) => source.getAttachmentContent(id, attId, delegatedToken),
      }
    );

    const ticketColumnKey = body.internetMessageId || messageId;
    db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });

    // Close the ticket (Dec 2026, "different rules for at.close") --
    // same proven-working PATCH already used by Send to Ticket above.
    // Done AFTER the field update above so a failed closeEligible patch
    // doesn't block the other requested field changes (they were already
    // combined into the same patchFields/hasPatch call, so this only
    // matters if that call itself failed -- fieldUpdateError covers it).
    let closed = closeEligible && !fieldUpdateError;

    // Never move the email when the requested field update failed, same
    // reasoning as the shared-mailbox route's own fix.
    let moved = true;
    if (fieldUpdateError) {
      moved = false;
    } else {
      try {
        await source.moveToSentFolder(rawId, delegatedToken);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: added to ticket ${ticketNumber} (Filing) but failed to move the email to ${source.moveAfterSendEnvHint}:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, fieldUpdateError, closed, closeSkippedReason });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to add to existing ticket (Filing):', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to add to the existing ticket.' });
  }
});

// The light half of the refresh above: Who/Categories/Flag/Ticket only,
// for the exact rows already on screen -- NOT a re-run of the full
// /messages route (no re-paging the whole Inbox, no From Client/From
// Internal Autotask lookups, no Learned Rules re-evaluation). Who and
// Ticket are both local SQLite (message_who/message_ticket), so those
// are cheap regardless; Categories/Flag are live Outlook state, pulled
// via one Graph batch call for however many rows are on screen (see
// graph-client.js's own comment on getMessagesCategoriesAndFlagBatch).
router.post('/messages/refresh-fields', express.json(), async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const graphIds = rows.map((r) => r?.id).filter(Boolean);
    const internetMessageIds = rows.map((r) => r?.internetMessageId).filter(Boolean);
    const liveFields = await getMessagesCategoriesAndFlagBatch(graphIds).catch((err) => {
      console.error('Helpdesk Inbound: quick refresh failed to pull live categories/flag:', err.response?.data || err.message);
      return {};
    });
    const whoMap = db.getWhoMap(internetMessageIds);
    const ticketMap = db.getTicketMap(internetMessageIds);
    const fields = {};
    for (const row of rows) {
      if (!row?.id) continue;
      const entry = {};
      const live = liveFields[row.id];
      if (live) {
        entry.categories = live.categories;
        entry.flagStatus = live.flagStatus;
      }
      if (row.internetMessageId) {
        entry.who = whoMap[row.internetMessageId] || null;
        // Mirrors /messages' own storedTicket handling -- undefined (no
        // override on file) means "leave this row's existing, subject-
        // derived value alone", so the key is omitted entirely rather
        // than sent as null/undefined.
        const storedTicket = ticketMap[row.internetMessageId];
        if (storedTicket !== undefined) entry.ticket = storedTicket;
      }
      fields[row.id] = entry;
    }
    res.json({ fields });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to quick-refresh fields:', err.message);
    res.status(502).json({ error: err.message || 'Failed to refresh fields.' });
  }
});

// Category data -- a hand-maintained env var (semicolon-separated real
// category names, transcribed from a screenshot of the mailbox's actual
// category list, Dec 2026) -- the full known set, including the ones
// with no assigned colour. (No live Graph lookup here any more, by
// request, Dec 2026 -- it needed MailboxSettings.Read, which this app
// registration doesn't have, so it only ever produced an
// ErrorAccessDenied log line before falling back to env vars anyway.)
// Originally two separate env vars (HELPDESK_CATEGORIES for the name
// list, HELPDESK_CATEGORY_COLOURS for colours); consolidated into just
// HELPDESK_CATEGORY_COLOURS (by request, Dec 2026 -- "we only have one
// spot to change it") -- see CATEGORY_COLOURS_ENV_OVERRIDE below, whose
// KEYS are now the only source of the category list too.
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
    const value = pair.slice(eq + 1).trim();
    // A bare 6-digit hex code (no "#") gets one added -- same reasoning
    // and same pattern as parseFieldValueList()'s own preset-colour
    // handling above (by request, Dec 2026, here too: "leave the # off
    // ... recognise the 6 digit hex code as hex and add the # yourself").
    // A CSS colour name like "darkorchid" is already fine as-is.
    const colour = /^[0-9a-fA-F]{6}$/.test(value) ? `#${value}` : value;
    if (name && colour) map[name] = colour;
  });
  return map;
}
// Semicolon-separated "Name=colour" pairs, e.g. "Escalation=#dc2626" --
// THE single source for both the full category list AND each one's
// colour (consolidated, Dec 2026 -- "Instead of using both
// HELPDESK_CATEGORIES= and HELPDESK_CATEGORY_COLOURS= ... we only have
// one spot to change it"; a category that should show no colour at all
// just renders with the existing neutral pill style -- never an invented
// colour, so leaving one out of this isn't a way to omit it from the
// list, only to make it colourless).
const CATEGORY_COLOURS_ENV_OVERRIDE = parseCategoryColoursEnv(process.env.HELPDESK_CATEGORY_COLOURS);

const CATEGORY_CACHE_TTL_MS = 10 * 60 * 1000;
let rawCategoriesCache = null; // { data: [{displayName, colorPreset}], expiresAt }
async function getRawCategories() {
  if (rawCategoriesCache && Date.now() < rawCategoriesCache.expiresAt) return rawCategoriesCache.data;
  const data = Object.keys(CATEGORY_COLOURS_ENV_OVERRIDE).map((displayName) => ({ displayName, colorPreset: null }));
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

// Categories that still exist for real, still get a colour, and still
// get applied automatically by the app ('Sent to NEW'/'Sent to
// EXISTING'/RESTORE_CATEGORIES below) -- just excluded from the manual
// "Set Categories" popup checklist (by request, Dec 2026: "Sent to NEW,
// Sent to Existing, and Restored will still be categories. They will not
// be available for selection."). Only filters getAllCategoryNames()
// below, never getCategoryColours() above -- a hidden category's pill
// still needs its real colour wherever it's already applied to a
// message. Matched case-insensitively (by request, Dec 2026, "can we
// ignore case in category names?") -- this only covers matching BETWEEN
// our own env vars (e.g. this list's casing vs HELPDESK_CATEGORY_
// COLOURS' own key casing); it can't make Microsoft Graph itself
// case-insensitive, so the literal strings actually SENT to Graph
// (RESTORE_CATEGORIES, 'Sent to NEW'/'Sent to EXISTING' below) still
// have to match the real mailbox category's exact spelling, or Graph
// creates a separate stray category instead of using the real one.
const HIDDEN_CATEGORIES = new Set(parseSemicolonList(process.env.HELPDESK_HIDDEN_CATEGORIES).map((s) => s.toLowerCase()));

async function getAllCategoryNames() {
  const raw = await getRawCategories();
  return raw.map((c) => c.displayName).filter((name) => !HIDDEN_CATEGORIES.has(name.toLowerCase()));
}

router.get('/category-colours', async (req, res) => {
  res.json({ colours: await getCategoryColours() });
});

// The full known category list, minus HIDDEN_CATEGORIES above -- the
// checklist a "Set Categories" popup offers (by request, Dec 2026).
router.get('/categories', async (req, res) => {
  res.json({ categories: await getAllCategoryNames() });
});

// Which categories "require action" (by request, Dec 2026, naming the
// exact set from a screenshot of the Set Categories popup with those six
// ticked) -- these get a toned-down background fill on the main table's
// category pills, unlike every other category (outline only). A
// separate, hand-maintained env var rather than inferred from the "N. "
// ordering prefix -- the prefix doesn't line up cleanly with this set
// (e.g. "4. Filing" shares its number with other, unrelated categories),
// so this is an explicit list, not a derived one.
const ACTION_REQUIRED_CATEGORIES = new Set(parseSemicolonList(process.env.HELPDESK_ACTION_CATEGORIES));
router.get('/action-categories', (req, res) => {
  res.json({ categories: [...ACTION_REQUIRED_CATEGORIES] });
});

// Restore to Inbox's own category (by request, Dec 2026: "I will add a
// new Category called 'Restored'. Add this one to the email as well") --
// a real, literal category name, same hardcoded-literal convention as
// tagMessageWithTicketAction's own 'Sent to NEW'/'Sent to EXISTING'
// below. Originally also set a second category, "4. {PERSON}", removed
// (by request, Dec 2026 -- "Get rid of the {PERSON} category") once that
// category itself was retired from the mailbox. Spelled "RESTORED" (all
// caps, Dec 2026 -- matches the real category name exactly, confirmed
// via HELPDESK_HIDDEN_CATEGORIES/HELPDESK_CATEGORY_COLOURS both using
// this same casing) -- category names are matched exactly by Graph, so a
// casing mismatch here would silently create a SEPARATE stray category
// instead of applying to the real one. "RESTORED" is a brand new
// category Amber added to the mailbox herself -- if it doesn't exist yet
// when this runs, Graph just creates it on the mailbox's own master list
// (same "harmless, not validated" behaviour as every other category this
// dashboard ever sends, see POST .../messages/:id/categories' own
// comment).
const RESTORE_CATEGORIES = ['RESTORED'];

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
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const destinationKey = req.body?.destinationKey;
  const dest = ALLOWED_DESTINATIONS.find((d) => d.key === destinationKey);
  if (!dest) {
    return res.status(400).json({ error: `destinationKey must be one of: ${ALLOWED_DESTINATIONS.map((d) => d.key).join(', ')}.` });
  }
  const { subject, fromAddress, internetMessageId, categories } = req.body || {};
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
      categories: Array.isArray(categories) ? categories : [],
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to move message:', err.response?.data || err.message);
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
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const categories = req.body?.categories;
  if (!Array.isArray(categories) || !categories.every((c) => typeof c === 'string')) {
    return res.status(400).json({ error: 'Body must be { categories: [string, ...] }.' });
  }
  // beforeCategories/subject/fromAddress/internetMessageId are supplied
  // by the client purely for the audit log below (by request, Dec 2026 --
  // same "who did what" gap move_log already closes for moves) -- same
  // "never trusted for the actual Graph action, only for the caller's OWN
  // audit row" reasoning as the move route's own subject/fromAddress.
  const { beforeCategories, subject, fromAddress, internetMessageId } = req.body || {};
  try {
    await setMessageCategories(req.params.id, categories);
    const actor = actorFrom(req);
    db.recordCategoryFlagChange({
      userEmail: actor.email,
      userName: actor.name,
      messageId: req.params.id,
      internetMessageId: internetMessageId || null,
      subject: subject || null,
      fromAddress: fromAddress || null,
      action: 'categories',
      before: Array.isArray(beforeCategories) ? beforeCategories.join(', ') || '(none)' : null,
      after: categories.join(', ') || '(none)',
      categories,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to set categories:', err.response?.data || err.message);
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
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const flagStatus = req.body?.flagStatus;
  if (!FLAG_STATUSES.has(flagStatus)) {
    return res.status(400).json({ error: `Body must be { flagStatus: ${[...FLAG_STATUSES].join('|')} }.` });
  }
  const { beforeFlagStatus, subject, fromAddress, internetMessageId, categories } = req.body || {};
  try {
    await setMessageFlag(req.params.id, flagStatus);
    const actor = actorFrom(req);
    db.recordCategoryFlagChange({
      userEmail: actor.email,
      userName: actor.name,
      messageId: req.params.id,
      internetMessageId: internetMessageId || null,
      subject: subject || null,
      fromAddress: fromAddress || null,
      action: 'flag',
      before: beforeFlagStatus || null,
      after: flagStatus,
      categories: Array.isArray(categories) ? categories : [],
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to set flag:', err.response?.data || err.message);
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
// Inky's banner is mostly an inline image (excluded structurally, see the
// comment above), but its own classification line + action menu render as
// real visible TEXT in Graph's plain-text conversion, so that still leaks
// into the ticket note (by request, Dec 2026: "get rid of the Inky banner
// content"). A first attempt hardcoded one English wording ("Internal
// (sender@domain)" / "Safe Spam Phish More... Settings Banner-FAQ") --
// confirmed live against this account's real mail this doesn't generalize
// (Internal vs. External, Safe vs. Graymail/Sensitive Content/Not
// Graymail, different footer links depending on classification), so this
// instead reads the REAL HTML markup Inky injects rather than guessing at
// wording:
//   <a name="ipw-begin-ID"></a> ... <a name="ipw-end-ID"></a>
// is Inky's own banner wrapper (confirmed live, stable across every
// variant above) -- extractBannerAnchors() walks that fragment, splitting
// on <a> boundaries (the only thing that changes shape in Graph's own
// text conversion, which inserts "<url>" after a link's visible text), to
// get the banner's own visible text as an ordered list of literal
// fragments. buildBannerRegex() turns those into one regex (fragment0,
// then ANYTHING, then fragment1, then ANYTHING, ... ) and
// stripInkyBanner() removes the shortest real span of the plain-text body
// that matches it -- which only ever matches the real banner, in whatever
// wording it actually used, never a guess. No match (banner structurally
// absent, or this message has no HTML counterpart) means no change --
// this never invents a removal it can't find real evidence for.
function extractBannerAnchors(html) {
  if (!html) return null;
  const m = html.match(/<a name="ipw-begin-(\d+)">[\s\S]*?<a name="ipw-end-\1">[\s\S]*?<\/a>/);
  if (!m) return null;
  const $ = cheerio.load(m[0]);
  // The sender's own hidden preheader trick (display:none, font-size:1px)
  // sometimes ends up inside the same ipw wrapper -- that's the sender's
  // content, not Inky's banner, so it's dropped before collecting text.
  $('div[style*="display:none"]').each((_, el) => {
    if (/font-size:\s*1px/i.test($(el).attr('style') || '')) $(el).remove();
  });

  const segments = [];
  let current = '';
  const flush = () => {
    const trimmed = current.replace(/\s+/g, ' ').trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };
  const walk = (node) => {
    if (node.type === 'text') {
      current += node.data;
    } else if (node.type === 'tag') {
      if (node.name === 'a') {
        flush();
        const linkText = $(node).text().replace(/\s+/g, ' ').trim();
        if (linkText) segments.push(linkText);
      } else {
        $(node)
          .contents()
          .toArray()
          .forEach(walk);
      }
    }
  };
  $.root().contents().toArray().forEach(walk);
  flush();
  return segments.length ? segments : null;
}

function buildBannerRegex(segments) {
  const escaped = segments.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
  return new RegExp(escaped.join('[\\s\\S]*?'), 'i');
}

function stripInkyBanner(text, html) {
  const segments = extractBannerAnchors(html);
  if (!segments) return text;
  const match = text.match(buildBannerRegex(segments));
  if (!match) return text;
  return text.slice(0, match.index) + text.slice(match.index + match[0].length);
}

// `html` is optional -- every call site now fetches it alongside the
// plain-text body (see the routes/functions below), but if it's ever
// unavailable for some reason, this still runs every other cleanup rather
// than throwing.
function cleanPlainTextBody(text, html) {
  if (!text) return text;
  return stripInkyBanner(text, html)
    .replace(/\[cid:[^\]]*\]/gi, '')
    .replace(/<(?:https?|mailto):[^>]*>/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Server-side port of client.js's own splitEmailTrail() -- same boundary
// patterns (an Outlook underscore divider, a "From: ...@..." header
// line, a "-----Original Message-----" line, or a "On ... wrote:"
// attribution), same 3-line cooldown, deliberately kept in sync rather
// than shared, since one is client-side (Subject hover popup) and this
// one is server-side (Filing's Send to Ticket note, by request Dec
// 2026: "only the latest email ... followed by a comment showing how
// many emails in the trail"). Returns the FIRST block (the latest
// message) plus the total block count (the trail size, latest message
// included) -- a message with no quoted history at all is simply a
// trail of 1.
const TRAIL_BOUNDARY_PATTERNS = [/^_{5,}$/, /^From:\s*.+@.+/i, /^On .+\bwrote:\s*$/i, /^-{3,}\s*Original Message\s*-{3,}$/i];
function splitLatestFromTrail(text) {
  const lines = (text || '').split('\n');
  const blocks = [];
  let current = [];
  let linesSinceSplit = Infinity;
  for (const line of lines) {
    const trimmed = line.trim();
    const isBoundary = TRAIL_BOUNDARY_PATTERNS.some((re) => re.test(trimmed));
    if (isBoundary && current.length > 0 && linesSinceSplit > 3) {
      blocks.push(current.join('\n'));
      current = [line];
      linesSinceSplit = 0;
    } else {
      current.push(line);
      linesSinceSplit++;
    }
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  return { latest: (blocks[0] || '').trim(), trailCount: Math.max(blocks.length, 1) };
}

// Full plain-text body, on demand (Subject hover popup) -- NOT part of
// the bulk /messages list; see graph-client.js's own comment on why a
// per-message call replaced the earlier bulk bodyPreview field.
router.get('/messages/:id/body', async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  try {
    const [result, html] = await Promise.all([getMessageBody(req.params.id), getMessageBodyHtml(req.params.id)]);
    res.json({ body: cleanPlainTextBody(result.body, html), toRecipients: result.toRecipients, ccRecipients: result.ccRecipients });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load message body:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to load the email body.' });
  }
});

// Download the real .eml (by request, Dec 2026 -- "I'd like to be able
// to answer an email from here ... open the email (.eml file) in
// Outlook"): the exact same raw MIME content Create Ticket's own
// attachment already uses (getMessageRawMime()), just served directly
// to the browser as a download instead of uploaded to Autotask. Windows
// hands the downloaded file to whatever's set as the default .eml
// handler (Outlook, if that's the default) -- this dashboard has no way
// to know or control that, by design (simplest, most reliable option,
// by request, over a deep-link into a specific Outlook client).
//
// `subject` is an optional query param purely for a readable filename --
// supplied by the client (which already has it loaded), not re-fetched
// here. Stripped of anything that isn't safe in a filename/HTTP header
// value, since it's untrusted user-controllable input even though it's
// "our own" client sending it.
function safeEmlFilename(subject, messageId) {
  const cleaned = String(subject || '')
    .replace(/[\r\n"]/g, ' ')
    .replace(/[\\/:*?<>|]/g, '_')
    .trim()
    .slice(0, 120);
  return (cleaned || messageId || 'email') + '.eml';
}

// Content-Disposition's filename= value is an HTTP header value -- Node
// throws ERR_INVALID_CHAR synchronously if it contains anything outside
// printable ASCII (confirmed live: a real subject with an en-dash, e.g.
// "FW: DNS Records – allkindgroup.com.au", crashes res.setHeader()).
// filename* (RFC 5987/6266) carries the real Unicode name as pure-ASCII
// percent-encoded bytes, which is always a valid header value; filename=
// stays as an ASCII-sanitized fallback for clients that ignore filename*.
function encodeRfc5987ValueChars(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function contentDispositionHeader(filename) {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987ValueChars(filename)}`;
}
router.get('/messages/:id/eml', async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  try {
    const rawMime = await getMessageRawMime(req.params.id);
    const buffer = Buffer.from(rawMime, 'base64');
    const filename = safeEmlFilename(req.query.subject, req.params.id);
    res.setHeader('Content-Type', 'message/rfc822');
    res.setHeader('Content-Disposition', contentDispositionHeader(filename));
    res.send(buffer);
  } catch (err) {
    console.error('Helpdesk Inbound: failed to download .eml:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to download the email.' });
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
//
// Logged to the Activity Log (by request, Dec 2026 -- "can we log
// that", after it turned out Who changes weren't tracked anywhere,
// unlike move/categories/flag/ticket) -- reuses category_flag_log via
// action: 'who', same "client sends subject/fromAddress/categories
// purely for this audit row, never for the actual save" reasoning the
// categories/flag routes above already use. beforeWho is whatever the
// client had displayed before the edit; not re-verified against the
// database (a stale value here only mis-states the log's "before", it
// can never cause the wrong who to be SAVED).
router.post('/messages/:id/who', express.json(), (req, res) => {
  const who = typeof req.body?.who === 'string' ? req.body.who : '';
  const key = req.body?.internetMessageId || req.params.id;
  const { beforeWho, subject, fromAddress, categories } = req.body || {};
  const actor = actorFrom(req);
  const saved = db.setWho(key, who, { userEmail: actor.email, userName: actor.name });
  db.recordCategoryFlagChange({
    userEmail: actor.email,
    userName: actor.name,
    messageId: req.params.id,
    internetMessageId: req.body?.internetMessageId || null,
    subject: subject || null,
    fromAddress: fromAddress || null,
    action: 'who',
    before: (beforeWho || '').trim() || '(none)',
    after: saved || '(none)',
    categories: Array.isArray(categories) ? categories : [],
  });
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

// ---- Create Ticket (by request, Dec 2026) -- every Autotask field/
// picklist id and named preset is read from env, never hardcoded ("I
// will want to define most decisions in the .env file... Don't hard code
// this. use the .env value"). See the plan this was built from
// (moonlit-swinging-reef.md) for the full design/reasoning.

function parseFieldValueList(raw) {
  // "priority=4; status=28; dueDate=today" -> {priority:'4', status:'28', dueDate:'today'}
  // A bare segment with no "=" is the preset's own button colour instead
  // (by request, Dec 2026): "#FF0000; priority=4; status=28" or
  // "Green; priority=2; status=28" -- hex or a plain CSS colour name,
  // either way just whatever's there with no "=" in it.
  const out = {};
  for (const pair of parseSemicolonList(raw)) {
    const eq = pair.indexOf('=');
    if (eq === -1) {
      const value = pair.trim();
      // A bare 6-digit hex code (no "#") gets one added -- by request,
      // Dec 2026, so the leading "#" never has to appear in .env at all
      // (it's the thing that needed quoting in the first place). A CSS
      // colour name like "Green" is already fine as-is.
      out.color = /^[0-9a-fA-F]{6}$/.test(value) ? `#${value}` : value;
      continue;
    }
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}
function presetEnvKey(prefix, name) {
  return prefix + name.toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function loadPresets(namesVar, prefix) {
  return parseSemicolonList(process.env[namesVar])
    .map((name) => {
      const envKey = presetEnvKey(prefix, name);
      const raw = process.env[envKey];
      if (raw === undefined) {
        console.error(`Helpdesk Inbound: ${namesVar} lists "${name}" but ${envKey} is not set in .env -- this preset will be skipped.`);
        return null;
      }
      const { color, ...fields } = parseFieldValueList(raw);
      return { name, color: color || null, fields };
    })
    .filter(Boolean);
}
const TICKET_PRESETS = loadPresets('HELPDESK_TICKET_PRESET_NAMES', 'HELPDESK_TICKET_PRESET_');
// Filing's own bulk "create a ticket, no modal" flow (Dec 2026, by
// request) -- for a row with no ticket number yet but a resolved Client,
// a brand-new ticket is created automatically as part of bulk Send to
// Ticket, so there's no per-row form to pick priority/status/category
// from. Just ONE preset per mailbox (not the named-preset list
// loadPresets() reads above, since there's only ever one of each) --
// parsed with the exact same parseFieldValueList() the named presets
// use, just without the extra NAMES-list indirection. The two mailboxes
// get DIFFERENT fields by design: at.close's own ends up Complete
// (closeEligible's existing PATCH-to-AT_CLOSE_PATCH_FIELDS race, below,
// still runs on top of this for an internal sender), at.ticket's is a
// normal open ticket that never auto-closes, matching every other
// at.ticket code path on this page ("Beware, things in the at.ticket
// mailbox DO NOT EVER CLOSE").
const AT_CLOSE_CREATE_PRESET = parseFieldValueList(process.env.HELPDESK_AT_CLOSE_CREATE_PRESET);
const AT_TICKET_CREATE_PRESET = parseFieldValueList(process.env.HELPDESK_AT_TICKET_CREATE_PRESET);
// Add to Existing Ticket's own presets (by request, Dec 2026) -- a
// SEPARATE set of .env vars from the Create Ticket ones above, since an
// existing ticket's own status/priority/due date are what's being
// changed here, not a new ticket's. Only status/priority/dueDate are
// supported for now (queue/category/color still parse the same way via
// parseFieldValueList, but aren't read/applied anywhere yet).
const APPEND_TICKET_PRESETS = loadPresets('HELPDESK_TICKET_APPEND_PRESET_NAMES', 'HELPDESK_TICKET_APPEND_PRESET_');
// Issue Type / Sub-Issue Type presets (by request, Dec 2026 -- "a second
// set of Presets under the existing Ticket Presets ... called Issue Type
// Presets") -- a THIRD, independent preset system, ONE shared list used
// by both the Create Ticket and Add to Existing Ticket forms (unlike
// Create/Append's own separate preset sets above, Issue Type/Sub-Type
// mean the same thing in either context). View-only by request ("Show
// the fields as viewable only as set by the Preset button") -- there is
// no free-text/dropdown editor for these two fields anywhere on this
// page, only a preset button that sets both at once. Resolved to real
// Autotask ids in getResolvedIssuePresets() below.
const ISSUE_PRESETS_RAW = loadPresets('HELPDESK_ISSUE_PRESET_NAMES', 'HELPDESK_ISSUE_PRESET_');
// `envIntOrNull()` -- NOT `Number(x) || null` -- deliberately, since that
// pattern treats a genuinely-configured 0 as "unset" (the exact company-
// id-0 bug fixed elsewhere today, confirmed live: company id 0 is real --
// "Ambient IT" itself). TICKET_INTERNAL_COMPANY_ID below is expected to
// often legitimately BE 0, so this one has to get it right from the start.
function envIntOrNull(name) {
  const raw = process.env[name];
  return raw !== undefined && raw !== '' ? Number(raw) : null;
}
const TICKET_FALLBACK_COMPANY_ID = envIntOrNull('HELPDESK_TICKET_FALLBACK_COMPANY_ID');
// The MSP's own company (by request, Dec 2026 -- "prompt the user for
// whether to create the ticket under .FIX CLIENT or Ambient iT or Enter
// a Client name") -- a quick-pick alongside the fallback, for the very
// common case of an internal/redirected email with no real client
// sender to resolve against.
const TICKET_INTERNAL_COMPANY_ID = envIntOrNull('HELPDESK_TICKET_INTERNAL_COMPANY_ID');
const TICKET_QUEUE_ID = Number(process.env.HELPDESK_TICKET_QUEUE_ID) || null;
const TICKET_SOURCE_ID = Number(process.env.HELPDESK_TICKET_SOURCE_ID) || null;
const TICKET_ATTACHMENT_PUBLISH_ID = Number(process.env.HELPDESK_TICKET_ATTACHMENT_PUBLISH_ID) || null;
// Autotask's own database rejects CREATING a ticket already in this
// status outright -- confirmed live, Dec 2026 (picking the "Close"
// preset, HELPDESK_TICKET_PRESET_CLOSE=...;status=5;..., failed with a
// real Autotask SQL Server error: "The INSERT statement conflicted with
// the CHECK constraint CK_tblTask_date_completed_has_value_when_task_is
// _complete"). Autotask's own completedDate field is read-only via the
// API (confirmed via describe_entity), so we can never satisfy that
// constraint by sending a value ourselves on create -- the standard
// workaround (and the only one the API actually allows) is to create
// the ticket in a normal, non-complete status first, then immediately
// PATCH it to the real requested status; Autotask's own backend
// populates completedDate itself during that UPDATE, the same way it
// would for a human moving an existing ticket to Complete in their UI.
const TICKET_COMPLETE_STATUS_ID = 5; // "Complete" -- confirmed live against this tenant's real status picklist
const TICKET_SAFE_INTERIM_STATUS_ID = 28; // "New - Helpdesk" -- same default status this page's other presets already use

// AT_CLOSE_SETTINGS (by request, Dec 2026 -- "can we also use this .env
// entry to choose what to do with an item to close") -- same
// Field=Value;Field=Value shape parseFieldValueList() already uses for
// every other preset in this file, so the at.close action is one more
// "define most decisions in the .env file" knob rather than a second
// hardcoded status id. Defaults to TICKET_COMPLETE_STATUS_ID's own value
// so leaving the var unset keeps today's behaviour. A bare segment with
// no "=" (parseFieldValueList's colour slot) is meaningless here and
// dropped; every other value is coerced to a Number when it parses as
// one, since every Autotask field plausible here (status, priority,
// queueID) is a numeric id.
function parseAtCloseSettings(raw) {
  const { color, ...fields } = parseFieldValueList(raw);
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    const num = Number(value);
    out[key] = value !== '' && !Number.isNaN(num) ? num : value;
  }
  return out;
}
const AT_CLOSE_PATCH_FIELDS = parseAtCloseSettings(process.env.AT_CLOSE_SETTINGS || `status=${TICKET_COMPLETE_STATUS_ID}`);

// A real, confirmed race on AUTOTASK'S OWN backend (not ours): creating a
// ticket directly with status=Complete sometimes fails with "The INSERT
// statement conflicted with the CHECK constraint CK_tblTask_date_completed
// _has_value_when_task_is_complete" -- Autotask auto-populates completedDate
// itself a few hundred ms AFTER the insert, and occasionally loses that race
// against its own constraint check. Safe to retry: a CHECK constraint
// violation rolls back the whole INSERT (confirmed -- no orphaned/duplicate
// ticket is left behind), unlike the PATCH-based "fix" tried and reverted
// earlier today (PATCH/PUT to an EXISTING ticket are both rejected outright
// by Autotask right now, a separate, not-retriable issue -- see this
// session's own notes). Only retries THIS one specific, known, transient
// error -- anything else (a real validation problem, a different Autotask
// error) throws immediately, same as before.
const TICKET_COMPLETE_RACE_CONSTRAINT_RE = /CK_tblTask_date_completed_has_value_when_task_is_complete/;
async function createTicketWithCompleteRaceRetry(client, ticketFields, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  try {
    return await client.tickets.create(ticketFields);
  } catch (err) {
    const message = err.message || '';
    if (TICKET_COMPLETE_RACE_CONSTRAINT_RE.test(message) && attempt < MAX_ATTEMPTS) {
      console.error(`Helpdesk Inbound: ticket create hit Autotask's own completedDate race (attempt ${attempt}/${MAX_ATTEMPTS}) -- retrying shortly.`);
      await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
      return createTicketWithCompleteRaceRetry(client, ticketFields, attempt + 1);
    }
    throw err;
  }
}
// Autotask requires assignedResourceRoleID alongside assignedResourceID
// (see the comment where it's used below) -- a FIXED role, by request,
// Dec 2026 ("Everyone should have the Helpdesk Role ... probably best
// to use that"), rather than resolving each resource's own real role.
// Confirmed live against the real Roles entity: #29683464 "Helpdesk
// Service" (which also matches what a per-resource lookup actually
// returned for every resource tested, before being simplified away).
const TICKET_ASSIGNED_RESOURCE_ROLE_ID = Number(process.env.HELPDESK_TICKET_ASSIGNED_RESOURCE_ROLE_ID) || 29683464;
// Add to Existing Ticket (Dec 2026) -- the note's own noteType picklist
// id, real value confirmed for this tenant via the same method
// packages/workshop/server.js's own TICKET_NOTE_TYPE already used
// (autotask_get_field_info): this tenant has no generic "General/
// Internal Note" option, so "Task Notes" (3) is the closest fit. Read
// from env, never hardcoded, same as everything else in this section.
const TICKET_NOTE_TYPE_ID = Number(process.env.HELPDESK_TICKET_NOTE_TYPE_ID) || null;
// Which status ids should show RED in the "Ticket Current Status" line
// (Dec 2026) -- "Complete" (5) and "Billing - Contract" (20, confirmed
// live: an INACTIVE status -- no longer selectable for new tickets, but
// still a real value an existing ticket can hold). Read from env, same
// as everything else here.
const TICKET_WARNING_STATUS_IDS = new Set(parseSemicolonList(process.env.HELPDESK_TICKET_WARNING_STATUS_IDS).map(Number));

// Real, live dropdown labels for the Create Ticket form -- never
// hardcoded/guessed client-side. Same entityInformation/fields endpoint
// packages/at-status's own getTicketStatuses()/getTicketPriorities()
// already use (duplicated locally rather than imported, same "each
// package keeps its own small Autotask wrapper" convention
// sharepoint-client.js follows elsewhere) -- one call covers status,
// priority, queueID AND source together, since they're all picklist
// fields on the same Tickets entity. Cached in-process; a genuine
// picklist change shows up after a restart, same as AT Status's own.
let cachedTicketEntityFields = null;
async function getTicketEntityFields() {
  if (cachedTicketEntityFields) return cachedTicketEntityFields;
  const client = await getClient();
  const res = await client.tickets.axios.get(`${client.tickets.endpoint}/entityInformation/fields`);
  cachedTicketEntityFields = res.data?.fields || [];
  return cachedTicketEntityFields;
}

let cachedTicketFieldOptions = null;
async function getTicketFieldOptions() {
  if (cachedTicketFieldOptions) return cachedTicketFieldOptions;
  const fields = await getTicketEntityFields();
  const picklistFor = (name) =>
    (fields.find((f) => f.name === name)?.picklistValues || [])
      .filter((pv) => pv.isActive)
      .map((pv) => ({ value: Number(pv.value), label: pv.label }));
  cachedTicketFieldOptions = {
    statuses: picklistFor('status'),
    priorities: picklistFor('priority'),
    queues: picklistFor('queueID'),
    sources: picklistFor('source'),
    categories: picklistFor('ticketCategory'),
  };
  return cachedTicketFieldOptions;
}

// "Allocate to Me" / assigned-resource dropdown (by request, Dec 2026).
// Scoped to Service Desk + Professional Services + Leadership Team, by
// request -- same real department ids @dashboard/about-me's own resource
// picker already resolves (fetchServiceDeskAndProfessionalServicesMembership,
// see @dashboard/autotask-client), just unioning all THREE of its sets
// instead of about-me's narrower two (that page deliberately keeps
// Leadership out of ITS OWN picker list, reserving it for a separate
// viewer-authorization check -- not relevant here, where Leadership is a
// real assignee option like anyone else).
const API_USER_LICENSE_TYPE = 7; // same real fact @dashboard/about-me's own README confirms
let cachedAssignableResources = null;
async function getAssignableResources() {
  if (cachedAssignableResources) return cachedAssignableResources;
  const client = await getClient();
  const membership = await fetchServiceDeskAndProfessionalServicesMembership(client);
  const ids = [...new Set([...membership.serviceDesk, ...membership.professionalServices, ...membership.leadership])];
  if (ids.length === 0) {
    cachedAssignableResources = [];
    return cachedAssignableResources;
  }
  const resources = await fetchByFieldIn(client.resources, 'id', ids);
  cachedAssignableResources = resources
    .filter((r) => r.licenseType !== API_USER_LICENSE_TYPE)
    .map((r) => ({ id: r.id, name: [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || `Resource #${r.id}` }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return cachedAssignableResources;
}

// Small name cache, separate from getAssignableResources()'s own list
// above -- the ticket CURRENTLY assigned resource might not be in that
// Service Desk/PS/Leadership scope at all (e.g. assigned to someone
// outside it, or via some other process), so showing its current value
// (by request, Dec 2026, same reasoning as Status/Priority/Due Date)
// needs a direct lookup, not just a filter against the dropdown's own
// narrower list.
const resourceNameCache = new Map();
async function getResourceName(client, resourceId) {
  if (resourceNameCache.has(resourceId)) return resourceNameCache.get(resourceId);
  const matches = await fetchByFieldIn(client.resources, 'id', [resourceId]);
  const r = matches[0];
  const name = r ? [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || `Resource #${resourceId}` : `Resource #${resourceId}`;
  resourceNameCache.set(resourceId, name);
  return name;
}

// Autotask rejects assigning a resource to a ticket unless
// assignedResourceRoleID is ALSO set on the same create/patch (confirmed
// live, Dec 2026: "Data violation: When assigning a Resource, you must
// assign both a assignedResourceID and assignedResourceRoleID."). First
// tried resolving each resource's own real role via ResourceRoles (same
// fact Check-Up already confirmed live: Resources.defaultServiceDeskRoleID
// is unreliable/null for some real staff) -- replaced with the fixed
// TICKET_ASSIGNED_RESOURCE_ROLE_ID constant above by request ("Everyone
// should have the Helpdesk Role"), which also matches what that per-
// resource lookup actually returned for every resource tested.

router.get('/assignable-resources', async (req, res) => {
  try {
    res.json({ resources: await getAssignableResources() });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load assignable resources:', err.message);
    res.status(502).json({ error: err.message || 'Failed to load assignable resources.' });
  }
});

// Operator audit note (by request, Dec 2026 -- "the person operating the
// dashboard ... needs to be recorded in a note on the ticket. The note
// should contain everything that was chosen and set ... Which button was
// pressed, which preset was used, which fields were updated"). Not
// cached -- a one-off lookup per ticket action, same reasoning as
// getResourceName() above not being worth bulk-fetching for.
async function getCompanyName(client, companyId) {
  // Not `if (!companyId)` -- the same company-id-0-is-falsy bug fixed
  // elsewhere today (company id 0 is real: "Ambient IT" itself, confirmed
  // live, Dec 2026), caught this time via internalCompanyName always
  // coming back null for it, showing "Company #0" instead of the name.
  if (companyId === null || companyId === undefined) return null;
  const res = await client.companies.get(companyId).catch(() => null);
  return res?.data?.companyName || null;
}
async function getContactName(client, contactId) {
  if (!contactId) return null;
  const res = await client.contacts.get(contactId).catch(() => null);
  const c = res?.data;
  return c ? [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || null : null;
}
// Date-only, same fixed-AEST convention client.js's own formatDueDateOnly()
// uses, just the server-side equivalent for the audit note's text.
function formatDateForNote(iso) {
  if (!iso) return null;
  return new Date(iso).toLocaleDateString('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', year: 'numeric' });
}

// Same AEST convention as formatDateForNote, with a time -- used by
// boldDividerBlock below to stamp the Additional Note with when it was
// added.
function formatDateTimeForNote(iso) {
  if (!iso) return null;
  return new Date(iso).toLocaleString('en-AU', {
    timeZone: 'Australia/Brisbane',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

// Separate from the dropdown's own active-only list above -- resolving
// an EXISTING ticket's CURRENT status (for "Ticket Current Status = ...",
// Dec 2026) needs every value, active or not. Status 20 ("Billing -
// Contract") is a confirmed real example: retired from new assignment,
// but still a value an existing ticket can genuinely hold.
let cachedAllTicketStatuses = null;
async function getAllTicketStatusLabels() {
  if (cachedAllTicketStatuses) return cachedAllTicketStatuses;
  const fields = await getTicketEntityFields();
  const picklistValues = fields.find((f) => f.name === 'status')?.picklistValues || [];
  cachedAllTicketStatuses = new Map(picklistValues.map((pv) => [Number(pv.value), pv.label]));
  return cachedAllTicketStatuses;
}

// Same all-values (not just active) reasoning as getAllTicketStatusLabels()
// above, for priority -- an existing ticket could in principle hold a
// since-retired priority value too, same as status 20 does.
let cachedAllTicketPriorities = null;
async function getAllTicketPriorityLabels() {
  if (cachedAllTicketPriorities) return cachedAllTicketPriorities;
  const fields = await getTicketEntityFields();
  const picklistValues = fields.find((f) => f.name === 'priority')?.picklistValues || [];
  cachedAllTicketPriorities = new Map(picklistValues.map((pv) => [Number(pv.value), pv.label]));
  return cachedAllTicketPriorities;
}

// Issue Type / Sub-Issue Type picklists -- kept separate from
// getTicketFieldOptions() above since that one deliberately reduces every
// picklist value down to {value, label} (active-only). Sub-Issue Type
// needs its OWN parent Issue Type id kept on every value too -- confirmed
// live against this tenant's real entityInformation/fields response, Dec
// 2026: Sub-Issue Type is PARENT-SCOPED (Autotask's own
// picklistParentValueField), and the same label can exist under more than
// one parent Issue Type, so matching a preset's Sub-Type label is only
// ever safe scoped to its own Type, never by label alone. ALL values are
// kept here (not just active), same reasoning as getAllTicketStatusLabels()
// above -- showing an EXISTING ticket's CURRENT Issue Type/Sub-Type (by
// request) needs to recognise a retired value too (confirmed live: real
// tickets in this tenant still hold several retired pre-2026 Sub-Issue
// Types). Cached in-process, same "static configuration" reasoning as
// getTicketFieldOptions().
let cachedIssueTypePicklists = null;
async function getIssueTypePicklists() {
  if (cachedIssueTypePicklists) return cachedIssueTypePicklists;
  const fields = await getTicketEntityFields();
  const rawFor = (name) =>
    (fields.find((f) => f.name === name)?.picklistValues || []).map((pv) => ({
      value: Number(pv.value),
      label: pv.label,
      isActive: !!pv.isActive,
      parentValue: pv.parentValue !== undefined && pv.parentValue !== null ? Number(pv.parentValue) : null,
    }));
  cachedIssueTypePicklists = {
    issueTypes: rawFor('issueType'),
    subIssueTypes: rawFor('subIssueType'),
  };
  return cachedIssueTypePicklists;
}

// Resolves every ISSUE_PRESETS_RAW entry's Type/Sub-Type LABELS (from
// .env, e.g. "Type=User Management; Sub-Type=Remove User") to real,
// ACTIVE Autotask ids -- confirmed live against this tenant's real
// picklist, Dec 2026 ("Remove User"/"Permissions"/"New User"/"Licenses"
// are all real, active Sub-Issue Types under the real "User Management"
// Issue Type), rather than asking for numeric codes up front. Active-only
// match (unlike getIssueTypePicklists()'s own all-values list, needed for
// showing an existing ticket's CURRENT value) -- a preset should never
// let anyone newly assign a retired Issue/Sub-Issue Type. A preset whose
// Type/Sub-Type doesn't resolve is returned with an `error` instead of
// silently dropped or guessed (per this dashboard's own "never ship an
// unverified guess" convention) -- surfaced as a disabled button in
// client.js and as its own row in the Autotask Codes page's Ticket
// Presets tab.
let cachedResolvedIssuePresets = null;
async function getResolvedIssuePresets() {
  if (cachedResolvedIssuePresets) return cachedResolvedIssuePresets;
  const { issueTypes, subIssueTypes } = await getIssueTypePicklists();
  const findIssueType = (label) => issueTypes.find((o) => o.isActive && o.label.toLowerCase() === label.toLowerCase());
  const findSubIssueType = (issueTypeId, label) =>
    subIssueTypes.find((o) => o.isActive && o.parentValue === issueTypeId && o.label.toLowerCase() === label.toLowerCase());

  cachedResolvedIssuePresets = ISSUE_PRESETS_RAW.map((p) => {
    const typeLabel = (p.fields.Type || '').trim();
    const subTypeLabel = (p.fields['Sub-Type'] || '').trim();
    if (!typeLabel || !subTypeLabel) {
      console.error(`Helpdesk Inbound: Issue Type preset "${p.name}" is missing Type=.../Sub-Type=... in .env -- skipped.`);
      return { name: p.name, color: p.color, error: 'Missing Type=.../Sub-Type=... in .env.' };
    }
    const issueType = findIssueType(typeLabel);
    if (!issueType) {
      console.error(`Helpdesk Inbound: Issue Type preset "${p.name}" -- "${typeLabel}" is not a real, active Issue Type in Autotask.`);
      return { name: p.name, color: p.color, error: `"${typeLabel}" is not a real, active Issue Type.` };
    }
    const subIssueType = findSubIssueType(issueType.value, subTypeLabel);
    if (!subIssueType) {
      console.error(`Helpdesk Inbound: Issue Type preset "${p.name}" -- "${subTypeLabel}" is not a real, active Sub-Issue Type under "${issueType.label}".`);
      return { name: p.name, color: p.color, error: `"${subTypeLabel}" is not a real, active Sub-Issue Type under "${issueType.label}".` };
    }
    return {
      name: p.name,
      color: p.color,
      issueTypeId: issueType.value,
      issueTypeLabel: issueType.label,
      subIssueTypeId: subIssueType.value,
      subIssueTypeLabel: subIssueType.label,
    };
  });
  return cachedResolvedIssuePresets;
}

// Current Issue Type/Sub-Issue Type of an EXISTING ticket (by request --
// "On the append popup ... show the current values", same convention as
// Status/Priority/Due Date/Assigned To just above it) -- against every
// value, active or not (see getIssueTypePicklists()'s own comment).
async function getIssueTypeSubIssueTypeLabels(issueTypeId, subIssueTypeId) {
  const { issueTypes, subIssueTypes } = await getIssueTypePicklists();
  const issueType = issueTypeId ? issueTypes.find((o) => o.value === issueTypeId) : null;
  const subIssueType = subIssueTypeId ? subIssueTypes.find((o) => o.value === subIssueTypeId) : null;
  return {
    issueType: issueType ? issueType.label : issueTypeId ? `Unknown (${issueTypeId})` : null,
    subIssueType: subIssueType ? subIssueType.label : subIssueTypeId ? `Unknown (${subIssueTypeId})` : null,
  };
}

router.get('/ticket-field-options', async (req, res) => {
  try {
    res.json(await getTicketFieldOptions());
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load ticket field options:', err.message);
    res.status(502).json({ error: err.message || 'Failed to load ticket field options.' });
  }
});

// Resolves a validly-formatted ticket number to its real Autotask URL --
// by request, Dec 2026 ("provide a button next to the ticket box to open
// the ticket for any ticket with a validly formatted ticket number").
// TICKET_NUMBER_PATTERN itself matches anywhere in a longer string (for
// scanning a subject); this needs the WHOLE value to be clean, so it's
// anchored here instead.
const TICKET_NUMBER_EXACT_PATTERN = /^T\d{8}\.\d{4}$/;
router.get('/ticket-url', async (req, res) => {
  const number = String(req.query.number || '').trim();
  if (!TICKET_NUMBER_EXACT_PATTERN.test(number)) {
    return res.status(400).json({ error: 'Not a validly formatted ticket number.' });
  }
  try {
    const client = await getClient();
    const matches = await listAll(client.tickets, [{ op: 'eq', field: 'ticketNumber', value: number }]);
    if (matches.length === 0) return res.status(404).json({ error: `No ticket found with number "${number}".` });
    const url = await getTicketUrl(matches[0].id);
    res.json({ url });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to resolve ticket URL:', err.message);
    res.status(502).json({ error: err.message || 'Failed to resolve ticket URL.' });
  }
});

// "Ticket Current Status = ..." (by request, Dec 2026) -- shown in the
// Add to Existing Ticket modal so a technician can see at a glance
// whether the ticket they're about to append to is already Complete (or
// similar) BEFORE adding to it, rather than finding out after.
router.get('/ticket-status', async (req, res) => {
  const number = String(req.query.number || '').trim();
  if (!TICKET_NUMBER_EXACT_PATTERN.test(number)) {
    return res.status(400).json({ error: 'Not a validly formatted ticket number.' });
  }
  try {
    const client = await getClient();
    const matches = await listAll(client.tickets, [{ op: 'eq', field: 'ticketNumber', value: number }]);
    if (matches.length === 0) return res.status(404).json({ error: `No ticket found with number "${number}".` });
    const ticket = matches[0];
    const statusId = Number(ticket.status);
    const [statusLabels, priorityLabels] = await Promise.all([getAllTicketStatusLabels(), getAllTicketPriorityLabels()]);
    // Priority/due date (by request, Dec 2026 -- "it would be helpful to
    // know what Status, Priority & Due Date currently are otherwise we
    // don't know whether we need to change them") piggyback on this same
    // existing lookup rather than a separate route, since it's already
    // fetching this one ticket by number for the status line.
    const priorityId = ticket.priority ? Number(ticket.priority) : null;
    const assignedResourceId = ticket.assignedResourceID ? Number(ticket.assignedResourceID) : null;
    const assignedResourceName = assignedResourceId ? await getResourceName(client, assignedResourceId) : null;
    // Current Issue Type/Sub-Type (by request, Dec 2026 -- "show the
    // current values", same treatment as priority/due date above).
    const issueTypeId = ticket.issueType ? Number(ticket.issueType) : null;
    const subIssueTypeId = ticket.subIssueType ? Number(ticket.subIssueType) : null;
    // Client/Contact (by request, Dec 2026 -- "Add the Client Name,
    // Contact Name from the Ticket" to the Add to Existing Ticket form),
    // same reasoning/piggyback as everything else on this route: one
    // already-fetched ticket, resolved alongside its other fields rather
    // than a separate round trip. Not `if (!ticket.companyID)` -- same
    // company-id-0-is-falsy bug getCompanyName() itself already guards
    // against (company id 0 is real: "Ambient IT").
    const companyId = ticket.companyID !== null && ticket.companyID !== undefined ? Number(ticket.companyID) : null;
    const contactId = ticket.contactID ? Number(ticket.contactID) : null;
    const [issueTypeLabels, companyName, contactName] = await Promise.all([
      getIssueTypeSubIssueTypeLabels(issueTypeId, subIssueTypeId),
      getCompanyName(client, companyId),
      getContactName(client, contactId),
    ]);
    res.json({
      statusId,
      status: statusLabels.get(statusId) || `Unknown (${statusId})`,
      isWarning: TICKET_WARNING_STATUS_IDS.has(statusId),
      priorityId,
      priority: priorityId ? priorityLabels.get(priorityId) || `Unknown (${priorityId})` : null,
      dueDateTime: ticket.dueDateTime || null,
      assignedResourceId,
      assignedResourceName,
      issueTypeId,
      issueType: issueTypeLabels.issueType,
      subIssueTypeId,
      subIssueType: issueTypeLabels.subIssueType,
      companyName,
      contactName,
      title: ticket.title || '',
    });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to resolve ticket status:', err.message);
    res.status(502).json({ error: err.message || 'Failed to resolve ticket status.' });
  }
});

router.get('/ticket-config', async (req, res) => {
  try {
    const client = await getClient();
    // "Allocate to Me" (by request, Dec 2026) -- the logged-in dashboard
    // user's own Autotask Resource id, resolved once per modal-open
    // alongside everything else it already fetches up front. null if this
    // user's session email doesn't match any real Resource.
    const myResourceId = await resolveResourceIdByEmail(client, actorFrom(req).email);
    const [fallbackCompanyName, internalCompanyName] = await Promise.all([
      TICKET_FALLBACK_COMPANY_ID !== null ? getCompanyName(client, TICKET_FALLBACK_COMPANY_ID) : Promise.resolve(null),
      TICKET_INTERNAL_COMPANY_ID !== null ? getCompanyName(client, TICKET_INTERNAL_COMPANY_ID) : Promise.resolve(null),
    ]);
    res.json({
      fallbackCompanyId: TICKET_FALLBACK_COMPANY_ID,
      fallbackCompanyName,
      internalCompanyId: TICKET_INTERNAL_COMPANY_ID,
      internalCompanyName,
      queueId: TICKET_QUEUE_ID,
      sourceId: TICKET_SOURCE_ID,
      presets: TICKET_PRESETS,
      appendPresets: APPEND_TICKET_PRESETS,
      issuePresets: await getResolvedIssuePresets(),
      myResourceId,
    });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load ticket config:', err.message);
    res.status(502).json({ error: err.message || 'Failed to load ticket config.' });
  }
});

// One-off (not cached/bulk the way From Client/From Vendor's own
// tab-support lookup is) resolution of a sender (and, for My Mail's own
// Create Ticket flow, optionally recipient) address to a real Contact +
// its Company -- this only ever runs at the moment of opening the Create
// Ticket form, not on every Inbox load. Same 3-email-field check as From
// Client/From Vendor (see resolveDomainCategoryFlags above), confirmed:
// "Set contact on ticket if the email address of the sender is found in
// Contacts for the client." Candidates are tried in order (the sender
// first, then any "to" recipients passed in) and the first real match
// wins -- My Mail is the technician's own personal mailbox rather than a
// shared one, so the sender is very often a colleague's own
// @ambientit.com.au address rather than the client's. A candidate on the
// MSP's own mail domain (INTERNAL_MAIL_DOMAIN, above) is skipped
// entirely, with no Autotask lookup at all -- by request, after the
// company-ID-based check tried first still resolved every single
// internal sender to SOME real Autotask Contact and never fell through
// to the "to" recipients, so "is it even a real Contact" isn't the right
// test here; the domain itself is. A match under the MSP's own internal
// company (companyID === TICKET_INTERNAL_COMPANY_ID) is excluded the
// same way, for a sender on some other domain that still isn't a client.
// Domain-level fallback for resolveContactForAddresses() below (by
// request, Dec 2026: "Exact Match by email address step should be
// followed by Domain lookup"), tried right after that SAME address's
// own exact-match attempt fails, before moving on to the next
// candidate address -- not deferred to the very end of the whole
// cascade. Same "any contact whose email ends with @domain" building
// block resolveDomainCategoryFlags() above already uses, but resolving
// to a specific company rather than just a client/vendor/none flag.
// Only resolves when the domain maps to exactly ONE company (excluding
// the MSP's own internal company) -- 0 or 2+ is treated the same as no
// match at all, by request ("still left blank if it's on more than one
// client"). Never picks a contact (there's no single "the" contact for
// a whole domain), so contactId/contactName come back null.
async function resolveCompanyByDomain(client, domain) {
  if (!domain) return null;
  const companyIds = new Set();
  for (const field of ['emailAddress', 'emailAddress2', 'emailAddress3']) {
    const matches = await listAll(client.contacts, [{ op: 'endsWith', field, value: `@${domain}` }]);
    for (const c of matches) {
      if (c.companyID && c.companyID !== TICKET_INTERNAL_COMPANY_ID) companyIds.add(c.companyID);
    }
  }
  if (companyIds.size !== 1) return null;
  const companyId = [...companyIds][0];
  const companyRes = await client.companies.get(companyId).catch(() => null);
  return { contactId: null, companyId, contactName: null, companyName: companyRes?.data?.companyName || null };
}

async function resolveContactForAddresses(addresses) {
  const candidates = [...new Set((addresses || []).map((a) => (a || '').trim().toLowerCase()).filter(Boolean))].filter(
    (a) => !INTERNAL_MAIL_DOMAIN || extractDomain(a) !== INTERNAL_MAIL_DOMAIN
  );
  if (candidates.length === 0) return null;
  const client = await getClient();
  for (const normalized of candidates) {
    for (const field of ['emailAddress', 'emailAddress2', 'emailAddress3']) {
      const matches = await fetchByFieldIn(client.contacts, field, [normalized]);
      const match = matches.find(
        (c) => (c[field] || '').trim().toLowerCase() === normalized && c.companyID !== TICKET_INTERNAL_COMPANY_ID
      );
      if (match) {
        const companyRes = await client.companies.get(match.companyID).catch(() => null);
        return {
          contactId: match.id,
          companyId: match.companyID,
          contactName: [match.firstName, match.lastName].filter(Boolean).join(' ') || null,
          companyName: companyRes?.data?.companyName || null,
        };
      }
    }
    const domainMatch = await resolveCompanyByDomain(client, extractDomain(normalized));
    if (domainMatch) return domainMatch;
  }
  return null;
}

// Filing/My Mail tabs' own "Client" column (by request, Dec 2026: "Add
// a column for Client after the TO column") -- same From-then-To,
// exact-match-then-domain-fallback cascade resolveContactForAddresses
// above uses for ticket creation, but batched across the WHOLE message
// list in a handful of Autotask queries total (never one round-trip
// per row), and persisted in db.js's client_lookup_cache so a refresh
// doesn't repeat them. No "previous email in the trail" step here
// (unlike the ticket-creation cascade) -- fetching every row's full
// body just to populate a table column isn't worth the cost; From/To
// is what's already cheaply available on every row as-is. Every
// resolved result also carries contactId/contactName now (Dec 2026, by
// request -- Filing's own Bulk Select/Send to Ticket uses these), but
// ONLY for an exact contact-email match -- the domain fallback has no
// single contact to attribute a whole domain to, so those two fields
// are always null there, which is exactly how client.js tells "a real
// person" apart from "just their domain".
async function resolveClientForMessages(messages) {
  const candidateListByMessage = messages.map((m) =>
    [m.fromAddress, ...(m.toRecipients || []).map((r) => r.address)]
      .map((a) => (a || '').trim().toLowerCase())
      .filter(Boolean)
      .filter((a) => !INTERNAL_MAIL_DOMAIN || extractDomain(a) !== INTERNAL_MAIL_DOMAIN)
  );
  const allAddresses = [...new Set(candidateListByMessage.flat())];
  const result = new Map(messages.map((m) => [m.id, null]));
  if (allAddresses.length === 0) return result;

  const cachedAddr = db.getClientLookupMap(allAddresses.map((a) => `addr:${a}`));
  const exactByAddress = new Map();
  for (const a of allAddresses) {
    const hit = cachedAddr[`addr:${a}`];
    if (hit !== undefined) exactByAddress.set(a, hit);
  }
  const uncachedAddresses = allAddresses.filter((a) => !exactByAddress.has(a));

  const client = await getClient();
  const companyIdsNeeded = new Set();
  const addressToCompanyId = new Map(); // uncached addresses resolved THIS pass, by exact match
  // Contact identity (Dec 2026, by request: "use this person as the
  // contact" on Send to Ticket) -- only ever carried for an EXACT
  // contact-email match, never the domain fallback below, so client.js
  // can tell the two apart (contactId present = a real person, not just
  // a company inferred from their domain).
  const addressToContact = new Map();

  if (uncachedAddresses.length > 0) {
    const remaining = new Set(uncachedAddresses);
    for (const field of ['emailAddress', 'emailAddress2', 'emailAddress3']) {
      if (remaining.size === 0) break;
      const matches = await fetchByFieldIn(client.contacts, field, [...remaining]);
      for (const c of matches) {
        const addr = (c[field] || '').trim().toLowerCase();
        if (!remaining.has(addr) || c.companyID === TICKET_INTERNAL_COMPANY_ID) continue;
        addressToCompanyId.set(addr, c.companyID);
        addressToContact.set(addr, { contactId: c.id, contactName: [c.firstName, c.lastName].filter(Boolean).join(' ') || null });
        companyIdsNeeded.add(c.companyID);
        remaining.delete(addr);
      }
    }
    // Everything still in `remaining` has NO exact contact-email match.
    for (const a of remaining) exactByAddress.set(a, null);
  }

  // Domain fallback (by request, Dec 2026: "Exact Match by email
  // address step should be followed by Domain lookup") -- only for
  // addresses with no exact match (cached or fresh), batched across
  // every distinct domain needed at once. Ambiguous (2+ companies) is
  // treated the same as no match, by request ("still left blank if
  // it's on more than one client").
  const domainsNeeded = [
    ...new Set(
      allAddresses
        .filter((a) => (exactByAddress.get(a) ?? null) === null && !addressToCompanyId.has(a))
        .map(extractDomain)
        .filter(Boolean)
    ),
  ];
  const cachedDomain = db.getClientLookupMap(domainsNeeded.map((d) => `domain:${d}`));
  const domainByDomain = new Map();
  for (const d of domainsNeeded) {
    const hit = cachedDomain[`domain:${d}`];
    if (hit !== undefined) domainByDomain.set(d, hit);
  }
  const uncachedDomains = domainsNeeded.filter((d) => !domainByDomain.has(d));
  if (uncachedDomains.length > 0) {
    const companyIdsByDomain = new Map();
    for (const field of ['emailAddress', 'emailAddress2', 'emailAddress3']) {
      const filter = [{ op: 'or', items: uncachedDomains.map((d) => ({ op: 'endsWith', field, value: `@${d}` })) }];
      const matches = await listAll(client.contacts, filter);
      for (const c of matches) {
        const addr = (c[field] || '').trim().toLowerCase();
        const domain = extractDomain(addr);
        if (!domain || !uncachedDomains.includes(domain) || !c.companyID || c.companyID === TICKET_INTERNAL_COMPANY_ID) continue;
        if (!companyIdsByDomain.has(domain)) companyIdsByDomain.set(domain, new Set());
        companyIdsByDomain.get(domain).add(c.companyID);
      }
    }
    for (const d of uncachedDomains) {
      const ids = companyIdsByDomain.get(d);
      if (ids && ids.size === 1) {
        const companyId = [...ids][0];
        domainByDomain.set(d, companyId);
        companyIdsNeeded.add(companyId);
      } else {
        domainByDomain.set(d, null);
      }
    }
  }

  // One batched company-name fetch for everything resolved above.
  const companies = companyIdsNeeded.size > 0 ? await fetchByFieldIn(client.companies, 'id', [...companyIdsNeeded]) : [];
  const companyNameById = new Map(companies.map((c) => [c.id, c.companyName]));

  for (const [addr, companyId] of addressToCompanyId) {
    const contact = addressToContact.get(addr);
    exactByAddress.set(addr, {
      companyId,
      companyName: companyNameById.get(companyId) || null,
      contactId: contact?.contactId ?? null,
      contactName: contact?.contactName ?? null,
    });
  }
  for (const d of uncachedDomains) {
    const companyId = domainByDomain.get(d);
    if (companyId) domainByDomain.set(d, { companyId, companyName: companyNameById.get(companyId) || null, contactId: null, contactName: null });
  }

  const newCacheEntries = [];
  for (const a of uncachedAddresses) {
    const v = exactByAddress.get(a) || null;
    newCacheEntries.push({ key: `addr:${a}`, companyId: v?.companyId ?? null, companyName: v?.companyName ?? null, contactId: v?.contactId ?? null, contactName: v?.contactName ?? null });
  }
  for (const d of uncachedDomains) {
    const v = domainByDomain.get(d) || null;
    newCacheEntries.push({ key: `domain:${d}`, companyId: v?.companyId ?? null, companyName: v?.companyName ?? null, contactId: null, contactName: null });
  }
  if (newCacheEntries.length > 0) db.setClientLookupBatch(newCacheEntries);

  // Resolve each message: From, then To, each exact-then-domain before
  // moving to the next candidate -- same per-step order as the ticket-
  // creation cascade.
  messages.forEach((m, i) => {
    for (const addr of candidateListByMessage[i]) {
      const exact = exactByAddress.get(addr);
      if (exact) {
        result.set(m.id, exact);
        return;
      }
      const domain = domainByDomain.get(extractDomain(addr));
      if (domain) {
        result.set(m.id, domain);
        return;
      }
    }
  });
  return result;
}

// "Old emails below" fallback (by request, Dec 2026: "if the only
// recipient... is at.close or at.ticket or at.whatever the recipient
// mailbox is... can you use the recipient of the previous message...
// Don't search the mailbox, the emails won't be there -- I'm referring
// just to the content of the current email when there's old emails
// below"). client.js extracts addresses from the quoted reply history
// already inside the CURRENT message's own body (no new Graph call) and
// passes them here as more `to` candidates -- this route stays a plain
// address resolver, same as before.
router.get('/resolve-contact', async (req, res) => {
  const address = req.query.address || '';
  const toAddresses = [].concat(req.query.to || []);
  try {
    const resolved = await resolveContactForAddresses([address, ...toAddresses]);
    res.json({ resolved });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to resolve contact for address:', err.message);
    res.status(502).json({ error: err.message || 'Failed to resolve contact.' });
  }
});

// Company picker's search step (unknown-sender flow) -- thin wrapper
// around resolveSingleCompany, same {status: 'ok'|'ambiguous'|'not-found'}
// shape every other company picker on this dashboard already returns.
router.get('/companies/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Query param "q" is required.' });
  try {
    const client = await getClient();
    const result = await resolveSingleCompany(client, q, null);
    res.json(result);
  } catch (err) {
    console.error('Helpdesk Inbound: company search failed:', err.message);
    res.status(502).json({ error: err.message || 'Company search failed.' });
  }
});

// Company picker's second step -- contacts within the ONE already-chosen
// company. `q` is optional (blank lists everyone in that company); name
// matched OR-across firstName/lastName, same nested-OR-group convention
// Contact Search already confirmed this Autotask instance supports.
router.get('/companies/:id/contacts/search', async (req, res) => {
  const companyId = Number(req.params.id);
  const q = (req.query.q || '').trim();
  if (!companyId) return res.status(400).json({ error: 'Invalid company id.' });
  try {
    const client = await getClient();
    const filter = [{ op: 'eq', field: 'companyID', value: companyId }];
    if (q) {
      filter.push({
        op: 'or',
        items: [
          { op: 'contains', field: 'firstName', value: q },
          { op: 'contains', field: 'lastName', value: q },
        ],
      });
    }
    const matches = await listAll(client.contacts, filter);
    res.json({
      contacts: matches.map((c) => ({
        id: c.id,
        name: [c.firstName, c.lastName].filter(Boolean).join(' '),
        email: c.emailAddress || null,
        isActive: c.isActive,
      })),
    });
  } catch (err) {
    console.error('Helpdesk Inbound: contact search failed:', err.message);
    res.status(502).json({ error: err.message || 'Contact search failed.' });
  }
});

// Autotask's own 8000-char cap on description/Process-Instructions --
// truncate rather than let the create call fail on an unusually long
// email thread.
function truncateForAutotask(text, maxLen = 8000) {
  if (!text) return '';
  if (text.length <= maxLen) return text;
  const marker = '\n\n[... truncated, see the attached original email for the full content ...]';
  return text.slice(0, Math.max(0, maxLen - marker.length)) + marker;
}

// Ticket Description/Resolution are plain text, confirmed live, Dec
// 2026 -- two real bold attempts both failed: <b>...</b> showed as
// literal "<b>" text, and Unicode's own bold letterforms (Mathematical
// Alphanumeric Symbols, outside the Basic Multilingual Plane) came back
// as "?????" -- Autotask's storage for this field doesn't support
// non-BMP Unicode, only the HTML tags are stripped-to-plain-text, not
// rendered. True bold isn't achievable here; ALL CAPS is the practical
// stand-in for emphasis that's guaranteed to render correctly.

// By request, Dec 2026: the Additional Note, when prepended to the top
// of Ticket Description/Resolution, gets an ALL-CAPS dashed divider
// block so it stands out from the rest of the field. Only for the
// Description/Resolution prepend -- NOT the separate "Additional Note -
// Helpdesk Inbound" TicketNote, which is unaffected.
// Message (uppercased) first, then date-time and the technician's name
// together on their own line underneath, neither uppercased (by
// request, Dec 2026).
const ADDITIONAL_NOTE_DIVIDER = '-'.repeat(75);
function boldDividerBlock(text, actor) {
  const timestamp = formatDateTimeForNote(new Date().toISOString());
  return `${ADDITIONAL_NOTE_DIVIDER}\n${text.toUpperCase()}\n${timestamp} - ${actor.name}\n${ADDITIONAL_NOTE_DIVIDER}`;
}

// Shared by both Create Ticket and Add to Existing Ticket -- uploads the
// whole original email (.eml, always) plus its real non-signature
// attachments (unless includeAttachments === false) to one ticket.
// Best-effort per file, never all-or-nothing (mirrors
// packages/workshop/server.js's own photo-upload route) -- one bad file
// shouldn't lose the others, and the caller decides what a partial
// failure means for its own flow.
// `source` (Dec 2026, added for the My Mail tab's own Create/Append
// Ticket) -- pluggable Graph fetchers so this same upload logic works
// against ANY mailbox the message lives in, not just the shared Helpdesk
// one: My Mail messages live in the signed-in technician's own /me
// mailbox (delegated token), which needs its own getMyMailMessage*
// functions, not the shared mailbox's app-only ones. Defaults to the
// original shared-mailbox functions so the two existing callers
// (create-ticket/add-to-ticket below) need no changes.
async function uploadEmailAttachmentsToTicket(
  client,
  ticketId,
  messageId,
  { title, ticketNumber, includeAttachments, noteId },
  source = { getRawMime: getMessageRawMime, getAttachments: getMessageAttachments, getAttachmentContent: getMessageAttachmentContent }
) {
  const attachmentResults = { uploaded: 0, failed: [] };
  // Attached to the email's own NOTE, not the ticket (by request, Dec
  // 2026 -- same change already made for Filing's Send to Ticket).
  // Autotask's real endpoint for this, confirmed live against a real
  // test ticket/note: POST /TicketNotes/{noteId}/Attachments -- NOT
  // nested under /Tickets/, and NOT the flat /TicketNoteAttachments the
  // SDK's own .d.ts suggests (both 404 live). Falls back to the old
  // ticket-level endpoint only if there's no note to attach to (an
  // empty email body, so the "Email added via Helpdesk Inbound" /
  // Filing note was never created) -- never silently drops attachments.
  const uploadUrl = noteId ? `/TicketNotes/${noteId}/Attachments` : `/Tickets/${ticketId}/Attachments`;
  async function uploadAttachment(attTitle, fullPath, contentType, data) {
    try {
      await client.ticketAttachments.axios.post(uploadUrl, {
        title: attTitle.slice(0, 255),
        fullPath,
        contentType,
        data,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
        attachmentType: 'FILE_ATTACHMENT',
      });
      attachmentResults.uploaded += 1;
    } catch (err) {
      console.error(`Helpdesk Inbound: failed to attach "${fullPath}" to ${noteId ? `note ${noteId}` : `ticket ${ticketId}`}:`, err.response?.data || err.message);
      attachmentResults.failed.push({ name: fullPath, error: err.response?.data?.error?.message || err.message });
    }
  }

  // The whole original email, always -- confirmed: "We definitely need
  // to attach the whole email too."
  try {
    const rawMime = await source.getRawMime(messageId);
    await uploadAttachment(`Original Email - ${title}`, `${ticketNumber || 'original-email'}.eml`, 'message/rfc822', rawMime);
  } catch (err) {
    console.error(`Helpdesk Inbound: failed to fetch raw MIME for ticket ${ticketId}:`, err.response?.data || err.message);
    attachmentResults.failed.push({ name: 'Original email (.eml)', error: err.message });
  }

  // Real (non-signature) attachments -- excluded if the technician
  // unticked "Include attachments" in the form.
  if (includeAttachments !== false) {
    try {
      const rawAttachments = realAttachments(await source.getAttachments(messageId));
      for (const a of rawAttachments) {
        const contentBytes = await source.getAttachmentContent(messageId, a.id).catch((err) => {
          console.error(`Helpdesk Inbound: failed to fetch content for attachment "${a.name}":`, err.message);
          return null;
        });
        if (!contentBytes) {
          attachmentResults.failed.push({ name: a.name, error: 'Could not fetch attachment content.' });
          continue;
        }
        await uploadAttachment(a.name, a.name, a.contentType || 'application/octet-stream', contentBytes);
      }
    } catch (err) {
      console.error('Helpdesk Inbound: failed to load attachments:', err.message);
    }
  }
  return attachmentResults;
}

// Creates a real Autotask ticket from this email, attaches the whole
// original email (.eml) plus its real attachments, writes the real
// ticket number into the Ticket column, and moves the email to
// HELPDESK_MOVE_AFTER_TICKET. Best-effort on attachments/move (mirrors
// packages/workshop/server.js's own photo-upload route) -- a failed
// attachment or move is reported back, never silently dropped, but never
// blocks the ticket itself from being created once the core fields
// succeed.
router.post('/messages/:id/create-ticket', express.json({ limit: '15mb' }), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const messageId = req.params.id;
  const body = req.body || {};
  // `|| TICKET_FALLBACK_COMPANY_ID` (and the `!companyId` check below) used
  // to treat a real company id of 0 as "nothing resolved" -- 0 is falsy in
  // JS, and company id 0 is a REAL company ("Ambient IT" itself, confirmed
  // live, Dec 2026) -- so a sender who resolves to a contact under THAT
  // company had their real companyId=0 silently discarded in favour of the
  // fallback, while the already-resolved contactId (genuinely under company
  // 0) was sent unchanged, producing a real Autotask error: "contactID is
  // not associated to the companyID or its Parent Company." Both checks now
  // test for null/undefined specifically, not truthiness.
  const companyId = body.companyId !== null && body.companyId !== undefined && body.companyId !== '' ? Number(body.companyId) : TICKET_FALLBACK_COMPANY_ID;
  if (companyId === null || companyId === undefined || Number.isNaN(companyId)) {
    return res.status(400).json({ error: 'No company resolved/picked, and HELPDESK_TICKET_FALLBACK_COMPANY_ID is not configured.' });
  }
  const title = String(body.title || '').trim().slice(0, 255);
  if (!title) return res.status(400).json({ error: 'Title is required.' });
  const priority = Number(body.priority);
  const status = Number(body.status);
  if (!priority || !status) return res.status(400).json({ error: 'Priority and status are required.' });
  // Note: the email itself ALWAYS becomes its own real ticket note
  // (below) AND the ticket's own Description (by request, Dec 2026 --
  // "always add the ticket body as it's own note but also put it in the
  // description"; previously Description was left blank unless an
  // Additional Note was also typed, which could leave a new ticket's
  // Description empty). Additional Note is a SEPARATE, optional,
  // technician-typed note, added as its own ticket note right after the
  // email note -- when its own "Also add to top of Description"
  // checkbox is ticked, it's prepended ABOVE the email body here, same
  // "new content on top, existing content stays below" convention Add
  // to Existing Ticket's own Description-prepend already uses.
  const note = truncateForAutotask(String(body.note || ''));
  const additionalNote = truncateForAutotask(String(body.additionalNote || ''));
  const includeAdditionalNoteInDescription = body.includeAdditionalNoteInDescription === true;
  const includeAdditionalNoteInResolution = body.includeAdditionalNoteInResolution === true;
  const description = truncateForAutotask(includeAdditionalNoteInDescription && additionalNote ? `${boldDividerBlock(additionalNote, actorFrom(req))}\n\n${note}` : note, 8000);

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    const queueId = body.queue !== undefined && body.queue !== null && body.queue !== '' ? Number(body.queue) : TICKET_QUEUE_ID;
    const sourceId = body.source !== undefined && body.source !== null && body.source !== '' ? Number(body.source) : TICKET_SOURCE_ID;

    // Real fix, not a mitigation (Dec 2026) -- same discovery as Add to
    // Existing Ticket's own fix: packages/contract-checks/server.js's
    // setTicketStatus() already proved, in production, that this
    // tenant's real working convention is PATCH to the bare /Tickets
    // COLLECTION endpoint with id in the body, not PATCH/PUT to
    // /Tickets/{id} (what autotask-node's own Tickets entity uses, and
    // what this tenant genuinely rejects with a 405). So: create at a
    // safe interim status (never races the CHECK constraint below --
    // that only fires for status=Complete), then correct to the
    // REQUESTED status via the proven-working patch call. This removes
    // the completedDate race entirely rather than just improving its
    // odds with a retry, for the one status (Complete) that could ever
    // trigger it.
    const requestedStatus = status;
    const createStatus = requestedStatus === TICKET_COMPLETE_STATUS_ID ? TICKET_SAFE_INTERIM_STATUS_ID : requestedStatus;
    const ticketFields = {
      companyID: companyId,
      title,
      description,
      // Process/Instructions is a required custom field -- always carries
      // the note text (independent of the Description checkbox) so it's
      // never left blank.
      'Process/Instructions': note || title,
      priority,
      status: createStatus,
    };
    if (includeAdditionalNoteInResolution && additionalNote) ticketFields.resolution = truncateForAutotask(boldDividerBlock(additionalNote, actor), 32000);
    if (body.contactId) ticketFields.contactID = Number(body.contactId);
    if (queueId) ticketFields.queueID = queueId;
    if (sourceId) ticketFields.source = sourceId;
    if (body.category) ticketFields.ticketCategory = Number(body.category);
    if (body.assignedResourceId) {
      ticketFields.assignedResourceID = Number(body.assignedResourceId);
      ticketFields.assignedResourceRoleID = TICKET_ASSIGNED_RESOURCE_ROLE_ID;
    }
    if (body.dueDate) {
      const due = new Date(body.dueDate);
      if (!isNaN(due.getTime())) ticketFields.dueDateTime = due.toISOString();
    }
    // Issue Type/Sub-Type (by request, Dec 2026) -- only ever set via an
    // Issue Type preset button (view-only field, never a free dropdown),
    // so both ids arrive together or not at all; subIssueType is only
    // ever sent alongside its own parent issueType, never alone (Autotask's
    // Sub-Issue Type is parent-scoped -- see getIssueTypePicklists()).
    if (body.issueTypeId) {
      ticketFields.issueType = Number(body.issueTypeId);
      if (body.subIssueTypeId) ticketFields.subIssueType = Number(body.subIssueTypeId);
    }

    // Autotask's own create response is just {itemId: <id>} -- NOT the
    // full created entity (confirmed live, Dec 2026, after the first
    // real attempt showed "Ticket #undefined created" and all 4
    // attachment uploads 400ing against a literal "/Tickets/undefined/
    // Attachments" URL). ticketNumber specifically only exists on the
    // real record, so a follow-up get() is required, not optional.
    const created = await createTicketWithCompleteRaceRetry(client, ticketFields);
    const ticketId = created.data?.itemId;
    if (!ticketId) throw new Error('Autotask did not return a new ticket id.');

    let statusCorrectionError = null;
    if (createStatus !== requestedStatus) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, status: requestedStatus });
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketId} created but failed to correct its status to ${requestedStatus}:`, err.response?.data || err.message);
        statusCorrectionError = err.response?.data?.error?.message || err.message || 'Failed to set the ticket to the requested status.';
      }
    }

    const ticketRes = await client.tickets.get(ticketId);
    const ticketNumber = ticketRes.data?.ticketNumber || null;

    // Always add the email as a real TicketNote first -- independent of
    // Description/Resolution, so it survives either being edited later.
    // Its itemId is captured (by request, Dec 2026) so the .eml/
    // attachments below can attach to THIS note instead of the ticket.
    let emailNoteId = null;
    if (note) {
      try {
        const emailNoteResult = await client.ticketNotes.create(ticketId, {
          title: `Email added via Helpdesk Inbound`,
          description: note,
          noteType: TICKET_NOTE_TYPE_ID,
          publish: TICKET_ATTACHMENT_PUBLISH_ID,
        });
        emailNoteId = emailNoteResult.data?.itemId || null;
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the note:`, err.response?.data || err.message);
      }
    }

    // Operator audit note (by request, Dec 2026) -- recording who did
    // this and exactly what was set, independent of whether a note/
    // additional note was present. Deliberately created BEFORE the
    // Additional Note below (by request, Dec 2026: "A note added ...
    // using the Additional note field ... should be the LAST entry
    // written to the ticket").
    try {
      const fieldOptions = await getTicketFieldOptions();
      const labelFor = (list, id) => (id ? list.find((o) => o.value === id)?.label || `Unknown (${id})` : null);
      const [companyName, contactName, assignedResourceName, issueTypeLabels] = await Promise.all([
        getCompanyName(client, companyId),
        body.contactId ? getContactName(client, Number(body.contactId)) : Promise.resolve(null),
        ticketFields.assignedResourceID ? getResourceName(client, ticketFields.assignedResourceID) : Promise.resolve(null),
        getIssueTypeSubIssueTypeLabels(ticketFields.issueType || null, ticketFields.subIssueType || null),
      ]);
      const summaryLines = [
        `Ticket created via Helpdesk Inbound by ${actor.name} (${actor.email}).`,
        '',
        `Preset used: ${String(body.presetUsed || '').trim() || '(none)'}`,
        `Issue Type preset used: ${String(body.issuePresetUsed || '').trim() || '(none)'}`,
        '',
        'Fields set:',
        `- Company: ${companyName ? `${companyName} (#${companyId})` : `#${companyId}`}`,
        `- Contact: ${contactName ? `${contactName} (#${ticketFields.contactID})` : '(none selected)'}`,
        `- Title: ${title}`,
        `- Priority: ${labelFor(fieldOptions.priorities, priority) || priority}`,
        `- Status: ${labelFor(fieldOptions.statuses, status) || status}`,
        `- Queue: ${ticketFields.queueID ? labelFor(fieldOptions.queues, ticketFields.queueID) || ticketFields.queueID : '(default)'}`,
        `- Source: ${ticketFields.source ? labelFor(fieldOptions.sources, ticketFields.source) || ticketFields.source : '(default)'}`,
        `- Category: ${ticketFields.ticketCategory ? labelFor(fieldOptions.categories, ticketFields.ticketCategory) || ticketFields.ticketCategory : '(none)'}`,
        `- Issue Type: ${issueTypeLabels.issueType || '(none)'}`,
        `- Sub-Type: ${issueTypeLabels.subIssueType || '(none)'}`,
        `- Due Date: ${ticketFields.dueDateTime ? formatDateForNote(ticketFields.dueDateTime) : '(none)'}`,
        `- Assigned To: ${assignedResourceName || '(unassigned)'}`,
        `- Include attachments: ${body.includeAttachments === false ? 'No' : 'Yes'}`,
        `- Additional Note added to top of Description: ${includeAdditionalNoteInDescription && additionalNote ? 'Yes' : 'No'}`,
        `- Additional Note added to top of Resolution: ${includeAdditionalNoteInResolution && additionalNote ? 'Yes' : 'No'}`,
      ];
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'create-ticket',
        ticketNumber,
        detail: summaryLines.join('\n'),
        categories: Array.isArray(body.categories) ? body.categories : [],
      });
      await client.ticketNotes.create(ticketId, {
        title: `Ticket Created via Helpdesk Inbound`,
        description: summaryLines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    // Additional Note (by request, Dec 2026) -- a second, optional note,
    // created LAST (by request, Dec 2026 -- see above) so it's the final
    // entry in the ticket's note history.
    if (additionalNote) {
      await client.ticketNotes.create(ticketId, {
        title: `Additional Note - Helpdesk Inbound`,
        description: additionalNote,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      }).catch((err) => {
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the additional note:`, err.response?.data || err.message);
      });
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(client, ticketId, messageId, {
      title,
      ticketNumber,
      includeAttachments: body.includeAttachments,
      noteId: emailNoteId,
    });

    await tagMessageWithTicketAction(messageId, body.categories, 'Sent to NEW');

    // Only ever writes a REAL ticket number -- never force a blank into
    // the Ticket column just because something else here came back
    // empty (caught live, Dec 2026: the earlier itemId bug meant
    // ticketNumber was undefined even though a real ticket WAS created,
    // which wiped a correct auto-detected subject match with a stored
    // blank override). A ticket was genuinely created either way (the
    // error, if any, is already reported in the response below), so
    // this just leaves the column as it was rather than guessing.
    if (ticketNumber) {
      const ticketColumnKey = body.internetMessageId || messageId;
      db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });
    } else {
      console.error(`Helpdesk Inbound: ticket ${ticketId} created but no ticketNumber came back -- Ticket column left untouched.`);
    }

    // Same reasoning as Add to Existing Ticket's own fix -- never move
    // the email when the status correction above failed, so a ticket
    // stuck at the interim status doesn't also vanish from the Inbox.
    let moved = true;
    if (statusCorrectionError) {
      moved = false;
    } else {
      try {
        await moveMessageToTicketFolder(messageId);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to move the email to HELPDESK_MOVE_AFTER_TICKET:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, statusCorrectionError });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to create ticket:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to create ticket.' });
  }
});

// My Mail's own Create Ticket (Dec 2026, "Add columns for ... Ticket
// Create and Append") -- same ticket-creation logic as /messages/:id/
// create-ticket above (shares every Autotask-side helper: field building,
// operator audit note, createTicketWithCompleteRaceRetry, etc.), the only
// real difference being WHICH mailbox the email itself lives in: this
// message is in the signed-in technician's own /me mailbox via their
// delegated token, not the shared Helpdesk mailbox via app-only access --
// so it needs its own getMyMailMessage* Graph fetchers (passed into
// uploadEmailAttachmentsToTicket's pluggable `source`), and its own
// Graph-auth check up front. Also moves the email afterward, within the
// technician's own mailbox (settled Dec 2026, after a cross-mailbox
// copy+delete attempt proved unworkable -- Graph's MIME-import always
// creates a Draft, with no reliable way to clear that flag): Source
// Inbox/<HELPDESK_MY_MAIL_FOLDER>, Destination Inbox/<that name>-Filed
// (auto-created, no separate env var), via
// moveMyMailMessageToTicketFolder() in graph-client.js. Deliberately
// simpler than the shared-mailbox route in one way only: no category
// tagging after creation (My Mail has no Categories column/concept to
// reflect it).
router.post('/my-mail-messages/:id/create-ticket', express.json({ limit: '15mb' }), async (req, res) => {
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired. Please sign out and back in, then try again.' });
  }
  const messageId = req.params.id;
  const body = req.body || {};
  const companyId = body.companyId !== null && body.companyId !== undefined && body.companyId !== '' ? Number(body.companyId) : TICKET_FALLBACK_COMPANY_ID;
  if (companyId === null || companyId === undefined || Number.isNaN(companyId)) {
    return res.status(400).json({ error: 'No company resolved/picked, and HELPDESK_TICKET_FALLBACK_COMPANY_ID is not configured.' });
  }
  const title = String(body.title || '').trim().slice(0, 255);
  if (!title) return res.status(400).json({ error: 'Title is required.' });
  const priority = Number(body.priority);
  const status = Number(body.status);
  if (!priority || !status) return res.status(400).json({ error: 'Priority and status are required.' });
  const note = truncateForAutotask(String(body.note || ''));
  const additionalNote = truncateForAutotask(String(body.additionalNote || ''));
  const includeAdditionalNoteInDescription = body.includeAdditionalNoteInDescription === true;
  const includeAdditionalNoteInResolution = body.includeAdditionalNoteInResolution === true;
  const description = truncateForAutotask(includeAdditionalNoteInDescription && additionalNote ? `${boldDividerBlock(additionalNote, actorFrom(req))}\n\n${note}` : note, 8000);

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    const queueId = body.queue !== undefined && body.queue !== null && body.queue !== '' ? Number(body.queue) : TICKET_QUEUE_ID;
    const sourceId = body.source !== undefined && body.source !== null && body.source !== '' ? Number(body.source) : TICKET_SOURCE_ID;
    const requestedStatus = status;
    const createStatus = requestedStatus === TICKET_COMPLETE_STATUS_ID ? TICKET_SAFE_INTERIM_STATUS_ID : requestedStatus;
    const ticketFields = {
      companyID: companyId,
      title,
      description,
      'Process/Instructions': note || title,
      priority,
      status: createStatus,
    };
    if (includeAdditionalNoteInResolution && additionalNote) ticketFields.resolution = truncateForAutotask(boldDividerBlock(additionalNote, actor), 32000);
    if (body.contactId) ticketFields.contactID = Number(body.contactId);
    if (queueId) ticketFields.queueID = queueId;
    if (sourceId) ticketFields.source = sourceId;
    if (body.category) ticketFields.ticketCategory = Number(body.category);
    if (body.assignedResourceId) {
      ticketFields.assignedResourceID = Number(body.assignedResourceId);
      ticketFields.assignedResourceRoleID = TICKET_ASSIGNED_RESOURCE_ROLE_ID;
    }
    if (body.dueDate) {
      const due = new Date(body.dueDate);
      if (!isNaN(due.getTime())) ticketFields.dueDateTime = due.toISOString();
    }
    // Issue Type/Sub-Type -- see the shared-mailbox route's own comment.
    if (body.issueTypeId) {
      ticketFields.issueType = Number(body.issueTypeId);
      if (body.subIssueTypeId) ticketFields.subIssueType = Number(body.subIssueTypeId);
    }

    const created = await createTicketWithCompleteRaceRetry(client, ticketFields);
    const ticketId = created.data?.itemId;
    if (!ticketId) throw new Error('Autotask did not return a new ticket id.');

    let statusCorrectionError = null;
    if (createStatus !== requestedStatus) {
      try {
        await client.axios.patch('/Tickets', { id: ticketId, status: requestedStatus });
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketId} created but failed to correct its status to ${requestedStatus}:`, err.response?.data || err.message);
        statusCorrectionError = err.response?.data?.error?.message || err.message || 'Failed to set the ticket to the requested status.';
      }
    }

    const ticketRes = await client.tickets.get(ticketId);
    const ticketNumber = ticketRes.data?.ticketNumber || null;

    let emailNoteId = null;
    if (note) {
      try {
        const emailNoteResult = await client.ticketNotes.create(ticketId, {
          title: `Email added via Helpdesk Inbound`,
          description: note,
          noteType: TICKET_NOTE_TYPE_ID,
          publish: TICKET_ATTACHMENT_PUBLISH_ID,
        });
        emailNoteId = emailNoteResult.data?.itemId || null;
      } catch (err) {
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the note:`, err.response?.data || err.message);
      }
    }

    try {
      const fieldOptions = await getTicketFieldOptions();
      const labelFor = (list, id) => (id ? list.find((o) => o.value === id)?.label || `Unknown (${id})` : null);
      const [companyName, contactName, assignedResourceName, issueTypeLabels] = await Promise.all([
        getCompanyName(client, companyId),
        body.contactId ? getContactName(client, Number(body.contactId)) : Promise.resolve(null),
        ticketFields.assignedResourceID ? getResourceName(client, ticketFields.assignedResourceID) : Promise.resolve(null),
        getIssueTypeSubIssueTypeLabels(ticketFields.issueType || null, ticketFields.subIssueType || null),
      ]);
      const summaryLines = [
        `Ticket created via Helpdesk Inbound (My Mail) by ${actor.name} (${actor.email}).`,
        '',
        `Preset used: ${String(body.presetUsed || '').trim() || '(none)'}`,
        `Issue Type preset used: ${String(body.issuePresetUsed || '').trim() || '(none)'}`,
        '',
        'Fields set:',
        `- Company: ${companyName ? `${companyName} (#${companyId})` : `#${companyId}`}`,
        `- Contact: ${contactName ? `${contactName} (#${ticketFields.contactID})` : '(none selected)'}`,
        `- Title: ${title}`,
        `- Priority: ${labelFor(fieldOptions.priorities, priority) || priority}`,
        `- Status: ${labelFor(fieldOptions.statuses, status) || status}`,
        `- Queue: ${ticketFields.queueID ? labelFor(fieldOptions.queues, ticketFields.queueID) || ticketFields.queueID : '(default)'}`,
        `- Source: ${ticketFields.source ? labelFor(fieldOptions.sources, ticketFields.source) || ticketFields.source : '(default)'}`,
        `- Category: ${ticketFields.ticketCategory ? labelFor(fieldOptions.categories, ticketFields.ticketCategory) || ticketFields.ticketCategory : '(none)'}`,
        `- Issue Type: ${issueTypeLabels.issueType || '(none)'}`,
        `- Sub-Type: ${issueTypeLabels.subIssueType || '(none)'}`,
        `- Due Date: ${ticketFields.dueDateTime ? formatDateForNote(ticketFields.dueDateTime) : '(none)'}`,
        `- Assigned To: ${assignedResourceName || '(unassigned)'}`,
        `- Include attachments: ${body.includeAttachments === false ? 'No' : 'Yes'}`,
        `- Additional Note added to top of Description: ${includeAdditionalNoteInDescription && additionalNote ? 'Yes' : 'No'}`,
        `- Additional Note added to top of Resolution: ${includeAdditionalNoteInResolution && additionalNote ? 'Yes' : 'No'}`,
      ];
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'create-ticket',
        ticketNumber,
        detail: summaryLines.join('\n'),
        categories: [],
      });
      await client.ticketNotes.create(ticketId, {
        title: `Ticket Created via Helpdesk Inbound`,
        description: summaryLines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    if (additionalNote) {
      await client.ticketNotes.create(ticketId, {
        title: `Additional Note - Helpdesk Inbound`,
        description: additionalNote,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      }).catch((err) => {
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created but failed to add the additional note:`, err.response?.data || err.message);
      });
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(
      client,
      ticketId,
      messageId,
      { title, ticketNumber, includeAttachments: body.includeAttachments, noteId: emailNoteId },
      {
        getRawMime: (id) => getMyMailMessageRawMime(id, delegatedToken),
        getAttachments: (id) => getMyMailMessageAttachments(id, delegatedToken),
        getAttachmentContent: (id, attId) => getMyMailMessageAttachmentContent(id, attId, delegatedToken),
      }
    );

    if (ticketNumber) {
      const ticketColumnKey = body.internetMessageId || messageId;
      db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });
    } else {
      console.error(`Helpdesk Inbound: ticket ${ticketId} created but no ticketNumber came back -- Ticket column left untouched.`);
    }

    // Same reasoning as the shared-mailbox route's own fix -- never move
    // the email when the status correction above failed, so a ticket
    // stuck at the interim status doesn't also vanish from your Inbox.
    let moved = true;
    if (statusCorrectionError) {
      moved = false;
    } else {
      try {
        await moveMyMailMessageToTicketFolder(messageId, delegatedToken);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: ticket ${ticketNumber} created (My Mail) but failed to move the email to the -Filed folder:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, statusCorrectionError });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to create ticket (My Mail):', err.response?.data || err.message);
    res.status(502).json({ error: `${err.response?.data?.error?.message || err.message || 'Failed to create ticket.'}${myMailReauthHint(err)}` });
  }
});

// Add to Existing Ticket (by request, Dec 2026) -- for a reply in an
// already-ticketed thread: adds the email as a TicketNote (same proven
// client.ticketNotes.create(ticketId, {...}) shape
// packages/workshop/server.js already uses) plus the same .eml/real-
// attachment upload Create Ticket uses, on a ticket that already
// exists -- never creates a new one. The target ticket is ONLY ever the
// Ticket column's own current value (by request -- no separate search
// step), so it's validated the same way the Open Ticket button is.
router.post('/messages/:id/add-to-ticket', express.json({ limit: '15mb' }), async (req, res) => {
  if (!helpdeskMailboxConfigured()) {
    return res.status(500).json({
      error: 'Helpdesk Inbound is not configured -- see .env.example (AZURE_HELPDESK_MAILBOX_*/HELPDESK_MAILBOX) and this package\'s README.md.',
    });
  }
  const messageId = req.params.id;
  const body = req.body || {};
  const ticketNumber = String(body.ticketNumber || '').trim();
  if (!TICKET_NUMBER_EXACT_PATTERN.test(ticketNumber)) {
    return res.status(400).json({ error: 'Not a validly formatted ticket number.' });
  }
  // The email itself -- ALWAYS becomes its own real ticket note, no
  // Description/Resolution tie-in. Additional Note (by request, Dec
  // 2026) is a SEPARATE, optional, technician-typed note, added as its
  // own ticket note right after the email note -- the two checkboxes
  // apply to THIS one, on top of whatever's already there.
  const note = truncateForAutotask(String(body.note || ''));
  const additionalNote = truncateForAutotask(String(body.additionalNote || ''));
  const includeAdditionalNoteInDescription = body.includeAdditionalNoteInDescription === true;
  const includeAdditionalNoteInResolution = body.includeAdditionalNoteInResolution === true;
  // Append presets (by request, Dec 2026 -- separate .env vars from
  // Create Ticket's own presets): optionally also updates the EXISTING
  // ticket's own status/priority/due date. Unset (no preset picked, or
  // the technician left a dropdown on "no change") means exactly that --
  // never silently touched just because this route ran.
  const appendStatus = body.status ? Number(body.status) : null;
  const appendPriority = body.priority ? Number(body.priority) : null;
  const appendAssignedResourceId = body.assignedResourceId ? Number(body.assignedResourceId) : null;
  let appendDueDateIso = null;
  if (body.dueDate) {
    const due = new Date(body.dueDate);
    if (!isNaN(due.getTime())) appendDueDateIso = due.toISOString();
  }
  // Issue Type/Sub-Type -- same view-only, preset-only, parent-scoped
  // treatment as Create Ticket's own (see that route's own comment).
  const appendIssueTypeId = body.issueTypeId ? Number(body.issueTypeId) : null;
  const appendSubIssueTypeId = appendIssueTypeId && body.subIssueTypeId ? Number(body.subIssueTypeId) : null;

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    const matches = await listAll(client.tickets, [{ op: 'eq', field: 'ticketNumber', value: ticketNumber }]);
    if (matches.length === 0) return res.status(404).json({ error: `No ticket found with number "${ticketNumber}".` });
    const ticketId = matches[0].id;

    // Always add the email as a real TicketNote first. Its itemId is
    // captured (by request, Dec 2026) so the .eml/attachments below can
    // attach to THIS note instead of the ticket.
    let emailNoteId = null;
    if (note) {
      const emailNoteResult = await client.ticketNotes.create(ticketId, {
        title: `Email added via Helpdesk Inbound`,
        description: note,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
      emailNoteId = emailNoteResult.data?.itemId || null;
    }
    const patchFields = { id: ticketId };
    let hasPatch = false;
    // Ticket Title (by request, Dec 2026 -- "like the Create Ticket has")
    // -- renames the EXISTING ticket, so only patched when actually
    // changed from what's already there.
    const newTitle = String(body.title || '').trim().slice(0, 255);
    if (newTitle && newTitle !== String(matches[0].title || '').trim()) {
      patchFields.title = newTitle;
      hasPatch = true;
    }
    if (additionalNote && includeAdditionalNoteInDescription) {
      const current = String(matches[0].description || '').trim();
      const block = boldDividerBlock(additionalNote, actor);
      patchFields.description = truncateForAutotask(current ? `${block}\n\n${current}` : block, 8000);
      hasPatch = true;
    }
    if (additionalNote && includeAdditionalNoteInResolution) {
      const current = String(matches[0].resolution || '').trim();
      const block = boldDividerBlock(additionalNote, actor);
      patchFields.resolution = truncateForAutotask(current ? `${block}\n\n${current}` : block, 32000);
      hasPatch = true;
    }
    if (appendStatus) { patchFields.status = appendStatus; hasPatch = true; }
    if (appendPriority) { patchFields.priority = appendPriority; hasPatch = true; }
    if (appendAssignedResourceId) {
      patchFields.assignedResourceID = appendAssignedResourceId;
      patchFields.assignedResourceRoleID = TICKET_ASSIGNED_RESOURCE_ROLE_ID;
      hasPatch = true;
    }
    if (appendDueDateIso) { patchFields.dueDateTime = appendDueDateIso; hasPatch = true; }
    if (appendIssueTypeId) {
      patchFields.issueType = appendIssueTypeId;
      if (appendSubIssueTypeId) patchFields.subIssueType = appendSubIssueTypeId;
      hasPatch = true;
    }
    // Real fix, not a mitigation (Dec 2026) -- confirmed live, this was
    // never an Autotask-wide outage: autotask-node's own Tickets entity
    // PATCHes to /Tickets/{id}, which this tenant genuinely rejects
    // (405) -- but packages/contract-checks/server.js's own
    // setTicketStatus() already solved exactly this, proven working in
    // production: PATCH to the bare /Tickets COLLECTION endpoint, with
    // id in the body, is this tenant's real working convention.
    // patchFields already carries {id: ticketId, ...} (see above), the
    // exact shape that call site sends. Bypasses the library's Tickets
    // entity the same way, via the same shared, already-authenticated
    // client.axios.
    let fieldUpdateError = null;
    if (hasPatch) {
      try {
        await client.axios.patch('/Tickets', patchFields);
      } catch (err) {
        console.error(`Helpdesk Inbound: added note to ticket ${ticketNumber} but failed to update it:`, err.response?.data || err.message);
        fieldUpdateError = err.response?.data?.error?.message || err.message || 'Failed to update the ticket.';
      }
    }

    // Operator audit note (by request, Dec 2026) -- recording who did
    // this and exactly what was changed (before -> after, using
    // matches[0]'s own pre-patch values as "before"). Deliberately
    // created BEFORE the Additional Note below (by request, Dec 2026:
    // "A note added ... using the Additional note field ... should be
    // the LAST entry written to the ticket").
    try {
      const [statusLabels, priorityLabels] = await Promise.all([getAllTicketStatusLabels(), getAllTicketPriorityLabels()]);
      const prevStatusId = Number(matches[0].status);
      const prevPriorityId = matches[0].priority ? Number(matches[0].priority) : null;
      const prevAssignedId = matches[0].assignedResourceID ? Number(matches[0].assignedResourceID) : null;
      const prevDueDate = matches[0].dueDateTime || null;
      const prevIssueTypeId = matches[0].issueType ? Number(matches[0].issueType) : null;
      const prevSubIssueTypeId = matches[0].subIssueType ? Number(matches[0].subIssueType) : null;
      const [prevAssignedName, newAssignedName, prevIssueLabels, newIssueLabels] = await Promise.all([
        prevAssignedId ? getResourceName(client, prevAssignedId) : Promise.resolve(null),
        appendAssignedResourceId ? getResourceName(client, appendAssignedResourceId) : Promise.resolve(null),
        getIssueTypeSubIssueTypeLabels(prevIssueTypeId, prevSubIssueTypeId),
        appendIssueTypeId ? getIssueTypeSubIssueTypeLabels(appendIssueTypeId, appendSubIssueTypeId) : Promise.resolve(null),
      ]);
      const lines = [
        `Email added to ticket ${ticketNumber} via Helpdesk Inbound by ${actor.name} (${actor.email}).`,
        '',
        `Preset used: ${String(body.presetUsed || '').trim() || '(none)'}`,
        `Issue Type preset used: ${String(body.issuePresetUsed || '').trim() || '(none)'}`,
        '',
        'Fields:',
      ];
      lines.push(
        appendStatus
          ? `- Status: ${statusLabels.get(prevStatusId) || prevStatusId} -> ${statusLabels.get(appendStatus) || appendStatus}`
          : `- Status: unchanged (${statusLabels.get(prevStatusId) || prevStatusId})`
      );
      lines.push(
        appendPriority
          ? `- Priority: ${prevPriorityId ? priorityLabels.get(prevPriorityId) || prevPriorityId : '(none)'} -> ${priorityLabels.get(appendPriority) || appendPriority}`
          : `- Priority: unchanged${prevPriorityId ? ` (${priorityLabels.get(prevPriorityId) || prevPriorityId})` : ''}`
      );
      lines.push(
        appendAssignedResourceId
          ? `- Assigned To: ${prevAssignedName || '(unassigned)'} -> ${newAssignedName || appendAssignedResourceId}`
          : `- Assigned To: unchanged${prevAssignedName ? ` (${prevAssignedName})` : ''}`
      );
      lines.push(
        appendDueDateIso
          ? `- Due Date: ${prevDueDate ? formatDateForNote(prevDueDate) : '(none)'} -> ${formatDateForNote(appendDueDateIso)}`
          : `- Due Date: unchanged${prevDueDate ? ` (${formatDateForNote(prevDueDate)})` : ''}`
      );
      lines.push(
        appendIssueTypeId
          ? `- Issue Type / Sub-Type: ${prevIssueLabels.issueType || '(none)'} / ${prevIssueLabels.subIssueType || '(none)'} -> ${newIssueLabels.issueType || '(none)'} / ${newIssueLabels.subIssueType || '(none)'}`
          : `- Issue Type / Sub-Type: unchanged${prevIssueLabels.issueType ? ` (${prevIssueLabels.issueType} / ${prevIssueLabels.subIssueType || '(none)'})` : ''}`
      );
      lines.push(`- Note also added to top of Description: ${additionalNote && includeAdditionalNoteInDescription ? 'Yes' : 'No'}`);
      lines.push(`- Note also added to top of Resolution: ${additionalNote && includeAdditionalNoteInResolution ? 'Yes' : 'No'}`);
      lines.push(`- Include attachments: ${body.includeAttachments === false ? 'No' : 'Yes'}`);
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'add-to-ticket',
        ticketNumber,
        detail: lines.join('\n'),
        categories: Array.isArray(body.categories) ? body.categories : [],
      });
      await client.ticketNotes.create(ticketId, {
        title: `Added to Ticket via Helpdesk Inbound`,
        description: lines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: added to ticket ${ticketNumber} but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    // Additional Note -- created LAST (by request, Dec 2026 -- see
    // above) so it's the final entry in the ticket's note history.
    if (additionalNote) {
      await client.ticketNotes.create(ticketId, {
        title: `Additional Note - Helpdesk Inbound`,
        description: additionalNote,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(client, ticketId, messageId, {
      title: ticketNumber,
      ticketNumber,
      includeAttachments: body.includeAttachments,
      noteId: emailNoteId,
    });

    await tagMessageWithTicketAction(messageId, body.categories, 'Sent to EXISTING');

    const ticketColumnKey = body.internetMessageId || messageId;
    db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });

    // Never move the email when the requested field update (status/
    // priority/assigned/due-date/additional-note) failed (Dec 2026,
    // confirmed live: "the email is moved regardless of the failure...
    // made that exact risk almost certain"). The note itself is safely
    // on the ticket either way, but if a preset was chosen and it didn't
    // actually apply, the email staying visible in the Inbox is the
    // technician's only signal that something still needs attention --
    // moving it out of sight anyway is exactly the "lost track of it"
    // risk this whole feature exists to prevent.
    let moved = true;
    if (fieldUpdateError) {
      moved = false;
    } else {
      try {
        await moveMessageToTicketFolder(messageId);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: added to ticket ${ticketNumber} but failed to move the email to HELPDESK_MOVE_AFTER_TICKET:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, fieldUpdateError });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to add to existing ticket:', err.response?.data || err.message);
    res.status(502).json({ error: err.response?.data?.error?.message || err.message || 'Failed to add to the existing ticket.' });
  }
});

// My Mail's own Add to Existing Ticket -- same reasoning/simplification
// as My Mail's Create Ticket above (no category tagging; move-after-
// ticket DOES apply here too, same as the shared-mailbox route).
router.post('/my-mail-messages/:id/add-to-ticket', express.json({ limit: '15mb' }), async (req, res) => {
  const delegatedToken = await getGraphTokenForSession(req);
  if (!delegatedToken) {
    return res.status(401).json({ error: 'Your Microsoft 365 sign-in has expired. Please sign out and back in, then try again.' });
  }
  const messageId = req.params.id;
  const body = req.body || {};
  const ticketNumber = String(body.ticketNumber || '').trim();
  if (!TICKET_NUMBER_EXACT_PATTERN.test(ticketNumber)) {
    return res.status(400).json({ error: 'Not a validly formatted ticket number.' });
  }
  const note = truncateForAutotask(String(body.note || ''));
  const additionalNote = truncateForAutotask(String(body.additionalNote || ''));
  const includeAdditionalNoteInDescription = body.includeAdditionalNoteInDescription === true;
  const includeAdditionalNoteInResolution = body.includeAdditionalNoteInResolution === true;
  const appendStatus = body.status ? Number(body.status) : null;
  const appendPriority = body.priority ? Number(body.priority) : null;
  const appendAssignedResourceId = body.assignedResourceId ? Number(body.assignedResourceId) : null;
  let appendDueDateIso = null;
  if (body.dueDate) {
    const due = new Date(body.dueDate);
    if (!isNaN(due.getTime())) appendDueDateIso = due.toISOString();
  }
  // Issue Type/Sub-Type -- see the shared-mailbox route's own comment.
  const appendIssueTypeId = body.issueTypeId ? Number(body.issueTypeId) : null;
  const appendSubIssueTypeId = appendIssueTypeId && body.subIssueTypeId ? Number(body.subIssueTypeId) : null;

  try {
    const client = await getClient();
    const actor = actorFrom(req);
    const matches = await listAll(client.tickets, [{ op: 'eq', field: 'ticketNumber', value: ticketNumber }]);
    if (matches.length === 0) return res.status(404).json({ error: `No ticket found with number "${ticketNumber}".` });
    const ticketId = matches[0].id;

    let emailNoteId = null;
    if (note) {
      const emailNoteResult = await client.ticketNotes.create(ticketId, {
        title: `Email added via Helpdesk Inbound`,
        description: note,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
      emailNoteId = emailNoteResult.data?.itemId || null;
    }
    const patchFields = { id: ticketId };
    let hasPatch = false;
    // Ticket Title (by request, Dec 2026 -- "like the Create Ticket has")
    // -- renames the EXISTING ticket, so only patched when actually
    // changed from what's already there.
    const newTitle = String(body.title || '').trim().slice(0, 255);
    if (newTitle && newTitle !== String(matches[0].title || '').trim()) {
      patchFields.title = newTitle;
      hasPatch = true;
    }
    if (additionalNote && includeAdditionalNoteInDescription) {
      const current = String(matches[0].description || '').trim();
      const block = boldDividerBlock(additionalNote, actor);
      patchFields.description = truncateForAutotask(current ? `${block}\n\n${current}` : block, 8000);
      hasPatch = true;
    }
    if (additionalNote && includeAdditionalNoteInResolution) {
      const current = String(matches[0].resolution || '').trim();
      const block = boldDividerBlock(additionalNote, actor);
      patchFields.resolution = truncateForAutotask(current ? `${block}\n\n${current}` : block, 32000);
      hasPatch = true;
    }
    if (appendStatus) { patchFields.status = appendStatus; hasPatch = true; }
    if (appendPriority) { patchFields.priority = appendPriority; hasPatch = true; }
    if (appendAssignedResourceId) {
      patchFields.assignedResourceID = appendAssignedResourceId;
      patchFields.assignedResourceRoleID = TICKET_ASSIGNED_RESOURCE_ROLE_ID;
      hasPatch = true;
    }
    if (appendDueDateIso) { patchFields.dueDateTime = appendDueDateIso; hasPatch = true; }
    if (appendIssueTypeId) {
      patchFields.issueType = appendIssueTypeId;
      if (appendSubIssueTypeId) patchFields.subIssueType = appendSubIssueTypeId;
      hasPatch = true;
    }
    let fieldUpdateError = null;
    if (hasPatch) {
      try {
        await client.axios.patch('/Tickets', patchFields);
      } catch (err) {
        console.error(`Helpdesk Inbound: added note to ticket ${ticketNumber} but failed to update it:`, err.response?.data || err.message);
        fieldUpdateError = err.response?.data?.error?.message || err.message || 'Failed to update the ticket.';
      }
    }

    try {
      const [statusLabels, priorityLabels] = await Promise.all([getAllTicketStatusLabels(), getAllTicketPriorityLabels()]);
      const prevStatusId = Number(matches[0].status);
      const prevPriorityId = matches[0].priority ? Number(matches[0].priority) : null;
      const prevAssignedId = matches[0].assignedResourceID ? Number(matches[0].assignedResourceID) : null;
      const prevDueDate = matches[0].dueDateTime || null;
      const prevIssueTypeId = matches[0].issueType ? Number(matches[0].issueType) : null;
      const prevSubIssueTypeId = matches[0].subIssueType ? Number(matches[0].subIssueType) : null;
      const [prevAssignedName, newAssignedName, prevIssueLabels, newIssueLabels] = await Promise.all([
        prevAssignedId ? getResourceName(client, prevAssignedId) : Promise.resolve(null),
        appendAssignedResourceId ? getResourceName(client, appendAssignedResourceId) : Promise.resolve(null),
        getIssueTypeSubIssueTypeLabels(prevIssueTypeId, prevSubIssueTypeId),
        appendIssueTypeId ? getIssueTypeSubIssueTypeLabels(appendIssueTypeId, appendSubIssueTypeId) : Promise.resolve(null),
      ]);
      const lines = [
        `Email added to ticket ${ticketNumber} via Helpdesk Inbound (My Mail) by ${actor.name} (${actor.email}).`,
        '',
        `Preset used: ${String(body.presetUsed || '').trim() || '(none)'}`,
        `Issue Type preset used: ${String(body.issuePresetUsed || '').trim() || '(none)'}`,
        '',
        'Fields:',
      ];
      lines.push(
        appendStatus
          ? `- Status: ${statusLabels.get(prevStatusId) || prevStatusId} -> ${statusLabels.get(appendStatus) || appendStatus}`
          : `- Status: unchanged (${statusLabels.get(prevStatusId) || prevStatusId})`
      );
      lines.push(
        appendPriority
          ? `- Priority: ${prevPriorityId ? priorityLabels.get(prevPriorityId) || prevPriorityId : '(none)'} -> ${priorityLabels.get(appendPriority) || appendPriority}`
          : `- Priority: unchanged${prevPriorityId ? ` (${priorityLabels.get(prevPriorityId) || prevPriorityId})` : ''}`
      );
      lines.push(
        appendAssignedResourceId
          ? `- Assigned To: ${prevAssignedName || '(unassigned)'} -> ${newAssignedName || appendAssignedResourceId}`
          : `- Assigned To: unchanged${prevAssignedName ? ` (${prevAssignedName})` : ''}`
      );
      lines.push(
        appendDueDateIso
          ? `- Due Date: ${prevDueDate ? formatDateForNote(prevDueDate) : '(none)'} -> ${formatDateForNote(appendDueDateIso)}`
          : `- Due Date: unchanged${prevDueDate ? ` (${formatDateForNote(prevDueDate)})` : ''}`
      );
      lines.push(
        appendIssueTypeId
          ? `- Issue Type / Sub-Type: ${prevIssueLabels.issueType || '(none)'} / ${prevIssueLabels.subIssueType || '(none)'} -> ${newIssueLabels.issueType || '(none)'} / ${newIssueLabels.subIssueType || '(none)'}`
          : `- Issue Type / Sub-Type: unchanged${prevIssueLabels.issueType ? ` (${prevIssueLabels.issueType} / ${prevIssueLabels.subIssueType || '(none)'})` : ''}`
      );
      lines.push(`- Note also added to top of Description: ${additionalNote && includeAdditionalNoteInDescription ? 'Yes' : 'No'}`);
      lines.push(`- Note also added to top of Resolution: ${additionalNote && includeAdditionalNoteInResolution ? 'Yes' : 'No'}`);
      lines.push(`- Include attachments: ${body.includeAttachments === false ? 'No' : 'Yes'}`);
      db.recordTicketAction({
        userEmail: actor.email,
        userName: actor.name,
        messageId,
        internetMessageId: body.internetMessageId || null,
        subject: body.subject || null,
        fromAddress: body.fromAddress || null,
        action: 'add-to-ticket',
        ticketNumber,
        detail: lines.join('\n'),
        categories: [],
      });
      await client.ticketNotes.create(ticketId, {
        title: `Added to Ticket via Helpdesk Inbound`,
        description: lines.join('\n'),
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    } catch (err) {
      console.error(`Helpdesk Inbound: added to ticket ${ticketNumber} but failed to add the operator audit note:`, err.response?.data || err.message);
    }

    if (additionalNote) {
      await client.ticketNotes.create(ticketId, {
        title: `Additional Note - Helpdesk Inbound`,
        description: additionalNote,
        noteType: TICKET_NOTE_TYPE_ID,
        publish: TICKET_ATTACHMENT_PUBLISH_ID,
      });
    }

    const attachmentResults = await uploadEmailAttachmentsToTicket(
      client,
      ticketId,
      messageId,
      { title: ticketNumber, ticketNumber, includeAttachments: body.includeAttachments, noteId: emailNoteId },
      {
        getRawMime: (id) => getMyMailMessageRawMime(id, delegatedToken),
        getAttachments: (id) => getMyMailMessageAttachments(id, delegatedToken),
        getAttachmentContent: (id, attId) => getMyMailMessageAttachmentContent(id, attId, delegatedToken),
      }
    );

    const ticketColumnKey = body.internetMessageId || messageId;
    db.setTicket(ticketColumnKey, ticketNumber, { userEmail: actor.email, userName: actor.name });

    // Never move the email when the requested field update failed, same
    // reasoning as the shared-mailbox route's own fix.
    let moved = true;
    if (fieldUpdateError) {
      moved = false;
    } else {
      try {
        await moveMyMailMessageToTicketFolder(messageId, delegatedToken);
      } catch (err) {
        moved = false;
        console.error(`Helpdesk Inbound: added to ticket ${ticketNumber} (My Mail) but failed to move the email to the -Filed folder:`, err.message);
      }
    }

    const ticketUrl = await getTicketUrl(ticketId).catch(() => null);
    res.json({ ok: true, ticketId, ticketNumber, ticketUrl, attachments: attachmentResults, moved, fieldUpdateError });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to add to existing ticket (My Mail):', err.response?.data || err.message);
    res.status(502).json({ error: `${err.response?.data?.error?.message || err.message || 'Failed to add to the existing ticket.'}${myMailReauthHint(err)}` });
  }
});

// Learned Rules management (by request, Dec 2026) -- "a lookup button
// at the top of the page to delete, edit, and duplicate these rules".
// Validation lives here (not db.js), same split as every other
// route/db.js pair in this file -- db.js stores whatever it's given,
// the route decides whether that's a valid rule.
// "delete" (by request, Dec 2026 -- "I need an option to just mark an
// email to be deleted") is classification-only, same philosophy as
// monitoring/critical -- it never actually deletes anything itself, it
// just tags a message so a technician can review and delete it
// themselves (a new "To Delete" tab + badge).
// "actionHelper" (by request, Dec 2026) is deliberately label-only --
// no tab, no badge of its own (confirmed: a rule under this target is
// purely organisational, e.g. for a rule that exists only to apply
// Default Categories below, or to carry a Probable Action note, without
// implying "this needs monitoring/urgent/deletion attention").
const RULE_TARGET_TABS = ['monitoring', 'critical', 'delete', 'actionHelper'];
const RULE_OUTCOMES = ['success', 'failure', 'informational', 'resolution'];
function parseRuleBody(body) {
  const targetTab = String(body.targetTab || '').trim();
  if (!RULE_TARGET_TABS.includes(targetTab)) throw new Error(`targetTab must be one of: ${RULE_TARGET_TABS.join(', ')}.`);
  const outcome = body.outcome ? String(body.outcome).trim() : null;
  if (outcome && !RULE_OUTCOMES.includes(outcome)) throw new Error(`outcome must be one of: ${RULE_OUTCOMES.join(', ')}.`);
  const fields = {
    targetTab,
    outcome,
    senderNamePattern: body.senderNamePattern ? String(body.senderNamePattern).trim() : null,
    senderAddressPattern: body.senderAddressPattern ? String(body.senderAddressPattern).trim() : null,
    recipientPattern: body.recipientPattern ? String(body.recipientPattern).trim() : null,
    subjectPattern: body.subjectPattern ? String(body.subjectPattern).trim() : null,
    bodyPattern: body.bodyPattern ? String(body.bodyPattern).trim() : null,
    note: body.note ? String(body.note).trim() : null,
    probableAction: body.probableAction ? String(body.probableAction).trim() : null,
    defaultCategories: Array.isArray(body.defaultCategories) ? body.defaultCategories.map((c) => String(c).trim()).filter(Boolean) : [],
    active: body.active !== false,
  };
  if (!fields.senderNamePattern && !fields.senderAddressPattern && !fields.recipientPattern && !fields.subjectPattern && !fields.bodyPattern) {
    throw new Error('At least one match field (sender name/address, recipient, subject, or body) is required.');
  }
  return fields;
}

// Activity Log (by request, Dec 2026 -- "do we have any tracking on who
// did what with emails", then "yes please do both"/"I'd like to view
// the create and append to ticket changes too") -- merges all 4 of this
// page's own local audit trails (move, categories/flag/who, create/add-
// to-ticket) into one combined, newest-first list, rather than 4
// separate views. Who/when + what moved/learned-rule-changed were
// ALREADY tracked before this; this route's new work is just the
// merge, plus closing the "categories/flag/ticket-actions aren't
// tracked at all" gap via the category_flag_log/ticket_action_log
// tables above. The Who COLUMN's own field (db.js's message_who) is
// still a plain editable value, not an audit trail -- only changes TO
// it are logged here (as action: 'who' in category_flag_log, by
// request, Dec 2026 -- "is setting the Who field logged... can we log
// that"), not a history of every value it has ever held.
// Categories at log time (by request, Dec 2026 -- "is it possible to
// show the Categories here") -- stored as a JSON-encoded array
// (categories column, all 3 log tables); blank/malformed on anything
// logged before that column existed, which just means nothing to show,
// not an error.
function parseLoggedCategories(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
router.get('/activity-log', (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 300, 1000);
    const moves = db.listRecentMoves(limit).map((r) => ({
      at: r.at,
      userEmail: r.user_email,
      userName: r.user_name,
      subject: r.subject,
      fromAddress: r.from_address,
      action: 'move',
      detail: `Moved to "${r.destination_label}"`,
      internetMessageId: r.internet_message_id || null,
      restoreDestinationKey: r.destination_key,
      restoreDestinationLabel: r.destination_label,
      categories: parseLoggedCategories(r.categories),
    }));
    const categoryFlagChanges = db.listRecentCategoryFlagChanges(limit).map((r) => ({
      at: r.at,
      userEmail: r.user_email,
      userName: r.user_name,
      subject: r.subject,
      fromAddress: r.from_address,
      action: r.action,
      detail:
        r.action === 'flag'
          ? `Flag: ${r.before_value || '(none)'} → ${r.after_value}`
          : r.action === 'who'
            ? `Who: ${r.before_value || '(none)'} → ${r.after_value}`
            : `Categories: ${r.before_value || '(none)'} → ${r.after_value}`,
      internetMessageId: r.internet_message_id || null,
      categories: parseLoggedCategories(r.categories),
    }));
    const ticketActions = db.listRecentTicketActions(limit).map((r) => ({
      at: r.at,
      userEmail: r.user_email,
      userName: r.user_name,
      subject: r.subject,
      fromAddress: r.from_address,
      action: r.action,
      ticketNumber: r.ticket_number,
      detail: r.detail,
      messageId: r.message_id,
      // Restore button offered here too -- a create-ticket/add-to-ticket
      // row ALWAYS attempts the move to HELPDESK_MOVE_AFTER_TICKET, but
      // whether it actually succeeded isn't recorded (this log entry is
      // written before that move is even attempted) -- restoreMessageToInbox
      // itself reports clearly if the message turns out not to be there.
      internetMessageId: r.internet_message_id || null,
      restoreDestinationKey: TICKET_FOLDER_RESTORE_KEY,
      restoreDestinationLabel: (process.env.HELPDESK_MOVE_AFTER_TICKET || '').trim() || null,
      categories: parseLoggedCategories(r.categories),
    }));
    const combined = [...moves, ...categoryFlagChanges, ...ticketActions].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, limit);
    res.json({ entries: combined });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load activity log:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Restore to Inbox from the Activity Log (by request, Dec 2026 -- "a
// button to fetch the email from the [destination] folder and put it
// back in the inbox", generalised to any moved-to folder, not just
// Dashboard to Autotask). Graph's own message id is folder-scoped (see
// graph-client.js's own comment), so this can't just re-move the id a
// move_log/ticket_action_log row captured at the time -- it has to
// resolve the SOURCE folder, re-find the message there by its stable
// internetMessageId, then move THAT id back to Inbox.
router.post('/activity-log/restore', express.json(), async (req, res) => {
  try {
    const { internetMessageId, destinationKey, subject, fromAddress } = req.body || {};
    if (!internetMessageId) return res.status(400).json({ error: 'internetMessageId is required.' });
    if (!destinationKey) return res.status(400).json({ error: 'destinationKey is required.' });
    const folderId =
      destinationKey === TICKET_FOLDER_RESTORE_KEY ? await resolveMoveAfterTicketFolderId() : await resolveDestinationFolderId(destinationKey);
    const { newMessageId, categories: beforeCategories } = await restoreMessageToInbox(internetMessageId, folderId);
    const actor = actorFrom(req);

    // Tag + reassign on restore (by request, Dec 2026 -- see
    // RESTORE_CATEGORIES' own comment above) -- best-effort, same as
    // every other "ticket/note already happened, a side-effect after it
    // failing shouldn't look like the restore itself failed" reasoning
    // elsewhere in this file: the message IS back in the Inbox either
    // way, so a tagging hiccup is reported, not thrown.
    let afterCategories = beforeCategories;
    if (newMessageId) {
      try {
        afterCategories = Array.from(new Set([...(beforeCategories || []), ...RESTORE_CATEGORIES]));
        await setMessageCategories(newMessageId, afterCategories);
        db.recordCategoryFlagChange({
          userEmail: actor.email,
          userName: actor.name,
          messageId: newMessageId,
          internetMessageId,
          subject: subject || null,
          fromAddress: fromAddress || null,
          action: 'categories',
          before: (beforeCategories || []).join(', ') || '(none)',
          after: afterCategories.join(', ') || '(none)',
          categories: afterCategories,
        });
      } catch (err) {
        console.error('Helpdesk Inbound: restored message but failed to tag its categories:', err.response?.data || err.message);
      }
    } else {
      console.error(`Helpdesk Inbound: restored message ${internetMessageId} but Graph's move response had no new id -- categories left untouched.`);
    }

    // Who (by request, Dec 2026 -- "set Who to the person restoring the
    // email", then "use first name only") -- always the actor who
    // clicked Restore, unconditionally, same as every other Who change
    // on this page. The displayed Who value is first-name-only; the
    // audit metadata (userName) still keeps the actor's full name.
    const actorFirstName = (actor.name || '').trim().split(/\s+/)[0] || actor.name;
    const beforeWho = db.getWhoMap([internetMessageId])[internetMessageId] || '';
    db.setWho(internetMessageId, actorFirstName, { userEmail: actor.email, userName: actor.name });
    db.recordCategoryFlagChange({
      userEmail: actor.email,
      userName: actor.name,
      messageId: newMessageId || internetMessageId,
      internetMessageId,
      subject: subject || null,
      fromAddress: fromAddress || null,
      action: 'who',
      before: beforeWho.trim() || '(none)',
      after: actorFirstName || '(none)',
      categories: afterCategories,
    });

    res.json({ ok: true, categories: afterCategories });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to restore message to Inbox:', err.message);
    res.status(502).json({ error: err.message || 'Failed to restore message to Inbox.' });
  }
});

// Open Email from the Activity Log (by request, Dec 2026) -- same
// folder resolution as the Restore button above, just reading the
// current webLink instead of moving anything. destinationKey is only
// present on a move/create-ticket row; a category/flag-change row never
// moved the message itself, so it's looked up in the Inbox.
router.get('/activity-log/email-link', async (req, res) => {
  try {
    const internetMessageId = String(req.query.internetMessageId || '').trim();
    const destinationKey = String(req.query.destinationKey || '').trim();
    if (!internetMessageId) return res.status(400).json({ error: 'internetMessageId is required.' });
    const folderId = !destinationKey
      ? 'inbox'
      : destinationKey === TICKET_FOLDER_RESTORE_KEY
        ? await resolveMoveAfterTicketFolderId()
        : await resolveDestinationFolderId(destinationKey);
    const webLink = await findMessageWebLinkInFolder(folderId, internetMessageId);
    if (!webLink) return res.status(404).json({ error: 'Email not found in that folder -- it may have moved again, or been deleted.' });
    res.json({ webLink });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to resolve email link from Activity Log:', err.message);
    res.status(502).json({ error: err.message || 'Failed to resolve email link.' });
  }
});

router.get('/learned-rules', (req, res) => {
  try {
    res.json({ rules: db.listRules() });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to list learned rules:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/learned-rules/verify', (req, res) => {
  try {
    res.json({ issues: verifyLearnedRules() });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to verify learned rules:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Single-rule lookup (by request, Dec 2026) -- lets the lightbulb's own
// click handler fetch one rule's full fields (every other GET here
// returns either ALL rules or just history) when it finds the clicked
// message already matched an existing rule, so it can open that rule's
// Edit form instead of "teach a new one".
router.get('/learned-rules/:id', (req, res) => {
  try {
    const rule = db.getRule(Number(req.params.id));
    if (!rule) return res.status(404).json({ error: 'Rule not found.' });
    res.json({ rule });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load learned rule:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/learned-rules/:id/history', (req, res) => {
  try {
    res.json({ history: db.listRuleHistory(Number(req.params.id)) });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to load learned rule history:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/learned-rules', express.json(), (req, res) => {
  try {
    const fields = parseRuleBody(req.body || {});
    const rule = db.createRule(fields, dbActor(req));
    res.json({ rule });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/learned-rules/:id', express.json(), (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.getRule(id);
    if (!existing) return res.status(404).json({ error: 'Rule not found.' });
    // Merged against the existing row so a partial edit (e.g. just the
    // note) still passes full validation, same "merge then validate"
    // shape client.js's own ticket-note editing already uses.
    const fields = parseRuleBody({ ...existing, ...req.body });
    const rule = db.updateRule(id, fields, dbActor(req));
    res.json({ rule });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/learned-rules/:id', (req, res) => {
  try {
    const deleted = db.deleteRule(Number(req.params.id), dbActor(req));
    if (!deleted) return res.status(404).json({ error: 'Rule not found.' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Helpdesk Inbound: failed to delete learned rule:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/learned-rules/:id/duplicate', express.json(), (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.getRule(id);
    if (!existing) return res.status(404).json({ error: 'Rule not found.' });
    const overrides = req.body && Object.keys(req.body).length > 0 ? parseRuleBody({ ...existing, ...req.body }) : {};
    const rule = db.duplicateRule(id, overrides, dbActor(req));
    res.json({ rule });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
