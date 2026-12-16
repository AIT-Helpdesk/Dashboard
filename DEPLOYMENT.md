# Deploying to the Windows Server cloud box

One-time move from local (`http://localhost:3000`) to `https://dashboard.ambientit.com.au` on the cloud server, reached via RDP. Do these roughly in order -- DNS needs a head start since it has to propagate before Caddy can issue a certificate.

## 0. DNS (do this first -- it needs time to propagate)

At whatever manages DNS for `ambientit.com.au`, add an **A record**: `dashboard` -> the cloud server's public IPv4 address. Give it a few minutes to propagate before step 6.

## 1. Get the code onto the server

From your local machine, `autotask-dashboard-deploy.zip` (in `C:\Users\AmberWorth\Claude\`) already has everything except `node_modules`, `.git`, and `.env` -- those get rebuilt/recreated fresh on the server. Copy it over:

- RDP in, then on your **local** machine right-click the zip -> Copy, switch to the RDP window, paste it onto the server's desktop (or wherever). RDP's clipboard carries files, not just text.
- Unzip it to e.g. `C:\apps\autotask-dashboard\` (Right-click -> Extract All).

## 2. Install prerequisites on the server

In an elevated PowerShell on the server:

```powershell
winget install OpenJS.NodeJS.LTS
```

If `winget` isn't available on this Windows Server edition, grab the LTS MSI directly from https://nodejs.org/en/download and run it. Confirm afterwards with a new PowerShell window:

```powershell
node -v   # should print v20.x or later
npm -v
```

## 3. Install dependencies

The `autotask-node` package lives on GitHub Packages, so `npm install` needs a GitHub personal access token (`read:packages` scope, `wyre-technology` org) in the environment -- same as the local Setup step in `README.md`:

```powershell
cd C:\apps\autotask-dashboard
$env:NPM_GITHUB_TOKEN = "ghp_your_token_here"
npm install
```

## 4. Create `.env` on the server

Create `C:\apps\autotask-dashboard\.env` (this file is never in the zip -- create it fresh here, don't copy your local one over RDP). Same Autotask credentials as local, but with production auth values:

```
AUTOTASK_USERNAME=...
AUTOTASK_SECRET='...'
AUTOTASK_INTEGRATION_CODE=...
PORT=3000

AUTH_CLIENT_ID=36cf5569-a3ba-44ff-b717-17c3ad5dbe48
AUTH_CLIENT_SECRET='...same secret value as local, or a fresh one from Entra...'
AUTH_TENANT_ID=98e99583-19c9-4ea4-887e-3e890be9bc70
APP_BASE_URL=https://dashboard.ambientit.com.au
SESSION_SECRET='generate a NEW random string here -- don't reuse the local one'
AUTH_ALLOWED_USERS=
```

Reusing the same Entra app registration (`36cf5569-...`) is simplest -- one place to manage, and you add a second redirect URI for it in the next step rather than creating a whole new app.

Generate a fresh `SESSION_SECRET` on the server itself:

```powershell
$bytes = New-Object byte[] 32
(New-Object System.Security.Cryptography.RNGCryptoServiceProvider).GetBytes($bytes)
($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
```

## 5. Add the production redirect URI in Entra

App registration `36cf5569-a3ba-44ff-b717-17c3ad5dbe48` -> **Authentication** -> Web platform -> **Add URI**:

```
https://dashboard.ambientit.com.au/auth/callback
```

Keep the `http://localhost:3000/auth/callback` one too if you still want to test locally sometimes -- an app registration can hold multiple redirect URIs. Save.

## 6. Install Caddy (reverse proxy + automatic HTTPS)

Caddy gets you a real Let's Encrypt certificate for the domain with almost no config, and proxies to the Node app running on `127.0.0.1:3000` (which, since the localhost-only binding change, is no longer reachable from outside at all except through Caddy).

```powershell
mkdir C:\caddy
# Download the Windows amd64 build from https://caddyserver.com/download and save as C:\caddy\caddy.exe
```

Create `C:\caddy\Caddyfile`:

```
dashboard.ambientit.com.au {
    reverse_proxy 127.0.0.1:3000
}
```

Test it manually first (leave this PowerShell window open):

```powershell
cd C:\caddy
.\caddy.exe run
```

Visit `https://dashboard.ambientit.com.au` from another machine -- Caddy should obtain the certificate automatically and you should see the Microsoft sign-in redirect. `Ctrl+C` to stop once confirmed; the next step makes it permanent.

## 7. Firewall

The cloud provider's network security group / firewall needs inbound **TCP 80 and 443** open (80 for the Let's Encrypt challenge and HTTP->HTTPS redirect, 443 for the app itself). Port 3000 should **not** be opened externally -- Node only listens on `127.0.0.1` now, so it's unreachable from outside even if 3000 were opened, but there's no reason to open it regardless.

## 8. Run both as Windows services (survive reboot and RDP logoff)

Without this, both processes die the moment you close the RDP session. [NSSM](https://nssm.cc/download) wraps any exe as a proper Windows service:

```powershell
# Extract nssm.exe somewhere, e.g. C:\nssm\nssm.exe, then:

C:\nssm\nssm.exe install AmbientDashboard "C:\Program Files\nodejs\node.exe" "server.js"
C:\nssm\nssm.exe set AmbientDashboard AppDirectory "C:\apps\autotask-dashboard\packages\shell"
C:\nssm\nssm.exe set AmbientDashboard Start SERVICE_AUTO_START

C:\nssm\nssm.exe install AmbientCaddy "C:\caddy\caddy.exe" "run --config C:\caddy\Caddyfile"
C:\nssm\nssm.exe set AmbientCaddy AppDirectory "C:\caddy"
C:\nssm\nssm.exe set AmbientCaddy Start SERVICE_AUTO_START

Start-Service AmbientDashboard
Start-Service AmbientCaddy
```

Check both came up:

```powershell
Get-Service AmbientDashboard, AmbientCaddy
```

## 9. Verify

Visit `https://dashboard.ambientit.com.au` from a machine that isn't the server itself. You should land on Microsoft sign-in, and land back on the dashboard signed in afterward -- same flow as the local `localhost:3000` test, just on the real domain.

## Setting up the Autotask -> Strety automation (Windows Task Scheduler)

A separate one-time setup, additional to steps 0-9 above -- automatically syncs Autotask ticket counts into Strety Helpdesk Task Tracker scorecards on a schedule, using its own limited-access Strety connection (see `packages/strety-autotask-sync`'s own README for the full story: why it's a separate connection, what each metric's criteria is, the `409`/`PATCH` upsert behavior, etc.). Do this once the main dashboard is already deployed and running.

### 1. Create the automation's own `.env`

`packages/strety-autotask-sync/.env` is never in a `git pull` (gitignored, like the main `.env`) -- create it fresh on the server:

```
STRETY_AUTOMATION_CLIENT_ID=...
STRETY_AUTOMATION_CLIENT_SECRET=...
```

### 2. Add the production redirect URI in Strety

The automation's Strety OAuth app needs `https://dashboard.ambientit.com.au/auth/strety-automation/callback` added to its allowed redirect URIs -- confirmed Strety validates this exactly, not loosely (a mismatch fails with "The requested redirect uri is malformed or doesn't match client redirect URI"). Already done if this was added when the app was first created (see the package's own README).

### 3. Pull and restart

The new automation routes and the `@dashboard/strety-autotask-sync` package only take effect after a restart, same as any other code change -- but this particular update DOES need `npm install` (unlike most), since it's a brand-new workspace package that has to be linked:

```powershell
cd C:\apps\autotask-dashboard-git
git checkout -- packages/shell/nav-layout.json
git pull
npm install
Restart-Service AmbientDashboard
```

### 4. Connect the automation, once, via a real browser

Visit `https://dashboard.ambientit.com.au/auth/strety-automation/connect`, signed into the dashboard, and log in as the limited-access Strety account (not your own) to approve it. This writes `packages/strety-autotask-sync/.tokens.json` on the server -- separate from local's own copy of that file, and separate from the main dashboard connection's own token file.

### 5. Create the scheduled task

Runs `sync.js` every 30 minutes, **4pm-9pm only** (by request -- originally hourly 8am-6pm, changed later; Autotask ticket counts don't need syncing outside real working hours), logging its output (`sync.js`'s own `[OK]`/`[FAILED]` detail per metric -- Task Scheduler's own history only shows a numeric exit code, not that detail, so redirecting to a real log file is the only way to actually diagnose a failed run later):

```powershell
New-Item -ItemType Directory -Force -Path C:\apps\autotask-dashboard-git\logs | Out-Null

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\strety-autotask-sync\sync.js > logs\strety-autotask-sync.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"

# Daily trigger starting 4pm, repeating every 30 minutes for a 5-hour
# window -- fires at 4:00, 4:30, 5:00, ... 9:00pm (11 runs/day, last one
# exactly at 9pm; RepetitionDuration is inclusive of the occurrence that
# lands exactly on its own boundary). Native Task Scheduler support for
# "every N minutes, but only within a daily clock-time window" -- no
# separate script-side time check needed in sync.js itself.
#
# CONFIRMED (the hard way, against a real production task) that
# New-ScheduledTaskTrigger -Daily does NOT accept -RepetitionInterval/
# -RepetitionDuration as direct parameters -- combining them throws
# "New-ScheduledTaskTrigger : Parameter set cannot be resolved using the
# specified named parameters" (those two only belong to the -Once
# parameter set). The trigger object DOES still support a Repetition
# pattern regardless of type (it's a real Task Scheduler feature, visible
# in the GUI too) -- just not settable via this cmdlet's -Daily branch.
# Setting $trigger.Repetition.Interval/.Duration directly afterward looked
# like it worked (no error) but silently did NOT persist -- re-reading the
# registered task back showed blank Interval/Duration. What DOES work:
# build a real repetition pattern the ONE way the cmdlet actually supports
# (a -Once trigger, which is only used to harvest its .Repetition object,
# thrown away otherwise) and assign that WHOLE object onto the real Daily
# trigger, rather than mutating individual leaf properties on it.
$trigger = New-ScheduledTaskTrigger -Daily -At 4pm
$repeatSource = New-ScheduledTaskTrigger -Once -At 4pm -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Hours 5)
$trigger.Repetition = $repeatSource.Repetition

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientStretyAutotaskSync" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Every 30 min, 4pm-9pm: sync Autotask ticket counts into Strety Helpdesk Task Tracker scorecards"
```

Runs as SYSTEM by default (no `-User` specified) -- fine here, since it only needs filesystem access to its own package folder and outbound HTTPS, nothing more privileged. The log is overwritten each run, not appended (`>` not `>>`) -- Strety's own check-in `context` notes are already the real audit trail of every value actually written, so this log is only for diagnosing a failed run, not a permanent record; unbounded growth wasn't worth it. Switch to `>>` if you want history instead.

**Changing an already-registered task's schedule later** (rather than a fresh setup): confirmed `Set-ScheduledTask -Trigger` does NOT reliably swap a trigger's TYPE in place (tried it against the real task -- the old `-Once`-with-repetition trigger stayed exactly as it was, no error, just silently unchanged). Unregister and re-register instead:

```powershell
Unregister-ScheduledTask -TaskName "AmbientStretyAutotaskSync" -Confirm:$false

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\strety-autotask-sync\sync.js > logs\strety-autotask-sync.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"
$trigger = New-ScheduledTaskTrigger -Daily -At 4pm
$repeatSource = New-ScheduledTaskTrigger -Once -At 4pm -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Hours 5)
$trigger.Repetition = $repeatSource.Repetition
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientStretyAutotaskSync" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Every 30 min, 4pm-9pm: sync Autotask ticket counts into Strety Helpdesk Task Tracker scorecards"

# Verify: TriggerType MSFT_TaskDailyTrigger, StartBoundary ...T16:00:00,
# Repetition Interval PT30M / Duration PT5H / StopAtDurationEnd True.
$t = (Get-ScheduledTask -TaskName "AmbientStretyAutotaskSync").Triggers
$t.CimClass.CimClassName
$t.StartBoundary
$t.Repetition | Format-List *
```

**Confirmed real gotcha**: running the `Unregister-ScheduledTask` line and the `Register-ScheduledTask` block as two SEPARATE steps (rather than the one paste above) risks ending up with no task registered at all if anything interrupts the session in between (a copy-paste that only grabbed the Unregister line, a terminal closed partway through, ...) -- `Get-ScheduledTask -TaskName "AmbientStretyAutotaskSync"` then fails outright with `CmdletizationQuery_NotFound_TaskName` rather than showing the old schedule. Always re-run the `Get-ScheduledTask` verify block immediately after re-registering to confirm it actually exists, not just that the commands didn't visibly error.

This dashboard previously ran the sync **24/7** (`-RepetitionDuration (New-TimeSpan -Days 3650)`, ~10 years, off a `-Once -At (Get-Date)` trigger rather than a daily one) -- `-RepetitionDuration (New-TimeSpan -Days 3650)`, not `[TimeSpan]::MaxValue`, is still the right move if you ever DO want round-the-clock repetition again: confirmed against a real run `MaxValue` is too large to serialize into Task Scheduler's own XML duration format and gets rejected outright (`Register-ScheduledTask : The task XML contains a value which is incorrectly formatted or out of range`). A large-but-finite duration is the standard workaround for "repeat indefinitely" -- 10 years is far longer than this box will run unattended before someone touches it again anyway.

### 6. Verify it actually works before waiting for the first real run

```powershell
Start-ScheduledTask -TaskName "AmbientStretyAutotaskSync"
Start-Sleep -Seconds 15
Get-ScheduledTaskInfo -TaskName "AmbientStretyAutotaskSync"   # LastTaskResult: 0 means success
Get-Content C:\apps\autotask-dashboard-git\logs\strety-autotask-sync.log
```

## Setting up the Contract Checks Ingram sync (Windows Task Scheduler)

Runs the same `runSync()` the Contract Checks page's own "Check IM for More" button calls, once a day, unattended -- so the orders list is already current before anyone opens the page. No separate `.env`/connect step needed, unlike the Strety automation above -- `packages/contract-checks/sync.js` reuses the main dashboard's own already-configured Autotask/Ingram credentials (it loads the root `.env`, same file `server.js` does), so this is just a scheduled run of a script that already works today, confirmed with a real standalone run (`node packages\contract-checks\sync.js`, exit code 0, "Synced N new, refreshed N outstanding, N new terminations"). Do this once the main dashboard is already deployed and running.

### 1. Create the scheduled task

```powershell
New-Item -ItemType Directory -Force -Path C:\apps\autotask-dashboard-git\logs | Out-Null

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\contract-checks\sync.js > logs\contract-checks-sync.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"

$trigger = New-ScheduledTaskTrigger -Daily -At 6am

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientContractChecksSync" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Daily: pull new/changed Ingram Micro orders into Contract Checks (same as its own Check IM for More button)"
```

Runs as SYSTEM by default (no `-User` specified), same reasoning as the Strety automation's own task above -- only needs filesystem access to its own package folder and outbound HTTPS. The log is overwritten each run (`>` not `>>`) -- `data.db` is the real durable record of what was synced; the log is only for diagnosing a failed run. Pick a time that suits the business day (6am here, so the list is current before anyone's at a desk) -- change `-At` to taste.

### 2. Verify it actually works before waiting for the first real run

```powershell
Start-ScheduledTask -TaskName "AmbientContractChecksSync"
Start-Sleep -Seconds 15
Get-ScheduledTaskInfo -TaskName "AmbientContractChecksSync"   # LastTaskResult: 0 means success
Get-Content C:\apps\autotask-dashboard-git\logs\contract-checks-sync.log
```

**Changing the schedule later**: same real gotcha as the Strety automation above applies -- `Set-ScheduledTask -Trigger` doesn't reliably swap a trigger in place, so unregister and re-register together as one paste, then re-run the `Get-ScheduledTask` verify step immediately to confirm it actually exists:

```powershell
Unregister-ScheduledTask -TaskName "AmbientContractChecksSync" -Confirm:$false

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\contract-checks\sync.js > logs\contract-checks-sync.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"
$trigger = New-ScheduledTaskTrigger -Daily -At 6am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientContractChecksSync" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Daily: pull new/changed Ingram Micro orders into Contract Checks (same as its own Check IM for More button)"

Get-ScheduledTask -TaskName "AmbientContractChecksSync"
```

## Setting up the Invoice Intake automation (Windows Task Scheduler)

Runs `packages/invoice-intake/ingest.js` (its own `runIngest()`) every 15 minutes, all day, unattended -- watches `Invoices-IN@ambientit.com.au` and files qualifying invoice/receipt attachments into SharePoint with no human step in between. No separate `.env`/connect step needed, same reasoning as Contract Checks' sync above -- `ingest.js` loads the root `.env` directly (see `packages/invoice-intake/README.md` for which `AZURE_INVOICE_INTAKE_*`/`AZURE_INVOICE_INTAKE_SP_*`/`AZURE_OPENAI_INVOICE_*` values need to be real first -- that package's own README "Phase A" is the infra checklist to confirm done before this task is registered). Do this once the main dashboard is already deployed and running.

`@dashboard/invoice-intake` is a brand-new workspace package (same situation as `tc-elite-rollout`/`strety-autotask-sync` when each was first added) -- run `npm install` after pulling, even if you'd normally judge it unnecessary for a given update, so it's actually linked before the scheduled task tries to run it.

### 1. Create the scheduled task

A `-Daily` trigger whose own `Repetition` is overridden from a throwaway `-Once` trigger's `Repetition` object -- same two-step dance the Strety automation's own task above uses for its 30-minute repeat, just spanning the whole day here (15 minutes, ~23h45m) rather than a business-hours window, since the brief has no stated time restriction:

```powershell
New-Item -ItemType Directory -Force -Path C:\apps\autotask-dashboard-git\logs | Out-Null

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\invoice-intake\ingest.js > logs\invoice-intake.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"

$trigger = New-ScheduledTaskTrigger -Daily -At 12:00am
$repeatSource = New-ScheduledTaskTrigger -Once -At 12:00am -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Hours 23.75)
$trigger.Repetition = $repeatSource.Repetition

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientInvoiceIntake" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Every 15 min, all day: file invoice/receipt email attachments into SharePoint (Invoice Intake)"
```

Runs as SYSTEM by default (no `-User` specified), same reasoning as every other scheduled job above -- only needs filesystem access to its own package folder and outbound HTTPS. The log is overwritten each run (`>` not `>>`) -- `invoice-intake-state.json` (gitignored) is the real durable record of what's been processed; the log is only for diagnosing a failed run.

### 2. Verify it actually works before waiting for the first real run

```powershell
Start-ScheduledTask -TaskName "AmbientInvoiceIntake"
Start-Sleep -Seconds 15
Get-ScheduledTaskInfo -TaskName "AmbientInvoiceIntake"   # LastTaskResult: 0 means success
Get-Content C:\apps\autotask-dashboard-git\logs\invoice-intake.log
```

**Changing the schedule later**: same real gotcha as every job above -- `Set-ScheduledTask -Trigger` doesn't reliably swap a trigger in place, so unregister and re-register together as one paste, then re-run the `Get-ScheduledTask` verify step immediately to confirm it actually exists:

```powershell
Unregister-ScheduledTask -TaskName "AmbientInvoiceIntake" -Confirm:$false

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\invoice-intake\ingest.js > logs\invoice-intake.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"
$trigger = New-ScheduledTaskTrigger -Daily -At 12:00am
$repeatSource = New-ScheduledTaskTrigger -Once -At 12:00am -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Hours 23.75)
$trigger.Repetition = $repeatSource.Repetition
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientInvoiceIntake" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Every 15 min, all day: file invoice/receipt email attachments into SharePoint (Invoice Intake)"

Get-ScheduledTask -TaskName "AmbientInvoiceIntake"
```

## Setting up the Domain / IT Glue Gaps weekly job (Windows Task Scheduler)

`@dashboard/domain-itglue-gap` (see its own README for the full writeup) finds
TPP Wholesale domains missing from IT Glue and raises/updates one Autotask
ticket -- previously run manually only, by request ("build it as a single
command... but do not build a scheduler yet"); now being wired up, same
mechanism every other scheduled job above uses.

Weekly, not daily -- the brief's own cadence, and there's no reason to spend
an Autotask ticket-note write every day for data that changes slowly (new TPP
domains, IT Glue entries) -- Monday 6am chosen to match Contract Checks' own
reasoning (current before anyone's at a desk, and a Monday-morning summary
gives the week to action it); change `-DaysOfWeek`/`-At` to taste.

### 1. Create the scheduled task

```powershell
New-Item -ItemType Directory -Force -Path C:\apps\autotask-dashboard-git\logs | Out-Null

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\domain-itglue-gap\run.js > logs\domain-itglue-gap.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"

$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At 6am

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientDomainItGlueGapSync" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Weekly, Monday 6am: find TPP Wholesale domains missing from IT Glue and raise/update the Autotask ticket"
```

Runs as SYSTEM by default (no `-User` specified), same reasoning as every
other scheduled job above -- only needs filesystem access to its own package
folder and outbound HTTPS. The log is overwritten each run (`>` not `>>`) --
`data.db` (per-domain state) and `last-run.json` are the real durable record
of what happened; the log is only for diagnosing a failed run. This runs
`run.js` WITHOUT `--dry-run` -- it really does create/update the real
Autotask ticket each week.

### 2. Verify it actually works before waiting for the first real run

```powershell
Start-ScheduledTask -TaskName "AmbientDomainItGlueGapSync"
Start-Sleep -Seconds 30
Get-ScheduledTaskInfo -TaskName "AmbientDomainItGlueGapSync"   # LastTaskResult: 0 means success
Get-Content C:\apps\autotask-dashboard-git\logs\domain-itglue-gap.log
Get-Content C:\apps\autotask-dashboard-git\packages\domain-itglue-gap\last-run.json
```

**Changing the schedule later**: same real gotcha as every job above --
`Set-ScheduledTask -Trigger` doesn't reliably swap a trigger in place, so
unregister and re-register together as one paste, then re-run the
`Get-ScheduledTask` verify step immediately to confirm it actually exists:

```powershell
Unregister-ScheduledTask -TaskName "AmbientDomainItGlueGapSync" -Confirm:$false

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\domain-itglue-gap\run.js > logs\domain-itglue-gap.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At 6am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientDomainItGlueGapSync" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Weekly, Monday 6am: find TPP Wholesale domains missing from IT Glue and raise/update the Autotask ticket"

Get-ScheduledTask -TaskName "AmbientDomainItGlueGapSync"
```

## Setting up the Morning Pulse sync (Windows Task Scheduler)

`@dashboard/morning-pulse` (see its own README) is a brand-new workspace
package -- run `npm install` after pulling, even if you'd normally judge it
unnecessary for a given update, so it's actually linked before the
scheduled task tries to run it. Unlike every job above, this one needs no
`.env` of its own and no one-time OAuth connect step -- it reuses the
dashboard's existing `DATTO_API_KEY`/`DATTO_API_SECRET`/`DATTO_API_URL`
from the repo-root `.env` (the same ones `@dashboard/datto-rmm`'s own page
already uses), which is already in place on production.

Daily, early morning -- the page only ever shows the last scheduled run
(see the README's "How it runs"), so this has to land before the team's
own morning starts. 6am chosen to be well clear of the overnight window the
report itself covers (previous day 18:00 AEST onward); change `-At` to
taste.

### 1. Create the scheduled task

```powershell
New-Item -ItemType Directory -Force -Path C:\apps\autotask-dashboard-git\logs | Out-Null

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\morning-pulse\run.js > logs\morning-pulse.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"

$trigger = New-ScheduledTaskTrigger -Daily -At 6am

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientMorningPulse" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Daily 6am: Datto RMM overnight briefing for the Morning Pulse dashboard page"
```

Runs as SYSTEM by default (no `-User` specified), same reasoning as every
other scheduled job above. The log is overwritten each run (`>` not `>>`)
-- `last-run.json` is the real durable record the dashboard page reads; the
log is only for diagnosing a failed run.

### 2. Verify it actually works before waiting for the first real run

```powershell
Start-ScheduledTask -TaskName "AmbientMorningPulse"
Start-Sleep -Seconds 20
Get-ScheduledTaskInfo -TaskName "AmbientMorningPulse"   # LastTaskResult: 0 means success
Get-Content C:\apps\autotask-dashboard-git\logs\morning-pulse.log
Get-Content C:\apps\autotask-dashboard-git\packages\morning-pulse\last-run.json
```

Then open the Morning Pulse page itself and confirm it renders the same
report, not "No run yet".

**Changing the schedule later**: same real gotcha as every job above --
`Set-ScheduledTask -Trigger` doesn't reliably swap a trigger in place, so
unregister and re-register together as one paste, then re-run the
`Get-ScheduledTask` verify step immediately to confirm it actually exists:

```powershell
Unregister-ScheduledTask -TaskName "AmbientMorningPulse" -Confirm:$false

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument '/c node packages\morning-pulse\run.js > logs\morning-pulse.log 2>&1' `
  -WorkingDirectory "C:\apps\autotask-dashboard-git"
$trigger = New-ScheduledTaskTrigger -Daily -At 6am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "AmbientMorningPulse" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Daily 6am: Datto RMM overnight briefing for the Morning Pulse dashboard page"

Get-ScheduledTask -TaskName "AmbientMorningPulse"
```

## One-time data sync -- product_mappings' real Microsoft SKU GUIDs

Needed once, the first deploy after this was added (not part of the normal "Updating later" flow below -- `git pull` brings the CODE change, `db.js`'s own `migrateAddMsSkuId()` adds the empty COLUMN automatically on next start, but the real per-row DATA (every SKU's actual `ms_sku_id`, a few corrected/new rows) only exists in this chat session and has to be applied by hand, same reasoning as every other real per-environment `data.db` on this dashboard):

```powershell
cd C:\apps\autotask-dashboard-git\packages\contract-checks
node apply-product-mapping-sku-updates.js
```

Safe to run more than once (every step is idempotent -- see the script's own header comment). Restart `AmbientDashboard` afterward if it was already running.

## Updating later

The project now has a real git remote (`AIT-Helpdesk/Dashboard` on GitHub, cloned at `C:\apps\autotask-dashboard-git` on the server), so updates are just:

```powershell
cd C:\apps\autotask-dashboard-git
git checkout -- packages/shell/nav-layout.json package-lock.json   # discard local-only changes to these two -- see below
git pull
npm install          # only if dependencies changed
Restart-Service AmbientDashboard
```

**Why the `git checkout` line, every time**: two files reliably drift out of sync with git on their own, for two different reasons, and either one blocks `git pull` outright ("Your local changes to the following files would be overwritten by merge... Aborting") if left uncommitted:

- `packages/shell/nav-layout.json` (the sidebar layout) can be edited directly on the server via its own `localhost:3000` (see README.md "Deploying the sidebar layout"). If that's happened since the last deploy, the file has local changes uncommitted.
- `package-lock.json` can end up with a local diff purely from running `npm install` on the server -- a different OS/npm version than wherever the committed lockfile was last generated can normalize/reorder it slightly, with no real dependency change involved. Confirmed against a real deploy: this alone was enough to abort a `git pull`.

**A third, related gotcha -- untracked runtime files, not just local changes to tracked ones**: every tabbed page (`ticket-info-tabs`, `client-info-tabs`, `client-financials-tabs`, `licensing-tabs`, `contract-mgmt-tabs`, and any future one from Tab Page Builder) can write its own `help-text.json` (admin-edited Help tab notes) and `permanent-tabs.json` (admin-made-permanent tabs) directly from the live site, the same way `nav-layout.json` can. Unlike `nav-layout.json`, these usually don't exist in git at all for a given page (nothing seeds them by default) -- so if an admin adds notes or makes a tab permanent on the *server* before that page's starter content is ever committed from a dev machine, `git pull` fails differently: not "local changes to a tracked file" but **"The following untracked working tree files would be overwritten by merge"**, since git won't silently clobber a file it never tracked in the first place. Confirmed against a real deploy (`packages/ticket-info-tabs/help-text.json`).

Fix, once you've confirmed (open that page's Help tab on the live site) whether the existing content is worth keeping:
- **Not worth keeping**: delete it, then pull.
  ```powershell
  Remove-Item packages/<page-id>/help-text.json -Force   # or permanent-tabs.json
  git pull
  ```
- **Worth keeping**: copy it aside first, pull (which brings in git's own version, if any), then decide whether to merge the two by hand.
  ```powershell
  Copy-Item packages/<page-id>/help-text.json packages/<page-id>/help-text.json.server-backup
  Remove-Item packages/<page-id>/help-text.json -Force
  git pull
  ```

Running `git checkout -- <path>` on both first always resolves this ahead of time (a no-op if there are no local changes, a clean discard if there are), so `git pull` never has anything to fail on. Deliberate for `nav-layout.json`, by request -- git is the source of truth for that file, any layout change made only on the server and never committed is expected to be lost on the next deploy. Just a practical necessity for `package-lock.json` -- its local drift is never a real deliberate edit worth keeping.

**A real incident from this exact gotcha, and the one-time fix**: `packages/shell/page-help-text.json` (the dashboard-wide Help button's own admin-authored text, `registry.js`'s `readPageHelpText()`/`writePageHelpText()`) was, for a while, a TRACKED file -- unlike the per-tab `help-text.json` files above, which correctly never got committed. Every notes edit made directly on production's own Help popup put this file in the exact same state as `nav-layout.json` above (local changes to a tracked file), and following the same `git checkout -- ... ; git pull` habit documented here discarded real, un-backed-up production content -- everything Amber had typed into several pages' Help popups, gone, with no copy in git (since it was never committed from anywhere) and no copy anywhere else. It's now in `.gitignore`, so this exact loss can't happen again -- but landing that fix on a production box that still has real local content in the tracked file needs one careful one-time pull, not the usual `git checkout -- ...` reflex (which would just repeat the same loss one last time):

```powershell
cd C:\apps\autotask-dashboard-git
Copy-Item packages/shell/page-help-text.json packages/shell/page-help-text.json.server-backup   # back up whatever's really there FIRST
git checkout -- packages/shell/nav-layout.json package-lock.json packages/shell/page-help-text.json   # discard the OLD tracked copy so `git pull` can proceed -- safe now, it's backed up
git pull                                                                                              # brings in the .gitignore entry + removes the file from tracking
Copy-Item packages/shell/page-help-text.json.server-backup packages/shell/page-help-text.json -Force  # restore the real content -- now untracked, so this is final, no future pull will touch it again
npm install
Restart-Service AmbientDashboard
```

## Deploying TC Elite Rollout (first-time)

A separate one-time step, additional to the "Updating later" routine above, needed the first time `packages/tc-elite-rollout` lands on production. Two things about this page don't fall out of the ordinary update flow:

### 1. Confirm production's Node version first -- a hard blocker if it fails

This page's datastore is node's own built-in **`node:sqlite`** (`DatabaseSync`), which needs **Node >=22.5**. The original install step earlier in this doc only asked for "v20.x or later" -- if the server is still on an older Node 20 LTS install, the dashboard will throw the moment this code loads, not just this one page.

```powershell
node -v   # must be >= 22.5
```

If it's older, upgrade the same way as the original install (`winget install OpenJS.NodeJS.LTS`, or the MSI from https://nodejs.org/en/download), then confirm again with a fresh PowerShell window.

### 2. `npm install` is required this time, not optional

`@dashboard/tc-elite-rollout` is a brand-new workspace package (same situation as `strety-autotask-sync` when that was first added) -- it has to be linked in, so don't skip `npm install` even if you'd normally judge it unnecessary for a given update.

### 3. The real imported data has to be copied over as a file -- git pull alone won't bring it

`packages/tc-elite-rollout/data.db` is deliberately gitignored (runtime data, not source). After `git pull` + restart, the page will appear, but `db.js` just creates a fresh, **empty** SQLite database on the server -- none of the real client rollout data imported from the original spreadsheet. That data only exists as a file on whichever machine ran the import, and has to be copied over separately from git, the same RDP-clipboard-carries-files way the original deploy zip was copied in step 1.

**On the source machine, before copying**, stop that machine's own dashboard server first and checkpoint the WAL, so the single `data.db` file is complete and self-contained (WAL mode means the file alone can be missing recently-committed data until checkpointed/closed -- confirmed the hard way earlier in this page's own build, see its README):

```powershell
cd C:\apps\autotask-dashboard-git\packages\tc-elite-rollout   # or wherever the source copy lives
node -e "const {db}=require('./db.js'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)');"
```

**Then copy just that one file** -- `data.db` (not any `-shm`/`-wal` sidecars; they should be gone/empty after the checkpoint above and aren't needed) -- to `C:\apps\autotask-dashboard-git\packages\tc-elite-rollout\data.db` on the production server. Do this **before** `Restart-Service AmbientDashboard` where possible -- if the service already started against an empty `data.db`, dropping a new file into place won't be picked up until it's restarted again anyway.

**If the page still looks empty after copying (confirmed against a real deploy)**: if `AmbientDashboard` had already started once and created its own empty `data.db` *before* the real file got copied over, leftover `data.db-shm`/`data.db-wal` from that empty version can still be sitting in the folder alongside the new file -- SQLite replays those on next open, effectively reverting the real data back to empty (or close to it). The page reads as "Nothing outstanding -- everything tracked is Done or N/A" rather than an obvious error, since an empty filtered result looks the same either way -- click "Show All" to tell the two apart (shows the real 27 clients if the data's actually there; shows "Nothing tracked yet" if the database is genuinely empty). Fix:

```powershell
Stop-Service AmbientDashboard
Remove-Item C:\apps\autotask-dashboard-git\packages\tc-elite-rollout\data.db-shm, C:\apps\autotask-dashboard-git\packages\tc-elite-rollout\data.db-wal -ErrorAction SilentlyContinue
Start-Service AmbientDashboard
```

### 4. Verify

Visit the TC Elite Rollout page on the real domain and confirm the real client list shows up (not an empty grid) -- spot-check a client you recognize against what you know is actually true for them.

The sidebar's new "Process & Progress" category needs no separate step -- `nav-layout.json` is part of the normal git-tracked deploy, so it arrives with the regular `git pull`.

## Deploying Rollout Tracker Builder / trackers (first-time)

A separate one-time step, additional to the "Updating later" routine above, needed the first time `packages/rollout-tracker-builder` (and any tracker package it's generated, e.g. `packages/*-tracker`) lands on production. Same shape as TC Elite Rollout's own first deploy above -- read that section first, this one only calls out what's different.

### 1. Node version -- already covered if TC Elite Rollout is deployed

Same `node:sqlite` (`DatabaseSync`) requirement, Node >=22.5 -- see TC Elite Rollout's own step 1 above. Already satisfied if that page is already running here; check again (`node -v`) if this is somehow the first `node:sqlite`-backed page to land.

### 2. `npm install` is required this time, not optional

`@dashboard/rollout-tracker-builder` is a brand-new workspace package -- same reasoning as every other first-time package deploy in this doc.

### 3. Add `TRACKER_MANAGER` to production's `.env`

`.env` is never in a `git pull` (gitignored) -- add this line by hand to `C:\apps\autotask-dashboard-git\.env` on the server, same comma-separated exact Entra display names as local (see `.env.example` for the full explanation of why names, not emails):

```
TRACKER_MANAGER=Amber Worth, Jackson Worth
```

Without this, nobody is recognised as a Tracker Manager on production -- every tracker-management action (create a tracker, add a column, mark complete/incomplete, edit a tracker's Notes) 403s for everyone, even Amber. Adding a row stays open to everyone regardless.

### 4. Any tracker's REAL data has to be copied over as a file -- git pull alone won't bring it

Same situation as TC Elite Rollout's own `data.db` (see that section above) -- each tracker's `data.db` (and its own `notes.json`, if it has one) is deliberately gitignored, so `git pull` brings the tracker's PAGE (it'll appear in the sidebar, seeded as an empty grid) but not whatever rows/columns/statuses/notes were actually entered for it locally. If a tracker's real content is worth keeping on production rather than re-entering it there:

```powershell
cd C:\apps\autotask-dashboard-git\packages\<tracker-id>   # e.g. update-break-glass-accounts-mfa-tracker
node -e "const {createRolloutTrackerDb}=require('../shell/rollout-tracker-db.js'); createRolloutTrackerDb(require('path').join(__dirname,'data.db')).db.exec('PRAGMA wal_checkpoint(TRUNCATE)');"
```

on the SOURCE machine first (checkpoints the WAL so the single file is complete and self-contained), then copy `data.db` (and `notes.json`, if present -- not any `-shm`/`-wal` sidecars) to the same path under `C:\apps\autotask-dashboard-git\packages\<tracker-id>\` on the server, same RDP-clipboard-carries-files approach as every other manual file copy in this doc. Do this before `Restart-Service AmbientDashboard` where possible, and if the page already looks empty after copying despite that, check for leftover `data.db-shm`/`data.db-wal` from an already-started empty database the same way TC Elite Rollout's own troubleshooting step above describes.

A tracker not worth carrying over (a throwaway test, say) needs nothing extra -- it'll just start empty on production, exactly as if it had been created fresh there.

### 5. Verify

Visit Rollout Tracker Builder on the real domain, confirm the "only a Tracker Manager can..." notice/form shows correctly for your own account, and confirm any tracker you copied real data for shows that data (not an empty grid -- use Show All to tell a genuinely-empty tracker apart from one merely fully resolved, same trick as TC Elite Rollout's own verify step).

## Deploying SaaS Alerts Smart View (first-time)

A separate one-time step, additional to the "Updating later" routine above, needed the first time `packages/saasalerts-smartview` lands on production. Same shape as TC Elite Rollout's first deploy above -- read that section first if this is the very first `node:sqlite`-backed page on this server.

### 1. Node version -- already covered if any other `node:sqlite` page is deployed

Needs Node >=22.5 (`node:sqlite`'s `DatabaseSync`), same requirement as TC Elite Rollout/Rollout Tracker Builder/Contract Checks/Helpdesk Mailbox/Purview Audit/Domain-ITGlue-Gap. Already satisfied if any of those are already running here; check again (`node -v`) only if this is somehow the first one.

### 2. `npm install` is required this time, not optional

`@dashboard/saasalerts-smartview` is a brand-new workspace package -- same reasoning as every other first-time package deploy in this doc.

### 3. Copy the real, already-backfilled `data.db` over BEFORE the server's first start with this page wired in

This package's own `db.js`/`sync.js` will backfill 30 days of real SaaS Alerts events into a fresh `data.db` automatically, on its own, the moment a server process loads this page for the first time -- there is no "first run does nothing" grace period like the other trackers above. To avoid production re-running that same backfill against the live vendor API a second time (slow, and needless load on an API with no documented rate limit -- see the package's own README), copy the already-backfilled local `data.db` over first.

**On the source machine, before copying**, stop that machine's own dashboard server first and checkpoint the WAL, so the single `data.db` file is complete and self-contained (same WAL-mode caveat as TC Elite Rollout's own first deploy):

```powershell
cd C:\apps\autotask-dashboard-git\packages\saasalerts-smartview   # or wherever the source copy lives
node -e "const {db}=require('./db.js'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)');"
```

**Then copy just that one file** -- `data.db` (not any `-shm`/`-wal` sidecars; they should be gone after the checkpoint above) -- to `C:\apps\autotask-dashboard-git\packages\saasalerts-smartview\data.db` on the production server, same RDP-clipboard-carries-files approach as every other manual file copy in this doc. Do this **before** `Restart-Service AmbientDashboard` (or before its very first start, if this is also the first time `git pull` brought this page's code over) -- if the service already started once against an empty `data.db`, it will have already kicked off its own real backfill against the live API, and dropping the real file in afterward risks the same leftover-`-shm`/`-wal`-replay gotcha TC Elite Rollout's own troubleshooting step describes:

```powershell
Stop-Service AmbientDashboard
Remove-Item C:\apps\autotask-dashboard-git\packages\saasalerts-smartview\data.db-shm, C:\apps\autotask-dashboard-git\packages\saasalerts-smartview\data.db-wal -ErrorAction SilentlyContinue
# copy the real data.db into place here, if not already done
Start-Service AmbientDashboard
```

### 4. Verify

Visit SaaS Alerts Smart View on the real domain, open Client View, and confirm real clients/scored stories show up (not "Loading clients..." forever or an empty list) -- spot-check a client you recognize. Then check `GET /api/saasalerts-smartview/sync/status` (or the page's own sync-status display, if it has one) to confirm `backfill_complete` is already `true` and it didn't just start a fresh 30-day backfill of its own.
