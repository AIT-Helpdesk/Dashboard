# @dashboard/classification-summary

Dashboard page: active clients, grouped by one of 5 real Autotask dimensions,
one tab each -- By Classification, By Market Segment, By Referrer, By Contract
Name, By Service. Each group starts collapsed (count only); click to expand
its own client list. No date scoping -- a live snapshot, auto-loaded per tab
(with a Refresh button), same "nothing to wait for" reasoning the original
single-chart version of this page already had.

- `client.js` - frontend module: tabs (reusing RMM Filter Checks' own
  `.rmmf-tabs`/`.rmmf-tab` convention), a wildcard search box, and a
  collapsible `.resource-group` per group (same `.resource-group-header--toggle`
  convention Check Client's Datto device-type breakdown already uses).
  Exports `id`, `label`, and `mount(container)`, picked up automatically by
  the shell.
- `server.js` - Express router mounted by the shell at
  `/api/classification-summary?dimension=<key>&q=<wildcard>`.

Supersedes the original page's own single bar chart (classification only,
split by has-parent/no-parent) -- that chart and its drill-down are gone,
replaced entirely by this tabbed design, by request.

## Scope

Active companies only, restricted to `companyType` Customer (1) or Prospect
(3) -- the same "clients" definition Client Details and Client Contacts use.

## The 5 dimensions

- **Classification** - `Companies.classification`, a picklist. Resolved via
  `getPicklistLabels()` (shared with Client Details/Client Contacts, cached).
- **Market Segment** - `Companies.marketSegmentID`, a picklist -- confirmed
  live via a real `entityInformation/fields` lookup (17 real values on this
  account: Healthcare, Financial, Real Estate, Services, ...).
- **Referrer** - `Companies`' own `Referrer Organisation` User Defined Field,
  read the same way every other Companies UDF on this dashboard is
  (`c.userDefinedFields`, included by default on every bulk list/query
  result -- no special include-param needed). Confirmed live with real,
  substantial data: 468 of 1029 active companies have it set (real values
  include "BNI Aurora", "BNI Affordable Staff", "BNCC", etc.). Opportunities'
  own `leadSource` field and its `Referrer Organisation`/`Referrer Name`/
  `Referrer Comment` UDFs were checked FIRST and ruled out -- confirmed live
  that none of the 2852 real Opportunities on this account have any of those
  set at all; the real, populated field turned out to live on Companies
  instead, not Opportunities.
- **Contract Name** - `Contracts.contractName`, scoped to contracts with
  `status = 1` ("In Effect" -- confirmed live, same convention
  `@dashboard/contract-services`' own `buildActiveContracts()` already
  established; a terminated contract isn't something a client currently
  has). A company holding several differently-named active contracts
  appears once under EACH of those contract names, by request -- these are
  membership groups, not a single-valued field the way Classification/
  Market Segment/Referrer are.
- **Service** - resolved via each company's active (`status = 1`) Contracts
  -> `ContractServices` -> `Services.name` (active services only, same
  `isActive` convention `@dashboard/contract-services` already uses for this
  exact entity). Same "appears under every one they have" membership
  reasoning as Contract Name.

A company with nothing set for Classification/Market Segment/Referrer falls
into its own "Unclassified"/"No Market Segment"/"No Referrer" bucket rather
than being dropped -- every active client is accounted for somewhere. There
is no equivalent bucket for Contract Name/Service -- a company with zero
active contracts (or zero services on those contracts) simply doesn't appear
in any group for that dimension, since "has no contract" isn't itself a
named group the way "has no classification set" is.

## Wildcard search

A blank search box returns every group ("retrieve all"); typing narrows
which GROUP NAMES are shown (`*` leading/trailing wildcard, same convention
`@dashboard/autotask-client`'s own `parseWildcard()`/`matchesWildcard()`
established dashboard-wide) -- e.g. "Tech*" on the Classification tab shows
only "Tech Cover Essentials"/"Tech Cover Elite". Filtered entirely
client-side against whichever dimension's groups are already loaded (no
extra request per keystroke) -- `client.js` duplicates a small local
`matchesWildcard()` rather than sharing the server-only module across the
browser/server boundary, same "copy the small shared logic" convention this
dashboard already follows elsewhere (e.g. the widget-rendering functions in
`report-widgets.js`).

## Client list columns

Client Name, Classification, Market Segment, Primary Contact, Contracts --
the SAME columns on every tab, by request, regardless of which dimension
that tab is actually grouped by (so e.g. the Classification tab still
shows each row's own Classification column, even though that's also the
grouping key). Primary Contact is the `Contacts` row (scoped to the
matched companies, one query) with `primaryContact = true` set, same
flag/convention Client Details already uses; first match wins if more than
one contact somehow has it set (Autotask doesn't enforce uniqueness).

- **Contracts** - the count of this client's own active (`status = 1`)
  Contracts -- the same contracts fetched for every dimension now (not just
  Contract Name/Service's own grouping use of them). Hovering the count
  shows the real contract NAMES (`contractNames`, one per line, a plain
  native `title` tooltip), by request -- the same `contracts` fetch
  already collected for the count, just also kept this time instead of
  only being tallied.

  **Excludes T&M contracts from what's shown** -- by request ("do not
  count contracts whose name starts with 'T&M'"), the count/hover list
  both skip any contract whose name starts with `T&M` (confirmed live:
  450 of 1536 real active contracts, e.g. "T&M TC Elite Platinum", "T&M
  Adhoc Client"). Deliberately a SEPARATE map from the real, full count
  (`contractCountByCompanyId` vs. the displayed
  `displayContractCountByCompanyId`) -- "No Contracts"/which companies
  appear on the page at all is still based on the REAL count, so a
  company whose only active contract is a T&M one still correctly counts
  as HAVING a contract (confirmed live: "Right at Home - Kalgoorlie
  Wheatbelt", real count 1, displayed count 0) -- only the number shown
  changes, not who the page considers a contracted client.

A "Seats" column (Microsoft/M365 contract licence count) was attempted and
then pulled back out -- fetching `ContractServiceUnits` for the ~250 real
active M365-named contracts on top of everything else this route already
does made the page fail outright (500, no data) rather than merely slow.
Not re-added yet; see this package's own git history for the attempt.

## Market Segment tab's own Client Name menu

By request -- clicking a Client Name on the **By Market Segment** tab
ONLY (every other tab keeps the plain direct Autotask link, unchanged)
opens a small menu (`openClientNameMenu()` in `client.js`, reusing
`window.showNavContextMenu()` -- the exact same shared popup `app.js`'s
own sidebar right-click, and `@dashboard/client-activity`'s own identical
Client Name menu, already use) with four choices:

- **Open in Autotask** -- the same link every tab already has.
- **Open in IT Glue** -- a live `resolveOrganizationUrlByName()` lookup
  (`@dashboard/itglue-client`), done ONLY at click time, never pre-fetched
  for every row on page load (at this page's scale -- hundreds of active
  clients -- that would be exactly the kind of cost the Seats column
  above already proved fatal). A failed/no-match lookup just shows a
  plain alert, same non-fatal convention `@dashboard/client-activity`'s
  own identical lookup already uses.
- **Set as Inactive** / **Set as Active** (whichever the company currently
  ISN'T) -- a real `Companies.isActive` write.
- **Set Market Segment** -- a second menu listing every real value from
  `GET /market-segments` (`client.companies`' own `marketSegmentID`
  picklist, cached once per page load, Autotask's own configured sort
  order, confirmed live: 24 real values, "Accounting" = 29683399) -- a
  real `Companies.marketSegmentID` write once one's picked.

**Both writes require confirmation** (a plain `confirm()`, by request --
same dashboard-wide convention a dozen other write actions already use,
not a custom modal) before anything is sent. Both use the SAME
bare-collection `PATCH /Companies` with `id` in the body workaround
`@dashboard/data-matching`'s own Companies UDF write already established
(`client.companies.axios.patch(client.companies.endpoint, {id, ...})`) --
autotask-node's own `update()`/`patch()` sends to the wrong URL and gets a
real 405. Confirmed LIVE (Dec 2026, not just trusted from Autotask's own
field metadata -- see `@dashboard/client-contacts`' own README for why
metadata alone was proven unreliable the hard way) that this tenant's API
genuinely accepts both fields: `Be.Radiant Pty Ltd`'s `isActive` and
`Absolute Books`' `marketSegmentID` were both set for real and confirmed
via a fresh read-back before this feature was ever built on top of that
mechanism.

Both POST routes need `router.use(express.json())` on this router -- this
dashboard's own shell doesn't parse JSON bodies globally, each router
opts in itself (same convention `@dashboard/contract-checks`' own router
already uses). Missing this on first ship produced a real live error --
`Could not update: Body "isActive" (boolean) is required.` -- even though
the client WAS sending a real boolean; `req.body` was simply `undefined`
for every POST route on this router, not just one of them.

After either write succeeds, the ONE row is patched in the cached Market
Segment data and re-rendered -- no full server reload, by request ("don't
do a full refresh every time an action is performed... just adjust,
remove, update the one row if possible"). `removeCompanyFromGroups()` is
the shared primitive both patches build on (drops a group entirely once
it's empty, matching what a fresh fetch would show -- `groupByValue()` in
server.js never creates an empty one either):

- **Active/Inactive** (`patchCompanyActive()`) never needs to MOVE a row
  between groups (Active/Inactive isn't a grouping dimension on any tab)
  -- either its `isActive` flag is updated in place (still qualifies for
  the current view), or the row is removed outright (no longer qualifies
  with "Show Inactive Clients" unticked).
- **Market Segment** (`patchCompanyMarketSegment()`) always moves the row,
  since THIS tab groups by that exact field -- removed from its old
  group, added to the matching group (or a brand new one, created on the
  fly, if this is the first company seen in that segment this view), then
  `data.groups` is re-sorted the same way the server itself does (count
  desc, then name) so the ORDER stays consistent with a real fetch.

Only ever patches the Market Segment tab's own cached data -- any OTHER
tab's cached data (if already loaded this session) is left stale until
its own Refresh, same tradeoff every cached tab already has. Verified
against synthetic data covering all 6 real cases (update in place, remove
with group surviving, remove with group emptied/dropped, move to an
existing group, move to a brand-new group, re-set to the same value) --
not just reasoned through, since this is exactly the kind of client-side
state mutation that's easy to get subtly wrong.

## Export CSV / Minimise All / Open All

Page-wide (all 5 tabs, not just Market Segment), three buttons in the
header after Refresh, by request:

- **Export CSV** -- exports only the groups currently EXPANDED on screen
  (and still passing the current wildcard search, same `matchesWildcard()`
  filter `render()` itself already applies) for whichever tab is active --
  "export only unminimised sections of the currently displayed tab".
  Same columns the table itself shows, plus a leading **Group** column (the
  export can span several expanded groups at once, so this is the only
  thing that keeps a row's own section visible once everything's
  flattened into one CSV). An inline status message, not a silent empty
  file, when nothing is currently expanded. Same `csvField()`
  comma/quote/newline escaping convention `@dashboard/client-contacts`'
  own CSV export already uses.
- **Minimise All** / **Open All** -- collapse/expand every group currently
  passing the search filter for the active tab at once, rather than one
  click per group.
