# @dashboard/asked-for-review

Dashboard page: pick a From/To date range (both default to Today), see every ticket that was asked for a Google review in that range, broken out into a section per day.

- `client.js` - frontend module. Exports `id`, `label`, and `mount(container)`, picked up automatically by the shell.
- `server.js` - Express router mounted by the shell at `/api/asked-for-review`.

## Behavior notes

- "Asked for review" means the ticket's **"Ask For Review"** UDF (Autotask's own field label; picklist values `ASK` / `NO`) is `ASK` -- read via `getTicketUdf()` (shared, `@dashboard/autotask-client`, also used by Completed Tickets' "Review?" column). Tickets where the UDF is `NO`, blank, or never set are excluded entirely -- this page is a filtered subset, not every completed ticket with its review status shown.
- "Completed" uses the same definition as Completed Tickets: status ID 5 (Complete) matched on `completedDate`, plus status ID 20 (Billing - Contract) matched on `resolvedDateTime` since that status never gets a `completedDate` set. Excludes issue type 14 ("Monitoring Alert") -- client-side via `excludeMonitoringAlerts()` (`@dashboard/autotask-client`), not an Autotask query filter (a `noteq` filter was confirmed to silently drop every not-yet-triaged ticket too -- see Tickets Created's README for the real-data story).
- From/To is a free-form inclusive date range (by request, Dec 2026) -- it no longer snaps to the Monday-Sunday week the picked date falls in. The query window is `[start of From's AEST day, start of the AEST day after To)`, via `aestDayBoundsIso()` on each end (shared, `@dashboard/autotask-client`), same convention Completed Tickets' own From/To already uses. A ticket's own completed/resolved timestamp is bucketed into whichever day it falls on in AEST (`isoDateAest()`), not UTC.
- Results show as one flat table across the whole range (by request, Dec 2026 -- no longer split into a section per day), sorted alphabetically by company, with a Date column (each ticket's own AEST completed/resolved day) since there's no day heading to carry that anymore. Shows "None." when nothing in the range was asked for review. The server still buckets tickets by day internally (each keeps its own `dayKey`) -- only the client's display flattens it.
- Resource and company names are resolved via `@dashboard/autotask-client` and cached in memory for the life of the server process.
