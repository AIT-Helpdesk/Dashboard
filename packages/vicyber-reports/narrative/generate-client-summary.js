const { generateJson } = require('./ai-client');
const { buildClientSummaryPrompt } = require('./prompts');

async function generateClientSummary(report, findings, rmmByFinding) {
  const prompt = buildClientSummaryPrompt(report, findings, rmmByFinding);
  return generateJson(prompt);
}

module.exports = { generateClientSummary };
