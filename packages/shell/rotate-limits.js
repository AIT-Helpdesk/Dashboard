// Rotate time enforcement -- by request, a dashboard-wide floor/ceiling on
// the per-page rotation time the Rotate category's own right-click "Set
// Rotation Time" sets (packages/shell/public/app.js's setRotateTime()/
// getRotateSeconds()), configured via .env's ENFORCE_ROTATE_LIMIT_LOWER/
// ENFORCE_ROTATE_LIMIT_UPPER (seconds -- same unit that prompt already uses).
// Each resolves to null (no limit on that side) when unset, blank, or not a
// valid positive number -- same "optional, degrades to no limit" convention
// packages/check-up/server.js's own resolveTicketCountScale() already follows
// for a single-sided version of this.
//
// Resolved here (server-side) and sent down via GET /api/rotate-limits
// (server.js) rather than read from .env directly in the browser, same
// reasoning every other .env-backed client-visible setting on this dashboard
// already follows. Enforcement itself happens entirely client-side though --
// app.js's own setRotateTime() clamps silently to whichever bound was
// crossed, no warning, by request ("Do not warn on invalid entry... save
// whatever is chosen and silently enforce") -- there's no per-page rotation
// time stored anywhere on the server to enforce against directly, it's a
// plain per-browser localStorage value.
function resolveRotateLimit(envVarName) {
  const n = Number(process.env[envVarName]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function rotateLimits() {
  return {
    lower: resolveRotateLimit('ENFORCE_ROTATE_LIMIT_LOWER'),
    upper: resolveRotateLimit('ENFORCE_ROTATE_LIMIT_UPPER'),
  };
}

module.exports = { rotateLimits };
