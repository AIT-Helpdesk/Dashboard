// One-off diagnostic -- NOT part of the shipped app, no route calls into
// this. Calls Access4's own "Get SMS Report" endpoint for one real
// outbound message this page has sent, to see what Access4 itself
// recorded for that specific send's forwardToUrl/forwardToUrlValue --
// confirming (or ruling out) the theory that router.post
// ('/conversations/:id/send')'s own payload (forwardToUrl: 'no' on every
// send) is what's suppressing webhook delivery on replies, rather than
// anything wrong with the webhook route itself (already proven working
// end-to-end separately).
//
// Run directly on the box that holds the real data.db/.env (production,
// for a production-sent test message): `node check-sms-report.js [messageId]`.
// With no messageId, uses the most recent outbound message that has an
// access4_sms_id (Access4's own cdrSmsId for that send).
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '..', '.env') });
const path = require('path');
const axios = require('axios');
const { DatabaseSync } = require('node:sqlite');

const BASE_URL = process.env.ACCESS4_SMS_BASE_URL || 'https://api.sasboss.com.au:10000';
const SERVICE_ID = process.env.ACCESS4_SMS_SERVICE_ID;
const API_USER = process.env.ACCESS4_SMS_API_USER;
const API_PASS = process.env.ACCESS4_SMS_API_PASS;
const TOKEN_URL = process.env.ACCESS4_SMS_TOKEN_URL || 'https://api.sasboss.com.au/token/';

async function getToken() {
  const res = await axios.get(TOKEN_URL, { params: { apiUser: API_USER, apiPass: API_PASS }, timeout: 15000 });
  const data = res.data;
  const token = (data && typeof data === 'object' && (data.token || data.Token || data['X-Token'])) || (typeof data === 'string' ? data.trim() : null);
  if (!token) throw new Error(`Token endpoint returned no recognizable token field: ${JSON.stringify(data)}`);
  return token;
}

async function main() {
  if (!SERVICE_ID || !API_USER || !API_PASS) {
    console.error('ACCESS4_SMS_SERVICE_ID/ACCESS4_SMS_API_USER/ACCESS4_SMS_API_PASS must be set in .env.');
    process.exit(1);
  }

  const db = new DatabaseSync(path.join(__dirname, 'data.db'));
  const messageIdArg = process.argv[2] ? Number(process.argv[2]) : null;
  const row = messageIdArg
    ? db.prepare('SELECT * FROM messages WHERE id = ?').get(messageIdArg)
    : db.prepare(`SELECT * FROM messages WHERE direction = 'out' AND access4_sms_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`).get();

  if (!row) {
    console.error(messageIdArg ? `No message with id ${messageIdArg} found.` : 'No outbound message with an access4_sms_id found.');
    process.exit(1);
  }
  if (!row.access4_sms_id) {
    console.error(`Message ${row.id} has no access4_sms_id -- that send never got a smsId back from Access4 (it may have failed). Pass a different messageId.`);
    process.exit(1);
  }

  console.log(`Message ${row.id} -- cdrSmsId (access4_sms_id): ${row.access4_sms_id} -- created_at: ${row.created_at} -- body: ${JSON.stringify(row.body)}`);

  const token = await getToken();
  const apiRes = await axios.get(`${BASE_URL}/provisioning/serviceaccount/${SERVICE_ID}/smsgateway/sms/${row.access4_sms_id}`, {
    params: {
      includeCounts: 'yes',
      includeDeliveredMessages: 'yes',
      includeBouncedMessages: 'yes',
      includeResponses: 'yes',
      includeOptOuts: 'yes',
      includeLinkHits: 'yes',
      limit: 10,
      offset: 0,
    },
    headers: { 'X-Token': token, 'X-API-User': API_USER },
    timeout: 15000,
  });

  const info = apiRes.data?.cdrSmsInfo || {};
  console.log('\n--- Full report ---');
  console.log(JSON.stringify(apiRes.data, null, 2));
  console.log('\n--- Key fields ---');
  console.log('forwardToEmail / Value:', info.forwardToEmail, '/', info.forwardToEmailValue);
  console.log('forwardToUrl / Value:  ', info.forwardToUrl, '/', info.forwardToUrlValue);
  console.log('responsesCount:        ', info.responsesCount);
  console.log('responses:             ', JSON.stringify(info.responses));
}

main().catch((err) => {
  console.error('Failed:', err.response?.status, JSON.stringify(err.response?.data || err.message));
  process.exit(1);
});
