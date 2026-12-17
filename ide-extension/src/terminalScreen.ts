import { workspaceCreditsDialog } from "./workspaceCredits.ts";
import * as xterm from "@xterm/headless";
import type { Terminal as XtermTerminal } from "@xterm/headless";
import { SESSION_ID, sessionIdFromStatus } from "./goal.ts";

export interface TerminalSnapshot {
  text: string;
  composer: "empty" | "status" | "continue" | "/goal resume" | "other";
  composerReason?: string;
  statusId?: string;
  footerId?: string;
  statusRevision: number;
  statusPanel?: boolean;
  waitingForStartup?: boolean;
  workspaceCreditsDialog?: boolean;
  statusTab?: "Overview" | "Configuration" | "Session";
}

// At 56 columns Codex puts the UUID below its label and splits it across
// two rows. Only join adjacent, aligned fragments inside the Session tab.
function sessionTabId(rows: string[]): string | undefined {
  const label = rows.findIndex(row => /^\s*Session(?: ID)?:/i.test(row));
  if (label < 0) return;
  const value = rows[label].slice(rows[label].indexOf(":") + 1).trim();
  if (value) return SESSION_ID.test(value) ? value.toLowerCase() : undefined;
  let id = "";
  let column: number | undefined;
  for (const row of rows.slice(label + 1)) {
    const match = /^(\s+)([a-f0-9-]+)\s*$/i.exec(row);
    if (!match || (column !== undefined && match[1].length !== column)) break;
    column = match[1].length;
    id += match[2];
  }
  return SESSION_ID.test(id) ? id.toLowerCase() : undefined;
}

/** In-memory rendering of the output stream; never opens editor UI or stores text. */
export class TerminalScreen {
  private terminal: XtermTerminal;
  private pending: Promise<void> = Promise.resolve();
  private statusId?: string;
  private statusRevision = 0;
  private panelId?: string;
  private rawStatusId?: string;
  private tail = "";
  constructor(cols = 120, rows = 40) {
    const Terminal = (xterm as any).Terminal ?? (xterm as any).default.Terminal;
    this.terminal = new Terminal({cols, rows, scrollback: 200, allowProposedApi: true});
  }
  write(data: string): void {
    this.tail = (this.tail + data).slice(-8192);
    const observed = sessionIdFromStatus(this.tail);
    if (observed) {
      this.rawStatusId = observed;
      this.tail = "";
    }
    this.pending = this.pending.then(() => new Promise<void>(resolve => this.terminal.write(data, resolve)));
  }
  resize(cols: number, rows: number): void {
    this.terminal.resize(Math.max(2, cols), Math.max(2, rows));
  }
  async snapshot(): Promise<TerminalSnapshot> {
    await this.pending;
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let y = Math.max(0, buffer.baseY - 80); y < buffer.length; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
    const text = lines.join("\n");
    // Only navigate a live status panel with the Codex title and footer.
    const viewport = lines.slice(-this.terminal.rows);
    const waitingForStartup = viewport.some(row => /^\s*Waiting for startup\s*·\s*esc cancel/i.test(row));
    let statusTab: TerminalSnapshot["statusTab"];
    const header = viewport.findIndex(row => /Session status\b/.test(row));
    const footer = viewport.findIndex((row, i) => i > header && /tabs.*esc close/i.test(row));
    const statusPanel = header >= 0 && footer > header;
    let panelId: string | undefined;
    if (statusPanel) {
      const index = viewport.findIndex((row, i) => i > header && i < footer && /^\s*Overview\s+Configuration\s+Session\s*$/.test(row));
      if (index >= 0) {
        const tabs = buffer.getLine(buffer.length - viewport.length + index);
        const labels = (["Overview", "Configuration", "Session"] as const).map(name => ({
          name, cell: tabs?.getCell(viewport[index].indexOf(name)),
        }));
        // Older clients underline the selection. Codex 0.178 instead uses
        // one bold label and dims both neighbors, independent of theme.
        const underlined = labels.filter(({cell}) => cell?.isUnderline());
        if (underlined.length === 1) statusTab = underlined[0].name;
        else if (!underlined.length) {
          const selected = labels.filter(({cell}) => cell?.isBold() && !cell.isDim());
          if (selected.length === 1 && labels.every(tab => tab === selected[0] || tab.cell?.isDim())) {
            statusTab = selected[0].name;
          }
        }
        if (statusTab === "Session") panelId = sessionTabId(viewport.slice(index + 1, footer));
      }
    }
    // A reopened Session tab is fresh evidence even when it shows the same
    // UUID. Re-reading one frame or seeing scrollback behind a panel is not.
    const observed = statusPanel ? panelId : this.rawStatusId ?? sessionIdFromStatus(text);
    const fresh = statusPanel ? panelId !== this.panelId : !!this.rawStatusId || observed !== this.statusId;
    if (observed && fresh) {
      this.statusId = observed;
      this.statusRevision++;
    }
    this.rawStatusId = undefined;
    this.panelId = panelId;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY);
    // Read only the live Codex footer beneath the composer cursor. UUIDs in
    // command output, user input, and scrollback are not terminal identities.
    let footerId: string | undefined;
    if (/^\s*› /.test(line?.translateToString(true) ?? "")) {
      for (let offset = 1; offset <= 3 && buffer.cursorY + offset < this.terminal.rows; offset++) {
        const row = buffer.getLine(buffer.baseY + buffer.cursorY + offset)?.translateToString(true).trim();
        if (!row) continue;
        const first = row.split(/\s+·\s+/)[0];
        if (SESSION_ID.test(first)) footerId = first.toLowerCase();
        break;
      }
    }
    const prefix = line?.translateToString(false, 0, buffer.cursorX) ?? "";
    const suffix = line?.translateToString(true, buffer.cursorX) ?? "";
    let composer: TerminalSnapshot["composer"] = "other";
    let composerReason = "cursor_not_at_empty_composer";
    // The cursor sits just after the prompt for an empty composer. Placeholder
    // cells must be dim, so actual input is never mistaken for a suggestion.
    if (/^\s*› $/.test(prefix) && suffix.trim()) {
      let placeholder = true;
      for (let x = buffer.cursorX; x < (line?.length ?? 0); x++) {
        const cell = line?.getCell(x);
        if (cell?.getChars().trim() && !cell.isDim()) { placeholder = false; break; }
      }
      if (placeholder) { composer = "empty"; composerReason = "empty_placeholder"; }
      else composerReason = "visible_input_at_cursor";
    }
    if (/^\s*› \/status$/.test(prefix) && !suffix.trim()) composer = "status";
    // The cursor must be at the end of our single line, with no draft below.
    const nextRow = buffer.getLine(buffer.baseY + buffer.cursorY + 1)?.translateToString(true).trim();
    if (!suffix.trim() && (!nextRow || (footerId && nextRow.startsWith(footerId)))) {
      if (/^\s*› continue$/.test(prefix)) composer = "continue";
      if (/^\s*› \/goal resume$/.test(prefix)) composer = "/goal resume";
    }
    return {waitingForStartup, workspaceCreditsDialog: workspaceCreditsDialog(text, viewport.join("\n")), text, composer, composerReason, statusPanel, statusTab, footerId, statusId: statusPanel ? panelId : this.statusId, statusRevision: this.statusRevision};
  }
  dispose(): void { void this.pending.then(() => this.terminal.dispose()); }
}
