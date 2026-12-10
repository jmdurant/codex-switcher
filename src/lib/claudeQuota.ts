import type { ClaudeUsageWindow } from "../types";

export function claudeWindowRemaining(
  window: ClaudeUsageWindow | null,
  estimateAfterReset: boolean,
  now = Date.now() / 1000,
) {
  if (!window) return null;
  if (window.resets_at <= now) {
    return estimateAfterReset ? { remaining: 100, estimated: true } : null;
  }
  return { remaining: Math.max(0, Math.min(100, 100 - window.used_percent)), estimated: false };
}
