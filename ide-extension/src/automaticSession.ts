import type { TerminalSnapshot } from "./terminalScreen.ts";

export interface AutomaticSessionTerminal {
  valid(): boolean;
  read(): Promise<TerminalSnapshot | undefined>;
  status(): void;
  enter(): void;
  nextTab?(): void;
  closePanel?(): void;
  verify(id: string): Promise<boolean>;
  wait(ms: number): Promise<void>;
  diagnostic?(reason: string): void;
}

/** Use only newly observed /status output; old scrollback never establishes identity. */
export async function identifyAutomaticSession(terminal: AutomaticSessionTerminal, requestStatus = false, requireFresh = false): Promise<string | undefined> {
  const defer = (reason: string) => { terminal.diagnostic?.(reason); return undefined; };
  if (!terminal.valid()) return;
  const before = await terminal.read();
  if (!terminal.valid()) return;
  if (!before) return defer("no_live_output");
  // A user-requested status response in this live output stream is exact evidence too.
  if (!requireFresh && before.statusId && await terminal.verify(before.statusId) && terminal.valid()) return before.statusId;
  if (!requestStatus) return;
  if (before.composer !== "empty") return defer(before.composerReason ?? "composer_not_empty");
  await terminal.wait(150);
  const current = await terminal.read();
  // /status is available while Codex is working. Agent output may change while
  // the user's composer stays empty; it must not prevent early identification.
  if (!terminal.valid() || current?.composer !== "empty") return defer("composer_changed");
  terminal.status();
  // Verify that the TUI echoed only our slash command before submitting it.
  await terminal.wait(150);
  const entered = await terminal.read();
  if (!terminal.valid() || entered?.composer !== "status") return defer("status_input_changed");
  terminal.enter();
  try {
  let expectedTab: TerminalSnapshot["statusTab"] = "Overview";
  for (let attempt = 0; attempt < 20; attempt++) {
    await terminal.wait(150);
    if (!terminal.valid()) return;
    const response = await terminal.read();
    if (!terminal.valid() || !response) return;
    if (response.statusTab === expectedTab && terminal.nextTab && expectedTab !== "Session") {
      expectedTab = expectedTab === "Overview" ? "Configuration" : "Session";
      terminal.nextTab();
      continue;
    }
    if (response.statusRevision <= before.statusRevision || !response.statusId) continue;

    if (await terminal.verify(response.statusId) && terminal.valid()) return response.statusId;
    return defer("status_verification_failed");
  }
  return defer("no_fresh_status_response");
  } finally {
    // Close only a recognized status panel opened by this probe, including
    // timeouts and verification errors. Never Escape a user's composer/dialog.
    if (terminal.valid()) {
      const last = await terminal.read();
      if (terminal.valid() && (last?.statusPanel || last?.statusTab)) terminal.closePanel?.();
    }
  }
}
