const { generateJson, MODEL } = require('./ai-client');
const { buildInternalAssessmentPrompt } = require('./prompts');
const { logAiCall } = require('./ai-call-log');

async function generateInternalAssessment(investigation, findings, { userEmail, userName }) {
  const prompt = buildInternalAssessmentPrompt(investigation, findings);
  const result = await generateJson(prompt);
  logAiCall({ investigationId: investigation.id, reportKind: 'internal', userEmail, userName, model: MODEL, findings, result });
  return result;
}

module.exports = { generateInternalAssessment };
