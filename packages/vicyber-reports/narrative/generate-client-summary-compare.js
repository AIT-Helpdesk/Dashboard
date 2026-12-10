const { generateJson } = require('./ai-client');
const { buildClientSummaryComparePrompt } = require('./prompts');

async function generateClientSummaryCompare(compareData, rmmByFinding) {
  const prompt = buildClientSummaryComparePrompt(compareData, rmmByFinding);
  return generateJson(prompt);
}

module.exports = { generateClientSummaryCompare };
