// Shared by the Analysis tab's own Search section (routes/analysis.js's
// GET /events) and Run Analysis (run-analysis.js) -- the same Date
// Range/UserId/Workload/Operation search criteria (by request, Dec 2026)
// scope both, so a filtered Run Analysis computes findings over the same
// subset the Events table is showing, not always the whole
// investigation regardless of what's been searched for.
function applyEventFilters(events, filters) {
  if (!filters) return events;
  let result = events;
  if (filters.dateFrom) {
    result = result.filter((e) => e.creation_date_utc && e.creation_date_utc >= filters.dateFrom);
  }
  if (filters.dateTo) {
    // dateTo normally arrives with a time component already (client.js's
    // own optional time field next to each date picker, defaulted to
    // 00:00/now, Dec 2026) -- used as-is. A bare YYYY-MM-DD (no "T", e.g.
    // a direct API call with no time) is extended to that day's last
    // instant instead, so comparing against the full ISO creation_date_utc
    // doesn't exclude same-day events (a bare date is lexically "less
    // than" any timestamp recorded on that same day).
    const end = filters.dateTo.includes('T') ? filters.dateTo : `${filters.dateTo}T23:59:59.999Z`;
    result = result.filter((e) => e.creation_date_utc && e.creation_date_utc <= end);
  }
  if (filters.userId) {
    const needle = filters.userId.toLowerCase();
    result = result.filter((e) => (e.user_id || '').toLowerCase().includes(needle));
  }
  if (filters.workload) {
    result = result.filter((e) => e.workload === filters.workload);
  }
  if (filters.operations && filters.operations.length > 0) {
    const set = new Set(filters.operations);
    result = result.filter((e) => set.has(e.operation));
  }
  return result;
}

module.exports = { applyEventFilters };
