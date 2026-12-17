# AI Account Switcher Resume

## Terminal recovery settings

Open Settings and search for `@ext:jmdurant.ai-account-switcher-resume`. Under
**Terminal recovery**, set capacity retries, network goal recovery, update
pickers, and stale goal dialogs to **Off**, **Ask**, or **Automatic**. Ask
offers to show the terminal for manual handling. Capacity retries offer
**Copy continue**. Existing defaults are preserved, including a previously
disabled stale-dialog preference. Network goal recovery also honors the
desktop goal-continuation preference.

With the relevant terminal selected, open the Command Palette:

- **AI Account Switcher: Add Recovery Rule** lets you paste a case-insensitive
  literal phrase, choose the provider and action, preview the match, and save
  it in Ask mode. Edit **Custom Rules** in user settings to change its mode.
- **AI Account Switcher: Preview Recovery Rule** tests a candidate without
  saving or sending input. For Codex the sample is the latest turn's error
  when that turn failed. For Claude and agy it is recent observed CLI output.
- **AI Account Switcher: Explain Last Stop** shows the last decision observed
  in the selected terminal, or checks the latest Codex turn if none was recorded.

Built-in Codex matches take precedence; the first enabled custom match wins.
Custom rules reuse capacity or network recovery. Both the rule and the case
must allow automatic handling. Claude and agy rules only notify.
The extension keeps terminal samples in memory for the current execution.

## Linux terminal recovery (0.2.32)

Automatic identification can repaint a Linux Codex PTY through `/proc` and
`stty -F`, matching the existing macOS recovery. The temporary width change is
restored, and concurrent user resizes take precedence. Start the editor with
`--enable-proposed-api jmdurant.ai-account-switcher-resume` to observe restored
terminal output and dimensions; restart the editor after changing this flag.


## Switching reliability (0.2.26)

- Exact IDs come from an explicit `codex resume <UUID>`, verified `/status`
  output, manual linking, or a process-owned conversation writer lock.
- Shared daemon locks do not identify an individual terminal. Unlinked sessions
  block interruption; directory and conversation recency are never used to guess.
- Linux reads process cwd and open descriptors through `/proc`. macOS and other
  Unix hosts use `ps` and `lsof`. Windows uses Restart Manager and process ancestry.
- Captured launch options and the Codex executable are retained. Unknown
  permission settings do not enable YOLO. Complex options need shell integration.
- After editor reload, use **AI Account Switcher: Link Codex Session** if a daemon
  session cannot be rediscovered. Enter its `/status` ID and, when requested, the
  original launch command so the extension can preserve its options.
- Account activation, resume dispatch, verified startup, and failed startup are
  separate states in the desktop app. Sending a command is not startup verification.

Install this companion alongside desktop version 0.2.17, then reload the editor
window to activate the updated extension. Remote extension hosts remain disabled.

## Temporary capacity retries (0.2.4)

Set **AI Account Switcher Resume: Capacity Retry** to `off`, `ask`, or
`automatic` (default). Ask offers **Copy continue**, which copies that text and focuses the
terminal for you to review and submit. It does not press Enter.

Automatic reads the newest persisted turn every seven seconds and responds only
to a recent failed turn with `serverOverloaded`. It waits 30, 60, 120, 240, then
300 seconds plus up to five seconds of jitter, with at most five attempts per
session in a rolling hour. Per-turn claims persist under
`~/.codex-switcher/ide-bridge/capacity-retries`, preventing duplicate submissions
across reloads and competing editor hosts. Failed or uncertain delivery is not
resent. A new turn acknowledges delivery; after 15 seconds without one, the
extension offers manual inspection (checked on the next poll).

Automatic input requires an observed **background** terminal, a fresh known empty
`Ask Codex to do anything` prompt, unchanged exact conversation ownership, and
either no goal or an active goal with remaining budget. Focusing a terminal,
editing its input, changing settings, or preparing a switch cancels eligibility.
Paused/blocked/completed goals, approvals, credit limits, and login errors never
trigger automatic input. No models, accounts, goal budgets, or resets are changed.

Sessions recovered after editor reload have identity but may lack live output
observation. They fall back to Ask, as do focused terminals and unrecognized CLI
prompts. A newly launched/resumed session can gain live observation. Automatic
mode is a conservative terminal integration, not a guarantee of unattended
recovery on every CLI version. Never start a second API-owned turn in the same
conversation to bypass an unobservable terminal.

Validation: 71 extension tests, including a mocked complete retry flow and the
recorded capacity error; a live bounded history read also succeeded. A real
provider overload and automatic terminal submission have not been induced in
this release's live testing.

Version 0.2.3 launches the native Windows Codex reader directly with its console
hidden, bypassing npm's child launcher. Stale-dialog cleanup ignores title-spinner
and rendering-metadata updates while preserving checks for actual screen changes.
Native CLI testing confirmed that clearing the test goal dismissed the observed
resume dialog with one Escape and returned to the input prompt. Codex can retain
a stale paused-goal footer until its session refreshes.

Companion extension for AI Account Switcher. It observes Codex, Claude Code, and `agy`
commands through VS Code-compatible terminal shell integration. When the
switcher changes profiles, the extension captures active terminal sessions.
Supported Codex sessions stay in their original terminals. Other captured
conversations reopen in fresh terminals.

The bridge is local-only and exchanges fixed tool identifiers, workspace paths,
and optional exact session IDs, daemon socket paths and goal fingerprints through
`~/.codex-switcher/ide-bridge`. It never copies OAuth tokens or goal objectives,
and never accepts arbitrary commands from the switcher.

Shell integration must be enabled for command detection. Remote extension hosts
are intentionally ignored because their filesystem and processes may be on a
different machine from the switcher.

Build a local VSIX from the repository root with
`pnpm --dir ide-extension run package`. This runs type checks, tests, and the
build before packaging. macOS/Linux use `zip`; Windows uses PowerShell.
Install the result with
`code --install-extension ide-extension/ai-account-switcher-resume.vsix --force`.

## Switching Codex accounts in place

Version 0.2.54 and a matching desktop build can keep Codex running on macOS
and Linux. Reload each editor window after updating the companion. All
participating editors must answer the capture request, and every captured
Codex terminal must use the switcher's shared daemon. Mixed versions,
standalone sessions (`--no-daemon`) and unavailable daemon checks fall back
to the previous stop and resume flow for captured sessions.

The companion verifies the session using the live footer or `/status`.
After the desktop verifies the new login, the companion watches the same
turn for up to 60 seconds without a second startup check. It sends one
`continue` for a recent quota failure, a matching network permission error
with automatic recovery enabled, or a running turn interrupted during the
switch. Eligible goals use `/goal resume`. A turn that finishes normally,
a new turn or a draft in the prompt prevents automatic submission.

If the original process exits before input, the companion can reopen the
saved session once after checking that the shell is idle and the turn has
not changed. If it cannot verify the target or confirm delivery, it leaves
the terminal alone. Check **Output → AI Account Switcher Resume** for details.

With version 0.2.55, a final read-only check at 60 seconds distinguishes a
turn that is **still running** from a failed recovery. **Recovered** means
the companion observed a new turn after submitting the continuation.
**Failed** means the interruption persisted or the restore attempt failed.
**Unverified** means there was insufficient evidence to confirm recovery.
The final check sends no input and never restarts a terminal.

## Continue interrupted Codex goals

AI Account Switcher controls this behavior through **Continue running goals
after switch** in its Settings menu. It is enabled by default. The desktop app
and this extension both need to be running.

### Automatic session identification on Windows

Version 0.2.1 identifies plain `codex` launches automatically. Every five seconds,
it uses read-only Windows Restart Manager queries to find the process holding
each Codex conversation writer lock, matches process ancestry to the terminal's
shell PID, and verifies the exact conversation and workspace through App Server.
Root CLI conversations are eligible; subagent and noninteractive sessions are
excluded. Two terminals sharing a folder remain distinct. It never chooses a
conversation merely because it is newest in that folder.

Existing terminals can also be rediscovered after an editor reload when their
shell PID and shell-integration working directory are available. No command is
typed into a terminal to identify it. A fresh empty session may need its first
message before Codex persists the conversation for API verification.

Discovery requires the CLI's `thread-writer-locks` layout (verified with 0.153.4),
Windows PowerShell/CIM, and access to query lock ownership. These are local
implementation details, not a stable Codex API contract. Unknown or ambiguous
ownership stays unidentified. On modern shared-daemon sessions use the exact
identification methods described above. Goal continuation follows the desktop setting.

### Manual fallback

For a Codex terminal, including one restored after an editor reload:

1. Run `/status` in Codex and copy its Session ID.
2. Keep that terminal selected and run **AI Account Switcher: Link Codex Session**
   from the command palette.
3. Paste the ID. The extension verifies that it is an interactive session using
   the local Codex App Server API and reads its working directory. If launch
   settings were not observed, enter the original launch command when requested.
4. Configure **Continue running goals after switch** in the desktop app settings.

An explicit `codex resume <UUID>` invocation is recognized automatically. Each
subsequent switch uses that same UUID. Separate linked sessions in the same
directory are captured separately; duplicate references to one session are not
launched twice. Windows discovery rechecks conversation ownership; other
platforms require relinking after interactive conversation changes. The extension
also invalidates a binding when later `/status` output shows a different ID.

An unidentified Codex session is excluded from capture regardless of the goal
continuation setting. For Claude Code and `agy`, the desktop captures the
integrated terminal before exit and resumes it after the account switch succeeds.
After a successful Claude quota switch, the companion adds `--fork-session` and
assigns a new session ID to each copy. With companion 0.2.45 and a matching desktop build, each copy receives `Continue`.
The extension checks the new ID against Claude’s live terminal registration. After
a successful agy auto-switch, the captured conversation receives an interactive
`continue` prompt through the agy CLI.
Manual switches and rollback use the ordinary resume command.
The extension uses `claude --resume <id>` or `agy --conversation <id>` when it
has the ID. When the ID is unknown, choose the conversation manually after switching. Start the CLI after shell integration is active.

When capture fails, open **Output → AI Account Switcher Resume** in the editor.
Version 0.2.27 logs a fresh discovery pass for each switch request: whether the
editor terminal has a process ID, how many native Codex descendants it has,
whether one owns an exact writer lock, and whether the session verifies. These
diagnostics omit credential values and command text. An installed extension
update takes effect after the editor window reloads.

Codex can publish its exact thread ID to the integrated terminal footer. Set
`tui.status_line` in the Codex config to put `"thread-id"` first, followed by
your usual footer items. The companion reads that ID beneath the live composer
and verifies the conversation with Codex. This works for a new or resumed
thread without opening the status panel.

Session discovery observes unlinked macOS and Linux Codex terminals,
including terminals restored after an editor reload, through a silent output
stream. It maintains an in-memory terminal screen and recognizes empty composers
from the cursor position and dim placeholder styling. During background discovery,
automatic `/status` input is off by default. Enable **Request Codex Status** in
editor settings to allow it. During switch capture and relaunch, the companion
also requests a fresh `/status` when it cannot verify the session from the live
footer. It checks for a stable empty composer, checks the echoed command before
Enter, and verifies the Session ID and working directory with the daemon. It opens
no Accessible View, changes no focus or selection, and uses no clipboard.
On macOS, when startup output was missed, it briefly changes the PTY width by one
column and restores it to force a repaint without changing the editor layout or
composer text. Restoration runs independently of the extension host and preserves
an intervening user resize. Other platforms wait for fresh terminal output.

For restored terminals, the editor must enable the companion's
`terminalDataWriteEvent` and `terminalDimensions` proposed APIs. The macOS installer
adds only `jmdurant.ai-account-switcher-resume` to `enable-proposed-api` in the
editor's `argv.json`, preserving existing preferences and keeping the original in
`argv.json.switcher-backup`. Fully quit and reopen the editor after this change;
window reload alone does not reload startup arguments. Alternatively start the
editor with `--enable-proposed-api jmdurant.ai-account-switcher-resume`. When the
API is unavailable, fresh shell executions are still observed and the output log
explains the missing capability. There is no UI-based fallback.

Version 0.2.31 resolves workspace symlinks before rejecting a session directory,
keeps reading terminal output after a failed status verification, and reads the
actual macOS PTY dimensions when the proposed dimensions API is unavailable.
New Codex executions discard the previous process's screen and session evidence.

The read-only client connects to an existing Unix daemon when available, since a
separate app-server cannot read its loaded conversations. IDE-launched TUIs with
source `vscode` are accepted only when their originator is `codex-tui`, their
thread source is `user`, and they have no parent thread. Editor-owned chats and
subagents are excluded.

### Continuation rules

Version 0.2.2 adds **Cleanup Stale Goal Dialogs**, enabled by default separately
from goal continuation. In exact sessions relaunched by the extension, it watches
for the full paused-goal question and both known choices. If two fresh API reads
confirm the goal is absent, or the same prelaunch goal is complete, it sends
Escape once without Enter to dismiss the stale question. It does not change the
goal, select Resume, or dismiss a valid paused/replaced goal or unrelated prompt.

The watcher also detects a goal cleared after its dialog appears, checking every
two seconds for up to five minutes. It requires a prompt observed within the
first minute of relaunch; later terminal output invalidates that observation
unless the full prompt is observed again. API errors, changed session identity,
closing the terminal, or disabling cleanup prevent input. A dialog already on
screen before extension activation is not assumed observable and may still
need manual dismissal. This cleanup has automated integration coverage; its
Escape behavior still needs a live check against the installed CLI.

- After a successful Codex account switch, the companion watches the reopened
  session for up to one minute. At a verified empty composer it submits
  `/goal resume` for an eligible captured goal, or `continue` for ordinary
  conversation recovery. Goal lookup failure also uses the ordinary path.
  A recognized goal-resume dialog can be confirmed directly. The dialog and
  composer paths share a single submission. A draft or an already-started turn
  prevents the composer submission.
- Goal-specific recovery checks the captured goal identity, state and budget.
  The desktop goal preference controls goal commands. Ordinary continuation
  remains available after a successful switch when that preference is off.
- Wait for the original shell execution to finish before issuing the resume
  command. Do not type a shell command into a terminal still executing something.
- After exact resume, recognize the goal-specific paused-goal choice or paused /
  usage-limited goal footer. Confirm that specific choice or send the fixed
  `/goal resume` command once. If the goal already shows as running, send nothing.
- If readiness cannot be verified within 60 seconds, leave the session open for
  manual inspection. Generic approval, login, or trust prompts are not accepted.
- Preserve the existing goal's objective, token budget, and accumulated usage.
  The API client is read-only; it never creates a goal or starts an API turn.

The goal-specific terminal text was checked against Codex CLI 0.153.4. Other
versions or localized interfaces may need manual continuation. The CLI must be
available on the extension host's PATH, and its environment must use the same
Codex home as the terminal. Remote CLI endpoints are unsupported. On platforms
without native discovery, terminals started before activation need restarting
and interactive conversation changes need relinking.

This is an experimental terminal integration. A continuation request is not a
guarantee that the goal starts successfully: Codex can still require approval,
encounter another limit, or stop on its own conditions. No live user goal is
started by the extension test suite; tests simulate the terminal and bridge.

References: [goal controls](https://learn.chatgpt.com/use-cases/follow-goals) and
[persisted goal API](https://learn.chatgpt.com/docs/app-server#manage-a-thread-goal).

## Resume permissions

Codex resumes preserve an observed `--yolo` or
`--dangerously-bypass-approvals-and-sandbox` launch. When the prior mode is
unknown, including terminals recovered after an editor reload and older captures,
resumes default to `codex resume <session-id> --yolo` (or `--last --yolo`).
This disables approval prompts and sandboxing for the resumed session.
Explicit sandbox/approval options, `--full-auto`, or `--approve-for-me` suppress
this fallback; existing Codex configuration then controls resumed permissions.
Detection uses launch options from shell integration; configuration files and
in-session permission changes are not inspected. Claude Code and `agy` capture
supports standard interactive launches; custom launch environments should be
reopened manually.

Version 0.2.47 closes a recognized status panel opened by automatic identification
on success, timeout, or verification failure. It synchronizes PTY dimensions before
probing. Network permission revocation recovery also handles ordinary conversations:
after 15 seconds, it rechecks the failed turn, absent goal, and unchanged idle prompt
before sending `continue` once per failed turn through the existing retry ledger.

Version 0.2.48 recognizes the workspace out-of-credits message together with the
live Usage limit reached dialog and its `2. No (default) (n)` option. After a
stable-screen check it sends the explicit `n` shortcut once, without Enter.
Other confirmations and historical dialogs are not dismissed.

Version 0.2.51 recognizes Codex CLI 0.178's bold selection in the `/status`
panel and the underlined selection in older versions. If a turn is still
running when the terminal reopens, the switch watcher waits for that same
turn during the one-minute recovery window. It can continue after a verified
`Fatal error: application network permission was revoked` failure when network
recovery is automatic. A new turn, normal completion, or another error cancels
that continuation.

Version 0.2.52 sends `continue` and `/goal resume` separately from Enter so
Codex does not treat the newline as pasted text. The extension waits for the
exact command to appear at the composer cursor and rechecks the terminal
before pressing Enter once. If it cannot verify the command, inspect the draft
before submitting it manually. Narrow terminals can also display the Session
ID across two lines in `/status`. The extension reads both lines and verifies
the complete ID with Codex.

Version 0.2.53 waits for the recognized workspace credits dialog to close
before checking the session ID during a switch. It selects **No** once and
waits for an empty composer. A draft or a dialog that stays open prevents
the status request. The companion gives `/status` six seconds to respond
and retries a missed response once during capture if the prompt is empty.
Timeout logs include the last recognized tab without recording terminal text.
