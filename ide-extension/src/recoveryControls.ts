import * as vscode from "vscode";
import type { RetryTurn } from "./capacityRetry";
import { effectiveMode, labels, matches, matchTurn, validRules, type Mode, type RecoveryRule } from "./recovery";

const config = () => vscode.workspace.getConfiguration("aiAccountSwitcherResume");
export const rules = () => validRules(config().get("customRules", []));
export function mode(key: string): Mode {
  const settings = config();
  if (!settings.get("enabled", true)) return "off";
  if (key === "staleGoalDialog") {
    const explicit = settings.inspect?.<string>(key);
    if (!explicit?.workspaceValue && !explicit?.globalValue && !settings.get("cleanupStaleGoalDialogs", true)) return "off";
  }
  const value = settings.get<string>(key, "automatic");
  return value === "ask" || value === "off" ? value : "automatic";
}
const notes = new WeakMap<vscode.Terminal, string>();
const offers = new WeakMap<vscode.Terminal, Map<string, string>>();
export function explain(terminal: vscode.Terminal, message: string): void { notes.set(terminal, message); }
export function clearRecovery(terminal: vscode.Terminal): void { notes.delete(terminal); offers.delete(terminal); }
export function ask(terminal: vscode.Terminal, kind: string, event: string, reason: string): void {
  explain(terminal, reason);
  const seen = offers.get(terminal) ?? new Map<string, string>();
  if (seen.get(kind) === event) return;
  seen.set(kind, event);
  offers.set(terminal, seen);
  void vscode.window.showInformationMessage(reason, "Show terminal").then(choice => {
    if (choice && offers.get(terminal) === seen && vscode.window.terminals.includes(terminal)) terminal.show();
  });
}

type Sample = { turn?: RetryTurn | null; text?: string };
export function registerRecoveryControls(context: vscode.ExtensionContext,
  sample: (terminal: vscode.Terminal, provider: string) => Promise<Sample>) {
  const active = () => vscode.window.activeTerminal;
  async function preview(save: boolean) {
    const terminal = active();
    const provider = await vscode.window.showQuickPick(["codex", "claude", "agy"] as const, { title: "Choose a recovery provider" });
    if (provider !== "codex" && provider !== "agy" && provider !== "claude") return;
    const message = (await vscode.window.showInputBox({ title: "Message to match (literal text)", validateInput: s =>
      s.trim().length < 4 || s.length > 512 || /[\r\n]/.test(s) ? "Enter 4–512 characters on one line." : undefined }))?.trim();
    if (!message) return;
    const action = provider === "codex" ? await vscode.window.showQuickPick(["capacityRetry", "networkGoal"] as const, {
      title: "Treat a matching failed turn as" }) : "notify";
    if (action !== "capacityRetry" && action !== "networkGoal" && action !== "notify") return;
    const rule: RecoveryRule = { provider, message, action, mode: "ask" };
    const current = terminal ? await sample(terminal, provider) : {};
    let description: string;
    let selected = { action: rule.action, mode: rule.mode };
    if (provider === "codex" && current.turn?.status === "failed") {
      const match = matchTurn(current.turn, [...rules(), rule]);
      if (match) selected = match;
      description = match === rule ? "This rule matches the latest failed turn." :
        match ? "An existing match takes precedence for the latest failed turn." : "This rule misses the latest failed turn.";
    } else if (provider !== "codex" && current.text) {
      description = matches(current.text, message) ? "Matches recent terminal output." : "No match in recent terminal output.";
    } else description = "No matching-provider sample is available in the selected terminal.";
    const summary = description + " " + labels[selected.action] + " · " +
      (selected.action === "notify" ? "notification only." : effectiveMode(mode(selected.action), selected.mode) + ".");
    if (!save) { void vscode.window.showInformationMessage(summary); return; }
    if (await vscode.window.showInformationMessage(summary, "Save rule") !== "Save rule") return;
    const existing = config().get<RecoveryRule[]>("customRules", []);
    if (!Array.isArray(existing)) return;
    if (existing.some(r => r?.provider === provider && typeof r.message === "string" &&
        r.message.trim().toLowerCase() === message.toLowerCase())) {
      void vscode.window.showInformationMessage("This message already has a rule. Edit Custom Rules in Settings."); return;
    }
    await config().update("customRules", [...existing, rule], vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage("Recovery rule saved in Ask mode.");
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("aiAccountSwitcherResume.addRecoveryRule", () => preview(true)),
    vscode.commands.registerCommand("aiAccountSwitcherResume.previewRecoveryRule", () => preview(false)),
    vscode.commands.registerCommand("aiAccountSwitcherResume.explainLastStop", async () => {
      const terminal = active();
      let message = terminal && notes.get(terminal);
      if (terminal && !message) {
        const { turn } = await sample(terminal, "codex");
        const match = matchTurn(turn ?? null, rules());
        if (match) message = labels[match.action] + " matched the latest failed turn. Configured mode: " +
          effectiveMode(mode(match.action), match.mode) + ". No delivery recorded in this window.";
      }
      void vscode.window.showInformationMessage(message ?? "No recovery decision recorded for this terminal.");
    }),
  );
}
