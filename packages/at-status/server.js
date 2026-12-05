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
// Helpdesk Mailbox's own HELPDESK_TICKET_PRESET_* config, resolved to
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
function presetEnvKey(name) {
  return 'HELPDESK_TICKET_PRESET_' + name.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

router.get('/ticket-presets', async (req, res) => {
  try {
    const [priorities, statuses, queues, sources, categories] = await Promise.all([
      getTicketPicklist('priority'),
      getTicketPicklist('status'),
      getTicketPicklist('queueID'),
      getTicketPicklist('source'),
      getTicketPicklist('ticketCategory'),
    ]);
    const labelFor = (list, rawValue) => {
      if (rawValue === undefined) return null;
      const value = Number(rawValue);
      const match = list.find((o) => o.value === value);
      return `${match ? match.label : 'Unknown'} (${value})`;
    };

    const names = parseSemicolonList(process.env.HELPDESK_TICKET_PRESET_NAMES);
    const presets = names.map((name) => {
      const envKey = presetEnvKey(name);
      const raw = process.env[envKey];
      if (raw === undefined) {
        return { name, envKey, missing: true };
      }
      const fields = parseFieldValueList(raw);
      return {
        name,
        envKey,
        priority: labelFor(priorities, fields.priority),
        status: labelFor(statuses, fields.status),
        queue: labelFor(queues, fields.queue),
        source: labelFor(sources, fields.source),
        category: labelFor(categories, fields.category),
        dueDate: fields.dueDate || null,
      };
    });
    res.json({ presets });
  } catch (err) {
    console.error('AT Status: failed to load ticket presets:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
