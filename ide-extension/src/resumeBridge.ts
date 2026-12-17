import { RESUME_TOOLS, type ResumeLaunch, type ResumeTool } from "./session";
import { SESSION_ID, type GoalCapture } from "./goal";

export const PROTOCOL_VERSION = 3;
export const REQUEST_MAX_AGE_MS = 5 * 60000;
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = filePath + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function readJson<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

// Older hosts take a whole-response claim. Publish a complete marker at the
// same path before exposing a new response, so both generations interoperate.
const SESSION_CLAIMS = "per-session-v1";

export async function reserveResponse(root: string, responseName: string): Promise<boolean> {
  const target = path.join(root, "claims", responseName);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = target + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(temporary, SESSION_CLAIMS, { flag: "wx", mode: 0o600 });
    try {
      await fs.link(temporary, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return await fs.readFile(target, "utf8") === SESSION_CLAIMS;
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function claimSession(root: string, key: string): Promise<boolean> {
  // Once claimed, delivery may have happened. Never replay this session after
  // a crash. Other sessions in the same response can still be delivered.
  try {
    const handle = await fs.open(path.join(root, "claims", key + ".claim"), "wx", 0o600);
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export type IdeKind = "vscode" | "antigravity";

export interface BridgeRequest {
  version: number;
  requestId: string;
  tool: ResumeTool;
  phase: "prepare" | "ready" | "inPlace" | "cancelled";
  createdAtMs: number;
  continueCodexAfterSwitch?: boolean;
  continueProviderAfterSwitch?: boolean;
  claudeQuotaHandoff?: boolean;
  continueClaudeSession?: string;
  completedAtMs?: number | null;
}

export interface CapturedSession {
  launch?: ResumeLaunch;
  yolo?: boolean;
  tool: ResumeTool;
  cwd: string;
  terminalName: string;
  terminalProcessId?: number;
  sessionId?: string;
  resumeLast?: boolean;
  goal?: GoalCapture;
  capturedWithoutGoal?: boolean;
}

export interface BridgeResponse {
  version: number;
  requestId: string;
  clientId: string;
  ideKind: IdeKind;
  ideProcessId: number;
  createdAtMs: number;
  supportsClaudeCopy?: boolean;
  codexDaemonSocket?: string;
  capturedSessions: number;
  sessions: CapturedSession[];
  diagnostics?: string[];
  workspaceFolders: string[];
}

export interface ClientHeartbeat {
  extensionVersion?: string;
  version: number;
  clientId: string;
  ideKind: IdeKind;
  ideProcessId: number;
  updatedAtMs: number;
  activeTools: ResumeTool[];
  workspaceFolders: string[];
}

export async function processBridgeRequests(
  bridgeRoot: string,
  captureRequest: (request: BridgeRequest) => Promise<void>,
  resumeResponse: (file: string, request: BridgeRequest, response: BridgeResponse) => Promise<void>,
): Promise<void> {
  const requestsDir = path.join(bridgeRoot, "requests");
  const requestFiles = await fs.readdir(requestsDir).catch(() => [] as string[]);
  for (const fileName of requestFiles.filter((name) => name.endsWith(".json"))) {
    const requestFile = path.join(requestsDir, fileName);
    const request = await readJson<BridgeRequest>(requestFile);
    if (!request || request.version !== PROTOCOL_VERSION || !SESSION_ID.test(request.requestId) || !RESUME_TOOLS.includes(request.tool) || !["prepare", "ready", "inPlace", "cancelled"].includes(request.phase)) continue;
    if (request.phase === "inPlace" && (request.tool !== "codex" || request.continueCodexAfterSwitch !== true)) continue;
    if (!Number.isFinite(request.createdAtMs) || request.createdAtMs > Date.now() + 5000 || Date.now() - request.createdAtMs > REQUEST_MAX_AGE_MS) continue;

    if (request.phase === "prepare") {
      await captureRequest(request);
      continue;
    }

    const responsesDir = path.join(bridgeRoot, "responses");
    const responseFiles = await fs.readdir(responsesDir).catch(() => [] as string[]);
    for (const responseName of responseFiles.filter((name) =>
      name.startsWith(`${request.requestId}-`) && name.endsWith(".json"),
    )) {
      const responseFile = path.join(responsesDir, responseName);
      const response = await readJson<BridgeResponse>(responseFile);
      if (!response || response.version !== PROTOCOL_VERSION || response.requestId !== request.requestId || !Array.isArray(response.sessions) || !Array.isArray(response.workspaceFolders)) continue;
      if (response.sessions.some((session) => session.tool !== request.tool)) continue;
      await resumeResponse(responseFile, request, response);
    }
  }
}
