import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const id = "01991234-1234-7123-8123-123456789abc";
const requestId = "01991234-1234-7123-8123-123456789def";
const compiled = await build({
  entryPoints: [path.resolve("src/extension.ts")], bundle: true, write: false,
  platform: "node", format: "cjs", external: ["vscode"],
  plugins: [{ name: "mock-codex-reader", setup(builder) {
    builder.onResolve({ filter: /terminalRedraw$/ }, () => ({ path: "redraw", namespace: "redraw-test" }));
    builder.onLoad({ filter: /.*/, namespace: "redraw-test" }, () => ({ contents: "export async function redrawTerminal() {}" }));
    builder.onResolve({ filter: /codexRpc$/ }, () => ({ path: "reader", namespace: "test" }));
    builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: `export class CodexReader { async liveDaemonSocket() { return globalThis.testSocket?.(); } async isResumableSession() { return globalThis.resumableTestSession !== false; } async latestTurn() { return globalThis.readTestTurn?.() ?? null; } async interactiveSession() { return { cwd: globalThis.testSessionCwd }; } async isInteractiveSession() { return globalThis.verifyTestSession ? globalThis.verifyTestSession() : true; } async readGoal(id, cwd) { return globalThis.readTestGoal(id, cwd); } dispose() {} }` }));
    builder.onResolve({ filter: /sessionDiscovery$/ }, () => ({ path: "discovery", namespace: "discovery-test" }));
    builder.onLoad({ filter: /.*/, namespace: "discovery-test" }, () => ({ contents: `
      export { ownerForTerminal } from ${JSON.stringify(path.resolve("src/sessionDiscovery.ts"))};
      export async function discoverSessions() { return globalThis.getTestOwners(); }
      export async function discoverUnixCodexProcesses() { return globalThis.getUnixProcesses?.() ?? []; }
      export async function linuxProviderForTerminal() { return undefined; }
      export async function discoverNativeClaudeSessions() { return { forTerminal: () => undefined }; }
      export async function claudeSessionForTerminal() { return undefined; }
    `, resolveDir: process.cwd() }));
  } }],
});

async function capacityScenario(change: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "capacity-extension-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  const events: Record<string, any> = {};
  const sent: string[] = [], messages: string[] = [];
  let now = Date.now(), mode = change === "ask" ? "ask" : "automatic";
  let turn: any = { id: requestId, status: "failed", error: { codexErrorInfo: "serverOverloaded" }, completedAt: Math.floor(now / 1000) };
  let goal: any = null;
  let verificationCalls = 0;
  const disposable = { dispose() {} };
  let ex: ReturnType<typeof execution>;
  const terminal: any = { name: "Codex", processId: Promise.resolve(11), show() {},
    sendText(text: string, newline: boolean) {
      sent.push(text);
      if (text === "continue" || text === "/goal resume") {
        assert.equal(newline, false);
        ex.push("\x1b[2J\x1b[H› " + text);
        if (change === "focus_after_text") vscode.window.activeTerminal = terminal;
      } else if (!text) assert.equal(newline, true);
    }, shellIntegration: { cwd: { fsPath: root } } };
  const overrides: Record<string, unknown> = {};
  if (change === "network_ask" || change === "network_off") overrides.networkGoal = change.slice(8);
  if (change.startsWith("custom_")) {
    overrides.customRules = [{ provider: "codex", action: "capacityRetry", message: "workers busy", mode: change === "custom_auto" ? "automatic" : "ask" }];
    turn.error = { codexErrorInfo: "other", message: "All workers busy" };
  }
  if (change === "provider_notice") overrides.customRules = [{provider:"agy", action:"notify", message:"request paused", mode:"ask"}];
  const vscode: any = {
    env: { appName: "VS Code", clipboard: { async writeText() {} } },
    commands: { registerCommand(key: string, fn: any) { events[key] = fn; return disposable; } },
    workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
      getConfiguration: () => ({ get: (key: string, fallback: any) => key === "capacityRetry" ? mode : key === "enabled" ? true : overrides[key] ?? fallback }),
      onDidChangeConfiguration: (fn: any) => { events.config = fn; return disposable; } },
    window: { terminals: [terminal], activeTerminal: undefined,
      createOutputChannel: () => ({ appendLine: (s: string) => messages.push(s), dispose() {} }),
      onDidStartTerminalShellExecution: (fn: any) => { events.start = fn; return disposable; },
      onDidEndTerminalShellExecution: (fn: any) => { events.end = fn; return disposable; },
      onDidCloseTerminal: (fn: any) => { events.close = fn; return disposable; },
      onDidChangeActiveTerminal: (fn: any) => { events.focus = fn; return disposable; },
      showInformationMessage: async (s: string) => { messages.push(s); },
      showWarningMessage: async () => {} }
  };
  if (change === "rule_commands") {
    const config = vscode.workspace.getConfiguration();
    config.update = async (key: string, value: unknown, target: number) => {
      assert.equal(target, 1);
      overrides[key] = value;
    };
    vscode.ConfigurationTarget = {Global: 1};
    vscode.workspace.getConfiguration = () => config;
    vscode.window.showQuickPick = async (choices: string[]) => choices[0];
    vscode.window.showInputBox = async () => "workers busy";
    vscode.window.showInformationMessage = async (message: string, choice?: string) => { messages.push(message); return choice; };
    turn.error = {codexErrorInfo: "other", message: "All workers busy"};
  }
  class Clock extends Date { static now() { return now; } }
  const module = { exports: {} as any };
  vm.runInNewContext(compiled.outputFiles[0].text + "\nmodule.exports.testPoll = pollCapacityRetries; module.exports.testNetworkPoll = pollNetworkGoalResumes; module.exports.blockCapacityRetries = () => { retryBlockedUntil = Date.now() + 120000; }; module.exports.setPendingGoal = (terminal, goal) => pendingGoals.set(terminal, { sessionId: goal.threadId, goal: captureGoal({...goal,status:'active'}), expiresAt: Date.now() + 60000, checking: false, timer: setTimeout(() => {}, 60000) });", {
    module, exports: module.exports, process: { ...process, platform: "linux" }, console, Buffer, performance, Date: Clock,
    require: (name: string) => name === "vscode" ? vscode : name === "node:os" ? { ...os, homedir: () => root } : require(name),
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    readTestGoal: () => goal, readTestTurn: () => turn, getTestOwners: () => [],
    verifyTestSession: () => { verificationCalls++; if (change === "status_retry" && verificationCalls === 1) throw new Error("transient verification failure"); return true; }
  });
  try {
    module.exports.activate({ subscriptions: [], extensionPath: root });
    ex = execution(change === "provider_notice" ? "agy" : change === "status_retry" ? "codex" : `codex resume ${id}`);
    events.start({ terminal, execution: ex, shellIntegration: terminal.shellIntegration });
    if (change === "credits_dialog") {
      ex.push("\x1b[2J\x1b[HYour workspace is out of credits. Ask your workspace owner to refill in order to continue.\r\nUsage limit reached\r\n1. Yes (y)\r\n› 2. No (default) (n)");
      await until(() => sent.length > 0);
      assert.deepEqual(sent, ["n"]);
      ex.push("\x1b]0;Codex\x07");
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.deepEqual(sent, ["n"], "one choice per displayed dialog");
      return;
    }
    if (change === "rule_commands") {
      vscode.window.activeTerminal = terminal;
      await events["aiAccountSwitcherResume.previewRecoveryRule"]();
      assert.equal(overrides.customRules, undefined);
      assert.ok(messages.some(s => s.includes("matches the latest failed turn")));
      await events["aiAccountSwitcherResume.addRecoveryRule"]();
      assert.equal((overrides.customRules as any[])[0].mode, "ask");
      assert.deepEqual(sent, []);
      return;
    }
    if (change === "provider_notice") {
      ex.push("request ");
      ex.push("paused");
      await until(() => messages.some(s => s.includes("Custom agy message detected")));
      assert.deepEqual(sent, []);
      return;
    }
    if (change === "status_retry") {
      ex.push(`\r\nSession: ${id}\r\n`);
      await until(() => messages.some(s => s.includes("verification failed")));
      ex.push(`\r\nSession: ${id}\r\n`);
      await until(() => messages.some(s => s.includes("Linked the exact session ID")));
      assert.equal(verificationCalls, 2);
      return;
    }
    ex.push("\r\n› Ask Codex to do anything\r\n");
    await new Promise(resolve => setTimeout(resolve, 10));
    if (change === "focused") vscode.window.activeTerminal = terminal;
    if (change === "quota") turn.error.codexErrorInfo = "usageLimitExceeded";
    if (change === "running") turn.status = "inProgress";
    if (["paused", "blocked", "budget_limited"].includes(change)) goal = {threadId:id,objective:"task",createdAt:1,status:change === "budget_limited" ? "budgetLimited" : change,tokenBudget:100,tokensUsed:1};
    if (change === "unobserved") { events.end({terminal,execution:ex}); }
    await module.exports.testPoll();
    now += 36000;
    if (change === "focus_during_wait") vscode.window.activeTerminal = terminal;
    if (change === "disabled") { mode = "off"; events.config({affectsConfiguration:()=>true}); }
    if (change === "new_turn") turn = {...turn,id:"01991234-1234-7123-8123-123456789aaa",status:"completed",error:null};
    if (change === "typing") { ex.push("typed text"); await new Promise(resolve=>setTimeout(resolve,10)); }
    if (change === "goal_changed") goal = {threadId:id,objective:"new",createdAt:2,status:"active",tokenBudget:100,tokensUsed:1};
    if (change.startsWith("network_")) {
      if (change === "network_after_switch") module.exports.blockCapacityRetries();
      turn = { id: requestId, status: "failed", error: { codexErrorInfo: "other", message: change === "network_other_error" ? "A different network error" : "Error running remote compact task: Fatal error: application network permission was revoked" }, completedAt: Math.floor(now / 1000) };
      goal = {threadId:id,objective:"task",createdAt:1,status:change === "network_goal_complete" ? "complete" : change.startsWith("network_blocked") ? "blocked" : "paused",tokenBudget:100,tokensUsed:1};
      if (change.startsWith("network_ordinary")) goal = null;
      if (change === "network_switch_idle_pending" || change === "network_blocked_pending") module.exports.setPendingGoal(terminal, goal);
      ex.push(change.startsWith("network_switch_idle") || change.startsWith("network_ordinary") ? "\r\n› Ask Codex to do anything\r\n" : "1. Resume goal\r\n2. Leave paused\r\n");
      await new Promise(resolve => setTimeout(resolve, 10));
      await module.exports.testNetworkPoll();
      now += 20000;
      if (change === "network_prompt_changed" || change === "network_ordinary_typing") { ex.push("another prompt"); await new Promise(resolve => setTimeout(resolve, 10)); }
      await module.exports.testNetworkPoll();
      if (change === "network_ask") assert.ok(messages.some(s => s.includes("Inspect this terminal")));
      const expected = change === "network_ordinary" ? ["continue", ""] : change.startsWith("network_switch_idle") ? ["/goal resume", ""] : ["network_success", "network_after_switch", "network_blocked", "network_blocked_pending"].includes(change) ? [""] : [];
      assert.deepEqual(sent, expected);
      await module.exports.testNetworkPoll();
      assert.deepEqual(sent, expected);
      return;
    }
    await module.exports.testPoll();
    if (change === "focused" || change === "custom_ask") {
      vscode.window.activeTerminal = terminal;
      await events["aiAccountSwitcherResume.explainLastStop"]();
      assert.match(messages.at(-1)!, change === "focused" ? /background terminal/ : /set to Ask/);
    }
    if (change === "success" || change === "custom_auto") {
      assert.deepEqual(sent,["continue", ""]);
      now += 60000;
      await module.exports.testPoll();
      assert.deepEqual(sent,["continue", ""]);
      turn = {...turn,id:"01991234-1234-7123-8123-123456789aaa",status:"completed",error:null};
      await module.exports.testPoll();
      assert.ok(messages.some(s=>s.includes("acknowledged by a new turn")));
    } else if (change === "focus_after_text") assert.deepEqual(sent, ["continue"]);
    else if (["paused", "blocked"].includes(change)) assert.deepEqual(sent,["continue", ""]);
    else assert.deepEqual(sent,[]);
  } finally { await module.exports.deactivate(); await fs.rm(root,{recursive:true,force:true}); }
}
for (const change of ["rule_commands","provider_notice","custom_ask","custom_auto","status_retry","success","ask","focused","quota","running","paused","blocked","budget_limited","unobserved","focus_during_wait","focus_after_text","disabled","new_turn","typing","goal_changed"]) {
  test(`capacity extension flow: ${change}`, () => capacityScenario(change));
}
for (const change of ["network_ordinary","network_ordinary_typing","network_ask","network_off","network_success","network_after_switch","network_blocked","network_blocked_pending","network_switch_idle","network_switch_idle_pending","network_other_error","network_goal_complete","network_prompt_changed"]) {
  test(`network goal resume flow: ${change}`, () => capacityScenario(change));
}

async function until(check: () => Promise<boolean> | boolean, timeout = 2000): Promise<void> {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for extension test state");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function execution(command: string) {
  const chunks: string[] = [];
  let wake: (() => void) | undefined;
  return {
    commandLine: { value: command },
    push(chunk: string) { chunks.push(chunk); wake?.(); },
    async *read() { while (true) { if (!chunks.length) await new Promise<void>(resolve => { wake = resolve; }); while (chunks.length) yield chunks.shift()!; } },
  };
}

async function scenario(options: {
  provider?: "agy" | "claude";
  quotaCopy?: "reporter" | "other"; providerAuto?: boolean;
  unpersisted?: boolean;
  unresolved?: boolean; unsupported?: boolean; retryWrite?: boolean; repurposed?: boolean; interruptedBatch?: boolean; updatePromptAtReady?: boolean;
  launchMode?: string; expectedYolo?: boolean;
  capturedStatus?: string; readyText?: string; phase?: string; disableBeforeReady?: boolean; disabledAtCapture?: boolean;
  beforeLaunch?: Record<string, unknown>; atReady?: Record<string, unknown>;
  expectContinuation?: boolean;
  autoDiscover?: boolean; recovered?: boolean;
  ambiguous?: boolean; missingShellCwd?: boolean; goalUnavailable?: boolean; twoUnknown?: boolean; staleShellCwd?: boolean; exitStartup?: boolean;
  policy?: "off" | "ask";
  clearAtReady?: boolean; clearAfterPrompt?: boolean; expectCleanup?: boolean;
  networkFailureAtSwitch?: boolean;
  statusProbe?: boolean;
  codex178?: boolean;
  captureIssue?: "credits" | "draft" | "timeout";
  afterText?: "edit" | "lateEdit" | "missing" | "exit" | "turn" | "panel" | "slow" | "footer";
  runningAtLaunch?: "revoked" | "completed" | "other" | "active" | "differentTurn" | "stale" | "changedDuringCheck";
  ordinary?: boolean; restoreOnly?: boolean; manualTurn?: boolean; draft?: boolean; idleAfterSwitch?: boolean; expectedInput?: string;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "switcher-extension-test-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  const events: Record<string, (event: any) => void> = {};
  const intervals = new Map<number, () => void>();
  const sent: string[] = [];
  const newlines: boolean[] = [];
  const launches: string[][] = [];
  const messages: string[] = [];
  let switchTurnStarted = false;
  let originalTurnFinished = false;
  let finishedTurnReads = 0;
  let status = options.capturedStatus ?? "active";
  let goalChanges: Record<string, unknown> = {};
  let goalCleared = false;
  let owners: any[] = options.autoDiscover ? [{sessionId:id,processId:22,ancestors:[11],commandLine:"codex" + (options.launchMode ? ` ${options.launchMode}` : "")}] : [];
  if (options.ambiguous) owners.push({sessionId:requestId,processId:23,ancestors:[11]});
  let resumed: ReturnType<typeof execution> | undefined;
  let original: ReturnType<typeof execution>;
  let tab = 0;
  const idlePrompt = "\x1b[2J\x1b[H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[1;3H";
  const credits = "\x1b[2J\x1b[HYour workspace is out of credits. Ask your workspace owner to refill in order to continue.\r\nUsage limit reached\r\n1. Yes (y)\r\n› 2. No (default) (n)";
  const disposable = { dispose() {} };
  const terminal: any = { name: "Codex", processId: Promise.resolve(11), show() {},
    sendText(text: string, newline: boolean) {
      sent.push(text); newlines.push(newline);
      if (text === "continue" || text === "/goal resume") {
        const echo = "\x1b[2J\x1b[H› " + text;
        if (options.afterText === "missing") return;
        if (options.afterText === "slow") return setTimeout(() => resumed!.push(echo), 300);
        resumed!.push(echo);
        if (options.afterText === "edit") resumed!.push(" my draft");
        if (options.afterText === "exit") events.end({terminal, execution:resumed, exitCode:0});
        if (options.afterText === "turn") switchTurnStarted = true;
        if (options.afterText === "panel") resumed!.push("\x1b[3;1HSession status\r\n←/→ tabs · esc close\x1b[1;11H");
        if (options.afterText === "footer") resumed!.push("\x1b[3;1H" + requestId + "\x1b[1;11H");
        return;
      }
      if (!options.codex178 || sent.at(-2) === "continue") return;
      const cli = resumed ?? original;
      if (text === "n") {
        assert.equal(newline, false);
        // The heartbeat may see the same dialog before Codex repaints.
        intervals.get(2000)!();
        return setTimeout(() => cli.push(options.captureIssue === "draft" ? "\x1b[2J\x1b[H› my draft" : idlePrompt), 200);
      }
      if (text === "/status") return cli.push("\x1b[2J\x1b[H› /status");
      if (text === "\x1b") return cli.push(idlePrompt);
      if (text === "" && options.captureIssue === "timeout" && sent.length === 2) return cli.push(idlePrompt);
      if (text === "") tab = 0;
      else if (text === "\x1b[C") tab++;
      else assert.fail("Unexpected Codex input");
      const labels = ["Overview", "Configuration", "Session"].map((name, i) =>
        (i === tab ? "\x1b[1m" : "\x1b[2m") + name + "\x1b[0m");
      cli.push("\x1b[2J\x1b[H>_ Session status    v0.178.0\r\n" + labels.join("   ") +
        (tab === 2 ? "\x1b[4;3HSession:\x1b[4;24H" + id : "") + "\x1b[8;1H←/→ tabs · esc close");
    },
    shellIntegration: { cwd: { fsPath: root }, executeCommand(executable: string, args: string[]) {
      launches.push([executable, ...args]);
      resumed = execution([executable, ...args].join(" "));
      events.start({ terminal, execution: resumed, shellIntegration: terminal.shellIntegration });
    } },
  };
  if (options.staleShellCwd) terminal.shellIntegration.cwd = {fsPath: path.join(root, "stale-directory")};
  if (options.missingShellCwd) terminal.shellIntegration.cwd = undefined;
  const originalShell = options.repurposed ? { ...terminal, processId: Promise.resolve(12),
    dispose() { assert.fail("Disposed the repurposed shell"); },
    sendText() { assert.fail("Typed into the repurposed shell"); },
  } : terminal;
  const secondTerminal = { ...terminal, processId: Promise.resolve(12) };
  const vscode = {
    env: { appName: "VS Code" }, Uri: { file: (value: string) => ({ fsPath: value }) },
    commands: { registerCommand() { return disposable; } },
    workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
      getConfiguration: () => ({ get: (key: string, fallback: any) => key === "enabled" || key === "cleanupStaleGoalDialogs" ? true : ["staleGoalDialog","updatePicker","networkGoal"].includes(key) ? options.policy ?? fallback : fallback }),
      onDidChangeConfiguration: (fn: any) => { events.config = fn; return disposable; },
    },
    window: { terminals: options.twoUnknown ? [terminal, secondTerminal] : [originalShell], activeTerminal: originalShell,
      onDidWriteTerminalData: options.captureIssue ? (fn: any) => { events.raw = fn; return disposable; } : undefined,
      createTerminal: () => terminal,
      createOutputChannel: () => ({ appendLine: (s: string) => messages.push(s), dispose() {} }),
      onDidStartTerminalShellExecution: (fn: any) => { events.start = fn; return disposable; },
      onDidEndTerminalShellExecution: (fn: any) => { events.end = fn; return disposable; },
      onDidCloseTerminal: (fn: any) => { events.close = fn; return disposable; },
      showWarningMessage: async (s: string) => { messages.push(s); },
      showInformationMessage: async (s: string) => { messages.push(s); },
    },
  };
  const module = { exports: {} as any };
  vm.runInNewContext(compiled.outputFiles[0].text, {
    module, exports: module.exports, process: options.autoDiscover ? { ...process, platform: "win32" } : process, console, Buffer, performance,
    require: (name: string) => name === "vscode" ? vscode : name === "node:os" ? { ...os, homedir: () => root } : require(name),
    setTimeout, clearTimeout,
    setInterval: (fn: () => void, ms: number) => { intervals.set(ms, fn); return ms; },
    clearInterval: (ms: number) => intervals.delete(ms),
    testSessionCwd: root,
    resumableTestSession: !options.unpersisted,
    readTestGoal: (threadId: string) => { if (options.goalUnavailable) throw new Error("goal API unavailable"); return goalCleared || options.ordinary ? null : ({ threadId, objective: "Finish existing task", status, tokenBudget: 10000, tokensUsed: 100, createdAt: 1, ...goalChanges }); },
    readTestTurn: () => {
      if (options.afterText === "lateEdit" && sent.at(-1) === "continue") {
        resumed!.push(" my draft");
        return new Promise(resolve => setTimeout(() => resolve(null), 25));
      }
      if ((options.manualTurn && resumed) || switchTurnStarted) return {id, status: "completed"};
      const state = options.runningAtLaunch;
      if (state && (!originalTurnFinished || state === "active")) return {id: requestId, status: "inProgress"};
      if (state === "completed") return {id: requestId, status: "completed"};
      if (!state && !options.networkFailureAtSwitch) return null;
      const changed = state === "differentTurn" || (state === "changedDuringCheck" && finishedTurnReads++ > 0);
      return { id: changed ? id : requestId, status: "failed", completedAt: Math.floor(Date.now() / 1000) - (state === "stale" ? 60 : 0),
        error: {codexErrorInfo: "other", message: state === "other" ? "Unrelated error" : "Fatal error: application network permission was revoked"} };
    },
    getUnixProcesses: () => options.codex178 || (options.statusProbe && resumed)
      ? [{ processId: process.pid, ancestors: [11], cwd: root, commandLine: resumed ? "codex resume " + id : "codex" }] : [],
    getTestOwners: () => owners,
  });
  try {
    if (options.disabledAtCapture) {
      await fs.mkdir(path.join(root, ".codex-switcher"), { recursive: true });
      await fs.writeFile(path.join(root, ".codex-switcher", "settings.json"), JSON.stringify({continue_interrupted_goals:false}));
    }
    module.exports.activate({ subscriptions: [], extensionPath: root });
    const providerCommand = options.provider === "agy" ? `agy --conversation ${id}` : `claude --resume ${id}`;
    original = execution(options.provider ? options.unsupported ? options.provider + " --unsupported" : options.unresolved ? options.provider : providerCommand : ((options.autoDiscover || options.twoUnknown || options.codex178) ? "codex" : `codex resume ${id}`) + (options.launchMode ? ` ${options.launchMode}` : ""));
    if (!options.recovered) events.start({ terminal: originalShell, execution: original, shellIntegration: terminal.shellIntegration });
    if (options.captureIssue) {
      // A window reload restores a terminal without a shell execution stream.
      original.push = data => events.raw({terminal, data});
      original.push(options.captureIssue === "timeout" ? idlePrompt : credits);
    } else if (options.codex178) original.push(idlePrompt);
    if (options.twoUnknown) events.start({ terminal: secondTerminal, execution: execution("codex"), shellIntegration: terminal.shellIntegration });
    if (options.autoDiscover && !options.ambiguous) await until(() => messages.some(s => s.includes("Automatically identified")));
    const bridge = path.join(root, ".codex-switcher", "ide-bridge");
    const requestPath = path.join(bridge, "requests", `${requestId}.json`);
    await fs.mkdir(path.dirname(requestPath), { recursive: true });
    const request = { version: 3, requestId, tool: options.provider ?? "codex", phase: "prepare", createdAtMs: Date.now() };
    const responsesDir = path.join(bridge, "responses");
    if (options.retryWrite) await fs.writeFile(responsesDir, "temporarily unavailable");
    await fs.writeFile(requestPath, JSON.stringify(request));
    intervals.get(250)!();
    if (options.retryWrite) {
      await until(() => messages.some(message => message.includes("Bridge check failed")));
      await fs.unlink(responsesDir);
      intervals.get(250)!();
    }
    await until(async () => (await fs.readdir(responsesDir).catch(() => [])).some(name => name.endsWith(".json")), options.captureIssue ? 12000 : 2000);
    const responseFile = (await fs.readdir(responsesDir)).find(name => name.endsWith(".json"))!;
    const response = JSON.parse(await fs.readFile(path.join(responsesDir, responseFile), "utf8"));
    if (options.captureIssue === "draft") {
      assert.equal(response.capturedSessions, 0);
      assert.deepEqual(sent, ["n"]);
      return;
    }
    if (options.unpersisted) {
      assert.equal(response.capturedSessions, 0);
      assert.match(response.diagnostics[0], /not saved and resumable/);
      assert.equal(launches.length, 0);
      return;
    }
    if (options.unresolved || options.unsupported) {
      assert.equal(response.capturedSessions, 0);
      assert.match(response.diagnostics[0], options.unsupported ? /unsupported/ : /conversation ID unknown/);
      return;
    }
    if (options.interruptedBatch) {
      // An earlier host claimed index zero and stopped before index one.
      const orphan = "previous-host";
      const orphanName = `${requestId}-${orphan}.json`;
      const hash = require("node:crypto").createHash("sha256").update(orphanName).digest("hex").slice(0, 16);
      await fs.writeFile(path.join(bridge, "claims", `${requestId}-${hash}-0.claim`), "");
      await fs.writeFile(path.join(responsesDir, orphanName), JSON.stringify({...response, clientId: orphan,
        sessions: [{...response.sessions[0], sessionId: requestId}, response.sessions[0]]}));
      await fs.unlink(path.join(responsesDir, responseFile));
    }
    if (options.twoUnknown) { assert.equal(response.sessions.length, 0); assert.equal(response.capturedSessions, 0); return; }
    if (options.ambiguous) {
      assert.equal(response.sessions.length, 0);
      assert.equal(messages.some(s => s.includes("Automatically identified")), false);
      return;
    }
    assert.equal(response.sessions[0].sessionId, id);
    assert.equal(JSON.stringify(response).includes("Finish existing task"), false, "bridge must not persist the goal objective");
    assert.equal(response.sessions[0].cwd, root);
    if (options.staleShellCwd) terminal.shellIntegration.cwd = {fsPath:root};
    events.end({ terminal: originalShell, execution: original });
    if (options.repurposed) events.start({terminal: originalShell, execution: execution("make build"), shellIntegration: originalShell.shellIntegration});
    owners = [];
    goalChanges = options.beforeLaunch ?? {};
    if (options.disableBeforeReady) await fs.writeFile(path.join(root, ".codex-switcher", "settings.json"), JSON.stringify({continue_interrupted_goals:false}));
    await fs.writeFile(requestPath, JSON.stringify({ ...request, phase: options.phase ?? "ready", continueCodexAfterSwitch: !options.restoreOnly, continueProviderAfterSwitch: options.providerAuto, claudeQuotaHandoff: !!options.quotaCopy, continueClaudeSession: options.quotaCopy === "reporter" ? id : undefined, completedAtMs: Date.now() }));
    intervals.get(250)!();
    if (options.phase === "cancelled") {
      await until(() => messages.some(s => s.includes("Discarded cancelled")));
      assert.equal(launches.length, 0);
    } else {
      await until(() => launches.length === 1);
      const outcomeFiles = () => fs.readdir(path.join(bridge, "outcomes")).catch(() => [] as string[]);
      await until(async () => (await outcomeFiles()).some(name => name.startsWith(requestId) && name.endsWith("-dispatched.json")));
      if (options.provider) {
        if (options.quotaCopy) {
          const copyId = launches[0][5];
          assert.match(copyId, /^[0-9a-f-]{36}$/);
          assert.notEqual(copyId, id);
          assert.deepEqual(launches[0], ["claude", "--resume", id, "--fork-session", "--session-id", copyId,
            ...(options.providerAuto || options.quotaCopy === "reporter" ? ["Continue"] : [])]);
          intervals.get(250)!();
          await new Promise(resolve => setTimeout(resolve, 20));
          assert.equal(launches.length, 1);
        } else assert.deepEqual(launches[0], [...providerCommand.split(" "), ...(options.providerAuto ? ["--prompt-interactive", "continue"] : [])]);
        assert.deepEqual(sent, []);
        return;
      }
      assert.deepEqual(launches[0], ["codex", "resume", id, ...(options.launchMode?.split(" ") ?? [])]);
      if (options.codex178) {
        const probe = ["/status", "", "\x1b[C", "\x1b[C", "\x1b"];
        const capture = options.captureIssue === "credits" ? ["n", ...probe] :
          options.captureIssue === "timeout" ? ["/status", "", ...probe] : probe;
        assert.deepEqual(sent, capture);
        if (options.captureIssue) resumed!.push = data => events.raw({terminal, data});
        resumed!.push(idlePrompt);
        await new Promise(resolve => setTimeout(resolve, 30));
        intervals.get(5000)!();
        await until(async () => messages.filter(line => line.includes("Automatically linked Codex PID")).length === 2 &&
          (await outcomeFiles()).some(name => name.endsWith("-startup_verified.json")));
        assert.deepEqual(sent, [...capture, ...probe]);
        // Startup verification can be written while the status check is
        // still finishing. Keep ticking the simulated heartbeat as VS Code does.
        await until(() => {
          intervals.get(2000)!();
          return sent.length === capture.length + probe.length + 2;
        });
        intervals.get(2000)!();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(sent, [...capture, ...probe, "continue", ""]);
        assert.deepEqual(newlines.slice(-2), [false, true]);
        return;
      }
      if (options.statusProbe) {
        const prompt = "\x1b[2J\x1b[H› \x1b[2mAsk anything\x1b[0m\x1b[1;3H";
        resumed!.push(prompt);
        await new Promise(resolve => setTimeout(resolve, 30));
        intervals.get(5000)!();
        await until(() => sent.length === 1);
        // The first probe never echoes. Retry on the next discovery pass.
        await until(() => messages.some(line => line.includes("status_echo_timeout")));
        intervals.get(5000)!();
        await until(() => sent.length === 2);
        resumed!.push("\x1b[2J\x1b[H› /status");
        await until(() => sent.length === 3);
        // Model an overlay with the underlying empty composer still visible.
        resumed!.push(prompt + "\x1b[3;1HSession status\r\nOverview   Configuration   \x1b[4mSession\x1b[0m" +
          "\r\nSession: " + id + "\r\n←/→ tabs · esc close\x1b[1;3H");
        await until(() => sent.length === 4);
        intervals.get(2000)!();
        await until(() => sent.length === 5);
        assert.deepEqual(sent, ["/status", "/status", "", "\x1b", "\x1b"]);
        resumed!.push(prompt);
        await until(() => messages.some(line => line.includes("Automatically linked Codex PID")));
        intervals.get(2000)!();
        await until(() => sent.length === 7);
        intervals.get(2000)!();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(sent.slice(5), ["continue", ""]);
        assert.deepEqual(newlines, [false, false, true, false, false, false, true]);
        return;
      }
      if (options.ordinary || options.idleAfterSwitch) {
        // Render a dim placeholder, exact live footer and cursor after the prompt.
        resumed!.push(`\x1b[2J\x1b[1;1H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[2;1H${id}\x1b[1;3H`);
        await until(async () => (await outcomeFiles()).some(name => name.endsWith("-startup_verified.json")));
        if (options.draft) {
          resumed!.push("\x1b[1;3Hmy draft\x1b[K");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        intervals.get(2000)!();
        if (options.runningAtLaunch) {
          await until(() => messages.some(line => line.includes("the original Codex turn to finish")));
          assert.deepEqual(sent, []);
          originalTurnFinished = true;
          intervals.get(2000)!();
        }
        const shouldSend = !options.restoreOnly && !options.manualTurn && !options.draft &&
          (!options.runningAtLaunch || (options.runningAtLaunch === "revoked" && !options.policy && options.expectContinuation !== false));
        if (shouldSend) {
          await until(() => sent.length === 1);
          assert.deepEqual(newlines, [false], "sending text and Enter together inserts a newline in Codex");
          intervals.get(2000)!();
          if (options.afterText && options.afterText !== "slow") {
            await until(() => messages.some(message => message.includes("Withheld Enter")));
            intervals.get(2000)!();
            await new Promise(resolve => setTimeout(resolve, 20));
            assert.deepEqual(sent, ["continue"]);
            return;
          }
          await until(() => sent.length === 2);
          switchTurnStarted = true;
        }
        intervals.get(2000)!();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(sent, shouldSend ? [options.expectedInput ?? "continue", ""] : []);
        if (shouldSend) assert.ok(messages.some(message => message.includes("Observed a new or active turn")));
        assert.deepEqual(newlines, shouldSend ? [false, true] : []);
        return;
      }
      if (options.exitStartup) {
        events.end({terminal,execution:resumed,exitCode:1});
        assert.ok(messages.some(s => s.includes("exited with code 1")));
        assert.ok(messages.some(s => s.includes("exited during startup")));
        assert.ok(!messages.some(s => s.includes("Verified running")));
        await until(async () => (await outcomeFiles()).some(name => name.endsWith("-failed.json")));
        return;
      }
      if (options.updatePromptAtReady) {
        resumed!.push("Update available · 0.159.3 → 0.160.1\r\n1. Update now\r\n2. Skip\r\n3. Skip until next version\r\n");
        if (options.policy) {
          await until(() => messages.some(s => s.includes(options.policy === "ask" ? "Choose an option" : "Observed Codex update picker")));
          await new Promise(resolve => setTimeout(resolve, 20));
          assert.deepEqual(sent, []);
          return;
        }
        await until(() => sent.length === 1);
        assert.deepEqual(sent, ["1"]);
        assert.deepEqual(newlines, [false]);
        events.end({terminal,execution:resumed,exitCode:0});
        await until(() => launches.length === 2);
        assert.deepEqual(launches[1], ["codex", "resume", id, ...(options.launchMode?.split(" ") ?? [])]);
        return;
      }
      status = "paused";
      goalChanges = { ...goalChanges, ...options.atReady };
      goalCleared = options.clearAtReady ?? false;
      resumed!.push(options.readyText ?? "Goal paused (/goal resume)");
      if (options.clearAfterPrompt) {
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(sent.length, 0);
        goalCleared = true;
        intervals.get(2000)!();
      }
      const eligibleCapture = ["active", "usageLimited"].includes(options.capturedStatus ?? "active");
      if (options.policy && options.clearAtReady) {
        if (options.policy === "ask") await until(() => messages.some(s => s.includes("Dismiss it in the terminal")));
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(sent, []);
        return;
      }
      if (options.expectCleanup) {
        await until(() => sent.length === 1);
        assert.deepEqual(sent, ["\x1b"]);
        assert.deepEqual(newlines, [false]);
      } else if (options.expectContinuation ?? (eligibleCapture && !options.disableBeforeReady && !options.disabledAtCapture)) {
        const confirm = options.readyText?.includes("Resume paused goal?") || options.readyText?.includes("1. Resume goal");
        await until(() => sent.length === (confirm ? 1 : 2));
        resumed!.push("Goal paused (/goal resume)");
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(sent, confirm ? [""] : ["/goal resume", ""]);
        assert.deepEqual(newlines, confirm ? [true] : [false, true]);
      } else {
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(sent.length, 0);
      }
      // Repeated polling of a completed bridge request must not relaunch it.
      intervals.get(250)!();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(launches.length, 1);
      if (options.autoDiscover && !options.ambiguous) {
        assert.ok(!(await outcomeFiles()).some(name => name.endsWith("-startup_verified.json")), "Sending a command is not startup verification");
        owners = [{ sessionId: id, processId: 33, commandLine: "codex", ancestors: [11] }];
        intervals.get(5000)!();
        await until(async () => (await outcomeFiles()).some(name => name.endsWith("-startup_verified.json")));
      }
    }
  } finally {
    await module.exports.deactivate();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("agy automatic handoff launches the captured conversation with an interactive follow-up", () => scenario({provider:"agy", providerAuto:true}));
test("Claude automatic handoff continues a captured copy even if another terminal reported quota", () => scenario({provider:"claude", quotaCopy:"other", providerAuto:true}));
test("successful switch continues at an empty prompt when goal lookup fails", () => scenario({idleAfterSwitch:true, goalUnavailable:true}));
test("successful switch resumes a captured goal at an empty prompt", () => scenario({idleAfterSwitch:true, expectedInput:"/goal resume"}));
test("successful switch continues the conversation when goal continuation is disabled", () => scenario({idleAfterSwitch:true, disabledAtCapture:true}));
test("switch retries a missed status probe and waits for the panel to close before continuing once",
  { skip: process.platform === "win32" }, () => scenario({ordinary:true, statusProbe:true}));
test("successful switch submits continue once for a goal-less Codex session", () => scenario({ordinary:true, expectContinuation:false}));
for (const afterText of ["edit", "lateEdit", "missing", "exit", "turn", "panel", "slow", "footer"] as const) {
  test("switch waits for a verified continue echo before separate Enter: " + afterText, () => scenario({ordinary:true, afterText}));
}
test("Codex 0.178 verifies a daemon terminal before and after a network failure during switch and continues once",
  { skip: process.platform === "win32" }, () => scenario({codex178:true, networkFailureAtSwitch:true, capturedStatus:"complete"}));
for (const captureIssue of ["credits", "draft", "timeout"] as const) {
  test("restored Codex terminal checks readiness before switch capture: " + captureIssue,
    { skip: process.platform === "win32" }, () => scenario({codex178:true, recovered:true, captureIssue, ordinary:true}));
}
for (const state of ["revoked", "completed", "other", "active", "differentTurn", "stale", "changedDuringCheck"] as const) {
  test(`turn still running at launch only continues on a matching network revocation: ${state}`, () =>
    scenario({runningAtLaunch:state, capturedStatus:"complete", idleAfterSwitch:true}));
}
for (const policy of ["off", "ask"] as const) {
  test(`late network revocation respects ${policy}`, () => scenario({runningAtLaunch:"revoked", ordinary:true, policy}));
}
test("late network revocation preserves a draft", () => scenario({runningAtLaunch:"revoked", ordinary:true, draft:true}));
test("late network revocation cannot restart an exhausted goal", () =>
  scenario({runningAtLaunch:"revoked", idleAfterSwitch:true, beforeLaunch:{status:"budgetLimited"}, expectContinuation:false}));
test("switch continuation preserves a draft in the resumed terminal", () => scenario({ordinary:true, draft:true}));
test("a manually started turn prevents duplicate switch continuation", () => scenario({ordinary:true, manualTurn:true}));
test("goal preference does not gate an ordinary switched conversation", () => scenario({ordinary:true, disabledAtCapture:true, expectContinuation:false}));
test("restoring an ordinary conversation without a successful switch sends no prompt", () => scenario({ordinary:true, restoreOnly:true, expectContinuation:false}));
test("full bridge resumes the exact session and continues its interrupted goal once", () => scenario());
test("bridge preserves explicit YOLO mode", () => scenario({launchMode:"--yolo"}));
test("bridge preserves the long YOLO alias", () => scenario({launchMode:"--dangerously-bypass-approvals-and-sandbox"}));
test("bridge suppresses YOLO for an explicitly guarded launch", () => scenario({launchMode:"--sandbox workspace-write",expectedYolo:false}));
test("full bridge recognizes the specific paused-goal startup choice", () => scenario({ readyText: "Resume paused goal?\nMark it active and continue when idle" }));
test("Codex update choice reopens the exact captured conversation after updater exit", () => scenario({ updatePromptAtReady: true }));
test("full bridge confirms the numbered resume-goal startup choice", () => scenario({ readyText: "1. Resume goal\n2. Leave paused" }));
test("network failure during switch permits the captured blocked goal prompt", () => scenario({ beforeLaunch: { status: "blocked" }, readyText: "1. Resume goal\n2. Leave paused", networkFailureAtSwitch: true }));
test("unrelated blocked goal during switch remains stopped", () => scenario({ beforeLaunch: { status: "blocked" }, readyText: "1. Resume goal\n2. Leave paused", expectContinuation: false }));
test("a previously paused goal is reopened without automatic continuation", () => scenario({ capturedStatus: "paused" }));
test("disabling continuation before ready preserves plain exact resume", () => scenario({ disableBeforeReady: true }));
test("desktop setting disables goal capture and continuation", () => scenario({ disabledAtCapture: true }));
test("a cancelled account switch never resumes a terminal", () => scenario({ phase: "cancelled" }));
test("a quota-limited goal can continue after switching", () => scenario({ capturedStatus: "usageLimited" }));
test("a goal active at capture continues when it becomes paused during the switch", () => scenario({ beforeLaunch: { status: "paused" } }));
test("a replaced goal at readiness is not continued", () => scenario({ atReady: { objective: "Different task" }, expectContinuation: false }));
test("a changed budget at readiness prevents continuation", () => scenario({ atReady: { tokenBudget: 20000 }, expectContinuation: false }));
test("an exhausted goal budget at readiness prevents continuation", () => scenario({ atReady: { tokensUsed: 10000 }, expectContinuation: false }));
test("a completed goal at readiness stays stopped", () => scenario({ atReady: { status: "complete" }, expectContinuation: false }));
test("a blocked goal at readiness stays stopped", () => scenario({ atReady: { status: "blocked" }, expectContinuation: false }));
test("an already running goal needs no extra input", () => scenario({ readyText: "Pursuing goal", atReady: { status: "active" }, expectContinuation: false }));
test("an unrelated approval prompt receives no goal command", () => scenario({ readyText: "Do you trust the contents of this directory?", expectContinuation: false }));
test("a fresh codex command is automatically identified and exactly resumed", () => scenario({ autoDiscover: true }));
test("a running terminal recovered after editor reload is automatically identified and resumed", () => scenario({ autoDiscover: true, recovered: true }));
test("ambiguous process ownership is never captured as an exact goal session", () => scenario({ autoDiscover: true, ambiguous: true }));
const fullDialog = "Resume paused goal?\nMark it active and continue when idle\nKeep it paused; use /goal resume later";
test("cleared captured goal dismisses its startup dialog without a resume command", () => scenario({readyText:fullDialog,clearAtReady:true,expectCleanup:true}));
test("completed captured goal dismisses its startup dialog", () => scenario({readyText:fullDialog,atReady:{status:"complete"},expectCleanup:true}));
test("a paused goal cleared after its dialog appears is cleaned up on the next check", () => scenario({capturedStatus:"paused",readyText:fullDialog,clearAfterPrompt:true,expectCleanup:true}));
test("a still-valid paused goal keeps its startup dialog", () => scenario({capturedStatus:"paused",readyText:fullDialog,expectContinuation:false}));

test("recovered terminals without shell cwd use their process-owned session directory", () => scenario({autoDiscover:true,recovered:true,missingShellCwd:true}));
test("goal API failure does not prevent capturing and reopening a recovered conversation", () => scenario({autoDiscover:true,recovered:true,goalUnavailable:true,expectContinuation:false}));
test("two unlinked terminals sharing a directory are excluded from interruption", () => scenario({twoUnknown:true}));

test("recovered terminals use session cwd when shell cwd is stale", () => scenario({autoDiscover:true,recovered:true,staleShellCwd:true}));
test("a resumed command exiting during startup is reported as failure", () => scenario({exitStartup:true}));
test("Claude terminal capture resumes the exact conversation after a successful switch", () => scenario({ provider: "claude" }));
test("quota handoff forks and continues the reporting session once", () => scenario({ provider: "claude", quotaCopy: "reporter" }));
test("quota handoff reopens a sibling without starting another turn", () => scenario({ provider: "claude", quotaCopy: "other" }));
test("agy terminal capture resumes the exact conversation after a successful switch", () => scenario({ provider: "agy" }));
test("a cancelled Claude switch sends no resume command", () => scenario({ provider: "claude", phase: "cancelled" }));


test("a repurposed original shell remains open when Codex resumes", () => scenario({ repurposed: true }));
test("a failed capture write is retried", () => scenario({ retryWrite: true }));
test("a replacement host resumes only the untouched session in an interrupted batch", () => scenario({ interruptedBatch: true }));
for (const provider of ["claude", "agy"] as const) {
  test(provider + " never guesses a conversation even with just one visible terminal", () => scenario({ provider, unresolved: true }));
  test(provider + " reports an unsupported launch", () => scenario({ provider, unsupported: true }));
}


for (const policy of ["off","ask"] as const) {
  test("update picker honors " + policy, () => scenario({policy, updatePromptAtReady: true}));
  test("stale goal cleanup honors " + policy, () => scenario({policy, readyText:fullDialog, clearAtReady:true}));
}

test("an unsaved Codex conversation never authorizes terminal interruption", () => scenario({unpersisted:true}));

test("workspace credit dialog selects No once without submitting continue", () => capacityScenario("credits_dialog"));

async function liveScenario(change: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "switcher-live-"));
  const bridge = path.join(root, ".codex-switcher", "ide-bridge");
  const outcomes = () => fs.readdir(path.join(bridge, "outcomes")).catch(() => [] as string[]);
  async function expectOutcome(state: string) {
    await until(async () => (await outcomes()).some(name => name.endsWith("-" + state + ".json")));
    assert.equal((await outcomes()).filter(name => name.endsWith(".json")).length, 1);
  }
  let elapsed = 0;
  class Clock extends Date { static now() { return Date.now() + elapsed; } }
  const socket = path.join(root, "daemon.sock");
  const events: Record<string, any> = {};
  const intervals = new Map<number, () => void>();
  const log: string[] = [], sent: [string, boolean][] = [], launches: string[][] = [];
  let exited = false, switched = false;
  const idle = "\x1b[2J\x1b[H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[3;1H" + id + "\x1b[1;3H";
  const disposable = { dispose() {} };
  const shellIntegration = {cwd:{fsPath:root}, executeCommand:(cmd:string,args:string[]) => launches.push([cmd,...args])};
  const terminal = {
    name:"Codex", processId:Promise.resolve(12), shellIntegration,
    show() { assert.fail("In-place recovery stole focus"); },
    sendText(text:string, enter:boolean) {
      sent.push([text, enter]);
      if (text) events.raw({terminal, data:"\x1b[2J\x1b[H› " + text + (change === "edit" ? " my draft" : "")});
    },
  };
  const cli = execution("codex" + (change === "standalone" ? " --no-daemon" : ""));
  const failed = { id:requestId, status:"failed", error:{codexErrorInfo:"usageLimitExceeded"},
    completedAt:Math.floor(Date.now()/1000) - (change === "stale" ? 600 : 0) };
  let turn:any = ["running","finished","revoked","interrupted","lostDaemon","lostHistory","lateFinish","lateFailure","closed"].includes(change)
    ? {id:requestId, status:"inProgress"} : failed;
  const vscode = {
    env:{appName:"VS Code"}, Uri:{file:(f:string)=>({fsPath:f})},
    commands:{registerCommand:()=>disposable},
    workspace:{workspaceFolders:[{uri:{scheme:"file",fsPath:root}}],
      getConfiguration:()=>({get:(_k:string, fallback:any)=>fallback}),
      onDidChangeConfiguration:()=>disposable},
    window:{terminals:[terminal], activeTerminal:terminal,
      createTerminal:()=>({name:"fallback", show(){}, shellIntegration,processId:Promise.resolve(13)}),
      createOutputChannel:()=>({appendLine:(line:string)=>log.push(line),dispose(){}}),
      onDidWriteTerminalData:(fn:any)=>{events.raw=fn;return disposable;},
      onDidStartTerminalShellExecution:(fn:any)=>{events.start=fn;return disposable;},
      onDidEndTerminalShellExecution:(fn:any)=>{events.end=fn;return disposable;},
      onDidCloseTerminal:(fn:any)=>{events.close=fn;return disposable;},
      showWarningMessage:async()=>{},showInformationMessage:async()=>{}},
  };
  const module = { exports:{} as any };
  vm.runInNewContext(compiled.outputFiles[0].text, {
    module, exports:module.exports, console, performance, Buffer, Date:Clock, process:{...process,platform:"darwin",
      kill:(_pid:number,signal:number)=>{
        assert.equal(signal,0);
        if(exited) throw Object.assign(Error(),{code:"ESRCH"});
        if(change==="unknownPid") throw Object.assign(Error(),{code:"EPERM"});
        return true;
      }},
    require:(name:string)=>name==="vscode"?vscode:name==="node:os"?{...os,homedir:()=>root}:require(name),
    setTimeout,clearTimeout,setInterval:(fn:()=>void,ms:number)=>{intervals.set(ms,fn);return ms;},clearInterval:()=>{},
    getTestOwners:()=>[],testSessionCwd:root,
    getUnixProcesses:()=>exited ? [] : [{processId:switched && change==="replaced"?102:101,ancestors:[12],cwd:root,commandLine:cli.commandLine.value}],
    testSocket:()=>change==="legacy" || (change==="lostDaemon" && elapsed) ? undefined : socket,
    readTestTurn:()=>turn, readTestGoal:()=>change==="goal" || (change==="clearedGoal" && !switched) ? {
      threadId:id,status:"usageLimited",objective:"private",tokenBudget:5000,tokensUsed:100,createdAt:1
    } : null,
  });
  try {
    module.exports.activate({subscriptions:[],extensionPath:root});
    if(change!=="restored") events.start({terminal,execution:cli,shellIntegration});
    events.raw({terminal,data:idle});
    const requestFile = path.join(bridge,"requests",requestId + ".json");
    const request = {version:3,tool:"codex",requestId,createdAtMs:Date.now(),phase:"prepare"};
    const responses = path.join(bridge,"responses");
    await fs.mkdir(path.dirname(requestFile),{recursive:true});
    await fs.writeFile(requestFile, JSON.stringify(request));
    intervals.get(250)!();
    await until(async()=>!!(await fs.readdir(responses).catch(()=>[] as string[])).find(n=>n.endsWith(".json")));
    const response = JSON.parse(await fs.readFile(path.join(responses,(await fs.readdir(responses)).find(n=>n.endsWith(".json"))!),"utf8"));
    assert.equal(response.capturedSessions,1,log.join("\n"));
    assert.equal(response.sessions[0].sessionId,id);
    assert.equal(JSON.stringify(response).includes("private"),false);
    if (["standalone","legacy"].includes(change)) {
      assert.equal(response.codexDaemonSocket,undefined);
      return;
    }
    assert.equal(response.codexDaemonSocket,socket);
    if(change==="exit" || change==="repurposed") {
      exited=true;
      events.end({terminal,execution:cli,exitCode:1});
      if(change==="repurposed") events.start({terminal,execution:execution("make"),shellIntegration});
    }
    if(change==="draft") events.raw({terminal,data:"\x1b[2J\x1b[H› my unsent draft"});
    if(change==="different") events.raw({terminal,data:idle.replace(id,requestId)});
    if(change==="new") turn={id,status:"completed"};
    switched = true;
    await fs.writeFile(requestFile,JSON.stringify({...request,phase:change==="cancel"?"cancelled":"inPlace",
      continueCodexAfterSwitch:change!=="cancel",completedAtMs:Date.now()}));
    intervals.get(250)!();
    await until(()=>log.some(l=>l.includes(change==="cancel"?"Discarded cancelled":"Checking the original Codex terminal")));
    await new Promise(resolve=>setTimeout(resolve,30));
    if(["finished","revoked","interrupted"].includes(change)) {
      assert.deepEqual(sent,[]);
      turn=change==="finished"?{id:requestId,status:"completed"}:change==="revoked"?
        {...failed,error:{codexErrorInfo:"other",message:"Fatal error: application network permission was revoked"}}:
        {...failed,status:"interrupted"};
      intervals.get(2000)!();
    }
    if (["quota","restored","revoked","interrupted","goal"].includes(change)) {
      await until(()=>sent.length===2);
      assert.deepEqual(sent,[[change==="goal"?"/goal resume":"continue",false],["",true]]);
      turn={id:requestId,status:"completed"};
      intervals.get(2000)!();
      await new Promise(resolve=>setTimeout(resolve,25));
      assert.equal(log.some(l=>l.includes("Confirmed a new Codex turn")),false);
      turn={id,status:"inProgress"};
      intervals.get(2000)!();
      await until(()=>log.some(l=>l.includes("Confirmed a new Codex turn")));
      await expectOutcome("recovered");
    } else if (["running","lostDaemon","lostHistory","lateFinish","lateFailure","unknownPid","different","replaced","noNewTurn","lateRecovery"].includes(change)) {
      const submitted = change === "noNewTurn" || change === "lateRecovery";
      if (submitted) await until(() => sent.length === 2);
      if (change === "lateRecovery") turn = {id, status:"inProgress"};
      if (change === "lateFinish") turn = {id:requestId, status:"completed"};
      if (change === "lateFailure") turn = failed;
      if (change === "lostHistory") turn = null;
      elapsed = 61000;
      intervals.get(2000)!();
      const expected = ({
        running:"still_running", lateFinish:"startup_verified", lateFailure:"failed",
        noNewTurn:"failed", lateRecovery:"recovered",
      } as Record<string,string>)[change] ?? "unverified";
      await expectOutcome(expected);
      assert.deepEqual(sent, submitted ? [["continue",false],["",true]] : []);
      if (change === "running") assert.ok(log.some(l => l.includes("original Codex turn is still running")));
    } else if (change==="closed") {
      events.close(terminal);
      await expectOutcome("unverified");
      assert.deepEqual(sent, []);
    } else if (change==="exit") {
      await until(()=>launches.length===1);
      assert.deepEqual(launches,[["codex","resume",id]]);
    } else if (change==="edit") {
      await until(()=>log.some(l=>l.includes("Withheld Enter")));
      assert.deepEqual(sent,[["continue",false]]);
      await expectOutcome("unverified");
    } else assert.deepEqual(sent,[],log.join("\n"));
    const count = sent.length;
    intervals.get(250)!();intervals.get(2000)!();
    await new Promise(resolve=>setTimeout(resolve,35));
    assert.equal(sent.length,count);
    assert.equal(launches.length,change==="exit"?1:0);
  } finally {
    await module.exports.deactivate();
    await fs.rm(root,{recursive:true,force:true});
  }
}
for (const change of [
  "quota","restored","running","finished","revoked","interrupted","goal","clearedGoal","new","draft","edit",
  "stale","exit","repurposed","replaced","unknownPid","different","cancel","standalone","legacy",
  "lostDaemon","lostHistory","lateFinish","lateFailure","noNewTurn","lateRecovery","closed"
]) {
  test("shared daemon in-place recovery: "+change,()=>liveScenario(change));
}
