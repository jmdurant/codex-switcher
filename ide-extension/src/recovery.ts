import { overloaded, networkPermissionRevoked, type RetryTurn } from "./capacityRetry.ts";

export type Mode = "off" | "ask" | "automatic";
export type RecoveryAction = "capacityRetry" | "networkGoal" | "notify";
export interface RecoveryRule {
  provider: "codex" | "claude" | "agy";
  message: string;
  action: RecoveryAction;
  mode: Mode;
}
export const labels = { capacityRetry: "Capacity retry", networkGoal: "Network goal recovery", notify: "Terminal notification" };

export function validRules(value: unknown): RecoveryRule[] {
  if (!Array.isArray(value)) return [];
  return value.filter((r): r is RecoveryRule => r && typeof r.message === "string" &&
    r.message.trim().length >= 4 && r.message.length <= 512 && !/[\r\n]/.test(r.message) &&
    ["off", "ask", "automatic"].includes(r.mode) &&
    (r.provider === "codex" ? ["networkGoal", "capacityRetry"].includes(r.action) :
      ["claude", "agy"].includes(r.provider) && r.action === "notify" && r.mode !== "automatic"));
}

export function matches(message: string, phrase: string): boolean {
  return message.toLowerCase().includes(phrase.trim().toLowerCase());
}

export function matchTurn(turn: RetryTurn | null, rules: RecoveryRule[]): { action: RecoveryAction; mode: Mode } | undefined {
  if (!turn || turn.status !== "failed") return;
  const code = turn.error?.codexErrorInfo;
  if (code != null && !["other", "serverOverloaded", "server_overloaded"].some(value => value === code)) return;
  if (overloaded(turn)) return { action: "capacityRetry", mode: "automatic" };
  if (networkPermissionRevoked(turn)) return { action: "networkGoal", mode: "automatic" };
  const message = turn.error?.message;
  if (typeof message !== "string") return;
  return rules.find(rule => rule.provider === "codex" && rule.mode !== "off" && matches(message, rule.message));
}

export function effectiveMode(setting: Mode, rule: Mode): Mode {
  if (setting === "off" || rule === "off") return "off";
  return setting === "ask" || rule === "ask" ? "ask" : "automatic";
}
