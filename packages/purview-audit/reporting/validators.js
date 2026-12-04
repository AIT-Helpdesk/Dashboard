// Spec section 6's own banned-phrase list, checked against the final
// EDITED report text (not just the raw AI draft -- a technician's own
// edit could reintroduce speculative language just as easily as the
// model could). Surfaces hits for technician judgment before Copy,
// never silently blocks it -- a flagged word might still be the right
// call in context, so this is a safety net, not a hard gate.
const BANNED_PHRASES = [
  'suspicious',
  'deliberately',
  'deliberate',
  'may indicate data theft',
  'data theft',
  'warrants investigation',
  'intended to',
  'intent to',
  'stole',
  'stealing',
  'theft',
  'unauthorised activity',
  'unauthorized activity',
  'misconduct',
];

function validateNoSpeculation(text) {
  if (!text) return { hits: [] };
  const lower = String(text).toLowerCase();
  return { hits: BANNED_PHRASES.filter((p) => lower.includes(p)) };
}

module.exports = { validateNoSpeculation, BANNED_PHRASES };
