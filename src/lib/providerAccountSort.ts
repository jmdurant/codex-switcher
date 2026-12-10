import type { AgyUsageInfo, ClaudeAccountInfo } from "../types";
import { claudeWindowRemaining } from "./claudeQuota";

export const accountSortLabels = {
  availability: "Availability & plan priority",
  deadline_asc: "Reset: earliest to latest",
  deadline_desc: "Reset: latest to earliest",
  remaining_desc: "% remaining: high → low",
  remaining_asc: "% remaining: low → high",
  subscription_asc: "Expiry: earliest to latest (Codex)",
  subscription_desc: "Expiry: latest to earliest (Codex)",
} as const;
export type AccountSort = keyof typeof accountSortLabels;

type Window = { remaining: number; reset: number | null };
export function claudeSortWindows(account: ClaudeAccountInfo, now: number): Window[] {
  return [account.usage?.five_hour, account.usage?.seven_day].flatMap((window, index) => {
    if (!window) return [];
    const quota = claudeWindowRemaining(window, index === 0, now / 1000);
    return quota ? [{ remaining: quota.remaining, reset: quota.estimated ? null : window.resets_at * 1000 }] : [];
  });
}

export function agySortWindows(usage: AgyUsageInfo | undefined, now: number): Window[] {
  return [usage?.gemini, usage?.claude_and_gpt].flatMap(group =>
    [group?.five_hour, group?.weekly].flatMap(window => {
      if (!window) return [];
      const reset = Date.parse(window.reset_at ?? "");
      if (reset <= now) return [];
      return [{ remaining: window.remaining_percent, reset: Number.isFinite(reset) ? reset : null }];
    })
  );
}

export function sortProviderAccounts<T extends { name: string; needs_login?: boolean; plan?: string | null }>(
  accounts: T[], order: AccountSort, windowsFor: (account: T) => Window[],
): T[] {
  // These providers do not report subscription expiry.
  if (order.startsWith("subscription")) return accounts;
  const rank = accounts.map(account => {
    const windows = windowsFor(account);
    const remaining = Math.min(...windows.map(window => window.remaining));
    const reset = Math.min(...windows.map(window => window.reset ?? Infinity));
    const availability = account.needs_login ? 3 : remaining === 0 ? 2 : remaining === Infinity ? 1 : 0;
    const plan = /max/i.test(account.plan ?? "") ? 0 : /pro/i.test(account.plan ?? "") ? 1 : 2;
    return { account, remaining, reset, availability, plan };
  });
  return rank.sort((a, b) => {
    if (order === "availability") {
      const difference = a.availability - b.availability || a.plan - b.plan;
      if (difference) return difference;
    }
    const field = order.startsWith("deadline") ? "reset" : "remaining";
    const left = a[field], right = b[field];
    if (left !== right) {
      if (left === Infinity) return 1;
      if (right === Infinity) return -1;
      return order.endsWith("_asc") ? left - right : right - left;
    }
    return a.account.name.localeCompare(b.account.name);
  }).map(entry => entry.account);
}
