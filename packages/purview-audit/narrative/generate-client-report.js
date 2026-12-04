const { generateJson, MODEL } = require('./ai-client');
const { buildClientReportPrompt } = require('./prompts');
const { logAiCall } = require('./ai-call-log');

async function generateClientReport(investigation, findings, { userEmail, userName }) {
  const prompt = buildClientReportPrompt(investigation, findings);
  const result = await generateJson(prompt);
  logAiCall({ investigationId: investigation.id, reportKind: 'client', userEmail, userName, model: MODEL, findings, result });
  return result;
}

module.exports = { generateClientReport };
