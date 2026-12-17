<p align="center">
  <img src="src-tauri/icons/logo.svg" alt="AI Account Switcher" width="128" height="128">
</p>

<h1 align="center">AI Account Switcher</h1>

<p align="center">
  A desktop application for managing multiple AI coding accounts across Codex, Antigravity, and Claude Code<br>
  Switch accounts, monitor live usage, schedule warm-ups, and stay in control of your quota
</p>

## Features

- **Local Agent Connection (MCP)** – Let agents inspect quota, queue durable account switches with supported IDE resume, and optionally redeem banked resets under app-controlled permissions. [Setup and behavior](docs/agent-mcp.md)
- **Multi-Account Management** – Add, rename, mask, import, export, and manage multiple Codex and Antigravity accounts in one place
- **Quick Switching** – Switch between accounts from the main window, native tray menu, or tray popup while preserving rotated ChatGPT sessions
- **Usage Stats** – View account usage stats for OAuth accounts, including lifetime tokens, daily buckets, streaks, activity insights, and top integrations
- **Manual Reset Credits** – See available manual reset credits beside each account plan badge, with the closest expiry highlighted as it approaches
- **Automatic Warm-Up** – Warm up one account or all accounts manually, after each 5-hour reset window, or at specific scheduled times of day
- **System Tray Controls** – Use the tray popup to switch accounts, inspect quota and active-account stats, refresh usage, open the main window, or quit the app
- **Tray Display Modes** – Choose between the app icon with session percentage, a text-only hourly/weekly percentage display, or a hidden tray icon
- **macOS Dock Control** – Keep AI Account Switcher in the Dock or run it as a menu bar only app, with a first-close prompt and a tray fallback
- **Rate-Limit Monitoring** – View real-time 5-hour session and weekly usage, reset timing, credits, and subscription expiry
- **Blocked Switch Recovery** – Detect running Codex sessions and offer a force-close flow before retrying the account switch
- **IDE Terminal Resume (experimental)** – With the companion extension installed, resume Codex, Claude Code, and `agy` sessions in VS Code or Antigravity integrated terminals after switching profiles
- **Dual Login Mode** – Authenticate with ChatGPT OAuth or import existing `auth.json` files
- **Antigravity / Gemini Sessions** – Capture and switch Antigravity desktop and `agy` CLI logins
- **Claude Code Accounts** – Capture and switch subscription logins, preserve refreshed credentials, and display reported 5-hour and weekly limits in the app and tray

## Installation

### Download a Release

The easiest way to install AI Account Switcher is from the latest GitHub release:

[Download the latest release](https://github.com/jmdurant/codex-switcher/releases/latest)

Choose the file for your platform:

- **macOS Apple Silicon:** `Codex.Switcher_*_aarch64.dmg`
- **macOS Intel:** `Codex.Switcher_*_x64.dmg`
- **Windows:** `Codex.Switcher_*_x64-setup.exe` or `Codex.Switcher_*_x64_en-US.msi`
- **Linux Debian/Ubuntu:** `Codex.Switcher_*_amd64.deb`
- **Linux AppImage:** `Codex.Switcher_*_amd64.AppImage`
- **Linux RPM:** `Codex.Switcher-*-1.x86_64.rpm`

> **macOS:** current release builds are not Apple-notarized. If macOS says the
> app is damaged, move it to `/Applications` and remove the quarantine flag:
>
> ```bash
> sudo xattr -dr com.apple.quarantine "/Applications/AI Account Switcher.app"
> open "/Applications/AI Account Switcher.app"
> ```

### Auto Updates

AI Account Switcher checks the latest release from `jmdurant/codex-switcher` on startup. When a newer signed
update package is available, the app shows an update prompt and can install it
from inside the app.

Fork release setup: the public updater key in `src-tauri/tauri.conf.json` is still
inherited from upstream. Before publishing this fork's updates, replace it with
your own public key and configure the matching `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` GitHub Actions secrets. Keep the private key
out of the repository. The release workflow publishes the signed packages and
`latest.json`; until a release exists, the startup check has no update to offer.

### Build from Source

#### Prerequisites

- [Node.js](https://nodejs.org/) (v24 LTS; also runs the TypeScript tests directly)
- [pnpm](https://pnpm.io/)
- [Rust](https://rustup.rs/)

```bash
# Clone the repository
git clone https://github.com/jmdurant/codex-switcher.git
cd codex-switcher

# Install dependencies
pnpm install

# Run in development mode
pnpm tauri dev

# Build for production
pnpm tauri build
```

> **Windows:** `pnpm tauri dev` and `pnpm tauri build` work directly in
> PowerShell and CMD (`pnpm tauri:win` remains available as an alias).

The built application will be in `src-tauri/target/release/bundle/`.

#### macOS development

Install Xcode or its Command Line Tools (`xcode-select --install`) and the Rust
toolchain; see [Tauri's macOS prerequisites](https://v2.tauri.app/start/prerequisites/#macos).
The same `pnpm tauri dev` command works on Apple Silicon and Intel. Tauri loads
`src-tauri/tauri.macos.conf.json` automatically for the native title bar.

To build and install the app and its companion extension in one step:

```bash
pnpm install:macos
```

This packages the VSIX, builds an optimized locally signed `.app`, installs it
in `/Applications`, automatically installs and verifies the extension in detected
VS Code/Insiders and Antigravity IDE installations, and opens the switcher. An
existing `Codex Switcher.app` installation is upgraded in place. Quit the switcher
before upgrading; reload open editor windows afterward to activate the extension.
Editors that are not installed are skipped. Editor discovery uses app bundles
and Spotlight, so the `code` command does not need to be on your shell's PATH.
The extension is installed in each editor's default profile; custom profiles can
use the editor CLI's `--profile` option with the VSIX.

Use `pnpm install:macos --debug` for a faster development build, or append
`--skip-build` to install existing artifacts. To install the extension after
adding another editor, run `pnpm install:extensions:macos`.
This automation belongs to the scripted installer; dragging a DMG app into
Applications does not run the extension installer.

To build a local `.app` without release updater signing keys:

```bash
pnpm tauri build --debug --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The app is written to `src-tauri/target/debug/bundle/macos/AI Account Switcher.app`.
For an optimized local build, omit `--debug` and use the `release` output directory.
The `macOS checks` workflow runs native Rust and frontend tests, checks the Intel
target, packages the companion extension, and builds a local app on pull requests.

Codex account switching, process detection, Dock/menu bar settings, and launch at
login have macOS implementations. Antigravity / agy also supports macOS Keychain
capture/switching, process detection and force-close, live usage, and reopening
Antigravity IDE for terminal resume. Linux supports `agy` capture and switching
when `agy` stores its Google login in the desktop keyring.

### IDE Terminal Resume Companion

The companion now supports optional continuation of interrupted Codex goals,
using an exact linked session and preserving its budget. See
[Continue interrupted Codex goals](ide-extension/README.md#continue-interrupted-codex-goals)
for setup and supported terminal states.

The companion extension uses shell integration to capture Codex, Claude Code,
and `agy` sessions in VS Code or Antigravity integrated terminals. When all
captured Codex sessions use the same verified daemon, the switcher keeps
those terminals open and the companion can
[continue interrupted turns in place](ide-extension/README.md#switching-codex-accounts-in-place).
Other captures use the provider's resume command in the original working
directory. If Antigravity must close for the credential change, the switcher
can reopen it so the extension can restore the terminal.

```bash
pnpm install:extensions
```

On Windows, Linux, and macOS this command installs the companion in detected
editors and enables automatic installation after future companion builds from
this checkout (`pnpm --dir ide-extension run package`). To turn this off, run
`node scripts/install-extensions.mjs --disable-auto`.

Packaging works on macOS/Linux with `zip` installed (included with macOS), and
on Windows with PowerShell. The editor CLI must be available on your `PATH`.

The bridge is local-only, does not copy credentials, and becomes a no-op when
the extension is absent or no matching integrated-terminal command is active.
VS Code terminal shell integration must be enabled. Sessions in remote extension
hosts are intentionally excluded.

### Run the Dashboard in a Browser

You can also serve the built dashboard over HTTP instead of opening the Tauri shell.

```bash
# Build the frontend and start the web server on 0.0.0.0:3210
pnpm lan
```

Optional environment variables:

- `CODEX_SWITCHER_WEB_HOST` to override the bind host
- `CODEX_SWITCHER_WEB_PORT` to override the port

The browser dashboard serves the same UI and backend actions through `/api/invoke/*`, which makes it usable over LAN, Tailscale, or a remote host tunnel when you expose the chosen port safely.

## Usage and Reset Credits

### Quota options

See [Token Utilization Strategy](TOKEN_UTILIZATION_STRATEGY.md) for the full
selection policy, expiring five-hour quota rules, banked resets, and examples.

Use **Compare options** on the active Codex account card to refresh usage and banked resets
and decide what to do next. Configure automation in **Settings → Quota & switching**;
the main screen shows a compact status. **Auto-select the best available account** defaults
to on and checks quota every 30 seconds while the app is running. Explicit saved
on/off choices are preserved.

On macOS 14 and later, Codex, Claude, and agy auto-switch checks continue when
you close the main window to the menu bar or start minimized. Quitting the
switcher stops the checks.

By default, the switcher waits for 0% reported remaining in either Codex quota window.
Any verified alternative with positive quota in every reported window is eligible. Both accounts are rechecked before switching. Auto-selection
may close running Codex sessions and attempt to resume supported IDE sessions.
It never redeems banked resets. A one-minute cooldown between attempts and a
five-minute hold on returning to the account just left prevent repeated switches.
The setting is saved separately from the old automatic-failover preference.

While Auto-select is enabled, the desktop app also checks the local Codex
diagnostic database for new rate-limit notifications every three seconds. A
notification can bring the next verified quota check forward. The regular
30-second check covers missed notifications and installations without these logs.

**Use expiring 5-hour quota first** is an optional setting under auto-selection.
Choose a lead time of 15 minutes, 30 minutes, 1 hour (default), or 2 hours.
This may switch away from a healthy weekly-only account to use an account whose
actual five-hour window resets soon. The earliest eligible deadline wins. Both
usage windows must still have quota; using five-hour quota also consumes weekly
quota. Once on an expiring window, auto mode stays until either limit reaches
0% remaining (100% used) or the five-hour window resets.
A passed reset time requires fresh usage before any decision. Existing cooldowns
still apply, banked resets stay manual, and no extra work is generated just to
consume quota. Explicit saved choices are preserved; this preference only operates in auto mode.


The comparison uses the windows actually reported for each account, including
weekly-only plans. Both windows constrain accounts with five-hour and weekly
limits. Options with more than 10% remaining in every reported window rank ahead
of low-quota options; among those, quota replenishing within 24 hours is favored.
Percentages are relative to each account's plan, not estimates of equal amounts
of work. Purchased-credit balances are separate from included plan quota.

Usage is checked again before a selected switch. Results older than two minutes
must be refreshed. Running Codex sessions use the existing close confirmation.
Banked resets are listed in expiry order, with expiries within three days
highlighted. **Review banked resets** explains how to redeem in Codex for the
matching account and workspace; the switcher does not redeem them. After using
one, refresh to read the actual new quota and reset dates. Missing expiry dates
are unknown, not a guarantee that a reset never expires.

Codex Switcher shows two kinds of account usage information:

- **Rate limits** – the account card shows the current 5-hour and weekly limit
  windows, remaining percentage, reset timing, credit balance, and subscription
  expiry when available.
- **Usage Stats** – ChatGPT OAuth accounts can expand the **Usage
  Stats** panel to view stats such as lifetime tokens,
  today, last 7 days, last 30 days, streaks, longest task, token activity,
  reasoning/activity insights, and most-used integrations. The active account
  opens this panel by default; other accounts keep it collapsed until needed.
- **Manual reset credits** – OAuth accounts with available reset credits show a
  compact badge next to the plan badge. It includes the available count and the
  closest expiry date, hides zero-count results, and turns amber within 10 days
  or red within 3 days of expiry.

The tray popup also includes compact active-account stats for today and
the last 7 days, while keeping the normal rate-limit refresh flow separate.

## Safe Account Switching

**Remove account** forgets the saved profile without validating its tokens or
changing the current Codex login and running sessions. Removing the selected
profile clears the saved selection; activate another account explicitly when
ready. Interrupted switch records that reference removed profiles are retired
without restoring their credentials. Expired or deleted ChatGPT accounts can
therefore be removed even when local switch recovery is pending.

The desktop dashboard automatically detects the current Codex login from
`$CODEX_HOME/auth.json` (normally `~/.codex/auth.json`) on startup, when focused,
and every 30 seconds. **Add current login** saves that session in the switcher
without writing Codex's credentials or interrupting running sessions. Existing
matching accounts are reused, preserving their names and masking settings;
personal and team workspaces remain separate. This detection covers file-based
Codex credentials; Keychain-only Codex logins are not discovered by this feature.

ChatGPT can replace an OAuth refresh token after using it. Once replaced, the
older token may no longer be accepted. Before Codex Switcher writes another
account to `~/.codex/auth.json`, it now saves the latest tokens from the account
that is currently active. Switching back therefore restores the current session
instead of an older snapshot.

Token refreshes and account switches are serialized so a background refresh
cannot finish late and overwrite the account you just selected. Codex Switcher
also avoids refreshing the active account while Codex or ChatGPT is running;
close the running app before switching accounts.

If an older Codex Switcher version already saved an invalid refresh token, sign
in to that account again or remove and re-add it once. An invalidated token
cannot be recovered locally.

## macOS Dock and Menu Bar Mode

On macOS, Codex Switcher can either stay visible in the Dock or live only in the
menu bar. The first time you close the main window, the app asks which behavior
you want and lets you choose whether to show that prompt again.

You can change the same setting later from the tray popup or from the native
tray menu under **Dock Icon**. If you choose **Menu Bar Only**, the app keeps a
visible tray item so you can always reopen the main window or switch back to
Dock mode.

## Warm-Up

A warm-up sends one minimal request to an account so its current usage window
has activity before you need it.

- **Manual** – warm up a single or all accounts, from the main window or tray menu.
- **Automatic** – when enabled (per account or for all), the app tracks the
  5-hour window when available and warms it after each reset, as long as the
  weekly limit isn't exhausted. If only the weekly window is available, it
  warms once after the weekly reset and automatically returns to the 5-hour
  schedule if that window reappears.
- **Timed** – pick specific times of day (e.g. `08:00`, `13:00`, `18:00`) from
  the **Timed** control in the main window. At each time the app warms all
  accounts (skipping any whose weekly limit is exhausted), so you control when
  your 5-hour windows start instead of letting them drift.

Timed warm-up checks the schedule every 30 seconds, runs each configured minute
only once per day, and skips missed times if the machine was asleep instead of
warming accounts late.

Captured **agy** and **Claude Code** logins have their own **Auto warm-up**
checkbox in the desktop app. **Menu → Auto warm-up all** enables automatic warm-up
for every eligible Codex, Claude Code, and agy login. Turning it off restores
each account’s individual setting. agy sends one short prompt to
Gemini 4 Hydrogen Low when its Gemini quota is fresh and unused. Claude Code
uses Haiku and requires usage tracking. It can also warm after a previously
reported five-hour deadline passes while the reported weekly window still has
quota. The app remembers attempts across restarts. If a provider has only a
weekly limit, the switcher looks for a fresh weekly window. Linux supports
warming inactive agy logins through a private keyring. On macOS and Windows,
agy warm-up runs on the current login. Saved Claude logins can warm on all
three platforms.

## Claude Code

The companion can rediscover Claude sessions in restored IDE terminals on
macOS, Windows, and Linux. On macOS and Linux it checks the foreground job.
Before closing Claude, the switcher checks the terminal ancestry, process
start time, and registered conversation again. A manual switch leaves unverified
sessions open. Restart them to use the new login.

The **Claude Code** section manages subscription logins on Windows, macOS, and
Linux/Unix. Sign in using `claude auth login`, quit all Claude Code sessions, and
choose **Capture Session**. Capturing the same account and organization again
updates its saved credentials. Choose **Switch** to activate a saved account,
including when Claude is signed out. The switcher saves a complete current
login first and requests a resume for verified linked sessions it closes.

Credentials use Claude's standard `.credentials.json` on Windows/Linux and
Keychain on macOS, with Claude's file fallback when no Keychain entry exists.
An absolute `CLAUDE_CONFIG_DIR` is supported; each configuration has its own
saved accounts. A separate `CLAUDE_SECURESTORAGE_CONFIG_DIR` is currently rejected
to avoid changing a different credential store. API keys, cloud providers, and
authentication overrides are outside subscription switching. Settings supplied
by a terminal, project, or organization can still override the selected login.

Only the Claude OAuth login and account metadata are switched. MCP credentials,
projects, and preferences are preserved. Refreshed credentials are saved before
switching away, and an interrupted or failed switch can restore the previous
login. **Remove** deletes the saved snapshot without signing out Claude.
Snapshots contain credentials and are stored privately under
`~/.codex-switcher/claude/`; keep that directory private, like Claude's own login
files. These snapshots are separate from the existing Codex import/export.

Choose **Enable usage tracking** to collect the documented
[Claude Code status-line rate limits](https://code.claude.com/docs/en/statusline#available-data).
This preserves and forwards input to an existing status-line command. Disabling
tracking restores it. Windows uses Git Bash, as Claude Code does.

With tracking enabled, macOS also asks Claude Code for subscription limits
after sign-in and switching, then about once a minute for the active account.
Choose **Claude Code → Settings → Refresh** to check again. These checks use
the CLI's experimental `get_usage` control request without sending a model prompt.
Saved accounts show their last report. If the CLI cannot provide a reading,
the switcher keeps the previous report and can still receive status-line updates
after a Claude response. Restart Claude Code after enabling the status line.

Missing windows remain unavailable and readings older than five minutes are
marked as old. The collector stores quota percentages, reset times, observation
times and an account/session binding. It does not store prompts or transcripts.
A project status-line override can prevent the user-level collector from running.

On macOS, choose **Claude Code → Settings → Add Claude account** and finish
signing in through Terminal. The switcher uses a temporary Claude profile and
separate Keychain entry, even when Claude is closed. It saves the new account
and keeps your current login in place. Choose **Switch** to use the new account.
To save the account already signed in, use **Capture Session**.

On Windows and Linux, **Add Claude account** opens Claude Code's sign-in command
in a terminal and captures the login when the command completes.

**Auto-switch Claude accounts** defaults to on in **Settings → Quota & switching** and switches
after a reported limit reaches 100% used. The desktop app must be running with usage
tracking enabled. The alternative needs positive quota in both windows from a
report no older than five minutes. With companion 0.2.41 or later, the switcher captures and closes linked Claude
terminals, activates the selected login, and opens each conversation as a copy
under that account. This shares the history, including files Claude read, with
the incoming account. With companion 0.2.45 and the matching desktop build, each resumed Claude copy receives
`Continue`. Each captured agy conversation resumed after an automatic switch receives
`--prompt-interactive continue`. Standalone Claude
processes must exit before switching.

On Linux, Claude Code can receive an advance warning when an active window reaches
90% used and another saved login has recent quota in both windows. With Claude
auto-switch and usage tracking enabled, the switcher sends one warning per
reporting session, account, and window reset. Claude receives the warning through
a local development channel and can leave a checkpoint before the switch at 100%.
A jump straight to exhaustion can skip the warning.

Install the channel from this checkout and launch a Claude terminal with it enabled.
Companion 0.2.43 preserves these options when it reopens the conversation.

```bash
python3 scripts/claude-handoff-channel.py --install
claude --mcp-config "$HOME/.codex-switcher/claude-handoff.json" --dangerously-load-development-channels server:account_handoff
```

Native macOS Keychain and Unix process
checks require validation on those systems; the local integration checks were
performed on Windows with isolated test credentials.

## Antigravity / Gemini

The quota display defaults to the latest reported Argon, Flash, Pro, and Claude
models. Model names, IDs, and quota values come from the running Antigravity
session, including Gemini 4 Argon variants when available. Use **Choose displayed
models** to change the selection; saved visibility choices are preserved.
[Argon availability](https://www.antigravity.google/docs/models/) depends on the
account and Antigravity product. Only models reported by that session appear.

On Windows and macOS, the **Antigravity / Gemini** section captures the currently
signed-in Antigravity session and lets you switch between captured sessions.
The `agy` CLI uses the shared credential (Windows Credential Manager or macOS
Keychain). macOS uses Security.framework directly, keeping tokens out of command
arguments. When capturing or switching, macOS may ask you to allow access to
the `gemini` Keychain item for `antigravity-unified` or `antigravity`, depending
on the CLI's session mode. Routine macOS refreshes use `agy login --status`
to check the email before and after `agy usage --json`, without reading the
Keychain directly. The switcher saves quota to a matching account only when
both checks agree. Older CLIs without login status can still show quota with
the email marked unavailable. Auto-switch verifies the login and quota before switching.

On Windows, macOS, and Linux, sign in to each Google account in `agy` and click **Capture agy**.
**Add agy account** opens the CLI in a terminal and saves the account when you
exit after signing in. If the terminal opens an existing login, enter `/logout`
first. The switcher saves the current login before starting.
The **agy quota** card shows the current CLI login's email and 5-hour and weekly quota
for Gemini models and for Claude and GPT models, with reset times when reported.
Saved agy cards show the last reported quota per model group. On Linux the desktop
refreshes inactive logins in a private keyring. Saved Claude cards show the latest
5-hour and weekly limits reported by Claude Code for that account.
The system tray shows the same login and remaining quota, refreshed every
minute and after a switch. The **agy** and **Claude Code** submenus list captured
accounts and open the account switch in the main window when you select an
alternative.
The switcher records the email reported by `agy` and uses it as the default
account name. Capturing the same email again updates its saved login. Click
**Switch** to save the current agy login and activate a saved account. Restart
any sessions left open to use the new login. The switcher verifies the selected email
before marking it active. **Capture IDE** saves an editor session separately.
**Auto-switch agy accounts** is enabled by default in **Settings → Quota & switching**.
When `agy usage` reports zero remaining in a quota window for either model group,
the app verifies that a saved alternative has quota in the reported groups
before committing the switch.
Keep the desktop app running. Auto-switch waits for `agy` and Antigravity to exit.
With the companion extension, auto-switch captures
eligible terminal sessions and retries after they exit.

Quit Antigravity desktop, Antigravity IDE, and `agy` before switching. Capture each
account while it is signed in, then use **Switch** to restore that session later.
Each capture becomes the active account because it represents the live login.

On macOS, the switcher prefers the `Antigravity IDE` profile when present and
otherwise uses `Antigravity`. If neither profile exists, it captures an agy-only
Keychain session. Captures record which profile they belong to; installing or
migrating the editor may require capturing accounts again. Newer IDE profiles
no longer expose the legacy email/status field, so give these accounts distinct
names. If their live credential changes and the account identity cannot be
verified, the switcher asks you to capture the live session separately instead
of overwriting an existing account with an unidentified login.

The optional macOS read-only integration checks require a signed-in local session:

```bash
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib keychain_read_smoke -- --ignored
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib live_usage_smoke -- --ignored
```

On macOS you can keep the machine awake with the built-in `caffeinate` command,
which stops automatically when the app quits:

```bash
caffeinate -i -w "$(pgrep -x 'Codex Switcher')"
```

## Disclaimer

This tool is designed **exclusively for individuals who personally own multiple OpenAI/ChatGPT accounts**. It is intended to help users manage their own accounts more conveniently.

**This tool is NOT intended for:**

- Sharing accounts between multiple users
- Circumventing OpenAI's terms of service
- Any form of account pooling or credential sharing

By using this software, you agree that you are the rightful owner of all accounts you add to the application. The authors are not responsible for any misuse or violations of OpenAI's terms of service.

## Versioning

Use the version bump helper to keep app versions in sync across Tauri, Cargo, and the frontend.

```bash
# Exact version
pnpm version:bump 0.2.1

# Semver bumps
pnpm version:patch
pnpm version:minor
pnpm version:major

# Prepare a release commit and tag
# This prompts for a short release note and runs the version bump first.
pnpm release patch

# Prepare and push a release
# The tag stores the release note for the in-app update prompt.
pnpm release patch -- --push

# For non-interactive use, pass the note explicitly.
pnpm release patch -- --push --note "Fixed account switching issues"
```

### Staggered warm-up rotation

With **Settings → Quota & switching → Auto-select** and **Use expiring 5-hour
quota first** enabled, fresh unused five-hour accounts are automatically warmed
at least one hour apart. Per-account warm-up toggles are not required. The
scheduler requires positive weekly quota and fresh reported window data, saves
its attempt schedule across restarts, and avoids duplicate auto/timed warm-ups.
Existing running windows keep their reset times; explicit manual warm-up can
change the intended spacing.

The rotation uses healthy, due five-hour windows first. Between deadlines it
selects the account with the most remaining quota in its limiting window.
Weekly-only accounts win ties. Banked resets stay manual.

First-contact activation is the working assumption, not yet a controlled live
verification. See [the full strategy](TOKEN_UTILIZATION_STRATEGY.md#preserve-pro-quota-with-staggered-five-hour-rotation)
for scheduling, continuity limits, and validation.
