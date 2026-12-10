const { generateJson } = require('./ai-client');
const { buildReportNarrativePrompt } = require('./prompts');

async function generateReportNarrative(report, findings) {
  const prompt = buildReportNarrativePrompt(report, findings);
  return generateJson(prompt);
}

module.exports = { generateReportNarrative };
