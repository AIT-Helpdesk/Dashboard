# @dashboard/orders-manager

Dashboard page -- **Orders Manager** -- reading Quotes, Sales Orders and
Purchase Orders out of **Kaseya Quote Manager** (a wholly separate system
from Autotask: the quoting/ordering tool, not the PSA). First increment of
a bigger ask ("view quotes, approval status, order status, ticket info,
goods tracking for arrival, maybe more") -- this build covers the first
three; ticket info and richer goods-tracking are noted below as deferred,
not yet built.

- `client.js` -- frontend module (`id`, `label`, `mount(container)`), three
  tabs: Quotes / Sales Orders / Purchase Orders.
- `server.js` -- Express router mounted by the shell at `/api/orders-manager`.
- Uses `@dashboard/quote-manager-client` for all API access (auth, pagination,
  rate-limit throttling -- see that package's own comments) and
  `@dashboard/autotask-client`'s `getCompanyUrl()`/`matchesWildcard()` for the
  one real cross-system link this data carries and for free-text search.

## Env

```
QUOTE_MANAGER_API_KEY=<the account's Quote Manager API key>
```
Already present in `.env`. Auth to the vendor API is a plain `apiKey` header
(confirmed live), not Bearer/Basic.

## Data model notes (confirmed live against the real account, not guessed)

- Every endpoint is read-only (`GET` only, confirmed against the vendor's
  own OpenAPI spec) -- this page has no write/create/edit capability, and
  none is planned without a real ask for it.
- Rate limit: 60 requests/minute, 10,000/day (vendor-documented, confirmed
  live -- a 429 here comes back with a PLAIN-TEXT body, not JSON).
  `quote-manager-client` throttles every request through one shared queue
  so a full sync never trips this.
- `modifiedAfter` is a real, working filter on most list endpoints
  (confirmed live) -- `server.js`'s own cache uses it so a Refresh after the
  first cold load only asks for what's changed, not the whole dataset again.
  `employee` is the one resource here with no `modifiedAfter` support; it's
  tiny (a handful of staff accounts) so it's always refetched in full.
- Quote Manager has no hard-delete concept anywhere in its data (every
  terminal state is a status -- e.g. Cancelled/Declined -- not a removed
  row), which is why the incremental cache only ever merges records in and
  never needs to evict one.
- Only **Quote** carries a direct Autotask link
  (`autotaskQuoteID`/`autotaskOpportunityID`/`autotaskOrganizationID`).
  Sales Orders and Purchase Orders only resolve one if their own chain back
  to a Quote is unbroken (Purchase Order -> Sales Order -> Quote) -- a
  customer-entered Sales Order with no linked Quote, or a Purchase Order not
  tied to a Sales Order, won't have a Client link. This is a real data model
  limit, not a bug in this page.

## Deferred (not built this pass)

- **Ticket info**: there's no ticket id anywhere in Quote Manager's own data
  model, so "which Autotask tickets relate to this order" needs its own
  design (most likely: look up tickets for the resolved
  `autotaskOrganizationID` around the order's dates, since there's no direct
  id to join on) -- not attempted here.
- **Goods tracking for arrival**: Purchase Order lines (quantity vs
  quantityReceived) are fetched on demand per order (click "View" in the
  Purchase Orders tab) rather than being summarised across the whole list or
  surfaced as an alert/notification. A dashboard-wide "what's overdue to
  arrive" view, or a count badge, would be a natural next step if wanted.
- No write-back to Quote Manager (approve a quote, mark a PO received,
  etc.) -- the vendor API itself is read-only everywhere, so this isn't
  something this page could add even later without a different API/auth
  grant from Kaseya.
