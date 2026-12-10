import type { UsageInfo } from "../types";

export interface QuotaReading {
  usage: UsageInfo;
  checkedAt: number;
}

// Display history stays out of the account data used for switching and warm-ups.
export function quotaReading(latest: UsageInfo, previous?: QuotaReading, now = Date.now()): QuotaReading | undefined {
  if (latest.error) return previous?.usage.account_id === latest.account_id ? previous : undefined;
  return { usage: latest, checkedAt: now };
}

export function usageFailureLabel(error: string): string {
  if (/this saved session has ended|refresh_token_(?:invalidated|reused|expired)|\binvalid_grant\b|missing refresh token/i.test(error)) {
    return "Saved sign-in needs renewal";
  }
  if (/\b429\b|too many requests/i.test(error)) return "Quota check rate limited";
  if (/failed to parse usage response/i.test(error)) return "Quota response format changed";
  if (/API key accounts/i.test(error)) return "Quota unavailable for API key accounts";
  return "Quota check unsuccessful";
}

export function lastReportedLabel(reading: QuotaReading): string {
  return `Last reported ${new Date(reading.checkedAt).toLocaleString()}`;
}
