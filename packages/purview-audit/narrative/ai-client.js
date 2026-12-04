const Anthropic = require('@anthropic-ai/sdk');

// Mirrors @dashboard/live-reports/ai-commentary.js's own shape exactly
// (same SDK, same credential check, same model, same defensive fence-
// stripping/JSON-parse) -- that's the one live, working Claude
// integration already in this codebase, confirmed by reading it in
// full before writing this.
function hasAnthropicCredentials() {
  return Boolean((process.env.ANTHROPIC_API_KEY || '').trim());
}

// Per this dashboard's own claude-api skill guidance -- default to
// Claude Opus 5 for anything beyond a trivial call, same as
// ai-commentary.js.
const MODEL = 'claude-opus-5';

// Returns {ok, json, rawText} / {ok:false, error, rawText} rather than
// throwing -- a bad response here surfaces to the technician as
// "generation failed, try again," never crashes the request. Every
// call is logged by the caller (see ai-call-log.js) regardless of
// outcome, including a failed/malformed one -- the audit trail covers
// what was ASKED, not just what succeeded.
// 3000 proved too small live -- a real 39-finding investigation
// produced a response truncated mid-string ("Unterminated string in
// JSON"), confirmed to be a token-budget cutoff, not a bad prompt (the
// partial content was exactly right, just cut off). 8000 gives real
// headroom for an investigation with many findings; a smaller/simpler
// one just finishes well under the ceiling, so there's no cost to
// leaving this generous.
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
  // alone, same "don't trust, verify" reasoning ai-commentary.js already
  // applies to every external API response.
  const jsonText = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return { ok: true, json: JSON.parse(jsonText), rawText };
  } catch (err) {
    return { ok: false, error: `Claude's response did not parse as JSON: ${err.message}`, rawText };
  }
}

module.exports = { hasAnthropicCredentials, generateJson, MODEL };
