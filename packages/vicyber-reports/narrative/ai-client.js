const Anthropic = require('@anthropic-ai/sdk');

// Mirrors @dashboard/purview-audit/narrative/ai-client.js exactly (same
// SDK, same credential check, same model, same defensive fence-
// stripping/JSON-parse) -- that's the live, working Claude integration
// this one is copied from, not a shared module (no package exports this
// dashboard-wide; @dashboard/live-reports and @dashboard/purview-audit
// each already carry their own copy too).
function hasAnthropicCredentials() {
  return Boolean((process.env.ANTHROPIC_API_KEY || '').trim());
}

// Per this dashboard's own claude-api skill guidance -- default to
// Claude Opus 5 for anything beyond a trivial call, same as
// purview-audit/narrative/ai-client.js.
const MODEL = 'claude-opus-5';

// Returns {ok, json, rawText} / {ok:false, error, rawText} rather than
// throwing -- a bad response here surfaces to the technician as
// "generation failed, try again," never crashes the request.
async function generateJson(prompt, maxTokens = 8000) {
  if (!hasAnthropicCredentials()) {
    return { ok: false, error: 'ANTHROPIC_API_KEY is not configured on this server.', rawText: '' };
  }
  const client = new Anthropic();
  let rawText = '';
  try {
    const response = await client.messages.create({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] });
    rawText = (response.content.find((b) => b.type === 'text') || {}).text || '';
  } catch (err) {
    return { ok: false, error: `Claude API call failed: ${err.message}`, rawText: '' };
  }
  // Claude sometimes wraps JSON in a markdown fence even when explicitly
  // told not to -- stripped defensively rather than trusting the prompt
  // alone, same "don't trust, verify" reasoning as purview-audit's copy.
  const jsonText = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return { ok: true, json: JSON.parse(jsonText), rawText };
  } catch (err) {
    return { ok: false, error: `Claude's response did not parse as JSON: ${err.message}`, rawText };
  }
}

module.exports = { hasAnthropicCredentials, generateJson, MODEL };
