import { effectiveMode, matchTurn, matches } from "./recovery";
import { registerRecoveryControls, ask, clearRecovery, explain, mode, rules } from "./recoveryControls";
import { PROTOCOL_VERSION, REQUEST_MAX_AGE_MS, processBridgeRequests, type IdeKind, type BridgeRequest, type CapturedSession, type BridgeResponse, type ClientHeartbeat, readJson, writeJson, reserveResponse, claimSession } from "./resumeBridge";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

import { classifyCommand, isLastResumeCommand, resumeInvocation, RESUME_TOOLS, sessionIdFromCommand, yoloFromCommand, launchFromCommand, launchFromArgs, providerLaunch, hasShellSafeArguments, type ResumeLaunch, type ResumeTool } from "./session";
import { CodexReader } from "./codexRpc";
import { linuxProviderForTerminal, discoverNativeClaudeSessions, claudeSessionForTerminal, discoverSessions, discoverUnixCodexProcesses, ownerForTerminal } from "./sessionDiscovery";
import { identifyAutomaticSession } from "./automaticSession";
import { redrawTerminal } from "./terminalRedraw";
import { readTerminalBuffer, startTerminalObservation, observeTerminalOutput, resizeTerminalBuffer, resetTerminalBuffer } from "./terminalBuffer";
import { GoalDialogCleanup } from "./goalDialogCleanup";
import { GoalContinuationPreference } from "./goalPreference";
import { RetryLedger, RetryPrompt, NetworkResumePrompt, CodexUpdatePrompt, type RetryTurn, networkPermissionRevoked, retryDelay, goalKey } from "./capacityRetry";
import { cleanTerminalText, SESSION_ID, canContinueGoal, captureGoal, fingerprint, goalReadyAction, sessionIdFromStatus, type GoalCapture } from "./goal";

const POLL_INTERVAL_MS = 250;
const HEARTBEAT_INTERVAL_MS = 2_000;
const CLIENT_MAX_AGE_MS = 6_000;

interface ActiveExecution {
  launch?: ResumeLaunch;
  launchError?: string;
  yolo?: boolean;
  resumeLast?: boolean;
  execution?: vscode.TerminalShellExecution;
  tool: ResumeTool;
  cwd: string;
  terminalProcessId?: number;
  statusRequestedForPid?: number;
  footerRepaintedForPid?: number;
  sessionId?: string;
  discovered?: boolean;
  outputRevision?: number;
  recentText?: string;
  retryPrompt?: RetryPrompt;
  networkResumePrompt?: NetworkResumePrompt;
  updatePrompt?: CodexUpdatePrompt;
  updatePromptLogged?: boolean;
  codexProcessId?: number;
  providerProcessId?: number;
}

let bridgeRoot = "";
let clientId = "";
let extensionVersion: string | undefined;
let ideKind: IdeKind = "vscode";
let output: vscode.OutputChannel;
let pollTimer: NodeJS.Timeout | undefined;
let heartbeatTimer: NodeJS.Timeout | undefined;
let polling = false;
let heartbeatWrites: Promise<void> = Promise.resolve();
let discoveryTimer: NodeJS.Timeout | undefined;
let discovering: Promise<void> | undefined;
const unlinkedCodexNotices = new WeakMap<vscode.Terminal, number>();
const automaticBindings = new Map<vscode.Terminal, Promise<void>>();
const automaticBindingAfter = new Map<vscode.Terminal, number>();
let stopped = false;
let discoveryScript = "";
let retryTimer: NodeJS.Timeout | undefined;
let retryPolling = false;
let retryBlockedUntil = 0;
let retryGeneration = 0;
const retryNotified = new Map<string, string>();
const retrySent = new Map<string, { turn: string; at: number; warned: boolean }>();
const retryPending = new Map<vscode.Terminal, { turn: string; due: number; goal: string; generation: number }>();
const networkResumePending = new Map<vscode.Terminal, { turn: string; due: number; goal: string; revision: number; action: "confirm" | "resume" | "continue" }>();
const updatingSessions = new Set<string>();
const updateChecks = new Set<vscode.Terminal>();
const updateResumes = new Map<vscode.Terminal, { execution: vscode.TerminalShellExecution; session: CapturedSession }>();
let networkResumePolling = false;

function turnMode(turn: RetryTurn | null, action: "capacityRetry" | "networkGoal") {
  const match = matchTurn(turn, rules());
  return match?.action === action ? effectiveMode(mode(action), match.mode) : "off";
}
function cancelRetries(): void {
  retryGeneration++;
  retryPending.clear();
  networkResumePending.clear();
  for (const active of activeExecutions.values()) active.retryPrompt?.invalidate();
}

// Codex can treat text plus Enter in one write as a multiline paste. Let
// the composer echo the command, then check again before sending Enter alone.
async function submitCodexCommand(
  terminal: vscode.Terminal, active: ActiveExecution, command: "continue" | "/goal resume",
  valid: () => boolean, eligibleTurn?: (turn: RetryTurn | null) => boolean,
  restored?: LiveCapture,
): Promise<boolean> {
  const session = active.sessionId;
  const generation = retryGeneration;
  const current = () => !stopped && enabled() && generation === retryGeneration &&
    activeExecutions.get(terminal) === active && active.sessionId === session &&
    (!!active.execution || restored?.active === active) && terminalExecutions.get(terminal) === active.execution &&
    !automaticBindings.has(terminal) && (command !== "/goal resume" || continueGoals()) && valid();
  const cancel = (reason: string) => {
    output.appendLine(`Withheld Enter for ${command}: ${reason}. Inspect the terminal before continuing.`);
    return false;
  };
  if (!session || !current()) return cancel("terminal no longer eligible");
  terminal.sendText(command, false);
  const echo = async () => {
    const screen = await readTerminalBuffer(terminal);
    const visibleId = screen?.footerId ?? (restored && screen?.statusId);
    if (!current() || !screen || screen.statusPanel || screen.workspaceCreditsDialog || screen.waitingForStartup ||
        (visibleId && visibleId !== session)) return;
    return screen.composer;
  };
  for (let poll = 0; poll < 8; poll++) {
    await new Promise(resolve => setTimeout(resolve, 150));
    const composer = await echo();
    if (composer === "empty") continue;
    if (composer !== command) return cancel("composer or terminal changed");
    // A slow terminal can receive the text just before the first poll.
    // Start the separation from the visible echo, even in that case.
    await new Promise(resolve => setTimeout(resolve, 100));
    if (eligibleTurn) {
      const latest = await within(codexReader.latestTurn(session, active.cwd), 1500);
      if (latest === undefined || !eligibleTurn(latest)) return cancel("turn changed or could not be verified");
    }
    if (await echo() !== command) return cancel("composer or terminal changed");
    terminal.sendText("", true);
    return true;
  }
  return cancel("exact command echo was not observed");
}

async function pollNetworkGoalResumes(): Promise<void> {
  if (networkResumePolling || stopped || !continueGoals() || mode("networkGoal") === "off") return;
  networkResumePolling = true;
  const generation = retryGeneration;
  const ledger = new RetryLedger(path.join(bridgeRoot, "network-goal-resumes"));
  try {
    for (const [terminal, active] of activeExecutions) {
    const session = active.sessionId;
    const dialog = active.networkResumePrompt;
    const idle = active.retryPrompt;
    const action = dialog?.observedAt ? "confirm" : idle?.observedAt ? "resume" : undefined;
    const prompt = action === "confirm" ? dialog : idle;
    if (active.tool !== "codex" || !active.execution || !session || !prompt?.observedAt || !action) continue;
    const valid = () => !stopped && continueGoals() && generation === retryGeneration &&
      activeExecutions.get(terminal) === active && active.sessionId === session && !!prompt.observedAt;
    try {
      const turn = await codexReader.latestTurn(session, active.cwd);
      if (!valid()) return;
      if (!turn || turnMode(turn, "networkGoal") === "off" || !Number.isFinite(turn.completedAt) ||
          Date.now() - turn.completedAt! * 1000 > 15 * 60000 || turn.completedAt! * 1000 > Date.now() + 5000 ||
          prompt.observedAt < turn.completedAt! * 1000) { networkResumePending.delete(terminal); continue; }
      // The post-switch watcher owns this turn while it verifies startup and input.
      const attempt = resumeAttempts.get(terminal);
      if (attempt?.continuation?.previousTurn === turn.id || attempt?.continuedTurn === turn.id) {
        networkResumePending.delete(terminal);
        continue;
      }
      const goal = await codexReader.readGoal(session, active.cwd);
      if (!valid()) return;
      // A transient network failure may mark the goal blocked while Codex is
      // already displaying the same Resume goal choice as for a paused goal.
      const key = goal === null && action === "resume" ? "ordinary-conversation"
        : goal && ["paused", "blocked"].includes(goal.status) ? goalKey(goal) : undefined;
      const recoveryAction = goal === null ? "continue" : action;
      if (!key) { networkResumePending.delete(terminal); continue; }
      if (turnMode(turn, "networkGoal") === "ask") {
        ask(terminal, "networkGoal", turn.id, "Network interruption matched. Inspect this terminal to continue the conversation.");
        continue;
      }
      let pending = networkResumePending.get(terminal);
      if (!pending || pending.turn !== turn.id || pending.goal !== key || pending.revision !== prompt.revision || pending.action !== recoveryAction) {
        pending = { turn: turn.id, due: Date.now() + 15000, goal: key, revision: prompt.revision, action: recoveryAction };
        networkResumePending.set(terminal, pending);
        output.appendLine(`Network recovery ${recoveryAction} scheduled in 15 seconds for ${session}.`);
      }
      if (Date.now() < pending.due) continue;
      const revision = prompt.revision;
      const latest = await codexReader.latestTurn(session, active.cwd);
      const currentGoal = await codexReader.readGoal(session, active.cwd);
      if (!valid() || prompt.revision !== revision || latest?.id !== pending.turn || turnMode(latest, "networkGoal") !== "automatic" ||
          (pending.goal === "ordinary-conversation" ? currentGoal !== null
            : !currentGoal || !["paused", "blocked"].includes(currentGoal.status) || goalKey(currentGoal) !== pending.goal)) { networkResumePending.delete(terminal); continue; }
      const captured = pendingGoals.get(terminal);
      if (captured && currentGoal && (!captured.goal || captured.goal.fingerprint !== fingerprint(currentGoal) ||
          captured.goal.tokenBudget !== currentGoal.tokenBudget || currentGoal.tokensUsed < captured.goal.tokensUsed ||
          (currentGoal.tokenBudget !== null && currentGoal.tokensUsed >= currentGoal.tokenBudget))) {
        networkResumePending.delete(terminal); continue;
      }
      const claimed = await ledger.claim(session, pending.turn);
      networkResumePending.delete(terminal);
      if (!claimed) { output.appendLine(`Network goal resume already handled or retry limit reached for ${session}.`); continue; }
      if (!valid() || prompt.revision !== revision) continue;
      explain(terminal, "Network goal recovery requested after verifying the failed turn and goal.");
      prompt.invalidate();
      clearPendingGoal(terminal);
      if (recoveryAction === "confirm") terminal.sendText("", true);
      else if (!await submitCodexCommand(terminal, active, recoveryAction === "continue" ? "continue" : "/goal resume",
        continueGoals, turn => turn?.id === pending.turn && turnMode(turn, "networkGoal") === "automatic")) continue;
      output.appendLine(`${recoveryAction === "confirm" ? "Selected Resume goal" : recoveryAction === "continue" ? "Sent continue at a fresh idle prompt" : "Sent /goal resume at a fresh idle prompt"} after the network permission error for ${session}.`);
    } catch (error) {
      output.appendLine(`Network goal resume check failed for ${session}: ${String(error)}`);
    }
    }
  } finally { networkResumePolling = false; }
}
async function offerRetry(terminal: vscode.Terminal, active: ActiveExecution, turn: string, reason: string): Promise<void> {
  explain(terminal, reason);
  const session = active.sessionId;
  if (!session || retryNotified.get(session) === turn) return;
  retryNotified.set(session, turn);
  output.appendLine(`Capacity retry: ${reason}`);
  void vscode.window.showInformationMessage(`Codex model is at capacity. ${reason}`, "Copy continue", "Dismiss").then(async choice => {
    if (choice === "Copy continue" && activeExecutions.get(terminal) === active && !stopped) {
      await vscode.env.clipboard.writeText("continue");
      terminal.show();
    }
  }).then(undefined, () => {});
}
async function pollCapacityRetries(): Promise<void> {
  if (retryPolling || stopped || mode("capacityRetry") === "off" || Date.now() < retryBlockedUntil) return;
  retryPolling = true;
  const generation = retryGeneration;
  const ledger = new RetryLedger(path.join(bridgeRoot, "capacity-retries"));
  try {
    const sessions = new Set(Array.from(activeExecutions.values(), active => active.sessionId));
    for (const id of retryNotified.keys()) if (!sessions.has(id)) retryNotified.delete(id);
    // The durable retry ledger still guards delivery after a terminal is closed.
    for (const id of retrySent.keys()) if (!sessions.has(id)) retrySent.delete(id);
    for (const [terminal, active] of activeExecutions) {
      const session = active.sessionId;
      if (active.tool !== "codex" || !session) continue;
      try {
      const valid = () => !stopped && enabled() && generation === retryGeneration && Date.now() >= retryBlockedUntil && activeExecutions.get(terminal) === active && active.sessionId === session;
      const turn = await codexReader.latestTurn(session, active.cwd);
      if (!valid()) return;
      const sent = retrySent.get(session);
      if (sent) {
        if (turn && turn.id !== sent.turn) {
          output.appendLine(`Capacity retry acknowledged by a new turn for ${session}.`);
          retrySent.delete(session);
        } else {
          if (!sent.warned && Date.now() - sent.at > 15000) {
            sent.warned = true;
            await offerRetry(terminal, active, sent.turn, "A new turn was not confirmed. Inspect the terminal; no duplicate will be sent.");
          }
          continue;
        }
      }
      if (!turn || turnMode(turn, "capacityRetry") === "off" || !Number.isFinite(turn.completedAt) || Date.now() - turn.completedAt! * 1000 > 15 * 60000 || turn.completedAt! * 1000 > Date.now() + 5000) { retryPending.delete(terminal); continue; }
      const currentGoal = await codexReader.readGoal(session, active.cwd);
      if (!valid()) return;
      const key = goalKey(currentGoal);
      const prompt = active.retryPrompt;
      const deliverable = () => turnMode(turn, "capacityRetry") === "automatic" && vscode.window.activeTerminal !== terminal && !!active.execution && !!prompt?.observedAt && prompt.observedAt >= turn.completedAt! * 1000 && key !== undefined;
      if (!deliverable()) {
        retryPending.delete(terminal);
        await offerRetry(terminal, active, turn.id, turnMode(turn, "capacityRetry") === "ask" ? "Capacity retry is set to Ask." :
          vscode.window.activeTerminal === terminal ? "Capacity retry requires a background terminal." :
          key === undefined ? "Goal state or budget prevents automatic retry." : "A fresh empty Codex prompt was not verified.");
        continue;
      }
      let pending = retryPending.get(terminal);
      if (!pending || pending.turn !== turn.id) {
        const count = await ledger.count(session);
        if (!valid() || !deliverable()) continue;
        if (count >= 5) { await offerRetry(terminal, active, turn.id, "Automatic retry limit reached (five per hour)."); continue; }
        pending = { turn: turn.id, due: Date.now() + retryDelay(count), goal: key!, generation };
        retryPending.set(terminal, pending);
        explain(terminal, "Capacity retry scheduled. Waiting for the retry delay.");
        output.appendLine(`Capacity retry scheduled in ${Math.ceil((pending.due - Date.now()) / 1000)} seconds for ${session}.`);
      }
      if (Date.now() < pending.due) continue;
      const revision = prompt!.revision;
      const latest = await codexReader.latestTurn(session, active.cwd);
      const goal = await codexReader.readGoal(session, active.cwd);
      if (!valid() || !deliverable() || latest?.id !== turn.id || turnMode(latest, "capacityRetry") !== "automatic" || goalKey(goal) !== pending.goal || prompt!.revision !== revision) { retryPending.delete(terminal); continue; }
      const claimed = await ledger.claim(session, turn.id);
      retryPending.delete(terminal);
      if (!claimed) { await offerRetry(terminal, active, turn.id, "Retry already claimed or automatic retry limit reached."); continue; }
      // Claim once before typing, even if verification later prevents Enter.
      if (!valid() || !deliverable() || prompt!.revision !== revision) continue;
      prompt!.invalidate();
      if (!await submitCodexCommand(terminal, active, "continue", () => valid() && vscode.window.activeTerminal !== terminal,
        latest => latest?.id === turn.id && turnMode(latest, "capacityRetry") === "automatic")) continue;
      explain(terminal, "Sent one capacity retry for the verified failed turn.");
      retrySent.set(session, { turn: turn.id, at: Date.now(), warned: false });
      output.appendLine(`Sent one capacity retry for ${session}, failed turn ${turn.id}. Awaiting a new turn; this turn cannot be sent again.`);
      } catch { output.appendLine(`Capacity retry check unavailable for ${session}; inspect that terminal manually.`); }
    }
  } catch { output.appendLine("Capacity retry check unavailable; no retry input sent by the failed check."); }
  finally { retryPolling = false; }
}

const activeExecutions = new Map<vscode.Terminal, ActiveExecution>();
const terminalExecutions = new Map<vscode.Terminal, vscode.TerminalShellExecution>();
interface SwitchContinuation {
  previousTurn: string | null;
  runningAtLaunch: boolean;
  waitingFor?: string;
  checking: boolean;
  sent: boolean;
  live?: LiveCapture;
}

// Never serialize a terminal handle or trust a session ID from disk alone
// for live input. A window reload deliberately invalidates this capability.
interface LiveCapture {
  terminal: vscode.Terminal;
  active: ActiveExecution;
  pid: number;
  socket: string;
  session: CapturedSession;
  turn: RetryTurn | null;
  capturedAt: number;
}
const liveCaptures = new Map<string, Map<string, LiveCapture>>();

interface ResumeAttempt {
  copyId?: string;
  sessionId?: string;
  startedAt: number;
  continuation?: SwitchContinuation;
  continuedTurn?: string;
  execution?: vscode.TerminalShellExecution;
  probeCount?: number;
  verified?: boolean;
  outcomeBase?: string;
}
const resumeAttempts = new Map<vscode.Terminal, ResumeAttempt>();

function warnAboutUnlinkedCodex(terminal: vscode.Terminal, processId: number): void {
  if (unlinkedCodexNotices.get(terminal) === processId) return;
  unlinkedCodexNotices.set(terminal, processId);
  setTimeout(() => {
    if (stopped || !enabled() || !vscode.window.terminals.includes(terminal) || activeExecutions.get(terminal)?.sessionId) return;
    output.appendLine(`Codex PID ${processId} is awaiting automatic identification. Waiting for verified session evidence.`);
  }, 5_000);
}

async function bindAutomatically(terminal: vscode.Terminal, active: ActiveExecution, diagnostic: boolean, purpose?: "capture" | "resume"): Promise<void> {
  const fresh = purpose !== undefined;
  const mayRequestStatus = () => fresh || vscode.workspace.getConfiguration("aiAccountSwitcherResume")
    .get<boolean>("requestCodexStatus", false) && active.statusRequestedForPid !== active.codexProcessId;
  const requestStatus = mayRequestStatus();
  const pending = automaticBindings.get(terminal);
  if (pending) { await pending; if (!fresh) return; }
  if (!diagnostic && Date.now() < (automaticBindingAfter.get(terminal) ?? 0)) return;
  automaticBindingAfter.set(terminal, Date.now() + 60_000);
  const pid = active.codexProcessId;
  const valid = () => {
    if (stopped || !enabled() || !vscode.window.terminals.includes(terminal) || activeExecutions.get(terminal) !== active || !pid || active.codexProcessId !== pid) return false;
    try { process.kill(active.codexProcessId, 0); return true; } catch { return false; }
  };
  const binding = (async () => {
    if (requestStatus || diagnostic) output.appendLine(`Checking session identification for Codex PID ${active.codexProcessId}.`);
    // Recover the current composer after missed startup output. A repaint
    // preserves existing input and does not open editor UI.
    if (requestStatus && valid()) {
      await redrawTerminal(active.codexProcessId!, valid, (columns, rows) => resizeTerminalBuffer(terminal, columns, rows)).catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    const id = await identifyAutomaticSession({
      valid,
      read: () => readTerminalBuffer(terminal),
      dismissCredits: () => dismissWorkspaceCredits(terminal, active),
      retryMissedResponse: purpose === "capture",
      status: () => {
        if (!mayRequestStatus()) return;
        output.appendLine(`Requesting /status automatically in Codex PID ${active.codexProcessId}.`);
        // Separate writes let the TUI process the slash command before Enter.
        active.statusRequestedForPid = active.codexProcessId;
        terminal.sendText("/status", false);
      },
      enter: () => terminal.sendText("", true),
      nextTab: () => terminal.sendText("\x1b[C", false),
      closePanel: () => terminal.sendText("\x1b", false),
      verify: id => codexReader.isInteractiveSession(id, active.cwd),
      wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
      diagnostic: reason => { if (requestStatus || diagnostic) output.appendLine(`Automatic identification deferred for Codex PID ${active.codexProcessId}: ${reason}.`); },
    }, requestStatus, fresh);
    if (!valid()) return;
    if (id) {
      active.sessionId = id;
      active.discovered = false;
      output.appendLine(`Automatically linked Codex PID ${active.codexProcessId} to its verified /status session.`);
      queueHeartbeat();
      const attempt = resumeAttempts.get(terminal);
      if (attempt && !attempt.verified && attempt.sessionId === id) {
        attempt.verified = true;
        await recordResumeOutcome(attempt.outcomeBase, "startup_verified");
      }
    } else if (!active.sessionId && (requestStatus || diagnostic)) {
      output.appendLine(`Automatic identification deferred for Codex PID ${active.codexProcessId}: a fresh empty prompt or verified status response is not available.`);
    }
  })().catch(error => output.appendLine(`Automatic session identification failed: ${error instanceof Error ? error.message : "unknown error"}`));
  automaticBindings.set(terminal, binding);
  try { await binding; } finally { automaticBindings.delete(terminal); }
}

async function recordResumeOutcome(outcomeBase: string | undefined, state: string): Promise<void> {
  if (!outcomeBase) return;
  // Separate immutable state files avoid a late dispatch write overwriting verification.
  await writeJson(path.join(bridgeRoot, "outcomes", `${outcomeBase}-${state}.json`), {
    version: PROTOCOL_VERSION, sessionKey: outcomeBase, state, updatedAtMs: Date.now(),
  }).catch(error => output.appendLine(`Could not record resume outcome: ${String(error)}`));
}
const acknowledgedRequests = new Map<string, number>();
const resumedResponses = new Map<string, number>();
const codexReader = new CodexReader();
const goalPreference = new GoalContinuationPreference(path.join(os.homedir(), ".codex-switcher", "settings.json"));
interface PendingGoal { sessionId: string; goal: GoalCapture; expiresAt: number; checking: boolean; timer: NodeJS.Timeout; allowBlockedNetworkGoal?: boolean }
const pendingGoals = new Map<vscode.Terminal, PendingGoal>();
const dialogCleaners = new Map<vscode.Terminal, GoalDialogCleanup>();
const cleanupLaunches = new Map<vscode.Terminal, { sessionId: string; fingerprint?: string }>();

function cleanupDialogs(): boolean {
  return mode("staleGoalDialog") !== "off";
}
function clearDialogCleaner(terminal: vscode.Terminal): void {
  dialogCleaners.get(terminal)?.dispose();
  dialogCleaners.delete(terminal);
}

function continueGoals(): boolean {
  return enabled() && goalPreference.enabled();
}

async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise.catch(() => undefined), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), milliseconds); })]); }
  finally { if (timer) clearTimeout(timer); }
}

function clearPendingGoal(terminal: vscode.Terminal): void {
  const pending = pendingGoals.get(terminal);
  if (pending) clearTimeout(pending.timer);
  pendingGoals.delete(terminal);
}

const creditsChecks = new Set<vscode.Terminal>();
const creditsDismissed = new Set<vscode.Terminal>();
async function dismissWorkspaceCredits(terminal: vscode.Terminal, active: ActiveExecution): Promise<void> {
  if (creditsChecks.has(terminal) || active.tool !== "codex" || !enabled() || stopped) return;
  creditsChecks.add(terminal);
  const valid = () => enabled() && !stopped && vscode.window.terminals.includes(terminal) && activeExecutions.get(terminal) === active;
  try {
    const before = await readTerminalBuffer(terminal);
    if (!valid()) return;
    if (!before?.workspaceCreditsDialog) { creditsDismissed.delete(terminal); return; }
    if (creditsDismissed.has(terminal)) return;
    await new Promise(resolve => setTimeout(resolve, 150));
    const after = await readTerminalBuffer(terminal);
    if (!valid() || !after?.workspaceCreditsDialog || after.text !== before.text) return;
    creditsDismissed.add(terminal);
    // The explicit shortcut chooses No even if the highlighted row changed.
    terminal.sendText("n", false);
    output.appendLine("Selected No on the workspace out-of-credits usage dialog.");
  } finally { creditsChecks.delete(terminal); }
}

async function observeExecution(terminal: vscode.Terminal, active: ActiveExecution): Promise<void> {
  if (!active.execution) return;
  let tail = "";
  try {
    for await (const chunk of active.execution.read()) {
      if (activeExecutions.get(terminal) !== active) return;
      if (active.tool !== "codex") {
        if (!enabled()) { active.recentText = undefined; continue; }
        const previous = active.recentText ?? "";
        active.recentText = (previous + cleanTerminalText(chunk)).slice(-4096);
        for (const rule of rules()) {
          if (rule.provider === active.tool && rule.mode === "ask" && matches(active.recentText, rule.message)) {
            ask(terminal, "notify:" + rule.message, "observed", `Custom ${active.tool} message detected. Inspect the terminal.`);
          }
        }
        continue;
      }
      observeTerminalOutput(terminal, chunk);
      void dismissWorkspaceCredits(terminal, active).catch(() => undefined);
      const revision = active.outputRevision = (active.outputRevision ?? 0) + 1;
      dialogCleaners.get(terminal)?.observe(chunk);
      active.retryPrompt?.observe(chunk);
      active.networkResumePrompt?.observe(chunk);
      active.updatePrompt?.observe(chunk);
      if (active.updatePrompt?.observedAt) {
        if (!active.updatePromptLogged) {
          active.updatePromptLogged = true;
          output.appendLine(`Observed Codex update picker in ${terminal.name}; session ${active.sessionId ?? "unknown"}.`);
        }
        void acceptVerifiedCodexUpdate(terminal, active);
      }
      tail = (tail + chunk).slice(-8192);
      // A subsequently displayed different /status invalidates the explicit binding.
      const screen = await readTerminalBuffer(terminal);
      const observedId = screen?.statusPanel ? screen.statusId : screen?.footerId ?? sessionIdFromStatus(tail) ?? screen?.statusId;
      if (activeExecutions.get(terminal) !== active) return;
      if (observedId && active.sessionId && observedId !== active.sessionId) {
        active.retryPrompt?.invalidate();
        active.networkResumePrompt?.invalidate();
        retryPending.delete(terminal);
        active.sessionId = undefined;
        clearDialogCleaner(terminal);
        clearPendingGoal(terminal);
        output.appendLine("Codex session changed; link the current session again before goal continuation.");
      }
      if (observedId && !active.sessionId) {
        const verified = await within(codexReader.isInteractiveSession(observedId, active.cwd), 8500).catch(() => false);
        if (activeExecutions.get(terminal) !== active) return;
        if (verified) {
          active.sessionId = observedId;
          active.discovered = false;
          output.appendLine(screen?.footerId ? "Linked the exact session ID from the live Codex footer." : "Linked the exact session ID shown by Codex /status.");
          queueHeartbeat();
        } else {
          output.appendLine("Observed /status, but session or workspace verification failed. Automatic terminal identification will retry.");
          tail = "";
        }
      }
      const attempt = resumeAttempts.get(terminal);
      if (observedId && attempt && !attempt.verified && attempt.sessionId === observedId && active.sessionId === observedId) {
        attempt.verified = true;
        await recordResumeOutcome(attempt.outcomeBase, "startup_verified");
      }
      const pending = pendingGoals.get(terminal);
      if (!pending || pending.checking || active.sessionId !== pending.sessionId || !continueGoals()) continue;
      const action = goalReadyAction(tail);
      if (!action) continue;
      pending.checking = true;
      // Consume the readiness observation once. Later output must provide a new one.
      tail = "";
      void (async () => {
      const goal = await within(codexReader.readGoal(pending.sessionId, active.cwd), 3000);
      if (pendingGoals.get(terminal) !== pending || activeExecutions.get(terminal) !== active || !continueGoals() || Date.now() > pending.expiresAt) return;
      if (active.outputRevision !== revision) { pending.checking = false; return; }
      let eligible = !!goal && canContinueGoal(pending.goal, goal, pending.allowBlockedNetworkGoal);
      if (eligible && goal?.status === "blocked") {
        const turn = await within(codexReader.latestTurn(pending.sessionId, active.cwd), 3000);
        eligible = !!turn && turnMode(turn, "networkGoal") === "automatic" && Number.isFinite(turn.completedAt) &&
          Date.now() - turn.completedAt! * 1000 < 15 * 60000;
      }
      if (active.outputRevision !== revision || pendingGoals.get(terminal) !== pending || !continueGoals() || activeExecutions.get(terminal) !== active) { pending.checking = false; return; }
      if (!eligible) {
        clearPendingGoal(terminal);
        output.appendLine("Goal continuation skipped: state, identity, or budget could not be verified.");
        return;
      }
      // The goal dialog and the empty composer can become ready in the same poll.
      // They share ownership of a single post-switch submission.
      if (attempt?.continuation) {
        if (action !== "running") attempt.continuedTurn = attempt.continuation.previousTurn ?? undefined;
        delete attempt.continuation;
      }
      clearPendingGoal(terminal); // At most one input per captured resume.
      if (action === "running") {
        output.appendLine("The captured goal is already running; no continuation input sent.");
      } else {
        // Fixed TUI input only, after a goal-specific readiness signal and state check.
        if (action === "confirm") terminal.sendText("", true);
        else if (!await submitCodexCommand(terminal, active, "/goal resume", () => Date.now() <= pending.expiresAt)) return;
        output.appendLine("Requested continuation of the captured goal without changing its objective or budget.");
      }
      })().catch(() => {
        clearPendingGoal(terminal);
        output.appendLine("Goal continuation input failed; inspect the terminal manually.");
      });
    }
  } catch { output.appendLine("Terminal observation ended; automatic goal continuation is unavailable for this execution."); }
}

async function acceptVerifiedCodexUpdate(terminal: vscode.Terminal, active: ActiveExecution): Promise<void> {
  const sessionId = active.sessionId;
  const prompt = active.updatePrompt;
  if (!active.execution || !sessionId || !prompt?.observedAt || updateChecks.has(terminal) || updatingSessions.has(sessionId)) return;
  const policy = mode("updatePicker");
  if (policy === "off") { explain(terminal, "Codex update picker detected. Update handling is off."); return; }
  if (policy === "ask") {
    ask(terminal, "updatePicker", sessionId, "Codex offers an update. Choose an option in the terminal.");
    return;
  }
  const generation = retryGeneration;
  updateChecks.add(terminal);
  const revision = prompt.revision;
  try {
    if (!await codexReader.isInteractiveSession(sessionId, active.cwd)) return;
    if (stopped || generation !== retryGeneration || mode("updatePicker") !== "automatic" || activeExecutions.get(terminal) !== active ||
        active.sessionId !== sessionId || prompt.revision !== revision || !prompt.observedAt) return;
    const goal = await codexReader.readGoal(sessionId, active.cwd).catch(() => null);
    if (stopped || generation !== retryGeneration || mode("updatePicker") !== "automatic" || activeExecutions.get(terminal) !== active ||
        active.sessionId !== sessionId || prompt.revision !== revision || !prompt.observedAt) return;
    updatingSessions.add(sessionId);
    updateResumes.set(terminal, { execution: active.execution, session: {
      tool: "codex", cwd: active.cwd, sessionId, yolo: active.yolo, launch: active.launch,
      terminalName: terminal.name, terminalProcessId: active.terminalProcessId,
      goal: captureGoal(goal),
    } });
    explain(terminal, "Verified Codex update selected. The conversation will reopen after the updater exits.");
    prompt.invalidate();
    terminal.sendText("1", false);
    output.appendLine(`Selected Codex Update now for verified session ${sessionId}; will resume it after the updater exits.`);
  } catch (error) {
    output.appendLine(`Could not verify Codex update prompt for ${sessionId}: ${String(error)}`);
  } finally { updateChecks.delete(terminal); }
}

async function refreshProviderTerminals(): Promise<void> {
  if (!["linux", "win32", "darwin"].includes(process.platform)) return;
  const config = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const nativeClaude = process.platform !== "linux" ? await discoverNativeClaudeSessions(config) : undefined;
  await Promise.all(vscode.window.terminals.map(async terminal => {
    const active = activeExecutions.get(terminal);
    if (active?.tool === "codex" && active.execution) return;
    const terminalPid = await terminal.processId;
    if (!terminalPid) return;
    const job = process.platform !== "linux"
      ? nativeClaude?.forTerminal(terminalPid)
      : await linuxProviderForTerminal(terminalPid, config);
    if (stopped || !enabled() || !vscode.window.terminals.includes(terminal) || activeExecutions.get(terminal) !== active) return;
    if (!job) {
      if (active?.providerProcessId) {
        active.sessionId = undefined;
        if (active.discovered && !active.execution) {
          try { process.kill(active.providerProcessId, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") activeExecutions.delete(terminal);
          }
        }
      }
      return;
    }
    if (active?.execution && active.tool !== job.tool) return;
    const entry: ActiveExecution = active?.tool === job.tool ? active
      : { tool: job.tool, cwd: job.cwd, terminalProcessId: terminalPid, discovered: true };
    if (!entry.execution) {
      entry.cwd = job.cwd;
      try {
        entry.launch = "argv" in job
          ? providerLaunch(job.argv, job.tool)
          : job.commandLine
            ? launchFromCommand(job.commandLine)
            : undefined;
        entry.launchError = undefined;
      }
      catch { entry.launchError = "Launch options unsupported for automatic resume."; }
    }
    entry.providerProcessId = job.pid;
    entry.sessionId = job.sessionId;
    activeExecutions.set(terminal, entry);
  }));
}

function refreshDiscovery(diagnostic = false): Promise<void> {
  if (discovering) return discovering;
  if (stopped || !enabled()) return Promise.resolve();
  discovering = (async () => {
    await refreshProviderTerminals();
    for (const [terminal, attempt] of resumeAttempts) {
      if (!attempt.copyId || attempt.verified) continue;
      const active = activeExecutions.get(terminal);
      const pid = active?.terminalProcessId ?? await terminal.processId;
      if (active?.tool !== "claude" || !pid) continue;
      const config = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
      const registered = await claudeSessionForTerminal(config, pid, active.cwd);
      if (registered !== attempt.copyId || resumeAttempts.get(terminal) !== attempt || activeExecutions.get(terminal) !== active) continue;
      active.sessionId = registered;
      attempt.verified = true;
      await recordResumeOutcome(attempt.outcomeBase, "startup_verified");
      output.appendLine(`Verified Claude copy ${registered} in ${active.cwd}.`);
    }
    if (process.platform !== "win32") {
      const processes = await discoverUnixCodexProcesses(diagnostic
        ? (pid, outcome) => output.appendLine(`Capture discovery: native PID ${pid} ${outcome}.`)
        : undefined);
      if (diagnostic) output.appendLine(`Capture discovery: ${processes.length} inspectable Codex process(es), ${vscode.window.terminals.length} IDE terminal(s).`);
      // A persistent terminal can outlive the extension host. Remove recovered
      // entries once their native process has exited so resume can reuse it.
      const livePids = new Set(processes.map(entry => entry.processId));
      for (const [terminal, active] of activeExecutions) {
        if (active.codexProcessId && !livePids.has(active.codexProcessId) && !active.execution) {
          try { process.kill(active.codexProcessId, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              activeExecutions.delete(terminal);
              clearPendingGoal(terminal);
            }
          }
        }
      }
      const usedSessions = new Set<string>();
      for (const terminal of vscode.window.terminals) {
        const terminalPid = await terminal.processId;
        if (!terminalPid || stopped || !enabled()) {
          if (diagnostic) output.appendLine(`Capture discovery: terminal ${terminal.name} has no process ID or discovery is disabled.`);
          continue;
        }
        let active = activeExecutions.get(terminal);
        if (active && active.tool !== "codex") {
          if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${terminalPid} is tracked as another tool.`);
          continue;
        }
        const matches = processes.filter(entry => entry.ancestors.includes(terminalPid));
        if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${terminalPid} has ${matches.length} native descendant(s); tracked=${Boolean(active)}, session=${Boolean(active?.sessionId)}.`);
        if (matches.length !== 1) continue;
        const entry = matches[0];
        if (!active) {
          active = { tool: "codex", cwd: entry.cwd, terminalProcessId: terminalPid,
            codexProcessId: entry.processId, discovered: true };
          activeExecutions.set(terminal, active);
          queueHeartbeat();
        }
        if (active.codexProcessId && active.codexProcessId !== entry.processId) {
          active.sessionId = undefined;
          resetTerminalBuffer(terminal);
          clearPendingGoal(terminal);
        }
        active.codexProcessId = entry.processId;
        if (!active.launch && !active.launchError) {
          try {
            if (!entry.argv && /(?:^|\s)(?:-c|--config|-m|--model|-p|--profile|-s|--sandbox|-a|--ask-for-approval|-C|--cd|--add-dir|--enable|--disable)(?:\s|=)/.test(entry.commandLine)) {
              throw new Error("Launch options cannot be recovered exactly from this Unix process.");
            }
            active.launch = entry.argv ? launchFromArgs(entry.argv) : launchFromCommand(entry.commandLine);
          } catch (error) { active.launchError = String(error); }
        }
        let footerId = (await readTerminalBuffer(terminal))?.footerId;
        if (!active.sessionId && !entry.sessionId && !footerId && active.footerRepaintedForPid !== entry.processId) {
          active.footerRepaintedForPid = entry.processId;
          const valid = () => !stopped && enabled() && activeExecutions.get(terminal) === active &&
            active.codexProcessId === entry.processId;
          await redrawTerminal(entry.processId, valid, (cols, rows) => resizeTerminalBuffer(terminal, cols, rows)).catch(() => undefined);
          footerId = (await readTerminalBuffer(terminal))?.footerId;
        }
        if (footerId && active.sessionId && footerId !== active.sessionId) {
          active.sessionId = undefined;
          active.retryPrompt?.invalidate();
          active.networkResumePrompt?.invalidate();
          retryPending.delete(terminal);
          clearPendingGoal(terminal);
        }
        if (active?.codexProcessId === entry.processId && active.sessionId &&
            path.normalize(active.cwd) === path.normalize(entry.cwd)) {
          usedSessions.add(active.sessionId);
          const attempt = resumeAttempts.get(terminal);
          if (!footerId && attempt && !attempt.verified && attempt.sessionId === active.sessionId &&
              attempt.execution === active.execution && (attempt.probeCount ?? 0) < 3 &&
              !automaticBindings.has(terminal) && Date.now() - attempt.startedAt < 60000 &&
              (await readTerminalBuffer(terminal))?.composer === "empty") {
            attempt.probeCount = (attempt.probeCount ?? 0) + 1;
            output.appendLine(`Checking resumed session with /status (attempt ${attempt.probeCount}/3).`);
            await bindAutomatically(terminal, active, true, "resume");
          }
          if (footerId === active.sessionId && attempt && !attempt.verified && attempt.sessionId === footerId &&
              await codexReader.isInteractiveSession(footerId, active.cwd).catch(() => false)) {
            if (activeExecutions.get(terminal) === active && (await readTerminalBuffer(terminal))?.footerId === footerId) {
              attempt.verified = true;
              await recordResumeOutcome(attempt.outcomeBase, "startup_verified");
            }
          }
          continue;
        }
        if (entry.sessionId && footerId && entry.sessionId !== footerId) continue;
        const sessionId = footerId ?? entry.sessionId;
        // Preserve observed or explicitly linked daemon sessions; native daemon
        // ownership cannot identify a terminal attachment.
        if (!sessionId) {
          if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${terminalPid} has no unique native writer lock.`);
          if (!active.sessionId) {
            warnAboutUnlinkedCodex(terminal, entry.processId);
            await bindAutomatically(terminal, active, diagnostic);
          }
          continue;
        }
        if (usedSessions.has(sessionId)) {
          if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${terminalPid} duplicates another bound session.`);
          continue;
        }
        let session: { cwd: string } | null;
        try { session = await codexReader.interactiveSession(sessionId); }
        catch (error) {
          if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${terminalPid} session verification failed: ${error instanceof Error ? error.name : "unknown"}.`);
          continue;
        }
        if (!session || (!footerId && path.normalize(session.cwd) !== path.normalize(entry.cwd))) {
          if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${terminalPid} is noninteractive or its workspace differs.`);
          continue;
        }
        usedSessions.add(sessionId);
        if (activeExecutions.get(terminal) !== active || (footerId && (await readTerminalBuffer(terminal))?.footerId !== footerId)) continue;
        active.cwd = session.cwd;
        active.terminalProcessId = terminalPid;
        active.sessionId = sessionId;
        active.codexProcessId = entry.processId;
        active.discovered = true;
        output.appendLine(`Identified Unix Codex PID ${entry.processId} as session ${sessionId} via ${footerId ? "live Codex footer" : "writer lock"}.`);
      }
      queueHeartbeat();
      return;
    }
    const owners = await discoverSessions(discoveryScript);
    if (diagnostic) output.appendLine(`Capture discovery: ${owners.length} Windows owner row(s), ${vscode.window.terminals.length} IDE terminal(s).`);
    for (const terminal of vscode.window.terminals) {
      const pid = await terminal.processId;
      if (!pid || stopped || !enabled()) continue;
      let active = activeExecutions.get(terminal);
      if (active && active.tool !== "codex") continue;
      const candidates = owners.filter(owner => owner.ancestors.includes(pid));
      let uncertain = false;
      const directories = new Map<string, string>();
      const verified = await Promise.all(candidates.map(async owner => {
        try {
          const session = await codexReader.interactiveSession(owner.sessionId);
          if (!session) return undefined;
          directories.set(owner.sessionId, session.cwd);
          return owner;
        }
        catch { uncertain = true; return undefined; }
      }));
      if (stopped || !enabled() || activeExecutions.get(terminal) !== active) continue;
      const owner = uncertain ? undefined : ownerForTerminal(verified.filter(owner => owner !== undefined), pid);
      if (diagnostic) output.appendLine(`Capture discovery: terminal PID ${pid} has ${candidates.length} owner candidate(s), ${verified.filter(Boolean).length} verified; uncertain=${uncertain}, exact_owner=${Boolean(owner)}, tracked_session=${Boolean(active?.sessionId)}.`);
      if (!owner) {
        if (active?.discovered) {
          active.sessionId = undefined;
          clearPendingGoal(terminal);
          if (!active.execution) activeExecutions.delete(terminal);
        }
        continue;
      }
      const cwd = directories.get(owner.sessionId)!;
      try {
        if (stopped || !enabled() || !vscode.window.terminals.includes(terminal) || activeExecutions.get(terminal) !== active) continue;
        if (!active) {
          active = { tool: "codex", cwd, terminalProcessId: pid, discovered: true };
          activeExecutions.set(terminal, active);
        }
        if (!active.launch && !active.launchError) {
          try {
            if (!owner.commandLine) throw new Error("Launch settings were not observed. Relaunch with shell integration before switching.");
            active.launch = launchFromCommand(owner.commandLine);
          } catch (error) { active.launchError = String(error); }
        }
        active.cwd = cwd;
        active.terminalProcessId = pid;
        if (active.sessionId !== owner.sessionId) {
          active.retryPrompt?.invalidate();
          retryPending.delete(terminal);
          clearPendingGoal(terminal);
          active.sessionId = owner.sessionId;
          output.appendLine("Automatically identified the Codex conversation owned by this terminal.");
        }
        active.discovered = true;
        const attempt = resumeAttempts.get(terminal);
        if (attempt && !attempt.verified && attempt.sessionId === owner.sessionId) {
          attempt.verified = true;
          await recordResumeOutcome(attempt.outcomeBase, "startup_verified");
          output.appendLine(`Verified running Codex session ${owner.sessionId} in ${cwd}.`);
        }
      } catch {
        if (active?.discovered) { active.sessionId = undefined; clearPendingGoal(terminal); }
      }
    }
    queueHeartbeat();
  })().catch((error) => {
    output.appendLine(`Codex session discovery failed: ${String(error)}`);
    // An unavailable native query must never turn into a guessed identity.
    for (const [terminal, active] of activeExecutions) {
      if (active.tool === "codex" && active.discovered) { active.sessionId = undefined; clearPendingGoal(terminal); }
    }
  }).finally(() => { discovering = undefined; });
  return discovering;
}

function enabled(): boolean {
  return vscode.workspace
    .getConfiguration("aiAccountSwitcherResume")
    .get<boolean>("enabled", true);
}

function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => path.normalize(folder.uri.fsPath));
}

async function writeHeartbeat(): Promise<void> {
  if (!enabled()) {
    if (bridgeRoot && clientId) {
      await fs.rm(path.join(bridgeRoot, "clients", `${clientId}.json`), { force: true });
    }
    return;
  }
  const activeTools = [...new Set([...activeExecutions.values()].map((entry) => entry.tool))];
  const heartbeat: ClientHeartbeat = {
    extensionVersion,
    version: PROTOCOL_VERSION,
    clientId,
    ideKind,
    ideProcessId: process.pid,
    updatedAtMs: Date.now(),
    activeTools,
    workspaceFolders: workspaceFolders(),
  };
  await writeJson(path.join(bridgeRoot, "clients", `${clientId}.json`), heartbeat);
}

function queueHeartbeat(): void {
  heartbeatWrites = heartbeatWrites
    .then(writeHeartbeat, writeHeartbeat)
    .catch((error) => output.appendLine(`Heartbeat failed: ${String(error)}`));
}

async function captureRequest(request: BridgeRequest): Promise<void> {
  retryBlockedUntil = Math.max(retryBlockedUntil, Date.now() + 10000);
  if (acknowledgedRequests.has(request.requestId)) return;
  retryBlockedUntil = Date.now() + 2 * 60000;
  cancelRetries();
  if (request.tool === "codex") {
    for (const attempt of resumeAttempts.values()) {
      if (attempt.continuation?.live) void finishLiveCheck(attempt, "unverified");
      else delete attempt.continuation;
    }
  }

  // A switch can arrive before periodic discovery completes. Run a fresh,
  // diagnostic pass after any in-flight pass so a zero-capture response says
  // which proof was missing rather than only saying the session ID was absent.
  if (request.tool !== "codex") await refreshProviderTerminals();
  if (request.tool === "codex") {
    await refreshDiscovery();
    await refreshDiscovery(true);
  }

  const sessions: CapturedSession[] = [];
  const live = new Map<string, LiveCapture>();
  const diagnostics: string[] = [];
  const skipped = (message: string) => { diagnostics.push(message); output.appendLine(message); };
  const reads: Promise<void>[] = [];
  const seen = new Set<string>();
  for (const [terminal, active] of activeExecutions) {
    if (active.tool !== request.tool) continue;
    if (active.launchError) { skipped(`Cannot capture ${terminal.name}: ${active.launchError}`); continue; }
    if (active.tool === "codex" && active.codexProcessId) {
      const screen = await readTerminalBuffer(terminal);
      if (screen?.footerId && await codexReader.isInteractiveSession(screen.footerId, active.cwd).catch(() => false)) {
        active.sessionId = screen.footerId;
      } else {
        active.sessionId = undefined;
        await bindAutomatically(terminal, active, true, "capture");
      }
      if (activeExecutions.get(terminal) !== active) continue;
    }
    const terminalPid = active.terminalProcessId ?? await terminal.processId;
    const sessionId = active.tool === "claude" && terminalPid
      ? await claudeSessionForTerminal(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), terminalPid, active.cwd, active.providerProcessId)
        ?? (active.execution && !active.providerProcessId ? active.sessionId : undefined)
      : active.sessionId;
    if (activeExecutions.get(terminal) !== active) continue;
    const identity = sessionId ?? `terminal:${terminalPid ?? vscode.window.terminals.indexOf(terminal)}`;
    const key = `${active.tool}:${identity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const session: CapturedSession = {
      tool: active.tool,
      cwd: active.cwd,
      terminalName: terminal.name,
      terminalProcessId: terminalPid,
      sessionId,
      yolo: active.yolo,
      launch: active.launch,
    };
    if (!session.sessionId) {
      const hint = active.tool === "codex"
        ? "Run /status or use Link Codex Session, then retry."
        : "Choose the conversation manually after switching.";
      skipped(`Cannot capture ${terminal.name}: conversation ID unknown. ${hint}`);
      continue;
    }
    if (active.tool === "codex" && !await codexReader.isResumableSession(session.sessionId, session.cwd).catch(() => false)) {
      skipped(`Cannot capture ${terminal.name}: the conversation is not saved and resumable yet. No interruption is authorized for this terminal.`);
      continue;
    }
    if (activeExecutions.get(terminal) !== active || active.sessionId !== session.sessionId) continue;
    sessions.push(session);
    if (active.tool === "codex" && active.sessionId) {
      const id = active.sessionId;
      const pid = active.codexProcessId;
      if (terminalPid && pid && !session.launch?.args.includes("--no-daemon")) {
        reads.push((async () => {
          const socket = await within(codexReader.liveDaemonSocket(id, session.cwd), 2000);
          if (!socket) return;
          const turn = await within(codexReader.latestTurn(id, session.cwd), 2000);
          if (turn === undefined || activeExecutions.get(terminal) !== active ||
              active.codexProcessId !== pid || active.sessionId !== id) return;
          live.set(id, { terminal, active, pid, socket, turn, session, capturedAt: request.createdAtMs });
        })());
      }
      reads.push((async () => {
        const goal = await within(codexReader.readGoal(active.sessionId!, active.cwd), 700);
        if (activeExecutions.get(terminal) !== active || active.sessionId !== session.sessionId) return;
        if (goal === null) session.capturedWithoutGoal = true;
        else if (goal && continueGoals()) session.goal = captureGoal(goal);
        output.appendLine(`Goal capture for ${session.sessionId}: ${session.goal ? `eligible ${session.goal.status}` : goal === undefined ? "unavailable" : goal === null ? "no goal" : `ineligible ${goal.status}`}.`);
      })());
    }
  }
  await Promise.all(reads);
  const socket = live.values().next().value?.socket;
  const inPlace = socket && live.size === sessions.length && [...live.values()].every(item => item.socket === socket);
  if (inPlace) liveCaptures.set(request.requestId, live);
  const responseName = `${request.requestId}-${clientId}.json`;
  if (!await reserveResponse(bridgeRoot, responseName)) throw new Error("Response already claimed by a previous companion.");
  const response: BridgeResponse = {
    version: PROTOCOL_VERSION,
    requestId: request.requestId,
    clientId,
    ideKind,
    ideProcessId: process.pid,
    createdAtMs: Date.now(),
    supportsClaudeCopy: true,
    codexDaemonSocket: inPlace ? socket : undefined,
    capturedSessions: sessions.length,
    sessions,
    diagnostics,
    workspaceFolders: workspaceFolders(),
  };
  await writeJson(
    path.join(bridgeRoot, "responses", responseName),
    response,
  );
  acknowledgedRequests.set(request.requestId, request.createdAtMs);
  output.appendLine(
    `Captured ${sessions.length} ${request.tool} terminal session(s) for ${request.requestId}.`,
  );
}

function compatibleWorkspace(response: BridgeResponse): boolean {
  if (response.clientId === clientId) return true;
  const canonical = (folder: string) => process.platform === "win32" ? path.normalize(folder).toLowerCase() : path.normalize(folder);
  const current = workspaceFolders().map(canonical);
  return response.workspaceFolders.some(folder => current.includes(canonical(folder)));
}

async function originalClientIsStale(response: BridgeResponse): Promise<boolean> {
  if (response.clientId === clientId) return false;
  const heartbeat = await readJson<ClientHeartbeat>(
    path.join(bridgeRoot, "clients", `${response.clientId}.json`),
  );
  return !heartbeat || Date.now() - heartbeat.updatedAtMs > CLIENT_MAX_AGE_MS;
}

async function waitUntilIdle(terminal: vscode.Terminal): Promise<void> {
  if (activeExecutions.get(terminal)?.discovered && !activeExecutions.get(terminal)?.execution) {
    await refreshDiscovery();
    if (activeExecutions.has(terminal)) throw new Error("Recovered terminal is still running; refusing to send a shell command.");
  }
  const deadline = Date.now() + 5_000;
  while (terminalExecutions.has(terminal) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (terminalExecutions.has(terminal)) throw new Error("Original terminal is still executing; refusing to send a shell command.");
}

function beginLiveContinuation(live: LiveCapture, outcomeBase: string, startedAt: number): void {
  const {terminal, active, turn, session} = live;
  clearPendingGoal(terminal);
  clearDialogCleaner(terminal);
  resumeAttempts.set(terminal, {
    sessionId: session.sessionId, execution: active.execution, startedAt, outcomeBase,
    // Capture just verified this exact terminal. A new launch still requires
    // its own startup proof, but the existing process needs no second /status.
    verified: true,
    continuation: {live, previousTurn: turn?.id ?? null, runningAtLaunch: turn?.status === "inProgress", checking: false, sent: false},
  });
  output.appendLine("Shared login verified. Checking the original Codex terminal in place.");
  checkSwitchContinuations();
}

function liveInterruption(live: LiveCapture, turn: RetryTurn | null): boolean {
  if (!turn || turn.id !== live.turn?.id) return false;
  const ended = (turn.completedAt ?? 0) * 1000;
  if (!Number.isFinite(ended) || ended > Date.now() + 5000 || ended < live.capturedAt - 120000) return false;
  if (turn.status === "interrupted") {
    return live.turn.status === "inProgress" && ended >= live.capturedAt - 1000;
  }
  if (turn.status !== "failed") return false;
  if (networkPermissionRevoked(turn)) return turnMode(turn, "networkGoal") === "automatic";
  return turn.error?.codexErrorInfo === "usageLimitExceeded" ||
    /workspace is out of credits|you.ve hit your usage limit/i.test(String(turn.error?.message ?? ""));
}

function pidState(pid: number): "alive" | "gone" | "unknown" {
  try { process.kill(pid, 0); return "alive"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
}

// Restored VS Code terminals may have no shell execution stream. Require the
// original native CLI under the same shell, including immediately before input.
async function ownsLiveTerminal(live: LiveCapture): Promise<boolean> {
  const {terminal, session, pid, socket} = live;
  const shell = await terminal.processId;
  if (!shell || shell !== session.terminalProcessId) return false;
  const processes = (await discoverUnixCodexProcesses()).filter(p => p.ancestors.includes(shell));
  if (processes.length !== 1 || processes[0].processId !== pid ||
      (processes[0].sessionId && processes[0].sessionId !== session.sessionId)) return false;
  return await codexReader.liveDaemonSocket(session.sessionId!, session.cwd) === socket;
}

async function restoreExitedTerminal(live: LiveCapture, attempt: ResumeAttempt): Promise<void> {
  const {terminal, session, pid} = live;
  const valid = () => enabled() && !stopped && resumeAttempts.get(terminal) === attempt &&
    !!attempt.continuation && !attempt.continuation.sent && Date.now() - attempt.startedAt < 60000 &&
    vscode.window.terminals.includes(terminal) && !terminalExecutions.has(terminal) &&
    !activeExecutions.has(terminal) && pidState(pid) === "gone";
  if (!valid() || await terminal.processId !== session.terminalProcessId) return;
  const turn = await codexReader.latestTurn(session.sessionId!, session.cwd);
  if (!valid() || turn?.status === "inProgress") return;
  const processes = await discoverUnixCodexProcesses();
  if (!valid() || processes.some(p => p.ancestors.includes(session.terminalProcessId!) ||
      p.sessionId === session.sessionId)) return;
  const retry = liveInterruption(live, turn);
  if (!valid()) return;
  resumeAttempts.delete(terminal);
  if ((turn?.id ?? null) !== (live.turn?.id ?? null)) {
    await finishLiveCheck(attempt, "unverified");
    return;
  }
  output.appendLine("The original Codex process exited before input. Restoring its saved session once.");
  try { await resumeSession(retry ? session : { ...session, goal: undefined }, attempt.outcomeBase, undefined, retry); }
  catch (error) { await recordResumeOutcome(attempt.outcomeBase, "failed"); throw error; }
}

const liveOutcomeMessages = {
  still_running: "The original Codex turn is still running. No continuation needed.",
  recovered: "Confirmed a new Codex turn in the original terminal.",
  startup_verified: "Verified the original Codex session. No continuation needed.",
  failed: "The interrupted Codex turn did not recover. Inspect the terminal.",
  unverified: "Could not verify Codex recovery. Inspect the original terminal.",
};
type LiveOutcome = keyof typeof liveOutcomeMessages;

async function finishLiveCheck(attempt: ResumeAttempt, state: LiveOutcome): Promise<void> {
  if (!attempt.continuation?.live) return;
  delete attempt.continuation;
  output.appendLine(liveOutcomeMessages[state]);
  await recordResumeOutcome(attempt.outcomeBase, state);
}

// The input deadline is final. Only read the terminal and daemon here, even
// if the turn became eligible for a retry just as the timer expired.
async function liveOutcomeAtDeadline(
  live: LiveCapture, sent: boolean, matches: () => boolean,
): Promise<LiveOutcome> {
  if (!matches()) return "unverified";
  const {terminal, session} = live;
  const result = await within(Promise.all([
    ownsLiveTerminal(live), codexReader.latestTurn(session.sessionId!, session.cwd), readTerminalBuffer(terminal),
  ]), 4000);
  if (!result || !matches()) return "unverified";
  const [owned, turn, screen] = result;
  const visibleId = screen?.footerId ?? screen?.statusId;
  if (!owned || (visibleId && visibleId !== session.sessionId) || !turn) return "unverified";
  if (turn.id !== live.turn?.id) return sent ? "recovered" : "startup_verified";
  if (turn.status === "inProgress" && live.turn.status === "inProgress" && !sent) return "still_running";
  if (turn.status === "completed" && !sent) return "startup_verified";
  return liveInterruption(live, turn) ? "failed" : "unverified";
}

function checkSwitchContinuations(): void {
  for (const [terminal, attempt] of resumeAttempts) {
    const pending = attempt.continuation;
    if (!pending || pending.checking) continue;
    const live = pending.live;
    const id = attempt.sessionId;
    const active = activeExecutions.get(terminal);
    const matches = () => resumeAttempts.get(terminal) === attempt && enabled() && !stopped &&
      activeExecutions.get(terminal) === active &&
      attempt.continuation === pending && active?.sessionId === id && active?.execution === attempt.execution &&
      (!live || (live.active === active && active.codexProcessId === live.pid && pidState(live.pid) === "alive" &&
        vscode.window.terminals.includes(terminal) && terminalExecutions.get(terminal) === active.execution));
    const beforeDeadline = () => Date.now() - attempt.startedAt < 60000;
    const current = () => beforeDeadline() && matches();
    if (!enabled() || stopped || !beforeDeadline()) {
      if (live) {
        pending.checking = true;
        void liveOutcomeAtDeadline(live, pending.sent, matches).then(state => finishLiveCheck(attempt, state));
      } else {
        delete attempt.continuation;
        output.appendLine("Switch continuation ended without a confirmed new turn.");
      }
      continue;
    }
    const waiting = (reason: string) => {
      if (pending.waitingFor === reason) return;
      pending.waitingFor = reason;
      output.appendLine(`Switch continuation waiting for ${reason}.`);
    };
    if (live && !pending.sent && !active && pidState(live.pid) === "gone") {
      pending.checking = true;
      void restoreExitedTerminal(live, attempt)
        .catch(() => output.appendLine("Could not verify the exited Codex session for recovery."))
        .finally(() => { pending.checking = false; });
      continue;
    }
    if (!id || !active || (!active.execution && !live) || !current()) { waiting("the matching terminal execution"); continue; }
    if (automaticBindings.has(terminal)) { waiting("the /status check to finish"); continue; }
    if (!attempt.verified) { waiting("session verification"); continue; }
    // The daemon can still be finishing the original turn when the TUI
    // reconnects. Only that exact turn failing with the known revocation
    // during this handoff can change an active launch into a continuation.
    const eligible = (turn: RetryTurn | null) => {
      if ((turn?.id ?? null) !== pending.previousTurn || turn?.status === "inProgress") return false;
      if (live) return liveInterruption(live, turn);
      if (!pending.runningAtLaunch) return true;
      const completed = (turn?.completedAt ?? 0) * 1000;
      return networkPermissionRevoked(turn) && turnMode(turn, "networkGoal") === "automatic" &&
        completed >= attempt.startedAt - 5000 && completed <= Date.now() + 5000;
    };
    const ready = (screen: Awaited<ReturnType<typeof readTerminalBuffer>>) => {
      if (automaticBindings.has(terminal) || screen?.statusPanel || screen?.statusTab) {
        waiting("the /status panel to close");
        return false;
      }
      if (screen?.waitingForStartup) {
        waiting("Codex startup");
        return false;
      }
      if (screen?.composer !== "empty" || screen.workspaceCreditsDialog) {
        waiting(`an empty composer (${screen?.composerReason ?? "no live prompt"})`);
        return false;
      }
      const visibleId = screen.footerId ?? (live && screen.statusId);
      if (visibleId && visibleId !== id) {
        waiting("the matching session ID");
        return false;
      }
      return true;
    };
    pending.checking = true;
    void (async () => {
      const turn = await codexReader.latestTurn(id, active.cwd);
      if (!current()) return;
      if (live && pending.sent && (!turn || turn.id === pending.previousTurn)) return;
      if (pending.runningAtLaunch && turn?.id === pending.previousTurn && turn.status === "inProgress") {
        waiting("the original Codex turn to finish");
        return;
      }
      if (!eligible(turn)) {
        if (live) {
          if (turn === null && pending.previousTurn) { waiting("the original turn history"); return; }
          if (!await ownsLiveTerminal(live) || !current()) return;
          await finishLiveCheck(attempt, pending.sent ? "recovered" : "startup_verified");
          return;
        }
        clearPendingGoal(terminal);
        delete attempt.continuation;
        output.appendLine(turn?.id === pending.previousTurn && pending.runningAtLaunch
          ? "Original turn ended without an eligible network permission failure. No input sent."
          : "Observed a new or active turn in the resumed Codex session.");
        return;
      }
      if (pending.sent) return;
      const screen = await readTerminalBuffer(terminal);
      if (!current() || !ready(screen)) return;
      if (live && (!await ownsLiveTerminal(live) || !current())) { waiting("the original Codex process and daemon"); return; }
      const [goal, latest] = await Promise.all([
        within(codexReader.readGoal(id, active.cwd), 1500), codexReader.latestTurn(id, active.cwd),
      ]);
      const finalScreen = await readTerminalBuffer(terminal);
      if (!current() || !eligible(latest) || !ready(finalScreen)) return;
      const captured = pendingGoals.get(terminal);
      const goalCapture = live ? live.session.goal : captured?.goal;
      const allowBlocked = live ? networkPermissionRevoked(latest) : captured?.allowBlockedNetworkGoal || pending.runningAtLaunch;
      const resumeGoal = goalCapture && continueGoals() && goal && canContinueGoal(goalCapture, goal, allowBlocked);
      if (live && goal === undefined) { waiting("current goal state"); return; }
      if (!resumeGoal && ((live && goalCapture) || ((pending.runningAtLaunch || live) && goal && goal.status !== "complete"))) {
        if (live) await finishLiveCheck(attempt, "unverified");
        else delete attempt.continuation;
        output.appendLine("Skipped switch recovery because the current goal was not eligible.");
        return;
      }
      const command = resumeGoal ? "/goal resume" : "continue";
      clearPendingGoal(terminal);
      pending.sent = true;
      attempt.continuedTurn = pending.previousTurn ?? undefined;
      if (!await submitCodexCommand(terminal, active, command, current, eligible, live)) {
        if (live) await finishLiveCheck(attempt, "unverified");
        else delete attempt.continuation;
        return;
      }
      output.appendLine(`Sent ${command} and Enter in the ${live ? "original" : "resumed"} Codex terminal. Awaiting a new turn.`);
    })().catch(error => output.appendLine(`Switch continuation check failed: ${String(error)}`))
      .finally(() => { pending.checking = false; });
  }
}

async function executeResume(terminal: vscode.Terminal, session: CapturedSession, outcomeBase?: string, copy?: { id: string; run: boolean }, continueAfterSwitch = false): Promise<void> {
  await waitUntilIdle(terminal);
  let continuation: SwitchContinuation | undefined;
  if (session.tool === "codex" && session.sessionId && (cleanupDialogs() || continueAfterSwitch)) {
    const before = await within(codexReader.readGoal(session.sessionId, session.cwd), 4000);
    if (continueAfterSwitch && enabled() && !stopped) {
      const turn = await within(codexReader.latestTurn(session.sessionId, session.cwd), 4000);
      if (turn !== undefined) {
        continuation = { previousTurn: turn?.id ?? null, runningAtLaunch: turn?.status === "inProgress", checking: false, sent: false };
      } else output.appendLine("Skipped switch continuation because turn history could not be verified.");
    }
    if (cleanupDialogs()) cleanupLaunches.set(terminal, { sessionId: session.sessionId, fingerprint: before ? fingerprint(before) : undefined });
  }
  terminal.show(false);
  // Reconnect through Codex's normal runtime: its daemon may still own the
  // conversation after the terminal exits. An independent writer conflicts.
  // The terminal opens at the captured absolute cwd. Rebase --cd to that cwd
  // so a relative launch directory is not applied twice after resume.
  const launch = session.launch ? { ...session.launch, args: [...session.launch.args] } : undefined;
  if (launch) for (let i = 0; i < launch.args.length; i++) {
    if (launch.args[i] === "--cd" || launch.args[i] === "-C") launch.args[++i] = session.cwd;
  }
  const invocation = resumeInvocation(session.tool, session.sessionId, session.yolo, launch, copy?.id, copy?.run, session.tool === "agy" && continueAfterSwitch);
  const integrationDeadline = Date.now() + 5000;
  while (!terminal.shellIntegration && Date.now() < integrationDeadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!terminal.shellIntegration && !hasShellSafeArguments(invocation)) {
    throw new Error("Enable terminal shell integration to restore the captured launch options safely.");
  }
  resumeAttempts.set(terminal, { continuation, copyId: copy?.id, sessionId: copy?.id ?? session.sessionId, startedAt: Date.now(), outcomeBase });
  await recordResumeOutcome(outcomeBase, "dispatched");
  if (terminal.shellIntegration) {
    terminal.shellIntegration.executeCommand(invocation.executable, invocation.args);
    return;
  }

  terminal.sendText(invocation.commandLine, true);
}

async function resumeSession(session: CapturedSession, outcomeBase?: string, copy?: { id: string; run: boolean }, continueAfterSwitch = false): Promise<void> {
  if (!RESUME_TOOLS.includes(session.tool) || !path.isAbsolute(session.cwd) || (session.sessionId !== undefined && !SESSION_ID.test(session.sessionId))) throw new Error("Invalid captured session.");
  if (!session.sessionId) throw new Error("Conversation ID unknown. Choose the conversation manually.");
  // A shell PID survives command changes. Leave the original shell under the
  // user's control, including any new command started since capture.
  const terminal = vscode.window.createTerminal({
    name: `${session.tool === "claude" ? "Claude Code" : session.tool === "codex" ? "Codex" : "agy"} (resumed)`,
    cwd: vscode.Uri.file(session.cwd),
    isTransient: true,
  });
  await waitUntilIdle(terminal);
  if (session.tool === "codex" && session.sessionId && session.goal && continueGoals()) {
    const goal = await within(codexReader.readGoal(session.sessionId, session.cwd), 4000);
    let eligible = goal !== undefined && canContinueGoal(session.goal, goal);
    if (!eligible && goal?.status === "blocked" && canContinueGoal(session.goal, goal, true)) {
      const turn = await within(codexReader.latestTurn(session.sessionId, session.cwd), 4000);
      eligible = !!turn && turnMode(turn, "networkGoal") === "automatic" && Number.isFinite(turn.completedAt) &&
        Date.now() - turn.completedAt! * 1000 < 15 * 60000;
      output.appendLine(`Blocked goal after switch for ${session.sessionId}: ${eligible ? "recent network permission failure; awaiting verified resume prompt" : "no matching recent network permission failure"}.`);
    }
    if (eligible) {
      clearPendingGoal(terminal);
      const target = terminal;
      const timer = setTimeout(() => {
        clearPendingGoal(target);
        output.appendLine("Goal readiness was not verified within 60 seconds. Continue manually with /goal resume if appropriate.");
      }, 60000);
      pendingGoals.set(terminal, { sessionId: session.sessionId, goal: session.goal, expiresAt: Date.now() + 60000, checking: false, timer, allowBlockedNetworkGoal: goal?.status === "blocked" });
    }
  }
  try { await executeResume(terminal, session, outcomeBase, copy, continueAfterSwitch); }
  catch (error) { resumeAttempts.delete(terminal); cleanupLaunches.delete(terminal); clearDialogCleaner(terminal); clearPendingGoal(terminal); throw error; }
}

async function resumeResponse(
  responseFile: string,
  request: BridgeRequest,
  response: BridgeResponse,
): Promise<void> {
  const responseKey = path.basename(responseFile);
  if (resumedResponses.has(responseKey) || response.sessions.length === 0) return;
  if (response.ideKind !== ideKind || !compatibleWorkspace(response)) return;
  if (request.phase === "inPlace" && response.clientId !== clientId) return;
  if (response.clientId !== clientId && !await originalClientIsStale(response)) return;
  cancelRetries();
  retryBlockedUntil = Date.now() + 2 * 60000;

  if (request.phase === "cancelled") {
    liveCaptures.delete(request.requestId);
    resumedResponses.set(responseKey, request.createdAtMs);
    output.appendLine(`Discarded cancelled resume request ${request.requestId}.`);
    return;
  }

  if (!await reserveResponse(bridgeRoot, responseKey)) return;
  const live = liveCaptures.get(request.requestId);
  liveCaptures.delete(request.requestId);
  for (const [index, session] of response.sessions.entries()) {
    const outcomeBase = `${request.requestId}-${crypto.createHash("sha256").update(responseKey).digest("hex").slice(0,16)}-${index}`;
    if (!await claimSession(bridgeRoot, outcomeBase)) {
      output.appendLine(`Previous launch claimed for ${session.terminalName}. Inspect the terminal if startup is unconfirmed.`);
      continue;
    }
    try {
      if (request.phase === "inPlace") {
        const capture = session.sessionId && live?.get(session.sessionId);
        if (!capture || capture.socket !== response.codexDaemonSocket ||
            capture.session.terminalProcessId !== session.terminalProcessId ||
            !request.completedAtMs || !Number.isFinite(request.completedAtMs) || request.completedAtMs > Date.now() + 5000 ||
            request.completedAtMs < capture.capturedAt || Date.now() - request.completedAtMs > 60000) {
          output.appendLine("Live capture expired or changed. Inspect the original terminal.");
          await recordResumeOutcome(outcomeBase, "unverified");
          continue;
        }
        beginLiveContinuation(capture, outcomeBase, request.completedAtMs);
        continue;
      }
      const copy = session.tool === "claude" && request.claudeQuotaHandoff === true
        ? { id: crypto.randomUUID(), run: request.continueProviderAfterSwitch === true || request.continueClaudeSession === session.sessionId } : undefined;
      const continueAfterSwitch = (request.tool === "codex" && request.continueCodexAfterSwitch === true)
        || (request.tool === "agy" && request.continueProviderAfterSwitch === true);
      await resumeSession(session, outcomeBase, copy, continueAfterSwitch);
      output.appendLine(`Sent ${session.tool} resume command in ${session.cwd}; startup is not yet verified.`);
    } catch (error) {
      await recordResumeOutcome(outcomeBase, "failed");
      output.appendLine(`Failed to resume ${session.tool} in ${session.cwd}: ${String(error)}`);
      void vscode.window.showWarningMessage(
        `AI Account Switcher could not resume ${session.tool} in ${session.cwd}.`,
      );
    }
  }
  resumedResponses.set(responseKey, request.createdAtMs);
}

async function pollBridge(): Promise<void> {
  if (polling || !enabled()) return;
  polling = true;
  try {
    const cutoff = Date.now() - REQUEST_MAX_AGE_MS;
    for (const id of liveCaptures.keys()) if ((acknowledgedRequests.get(id) ?? 0) < cutoff) liveCaptures.delete(id);
    for (const seen of [acknowledgedRequests, resumedResponses]) {
      for (const [id, created] of seen) if (created < cutoff) seen.delete(id);
    }
    await processBridgeRequests(bridgeRoot, captureRequest, resumeResponse);
  } finally {
    polling = false;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  stopped = false;
  extensionVersion = context.extension?.packageJSON.version;
  discoveryScript = path.join(context.extensionPath, "dist", "discover-sessions.ps1");
  output = vscode.window.createOutputChannel("AI Account Switcher Resume");
  const appendLine = output.appendLine.bind(output);
  output.appendLine = (line: string) => appendLine(`${new Date().toISOString()} ${line}`);
  context.subscriptions.push(output);

  if (vscode.env.remoteName) {
    output.appendLine(`Disabled in remote extension host: ${vscode.env.remoteName}.`);
    return;
  }
  registerRecoveryControls(context, async (terminal, provider) => {
    const active = activeExecutions.get(terminal);
    if (!active || active.tool !== provider) return {};
    if (provider !== "codex" || !active.sessionId) return { text: active.recentText };
    const turn = await within(codexReader.latestTurn(active.sessionId, active.cwd), 4000);
    return activeExecutions.get(terminal) === active ? { turn } : {};
  });
  startTerminalObservation(context, line => output.appendLine(line));

  bridgeRoot = path.join(os.homedir(), ".codex-switcher", "ide-bridge");
  clientId = `${process.pid}-${crypto.randomUUID()}`;
  ideKind = vscode.env.appName.toLowerCase().includes("antigravity")
    ? "antigravity"
    : "vscode";

  context.subscriptions.push(
    vscode.commands.registerCommand("aiAccountSwitcherResume.linkCodexSession", async () => {
      const terminal = vscode.window.activeTerminal;
      let active = terminal && activeExecutions.get(terminal);
      if (!terminal || (active && active.tool !== "codex")) {
        void vscode.window.showWarningMessage("Select the integrated terminal running your Codex conversation first.");
        return;
      }
      const id = await vscode.window.showInputBox({
        title: "Link Codex Session", prompt: "Run /status in this Codex terminal, then paste its Session ID. Relink if you change conversations inside the terminal.",
        validateInput: value => SESSION_ID.test(value.trim()) ? undefined : "Enter the complete session UUID from /status.",
      });
      if (!id || activeExecutions.get(terminal) !== active) return;
      try {
        const session = await codexReader.interactiveSession(id.trim().toLowerCase());
        if (!session || activeExecutions.get(terminal) !== active) return;
        if (!active || active.launchError || !active.launch) {
          const command = await vscode.window.showInputBox({
            title: "Preserve Codex launch settings",
            prompt: "Enter the original Codex launch command, including profile, model, approval, sandbox, and --no-daemon options. Enter codex if you used defaults.",
            validateInput: value => {
              try { return launchFromCommand(value) ? undefined : "Enter a Codex launch command."; }
              catch (error) { return String(error); }
            },
          });
          if (!command || activeExecutions.get(terminal) !== active) return;
          const launch = launchFromCommand(command);
          if (!launch) return;
          if (!active) {
            active = { tool: "codex", cwd: session.cwd, terminalProcessId: await terminal.processId, launch };
            activeExecutions.set(terminal, active);
          } else { active.launch = launch; active.launchError = undefined; }
        }
        active.cwd = session.cwd;
        active.sessionId = id.trim().toLowerCase();
        active.discovered = false;
        queueHeartbeat();
        void vscode.window.showInformationMessage("Codex session linked for exact resume. Continue Interrupted Goals is controlled in AI Account Switcher settings.");
      } catch { void vscode.window.showWarningMessage("Could not verify this Codex session and workspace. Check the ID and installed CLI."); }
    }),
    vscode.window.onDidStartTerminalShellExecution((event) => {
      clearRecovery(event.terminal);
      terminalExecutions.set(event.terminal, event.execution);
      const tool = classifyCommand(event.execution.commandLine.value);
      if (!tool) return;
      resetTerminalBuffer(event.terminal);
      const attempt = resumeAttempts.get(event.terminal);
      if (attempt && !attempt.execution) attempt.execution = event.execution;
      const cwd = event.shellIntegration.cwd?.fsPath ?? (tool === "codex" ? workspaceFolders()[0] : undefined);
      if (!cwd) {
        output.appendLine(`Ignored ${tool} terminal because its working directory is unknown.`);
        return;
      }
      const active: ActiveExecution = {
        execution: event.execution,
        tool,
        cwd,
        retryPrompt: tool === "codex" ? new RetryPrompt() : undefined,
        networkResumePrompt: tool === "codex" ? new NetworkResumePrompt() : undefined,
        updatePrompt: tool === "codex" ? new CodexUpdatePrompt() : undefined,
        yolo: yoloFromCommand(event.execution.commandLine.value),
        resumeLast: isLastResumeCommand(event.execution.commandLine.value),
        sessionId: sessionIdFromCommand(event.execution.commandLine.value),
      };
      try {
        active.launch = launchFromCommand(event.execution.commandLine.value);
        if (active.launch?.executable && /[\\/]/.test(active.launch.executable) && !path.isAbsolute(active.launch.executable)) {
          active.launch.executable = path.resolve(cwd, active.launch.executable);
        }
        const args = active.launch?.args ?? [];
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--cd" || args[i] === "-C") active.cwd = path.resolve(cwd, args[++i]);
        }
      }
      catch (error) {
        active.launchError = tool === "codex" ? String(error) : "Launch options unsupported for automatic resume.";
      }
      activeExecutions.set(event.terminal, active);
      clearDialogCleaner(event.terminal);
      const cleanupLaunch = cleanupLaunches.get(event.terminal);
      cleanupLaunches.delete(event.terminal);
      if (tool === "codex" && cleanupLaunch && active.sessionId === cleanupLaunch.sessionId && cleanupDialogs()) {
        const cleaner = new GoalDialogCleanup({
          expectedFingerprint: cleanupLaunch.fingerprint,
          readGoal: () => codexReader.readGoal(cleanupLaunch.sessionId, active.cwd),
          valid: () => !stopped && cleanupDialogs() && activeExecutions.get(event.terminal) === active && active.sessionId === cleanupLaunch.sessionId,
          dismiss: () => {
            if (mode("staleGoalDialog") === "ask") {
              ask(event.terminal, "staleGoalDialog", cleanupLaunch.sessionId, "Verified a stale Codex goal dialog. Dismiss it in the terminal.");
              return;
            }
            explain(event.terminal, "Dismissed a verified stale goal dialog.");
            clearPendingGoal(event.terminal);
            event.terminal.sendText("\x1b", false);
            output.appendLine("Dismissed a stale goal-resume dialog after verifying the goal was cleared or completed.");
          },
        });
        dialogCleaners.set(event.terminal, cleaner);
      }
      void observeExecution(event.terminal, active);
      if (tool === "codex") {
        if (active.sessionId) void within(codexReader.readGoal(active.sessionId, cwd), 4000);
      }
      void event.terminal.processId.then((processId) => {
        const current = activeExecutions.get(event.terminal);
        if (current === active) current.terminalProcessId = processId;
      });
      queueHeartbeat();
    }),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      const update = updateResumes.get(event.terminal);
      if (update?.execution === event.execution) updateResumes.delete(event.terminal);
      const attempt = resumeAttempts.get(event.terminal);
      if (attempt?.execution === event.execution && !attempt.continuation?.live) {
        resumeAttempts.delete(event.terminal);
        output.appendLine(`Resumed terminal command exited with code ${event.exitCode ?? "unknown"} after ${Math.round((Date.now() - attempt.startedAt) / 1000)} seconds.`);
        if (event.exitCode !== 0 && Date.now() - attempt.startedAt < 15000) {
          void recordResumeOutcome(attempt.outcomeBase, "failed");
          void vscode.window.showWarningMessage("AI Account Switcher: the resumed command exited during startup. Inspect the terminal error before retrying.");
        }
      }
      if (terminalExecutions.get(event.terminal) === event.execution) terminalExecutions.delete(event.terminal);
      const active = activeExecutions.get(event.terminal);
      if (active?.execution === event.execution) {
        retryPending.delete(event.terminal);
        networkResumePending.delete(event.terminal);
        clearDialogCleaner(event.terminal);
        activeExecutions.delete(event.terminal);
        clearPendingGoal(event.terminal);
        queueHeartbeat();
      }
      if (update?.execution === event.execution && !stopped) {
        output.appendLine(`Codex updater exited with code ${event.exitCode ?? "unknown"}; reopening exact session ${update.session.sessionId}.`);
        void resumeSession(update.session).catch(error =>
          output.appendLine(`Could not resume Codex after update: ${String(error)}`));
      }
    }),
    vscode.window.onDidCloseTerminal((terminal) => {
      automaticBindingAfter.delete(terminal);
      creditsDismissed.delete(terminal);
      const attempt = resumeAttempts.get(terminal);
      if (attempt?.continuation?.live) void finishLiveCheck(attempt, "unverified");
      resumeAttempts.delete(terminal);
      retryPending.delete(terminal);
      networkResumePending.delete(terminal);
      updateChecks.delete(terminal);
      updateResumes.delete(terminal);
      cleanupLaunches.delete(terminal);
      clearDialogCleaner(terminal);
      terminalExecutions.delete(terminal);
      activeExecutions.delete(terminal);
      clearPendingGoal(terminal);
      queueHeartbeat();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("aiAccountSwitcherResume")) cancelRetries();
      if (event.affectsConfiguration("aiAccountSwitcherResume.enabled")) {
        queueHeartbeat();
      }
      if (!continueGoals()) for (const terminal of pendingGoals.keys()) clearPendingGoal(terminal);
      if (!cleanupDialogs()) for (const terminal of dialogCleaners.keys()) clearDialogCleaner(terminal);
    }),
  );

  queueHeartbeat();
  void pollBridge().catch(error => output.appendLine(`Bridge check failed: ${String(error)}`));
  heartbeatTimer = setInterval(() => { queueHeartbeat(); checkSwitchContinuations(); for (const [terminal, active] of activeExecutions) void dismissWorkspaceCredits(terminal, active).catch(() => undefined); }, HEARTBEAT_INTERVAL_MS);
  void refreshDiscovery();
  discoveryTimer = setInterval(() => void refreshDiscovery(), 5000);
  retryTimer = setInterval(() => { void pollCapacityRetries(); void pollNetworkGoalResumes(); }, 7000);
  pollTimer = setInterval(() => void pollBridge().catch(error => output.appendLine(`Bridge check failed: ${String(error)}`)), POLL_INTERVAL_MS);
  output.appendLine(`Bridge ${extensionVersion ?? "unknown version"} active for ${ideKind} as ${clientId}; desktop goal continuation ${continueGoals() ? "on" : "off"}.`);
}

export async function deactivate(): Promise<void> {
  stopped = true;
  cancelRetries();
  if (retryTimer) clearInterval(retryTimer);
  cleanupLaunches.clear();
  resumeAttempts.clear();
  liveCaptures.clear();
  for (const terminal of dialogCleaners.keys()) clearDialogCleaner(terminal);
  if (discoveryTimer) clearInterval(discoveryTimer);
  await discovering;
  codexReader.dispose();
  for (const terminal of pendingGoals.keys()) clearPendingGoal(terminal);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (pollTimer) clearInterval(pollTimer);
  if (bridgeRoot && clientId) {
    await heartbeatWrites;
    await fs.rm(path.join(bridgeRoot, "clients", `${clientId}.json`), { force: true });
  }
}
