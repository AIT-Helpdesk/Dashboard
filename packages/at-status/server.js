const express = require('express');
const { getClient } = require('@dashboard/autotask-client');

const router = express.Router();

// One shared fetch of Tickets' own entityInformation/fields -- status,
// priority, queueID and source are all picklist fields on this SAME
// entity/endpoint (confirmed live, Dec 2026), so one cached call covers
// every tab this page has, rather than a near-identical fetch per field.
// Cached in-process, same "static configuration, not per-record data"
// reasoning as @dashboard/autotask-client's own getPicklistLabels() --
// kept separate from that shared helper rather than reused, since this
// page's whole point is showing everything else Autotask tracks per
// value (Active/Inactive, Default, System, sort order), not just a bare
// value->label map. A process restart is how a genuine picklist change
// in Autotask shows up here.
let cachedFields = null;
async function getTicketFields() {
  if (cachedFields) return cachedFields;
  const client = await getClient();
  const res = await client.tickets.axios.get(`${client.tickets.endpoint}/entityInformation/fields`);
  cachedFields = res.data?.fields || [];
  return cachedFields;
}

// `parentValue` (Dec 2026, for the Issue Types & Sub-Types tab below) --
// harmless on every other picklist this is called for (none of them are
// parent-scoped, so it's just always null there); only subIssueType
// actually carries one, confirmed live against this tenant's real
// entityInformation/fields response: Sub-Issue Type is PARENT-SCOPED to a
// specific Issue Type (Autotask's own picklistParentValueField) -- the
// same label can exist under more than one parent.
async function getTicketPicklist(fieldName) {
  const fields = await getTicketFields();
  const field = fields.find((f) => f.name === fieldName);
  return (field?.picklistValues || []).map((pv) => ({
    value: Number(pv.value),
    label: pv.label,
    isActive: !!pv.isActive,
    isDefaultValue: !!pv.isDefaultValue,
    isSystem: !!pv.isSystem,
    sortOrder: pv.sortOrder,
    parentValue: pv.parentValue !== undefined && pv.parentValue !== null ? Number(pv.parentValue) : null,
  }));
}

router.get('/', async (req, res) => {
  try {
    const statuses = await getTicketPicklist('status');
    res.json({ statuses });
  } catch (err) {
    console.error('AT Status: failed to load ticket status picklist:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/priorities', async (req, res) => {
  try {
    const priorities = await getTicketPicklist('priority');
    res.json({ priorities });
  } catch (err) {
    console.error('AT Status: failed to load ticket priority picklist:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/categories', async (req, res) => {
  try {
    const categories = await getTicketPicklist('ticketCategory');
    res.json({ categories });
  } catch (err) {
    console.error('AT Status: failed to load ticket category picklist:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// "Ticket Presets" tab (by request, Dec 2026) -- a read-only summary of
// Helpdesk Inbound's own HELPDESK_TICKET_PRESET_* config, resolved to
// real human-readable labels. The parsing logic here deliberately
// mirrors packages/helpdesk-mailbox/server.js's own (not imported --
// same "each package keeps its own small, page-local copy" convention
// as its Autotask/SharePoint client wrappers elsewhere in this
// dashboard) since this is just a VIEW of that config, not a shared
// owner of it.
function parseSemicolonList(raw) {
  return (raw || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}
function parseFieldValueList(raw) {
  const out = {};
  for (const pair of parseSemicolonList(raw)) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}
function presetEnvKey(prefix, name) {
  return prefix + name.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Resolves one preset system (either Create Ticket's own HELPDESK_TICKET_
// PRESET_* or Add to Existing's own, separate HELPDESK_TICKET_APPEND_
// PRESET_* -- by request, Dec 2026: "needs to do the Create ticket items
// and the Append ticket items") to a list of rows, via the caller's own
// buildRow(name, envKey, fields) for whichever fields that system uses.
function resolvePresetList(namesVar, prefix, buildRow) {
  const names = parseSemicolonList(process.env[namesVar]);
  return names.map((name) => {
    const envKey = presetEnvKey(prefix, name);
    const raw = process.env[envKey];
    if (raw === undefined) return { name, envKey, missing: true };
    return buildRow(name, envKey, parseFieldValueList(raw));
  });
}

// "Issue Types & Sub-Types" tab (by request, Dec 2026 -- "a tab to the
// Autotask Codes page with the Issue Types and Subtypes listed with
// their codes"). Sub-Issue Type is parent-scoped (see getTicketPicklist's
// own comment) -- resolve each one's parentLabel here so the client can
// show "Sub-Type -> its Issue Type" without its own lookup.
router.get('/issue-types', async (req, res) => {
  try {
    const [issueTypes, subIssueTypesRaw] = await Promise.all([
      getTicketPicklist('issueType'),
      getTicketPicklist('subIssueType'),
    ]);
    const issueTypeLabelById = new Map(issueTypes.map((o) => [o.value, o.label]));
    const subIssueTypes = subIssueTypesRaw.map((o) => ({
      ...o,
      parentLabel: o.parentValue != null ? issueTypeLabelById.get(o.parentValue) || `Unknown (${o.parentValue})` : null,
    }));
    res.json({ issueTypes, subIssueTypes });
  } catch (err) {
    console.error('AT Status: failed to load issue type/sub-issue type picklists:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/ticket-presets', async (req, res) => {
  try {
    const [priorities, statuses, queues, sources, categories, issueTypes, subIssueTypes] = await Promise.all([
      getTicketPicklist('priority'),
      getTicketPicklist('status'),
      getTicketPicklist('queueID'),
      getTicketPicklist('source'),
      getTicketPicklist('ticketCategory'),
      getTicketPicklist('issueType'),
      getTicketPicklist('subIssueType'),
    ]);
    const labelFor = (list, rawValue) => {
      if (rawValue === undefined) return null;
      const value = Number(rawValue);
      const match = list.find((o) => o.value === value);
      return `${match ? match.label : 'Unknown'} (${value})`;
    };

    const presets = resolvePresetList('HELPDESK_TICKET_PRESET_NAMES', 'HELPDESK_TICKET_PRESET_', (name, envKey, fields) => ({
      name,
      envKey,
      priority: labelFor(priorities, fields.priority),
      status: labelFor(statuses, fields.status),
      queue: labelFor(queues, fields.queue),
      source: labelFor(sources, fields.source),
      category: labelFor(categories, fields.category),
      dueDate: fields.dueDate || null,
    }));
    // Append Ticket presets only ever set priority/status/dueDate (by
    // design -- an existing ticket's own queue/source/category aren't
    // touched by this preset system), so no queue/source/category here.
    const appendPresets = resolvePresetList('HELPDESK_TICKET_APPEND_PRESET_NAMES', 'HELPDESK_TICKET_APPEND_PRESET_', (name, envKey, fields) => ({
      name,
      envKey,
      priority: labelFor(priorities, fields.priority),
      status: labelFor(statuses, fields.status),
      dueDate: fields.dueDate || null,
    }));
    // Issue Type Presets (by request, Dec 2026) -- an independent
    // re-implementation of helpdesk-mailbox/server.js's own
    // getResolvedIssuePresets() (same "each package keeps its own
    // page-local copy" convention as the rest of this route), since this
    // is just a VIEW of that config. Type/Sub-Type are given as real
    // Autotask LABELS in .env, resolved here against the SAME live
    // picklist -- active-only, and Sub-Type scoped to its own resolved
    // parent Issue Type (never by label alone -- the same sub-type label
    // can exist under more than one Issue Type).
    const issuePresets = resolvePresetList('HELPDESK_ISSUE_PRESET_NAMES', 'HELPDESK_ISSUE_PRESET_', (name, envKey, fields) => {
      const typeLabel = (fields.Type || '').trim();
      const subTypeLabel = (fields['Sub-Type'] || '').trim();
      if (!typeLabel || !subTypeLabel) return { name, envKey, error: 'Missing Type=.../Sub-Type=... in .env.' };
      const issueType = issueTypes.find((o) => o.isActive && o.label.toLowerCase() === typeLabel.toLowerCase());
      if (!issueType) return { name, envKey, error: `"${typeLabel}" is not a real, active Issue Type.` };
      const subIssueType = subIssueTypes.find(
        (o) => o.isActive && o.parentValue === issueType.value && o.label.toLowerCase() === subTypeLabel.toLowerCase()
      );
      if (!subIssueType) return { name, envKey, error: `"${subTypeLabel}" is not a real, active Sub-Issue Type under "${issueType.label}".` };
      return { name, envKey, issueTypeLabel: `${issueType.label} (${issueType.value})`, subIssueTypeLabel: `${subIssueType.label} (${subIssueType.value})` };
    });
    res.json({ presets, appendPresets, issuePresets });
  } catch (err) {
    console.error('AT Status: failed to load ticket presets:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
