# SMS

A two-pane SMS inbox/CRM: a left-hand list of conversations (by phone
number) for a recent period, a right-hand detail pane with the full
message history, client/contact linking, per-message ticket association,
internal notes, and a reply-template system with fill-in `{{tags}}`.

Sends go out through Access4's SASBOSS SMS Gateway API. Real inbound
receiving is live too, via Access4's own webhook forwarding -- see
`packages/shell/server.js`'s `handleAccess4SmsWebhook()` and this
package's own `handleInboundWebhookPayload()`.

## Why our own database, not Access4's

Access4 is used ONLY for the actual act of sending (and, eventually,
receiving) an SMS. Every conversation, message, status, client/ticket
association, note, and template lives in this page's own SQLite database
(`data.db`) -- never re-derived from Access4's own history API. Access4's
documented `Get SMS List`/`Get SMS Report` endpoints return reply
*metadata* (who replied, when, which number) but no field for the reply's
actual text in any example in their own API guide -- irrelevant here,
since this page never depends on asking Access4 for history at all.

## How real texts come in

Access4's own `forwardToUrl`/`forwardToUrlValue` fields (set per-send,
with `#json` appended so Access4 posts JSON rather than its default GET
query-param callback) push a reply straight to a webhook this server
controls -- no mailbox/Microsoft Graph app needed. That webhook route is
registered in `packages/shell/server.js` (`handleAccess4SmsWebhook()`)
BEFORE this dashboard's Microsoft tenant SSO (`app.use(requireAuth)`),
since Access4's server-to-server POST can't do an interactive Microsoft
login -- secured with its own shared secret (`ACCESS4_SMS_WEBHOOK_SECRET`)
instead. Every inbound message, real or otherwise, goes through one
function, `recordInboundMessage()` in `db.js`; the webhook's own
`handleInboundWebhookPayload()` is its only caller now -- the earlier
manual "Simulate Reply" stand-in was removed once this was confirmed
working.

## Data model (`db.js`)

- `conversations` -- one row per phone number. `company_id`/`contact_id`
  are optional (a conversation can exist with no client link at all, e.g.
  a one-off text to a raw number -- link it later). `status` is a
  staff-chosen resolution label (New/Awaiting Reply/Replied -- SMS/
  Replied -- Email/Replied -- Phone Call/Ticket Logged/Escalated/No
  Action Needed/Opted Out/Closed); `has_unread` is a separate, auto-managed
  notification flag (set on any inbound message, cleared when the
  conversation is opened) -- kept apart from `status` on purpose.
  `do_not_contact` gates the compose box.
- `messages` -- one row per SMS, inbound or outbound. `ticket_number` is
  stored PER MESSAGE, not per conversation -- one phone number's history
  can span many separate issues over time. The "Copy from Previous
  Message" button (`GET /conversations/:id/previous-ticket`) fills the
  ticket field with whatever the most recent message on that same
  conversation had, a one-click carry-forward rather than retyping it.
  `is_logged_manually` marks a message entered via the old manual inbound
  stand-in (removed now that the real webhook works) -- kept on existing
  rows so history stays honest about provenance.
- `notes` -- internal staff commentary per conversation, separate from the
  real SMS thread. Can carry its own `ticket_number`, same as a message.
- `templates` -- saved reply text containing `{{TagName}}` placeholders
  (e.g. `{{ContactName}}`, `{{TicketNumber}}`, `{{AppointmentTime}}`).
  Send is disabled while any `{{tag}}` remains in the compose box; known
  tags (contact/company name, ticket number) are pre-suggested on their
  own clickable chip, but still require a click to apply -- nothing is
  silently substituted straight into the message.

## API

- `GET /conversations?days=90&q=` -- list, filtered to the window and
  (optionally) a search term matched against company name, contact name,
  phone number, or any message's own ticket number.
- `GET /conversations/:id` -- full detail (conversation + every message +
  every note).
- `POST /conversations` -- `{ phoneNumber, companyId?, companyName?,
  contactId?, contactName? }` -- creates a conversation for a raw number,
  client link optional.
- `POST /conversations/:id/mark-read`, `PATCH /conversations/:id` (status/
  doNotContact/assignedTo), `POST`/`DELETE .../link-client`, `GET
  .../previous-ticket`, `POST .../notes`.
- `POST /conversations/:id/send` -- `{ body, ticketNumber? }`. Sends a
  real "quick SMS" through Access4 (`messageSubType: 'quick-sms'`,
  `campaignType: 'transactional'`) and logs the attempt into this
  conversation's own history either way -- a not-yet-working Access4
  account just logs as a failed send, it never blocks the rest of the
  page.
- `GET /ticket-lookup?number=` -- validates a typed ticket number against
  real Autotask tickets (`listAll(client.tickets, [{op:'eq',
  field:'ticketNumber', value}])`, the same idiom used by Accrued Time/
  Workshop/Goods Received) and also resolves its `ticketUrl` -- used both
  by the compose panel and by the thread's own clickable ticket pills
  (message and note bubbles alike), resolved at click time rather than
  up front since the ticket number is free text, not a stored id.
- `GET /company-search?q=`, `GET /companies/:id/contacts` -- the "Link to
  Client" picker's own two-step search (company, then that company's
  contacts).
- `GET/POST /templates`, `PUT`/`DELETE /templates/:id`.

## Setup

1. **IP whitelisting.** Ask your Access4 representative to whitelist
   wherever this dashboard server's outbound requests actually come from.
   (Earlier versions of this doc said IP whitelisting was the *only* gate
   Access4 applies -- Access4 support corrected that on 2026-12-04: see
   below.)
2. **Auth.** Every real API call also needs `X-Token`/`X-API-User`
   headers. `X-API-User` is just the API user below; `X-Token` comes from
   a separate token endpoint (`GET https://api.sasboss.com.au/token/
   ?apiUser=...&apiPass=...`) that Access4 says expires 3 hours after
   issue -- `server.js`'s `getAccess4Token()` fetches and caches it,
   refreshing a few minutes early so a send never races an expiring token.

   **Unverified:** Access4 support didn't say which JSON field the token
   comes back under. `getAccess4Token()` checks a few likely names and
   logs the full raw response either way -- check the server log against
   a real send once credentials are in place, and correct the field name
   in `getAccess4Token()` if the one it picked turns out wrong.
3. **Service/number ids and API credentials** in `.env`:

   ```
   ACCESS4_SMS_SERVICE_ID=your_service_id
   ACCESS4_SMS_DID_NUMBER_ID=your_did_number_id
   ACCESS4_SMS_API_USER=your_api_user
   ACCESS4_SMS_API_PASS=your_api_pass
   ```

   `ACCESS4_SMS_BASE_URL` (default `https://api.sasboss.com.au:10000`) and
   `ACCESS4_SMS_TOKEN_URL` (default `https://api.sasboss.com.au/token/`)
   are both optional overrides. `ACCESS4_SMS_DID_NUMBER_ID` was a first
   guess at first build (the account's own sending number) -- if a real
   send fails, Access4's own error message (shown on the message bubble in
   the thread) is the first thing to check.

## Explicitly out of scope for now

- Writing SMS content into Autotask tickets.
- Clicking a client's phone number anywhere else on the dashboard to jump
  here.
- Automatic phone-number-to-Autotask-contact matching -- Autotask's
  `phone`/`mobilePhone` fields are only ever used for display elsewhere on
  this dashboard, never queried, and the stored formatting (spaces/dashes)
  makes a reliable digit-match genuinely uncertain. Client/contact linking
  is manual (search-and-pick) for now.
