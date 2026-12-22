# @dashboard/helpdesk-mailbox

A dashboard page over one shared mailbox's Inbox -- started as a read-only list (Dec 2026: "First, lets create a page that displays a list of current items in the Inbox"), now extended with move-to-folder, category editing, and a "Who" assignment. Every message currently in the Inbox is shown (no cap), columns: Importance, Received (AEST), From, Who, Categories, Flag, Subject, Attached (hover for names), and Move. Open to every signed-in technician, not admin-gated.

## Files

- `graph-client.js` -- app-only Microsoft Graph access to the mailbox: `listInboxMessages()`, `setMessageCategories()`, and the move-to-folder pieces (`ALLOWED_DESTINATIONS`, `resolveDestinationFolderId()`, `moveMessageToFolder()`). Full reasoning for why this is app-only rather than the dashboard's own sign-in app's delegated Graph token is in this file's own header comment.
- `db.js` -- this package's own SQLite database (`data.db`, gitignored): an append-only `move_log` table (the audit trail of every move -- who, what, where, when; not surfaced in the UI yet, `listRecentMoves()` is there for a future "recent moves" view) and a `message_who` table (editable state, not an audit trail -- see "Who" below).
- `server.js` -- `GET /messages`, `GET /destinations` (the fixed move-destination catalog), `GET /category-colours`, `GET /categories` (the full checklist), `POST /messages/:id/move`, `POST /messages/:id/categories`, `POST /messages/:id/who`.
- `client.js` -- the page itself: a refresh button, the table (per-category colouring, Move as a row of coloured buttons with a click-anchored confirm popup, a "Set Categories" popup, a "Who" button).

## Who

By request (Dec 2026): a yellow-shaded button per row, styled like a plain name chip (e.g. "Amber") -- clicking it prompts for a name (a plain `prompt()`, not a custom popup; one short text field doesn't need more) and saves it. This is purely this dashboard's OWN bookkeeping, never written back to the mailbox via Graph -- there's no real Outlook field for "assigned technician". Stored in `db.js`'s `message_who` table, one row per message, upserted (a blank entry deletes the row rather than keeping an empty assignment). An unset row shows a dashed "+ Who" placeholder rather than a real name.

Keyed on `internetMessageId` (the RFC 5322 Message-ID header), NOT Graph's own `id` -- that one is folder-scoped (Exchange's own item identifiers change on a move; Graph returns a brand-new `id` after `/move`, by design, not a bug), which was spotted as a real problem (Dec 2026): a "Who" assignment keyed on `id` would be silently orphaned the moment that same message got moved, since move-to-folder is a feature already on this page. `internetMessageId` is part of the message's content, not its storage location, so it survives a move -- `listInboxMessages()` now selects it, `/messages` returns it, and both the Who and move requests carry it through so `move_log` captures it too, for any future email-tracking need that has to follow one message across more than one move.

`message_who` itself stays a plain current-value table (no history), but every CHANGE to it is now logged to the Activity Log too (by request, Dec 2026 -- "is setting the Who field logged in Activities? ... can we log that") -- `POST /messages/:id/who` writes an `action: 'who'` row to `db.js`'s `category_flag_log` (the same table categories/flag changes already use) alongside the actual save, so "Who: Amber → Sam" shows up in the Activity Log window the same way a categories or flag change does.

## Attached column -- what's filtered out

By request (Dec 2026): two kinds of attachment never show up in the Attached column or its hover list, via `server.js`'s own `realAttachmentNames()` --
- **Inline attachments** (Graph's `isInline: true`) -- referenced via `cid:` inside the HTML body itself (signature logos, banners), not a file a sender meant to send. This is what excludes Inky's own injected "external sender" warning banner -- excluding every inline attachment structurally, rather than name-matching Inky specifically, since Graph doesn't flag which vendor injected a given one.
- **Attachments under `MIN_ATTACHMENT_SIZE_BYTES`** (currently 3KB) -- catches small tracking pixels/icons that aren't marked inline for some reason. This cutoff is a starting guess, not confirmed correct -- if a real small legitimate attachment (a short `.txt`/`.vcf`) ever gets hidden, or noise still slips through, tune the constant in `server.js`.

## Move to folder -- the "strict guidelines"

By request (Dec 2026), move destinations are a **fixed, admin-maintained catalog**, configured by one env var (`HELPDESK_MOVE_TO_FOLDERS`, parsed by `graph-client.js`'s own `ALLOWED_DESTINATIONS`) -- never a freeform folder name, not from the client, not anywhere server-side. `POST /messages/:id/move` validates `destinationKey` against that exact list before doing anything, and the Graph call itself is driven only by the message id and that validated key. There is no code path in this package that can move a message to a folder not on the list. A move against a folder that doesn't exist in the mailbox fails loudly with a clear error; it does **not** create one.

Other decisions already made (Dec 2026, confirmed with Amber):
- **Confirm every time** -- a small click-anchored popup (not a native `confirm()`) names the email's subject and the real destination folder before every move, no "don't ask again." Its own Move button is coloured to match whichever destination button opened it.
- **Every signed-in technician** can use it -- this isn't gated to admins, same as most of this dashboard.
- **Every move is logged** to `db.js`'s own `move_log` table (who, the message id/subject/sender, which destination, when) -- one row per message, bulk moves included.
- On success the row is removed from the visible table (the message is no longer in the Inbox); on failure the buttons/checkbox re-enable and an error is shown, nothing silently retried.
- `HELPDESK_MOVE_AFTER_TICKET` (currently `"Autotask Processed"`) is reserved for the future create-ticket-from-email phase (confirmed, Dec 2026): once that's built, creating a ticket from an email auto-moves it to this one folder. Not read by any code yet -- no ticket-creation code exists.

**Bulk move** (by request, Dec 2026): a checkbox per row plus a "select all" in the header feed a bulk-action bar above the table, showing the same four destination buttons. Moving several messages at once still runs `POST /messages/:id/move` once per message, sequentially (not in parallel, and not a new bulk endpoint) -- simplest, and each move still gets its own `move_log` row. A failure partway through doesn't stop the rest; the ones that succeeded are gone from the list, and one alert reports how many (of the total selected) failed.

## Category colours

Graph doesn't return each category's own colour on the message itself, so colours come from a separate call: `graph-client.js`'s `getMasterCategories()` (`GET /outlook/masterCategories`) reads the mailbox's REAL category list, each with its real preset colour slot (`preset0`..`preset24`, or `none`). `PRESET_COLOR_HEX` maps each preset slot's documented NAME (Microsoft's own Office.js `CategoryColor` enum: `preset0`=Red, `preset1`=Orange, ... confirmed live, Dec 2026) to a hex value -- the name-to-slot mapping is real data from the mailbox; the hex per name is still a reasonable approximation, since Microsoft doesn't publish a fixed hex (the docs say rendered colour varies by Outlook client).

**This needs one more Graph permission not yet granted**: `MailboxSettings.Read` (application), on the SAME app registration already created -- just one more entry in API permissions + admin consent, no new app, no Exchange Application Access Policy change (that policy already covers this app's Graph calls against this one mailbox). Until that permission is added, every call 403s and `server.js`'s `getCategoryColours()` falls back to `HELPDESK_CATEGORY_COLOURS` -- a hand-maintained `Name=colour` env var (semicolon list, same style as the folder catalog above), originally transcribed from a screenshot before the live lookup existed. That env var still applies on top of the live result too, as a manual override for anything Graph reports with no colour (`none`). A category name absent from both sources just renders in the existing neutral pill style -- never a wrong colour.

### Action-required categories

By request (Dec 2026): a fixed subset of categories -- `HELPDESK_ACTION_CATEGORIES`, an explicit hand-maintained list naming the exact set ticked in a reference screenshot of the Set Categories popup -- get a toned-down background FILL of their own colour on the main table's pills, not just the outline every other category gets. Not inferred from the "N. " ordering prefix (it doesn't line up cleanly with this set), so it's a separate env var, not a derived rule. The fill is `color-mix(in srgb, <colour> 20%, var(--bg))`, which works the same whether `<colour>` is a hex value (the live source) or a plain CSS name like `mediumpurple` (the env fallback) -- no format-specific handling needed either way.

## Why this gets its own Entra app registration, not the dashboard's sign-in app

Voice Scheduler already uses the dashboard's own sign-in app (`AUTH_CLIENT_ID`) for **delegated** Graph access (`Calendars.ReadWrite`, via `getGraphTokenForSession()` in `packages/shell/auth.js`) -- reusing that same mechanism for mail was the first approach tried here, and was reverted (Dec 2026) once a real problem was spotted: a delegated Graph permission can't be scoped to one mailbox. Granting `Mail.Read` on the sign-in app would mean every technician's own sign-in hands that shared app a token that can read **whatever mailbox they personally have Exchange permission on** -- their own personal inbox at minimum, and any other shared mailbox they happen to have Full Access to -- not just the Helpdesk mailbox. That's a real widening of what a single shared credential set can reach, not a narrow grant, and mail is considerably more sensitive than the calendar-write Voice Scheduler already does.

So this package gets its own, separate app registration instead -- the same shape as `packages/invoice-intake`'s own mailbox access -- with `Mail.ReadWrite` (**application**, not delegated), admin-consented, and then narrowed to exactly one mailbox the only way Graph actually allows that: an Exchange Online **Application Access Policy**. `ReadWrite` rather than just `Read` is a deliberate one-time choice (confirmed with Amber, Dec 2026): the move-to-folder function in "Future phase" below is already planned, so the admin consent and Exchange policy are done once now rather than needing a second round-trip later. The dashboard's own CODE still only calls read operations today (`graph-client.js` exports no write function at all yet) -- granting the permission ahead of the feature doesn't mean the feature exists. That policy is enforced by Exchange itself, independent of any individual's own mailbox permissions -- even if this code were rewritten to ask for a different mailbox, Exchange would refuse it.

On top of that Exchange-side restriction, `graph-client.js` also enforces this **inside the dashboard's own code**: the mailbox address is read from `process.env.HELPDESK_MAILBOX` once, as a closed-over module constant, and nothing in this package takes a mailbox address as a request parameter, query string, or body field anywhere. There is no code path here that could be made to ask Graph for a different mailbox without editing this file directly -- the same "never accept the target resource from the caller" discipline `packages/voice-scheduler/server.js`'s own `create-event` route already follows for whose calendar gets written. Two independent backstops: the Exchange policy stops the credential itself from reaching any other mailbox; this stops the code from ever being asked to.

## Setup -- a checklist for the Azure/Exchange admin side

Not code this package can run itself:

1. **New Entra app registration** (Azure Portal -> App registrations -> New registration). Single tenant. No redirect URI needed (this is a client-credentials/app-only app, nothing ever signs a user in through it).
2. **API permissions** -> Add a permission -> Microsoft Graph -> **Application permissions** -> `Mail.ReadWrite` (covers both this page's read-only use today and the planned move-to-folder function -- see "Future phase" below; requested now rather than `Mail.Read` alone so there's no second admin-consent round-trip later). Then **Grant admin consent** for the tenant -- without this step every call gets a 403.
3. **Client secret**: Certificates & secrets -> New client secret. Copy the secret's **Value** immediately (not the Secret ID -- Graph's token endpoint rejects the Secret ID; this is the same mistake `packages/invoice-intake`'s own setup flagged).
4. **Exchange Application Access Policy** -- restricts this app's app-only token to exactly one mailbox, in PowerShell (Exchange Online Management module, connected as a Global/Exchange admin):
   ```powershell
   New-ApplicationAccessPolicy -AppId "<the new app's Application (client) ID>" `
     -PolicyScopeGroupId "helpdesk@ambientit.com.au" `
     -AccessRight RestrictAccess `
     -Description "Helpdesk Inbound dashboard page -- read-only, this one mailbox only"
   ```
   Confirm it with `Test-ApplicationAccessPolicy -AppId "<app id>" -Identity "helpdesk@ambientit.com.au"` (expect `AccessCheckResult: Granted`) and ideally also against a second, unrelated mailbox (expect `Denied`) to prove the restriction actually holds before relying on it.
5. **Confirm the real shared mailbox address.** `HELPDESK_MAILBOX` below is currently a placeholder (`your_helpdesk_shared_mailbox@ambientit.com.au`) -- replace it with the real address (e.g. `helpdesk@ambientit.com.au` or `support@ambientit.com.au`, whichever one is actually the Helpdesk shared mailbox).
6. Hand over the real values for every env var below.

## Set Categories

By request (Dec 2026): clicking the Categories cell opens a popup checklist of every known category (roughly 3 columns wide), pre-ticked for whichever ones are already on that message. Graph has no add/remove endpoint for a message's categories, only PATCH-the-whole-array (`graph-client.js`'s `setMessageCategories()`) -- so Save always sends back the complete set of ticked boxes, not a delta, and the popup's own pre-ticking is what makes that read as "add/remove" from the technician's point of view. Not validated against any fixed list before saving -- an arbitrary string is harmless (Graph just adds it to the mailbox's own category list if it's new).

The checklist's own source is `GET /categories`, same live-(`MailboxSettings.Read`, not yet granted)-else-env-fallback pattern as the colour mapping, but a DIFFERENT env var (`HELPDESK_CATEGORIES`) -- that one lists all 13 known real categories (including the 3 with no assigned colour), where `HELPDESK_CATEGORY_COLOURS` only ever listed the 10 that had one.

## Environment variables

See the `AZURE_HELPDESK_MAILBOX_*` / `HELPDESK_MAILBOX` / `HELPDESK_CATEGORIES` / `HELPDESK_CATEGORY_COLOURS` block in the root `.env.example`.

## Not yet built / open items

- Shows every message in the Inbox (by request, Dec 2026), not a capped recent window -- `graph-client.js`'s `listInboxMessages()` pages through all of Graph's `@odata.nextLink` results, unbounded. Worth watching if this Inbox ever grows very large: every load re-fetches everything, attachment names included, with no pagination or lazy-loading on the page itself yet.
- No sorting/filtering/search on the page itself yet.
- No "recent moves" view yet, even though `db.js`'s `move_log` is already recording everything (`listRecentMoves()` is there, just not wired to any route/UI).
- Category colours are a best-effort transcription from a screenshot (see "Category colours" above) -- worth a real double-check against Outlook's own category manager once this is in everyday use.

## Future phase (stated intent, not yet designed or built)

By request (Dec 2026): **the ability to set categories on an email**, not just display them (currently read-only -- `categories` comes straight off the message, nothing here writes it back). Genuinely open once this starts: single category or multiple at once, a picker constrained to the known list (`HELPDESK_CATEGORY_COLOURS`'s own keys, stripped of their ordering prefix for display -- see "Category colours" above) vs. free text, and whether setting a category replaces the message's existing categories or adds to them. `Mail.ReadWrite` is already in place for this (Graph's own `PATCH /messages/{id}` with a `categories` array) -- not built yet.

By request (Dec 2026): **create a ticket from an email, and attach the email to it.** This is NOT a Graph/mailbox concern -- it's Autotask (ticket creation via `@dashboard/autotask-client`, same as every other ticket-creating page here). A real, already-proven pattern for this exists in this tenant (`packages/domain-itglue-gap/job.js`'s `resolveTicketPicklists()`/`client.tickets.create()`/`POST /Tickets/{id}/Attachments`), so this isn't starting from nothing, but several things are still genuinely open and not yet decided:

- Which Queue/Ticket Type/Status/Priority (by picklist **label**, resolved to the real id at runtime, same as that existing job) a Helpdesk-Mailbox-created ticket should use. `Mail.ReadWrite` and the Exchange Application Access Policy are already in place -- Queue "Helpdesk" / Status "New" / Priority "!! SET PRIORITY" look like a good fit (confirmed defaults from that same job), but Ticket Type still needs a real answer.
- What "attach the email" means: the email's own attachments as real ticket attachments, the body copied into the ticket description, the raw `.eml` as one attachment, or some combination.
- What happens when the sender's email address doesn't match any Autotask contact -- create anyway and flag it, block and require manual creation, or let the technician pick a contact first.
- Whether creating a ticket should also move the source email (reusing the move-to-folder catalog above, once it holds real folders) or leave the mailbox untouched.

Not built yet -- no ticket-creation code exists in this package.
