const { generateJson } = require('./ai-client');
const { buildCompareNarrativePrompt } = require('./prompts');

async function generateCompareNarrative(compareData) {
  const prompt = buildCompareNarrativePrompt(compareData);
  return generateJson(prompt);
}

module.exports = { generateCompareNarrative };
