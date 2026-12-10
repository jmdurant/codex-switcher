import type { AgyQuotaGroup, ClaudeUsage } from "../types/index.ts";

const MINUTE = 60_000;
const FIVE_HOURS = 300 * MINUTE;
const WEEK = 7 * 24 * 60 * MINUTE;

function freshWindow(reset: number, duration: number, now: number) {
  return Math.abs(reset - now - duration) <= 5 * MINUTE;
}

export function agyWarmupWindow(group: AgyQuotaGroup | null | undefined, reportedAt: number, now = Date.now()) {
  if (!Number.isFinite(reportedAt) || reportedAt > now || now - reportedAt > 5 * MINUTE) return null;
  const weekly = group?.weekly;
  if (!weekly || weekly.remaining_percent <= 0) return null;
  if (weekly.reset_at && !(Date.parse(weekly.reset_at) > now)) return null;
  const short = group?.five_hour;
  const window = short ?? weekly;
  const duration = short ? FIVE_HOURS : WEEK;
  if (window.remaining_percent !== 100) return null;
  // agy also reports unused buckets with no reset until their first request.
  if (!window.reset_at) return { key: null, interval: duration };
  const reset = Date.parse(window.reset_at);
  return freshWindow(reset, duration, now) ? { key: String(reset), interval: duration } : null;
}

export function claudeWarmupWindow(usage: ClaudeUsage | null | undefined, lastReset: number | null, now = Date.now()) {
  const weekly = usage?.seven_day;
  if (!weekly || weekly.used_percent >= 100 || weekly.resets_at * 1000 <= now) return null;
  const reset = (usage?.five_hour?.resets_at ?? lastReset ?? 0) * 1000;
  // Claude Code reports after a response. Its last known deadline can pass
  // while the account is idle and no new status-line report is available.
  if (reset > 0 && reset <= now) return { key: `after-${reset}`, interval: FIVE_HOURS };
  if (!usage || usage.stale || now - usage.observed_at * 1000 > 5 * MINUTE) return null;
  if (reset && freshWindow(reset, FIVE_HOURS, now)) return { key: String(reset), interval: FIVE_HOURS };
  if (!reset && freshWindow(weekly.resets_at * 1000, WEEK, now)) return { key: String(weekly.resets_at * 1000), interval: WEEK };
  return null;
}
