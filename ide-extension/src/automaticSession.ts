import type { TerminalSnapshot } from "./terminalScreen.ts";

export interface AutomaticSessionTerminal {
  valid(): boolean;
  read(): Promise<TerminalSnapshot | undefined>;
  status(): void;
  enter(): void;
  nextTab?(): void;
  closePanel?(): void;
  dismissCredits?(): Promise<void>;
  retryMissedResponse?: boolean;
  verify(id: string): Promise<boolean>;
  wait(ms: number): Promise<void>;
  diagnostic?(reason: string): void;
}

/** Use only newly observed /status output; old scrollback never establishes identity. */
export async function identifyAutomaticSession(terminal: AutomaticSessionTerminal, requestStatus = false, requireFresh = false): Promise<string | undefined> {
  const result = await probeSession(terminal, requestStatus, requireFresh);
  if (result !== null) return result;
  // Capture has a single chance to report a session to the switcher.
  // Retry a missed response only after the previous probe has closed.
  if (!requireFresh || !terminal.retryMissedResponse || !terminal.valid()) return;
  const screen = await terminal.read();
  if (!terminal.valid() || screen?.composer !== "empty" || screen.statusPanel || screen.statusTab ||
      screen.workspaceCreditsDialog || screen.waitingForStartup) return;
  terminal.diagnostic?.("retrying_capture_at_empty_prompt");
  return (await probeSession(terminal, requestStatus, requireFresh)) ?? undefined;
}

/** Only a submitted /status with no fresh response returns null. */
async function probeSession(terminal: AutomaticSessionTerminal, requestStatus: boolean, requireFresh: boolean): Promise<string | undefined | null> {
  const defer = (reason: string) => { terminal.diagnostic?.(reason); return undefined; };
  if (!terminal.valid()) return;
  let before = await terminal.read();
  if (!terminal.valid()) return;
  if (!before) return defer("no_live_output");
  // A user-requested status response in this live output stream is exact evidence too.
  if (!requireFresh && before.statusId && await terminal.verify(before.statusId) && terminal.valid()) return before.statusId;
  if (!requestStatus) return;
  // Restored terminals may only see this dialog on the next heartbeat.
  // A switch needs to wait for its dismissal before recording zero sessions.
  if (requireFresh && before.workspaceCreditsDialog && terminal.dismissCredits) {
    await terminal.dismissCredits();
    for (let poll = 0; poll < 15; poll++) {
      await terminal.wait(150);
      if (!terminal.valid()) return;
      before = await terminal.read();
      if (!terminal.valid() || !before) return;
      if (!before.workspaceCreditsDialog && before.composer === "empty") break;
      if (before.statusPanel || before.statusTab || before.composerReason === "visible_input_at_cursor") break;
    }
  }
  if (before.waitingForStartup) return defer("waiting_for_startup");
  if (before.workspaceCreditsDialog) return defer("workspace_credits_dialog");
  if (before.statusPanel || before.statusTab) return defer("status_already_open");
  if (before.composer !== "empty") return defer(before.composerReason ?? "composer_not_empty");
  await terminal.wait(150);
  const current = await terminal.read();
  // /status is available while Codex is working. Agent output may change while
  // the user's composer stays empty; it must not prevent early identification.
  if (!terminal.valid() || current?.composer !== "empty" || current.waitingForStartup ||
      current.workspaceCreditsDialog || current.statusPanel || current.statusTab) return defer("composer_changed");
  terminal.status();
  // Verify that the TUI echoed only our slash command before submitting it.
  for (let poll = 0; poll < 8; poll++) {
    await terminal.wait(150);
    const entered = await terminal.read();
    if (!terminal.valid() || !entered || entered.statusPanel || entered.statusTab || entered.workspaceCreditsDialog) {
      return defer("status_input_changed");
    }
    // A redraw can temporarily move the cursor off the prompt. Only the
    // complete, exact command at the live cursor authorizes Enter.
    if (entered.composer === "status") break;
    if (poll === 7) return defer(entered.composer === "other" ? "status_input_changed" : "status_echo_timeout");
  }
  terminal.enter();
  try {
    let expectedTab: TerminalSnapshot["statusTab"] = "Overview";
    let lastPanel = "panel_not_seen";
    // A quota lookup can delay the status panel beyond three seconds.
    // Give it six seconds, plus up to 12 seconds for a queued startup.
    let startupPolls = 0;
    for (let attempt = 0; attempt < 40;) {
      await terminal.wait(150);
      if (!terminal.valid()) return;
      const response = await terminal.read();
      if (!terminal.valid() || !response) return;
      if (response.statusPanel) lastPanel = response.statusTab ?? "tab_not_recognized";
      if (response.waitingForStartup && !response.statusPanel && startupPolls < 80) {
        startupPolls++;
        continue;
      }
      attempt++;
      if (response.statusTab === expectedTab && terminal.nextTab && expectedTab !== "Session") {
        expectedTab = expectedTab === "Overview" ? "Configuration" : "Session";
        terminal.nextTab();
        continue;
      }
      if (response.statusRevision <= before.statusRevision || !response.statusId) continue;

      if (await terminal.verify(response.statusId) && terminal.valid()) return response.statusId;
      return defer("status_verification_failed");
    }
    terminal.diagnostic?.(`no_fresh_status_response (${lastPanel})`);
    return null;
  } finally {
    await closeProbePanel(terminal);
  }
}

async function closeProbePanel(terminal: AutomaticSessionTerminal): Promise<void> {
  if (!terminal.closePanel || !terminal.valid()) return;
  const panel = await terminal.read();
  if (!terminal.valid() || !(panel?.statusPanel || panel?.statusTab) || panel.workspaceCreditsDialog) return;
  terminal.closePanel();
  for (let poll = 1; poll <= 12; poll++) {
    await terminal.wait(150);
    if (!terminal.valid()) return;
    const screen = await terminal.read();
    if (!terminal.valid() || !screen || !(screen.statusPanel || screen.statusTab)) return;
    // Retry once only while the same recognized tab is still visible.
    if (screen.statusTab !== panel.statusTab || screen.workspaceCreditsDialog) return;
    if (poll === 6 && panel.statusTab && screen.text === panel.text) terminal.closePanel();
  }
  terminal.diagnostic?.("status_panel_still_open");
}
