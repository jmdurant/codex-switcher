import { lastReportedLabel, quotaReading, usageFailureLabel, type QuotaReading } from "./lib/usageDisplay";
import { runWithConcurrency } from "./lib/accountRefresh";
import { claudeWindowRemaining } from "./lib/claudeQuota";
import { subscribeToTauriEvents } from "./lib/tauriEvents";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  AccountInfo,
  AccountUsageStats,
  AntigravityUsageInfo,
  AgyUsageInfo,
  AntigravityAccountInfo,
  ClaudeState,
  ClaudeUsage,
  UsageInfo,
} from "./types";
import { invokeBackend, isTauriRuntime } from "./lib/platform";
import {
  applyTheme,
  syncThemeFromStorage,
  THEME_CHANGED_EVENT,
  type ThemeMode,
} from "./lib/theme";
import {
  AUTO_WARMUP_ALL_CHANGED_EVENT,
  readAutoWarmupAllEnabled,
  writeAutoWarmupAllEnabled,
} from "./lib/autoWarmup";
import { accountClassLabel, classifyAccount, compareAccountAvailability } from "./lib/accountPriority";

const TRAY_REFRESH_EVENT = "tray-refresh";
const ACCOUNTS_CHANGED_EVENT = "accounts-changed";
const SWITCH_ACCOUNT_BLOCKED_EVENT = "switch-account-blocked";
// Mirrors the backend guard message in process.rs (ensure_codex_not_running).
const CODEX_RUNNING_PREFIX = "Cannot switch accounts while";
const HIDDEN_MODELS_STORAGE_KEY = "antigravity-hidden-model-ids";

function claudeQuota(usage?: ClaudeUsage | null, inactive = false): string {
  if (!usage) return "";
  const now = Date.now() / 1000;
  const windows = ([["5h", usage.five_hour], ["Week", usage.seven_day]] as const)
    .flatMap(([period, window]) => {
      const quota = claudeWindowRemaining(window, inactive && period === "5h", now);
      return quota ? [`${period}:${Math.round(quota.remaining)}%${quota.estimated ? " (estimated)" : ""}`] : [];
    });
  return windows.join(" ") + (windows.length && now - usage.observed_at > 300 ? " (last reported)" : "");
}

function agyQuota(usage: AgyUsageInfo | null): string {
  if (!usage) return "";
  return ([["Gemini", usage.gemini], ["Claude/GPT", usage.claude_and_gpt]] as const).flatMap(([name, group]) => {
    const windows = ([["5h", group?.five_hour], ["Week", group?.weekly]] as const)
      .flatMap(([period, window]) => window ? [`${period}:${window.remaining_percent}%`] : []);
    return windows.length ? [`${name} ${windows.join(" ")}`] : [];
  }).join(" · ");
}

function ProviderRow({ name, quota, active, onSelect }: {
  name: string; quota: string; active: boolean; onSelect?: () => void;
}) {
  return <button className="flex w-full items-center gap-1 py-1 text-left text-xs" disabled={!onSelect}
    onClick={onSelect} title={[name, quota].filter(Boolean).join(" · ")}>
    <span className="shrink-0">{active ? "✓" : ""}</span><span className="min-w-0 truncate">{name}</span>
    <span className="ml-auto shrink-0 text-[10px]">{quota}</span>
  </button>;
}

type TrayAccount = React.ComponentProps<typeof ProviderRow> & { id: string };

function ProviderTraySection({ title, rows }: { title: string; rows: TrayAccount[] }) {
  if (!rows.length) return null;
  const ordered = [...rows].sort((a, b) => Number(b.active) - Number(a.active));
  return <section className="mt-2 border-t px-2 pt-2 text-xs dark:border-gray-800">
    <strong>{title}</strong>
    {ordered.map((row, index) => <React.Fragment key={row.id}>
      {!row.active && ordered[index - 1]?.active && <hr className="mx-2 my-1 border-gray-100 dark:border-gray-800" />}
      <ProviderRow {...row} />
    </React.Fragment>)}
  </section>;
}

function visibleAntigravityModels(usage: AntigravityUsageInfo): AntigravityUsageInfo["models"] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(HIDDEN_MODELS_STORAGE_KEY) ?? "[]");
    const hidden = new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : []);
    return usage.models.filter((model) => !hidden.has(model.model_id));
  } catch {
    return usage.models;
  }
}

function formatError(err: unknown): string {
  if (!err) return "Unknown error";
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return "Unknown error";
  }
}

// "plus" -> "Plus". Returns null when there is no usable plan label.
function formatPlan(plan: string | null): string | null {
  const trimmed = plan?.trim();
  if (!trimmed) return null;
  const classified = classifyAccount(trimmed);
  if (classified !== "other") return accountClassLabel(classified);
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

// Color classes for a rate-limit window based on remaining %, matching the main app.
function remainingTone(remaining: number): { text: string; bar: string; dot: string } {
  if (remaining <= 10) {
    return { text: "text-red-500 dark:text-red-400", bar: "bg-red-500", dot: "bg-red-500" };
  }
  if (remaining <= 30) {
    return {
      text: "text-amber-500 dark:text-amber-400",
      bar: "bg-amber-500",
      dot: "bg-amber-500",
    };
  }
  return {
    text: "text-green-600 dark:text-green-400",
    bar: "bg-emerald-500",
    dot: "bg-emerald-500",
  };
}

// "time until reset" label, e.g. "4h 55m" / "4d 18h" / "now".
function formatResetAt(resetAt: number | null | undefined): string | null {
  if (!resetAt) return null;

  const diff = resetAt - Math.floor(Date.now() / 1000);
  if (diff <= 0) return "now";
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86_400) {
    return `${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)}m`;
  }
  return `${Math.floor(diff / 86_400)}d ${Math.floor((diff % 86_400) / 3600)}h`;
}

function formatAntigravityReset(resetAt: string | null): string | null {
  if (!resetAt) return null;
  const timestamp = new Date(resetAt).getTime();
  if (Number.isNaN(timestamp)) return null;
  const remaining = Math.ceil((timestamp - Date.now()) / 1000);
  if (remaining <= 0) return "Resets now";
  if (remaining < 3600) return `Resets in ${Math.floor(remaining / 60)}m`;
  if (remaining < 86_400) return `Resets in ${Math.floor(remaining / 3600)}h ${Math.floor((remaining % 3600) / 60)}m`;
  return `Resets in ${Math.floor(remaining / 86_400)}d ${Math.floor((remaining % 86_400) / 3600)}h`;
}

function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "--";
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${tokens}`;
}

function dayKey(offset: number): string {
  const date = new Date();
  date.setDate(date.getDate() - offset);
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function sumDailyTokens(stats: AccountUsageStats, days: number): number {
  const keys = new Set(Array.from({ length: days }, (_, index) => dayKey(index)));
  return stats.daily.reduce((total, day) => (keys.has(day.date) ? total + day.tokens : total), 0);
}

function retainUsageForAccounts<T>(
  usageById: Record<string, T>,
  accounts: AccountInfo[]
): Record<string, T> {
  return Object.fromEntries(
    accounts.flatMap((account) =>
      usageById[account.id] ? [[account.id, usageById[account.id]]] : []
    )
  );
}

function TrayMenu() {
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readings, setReadings] = useState<Record<string, QuotaReading>>({});
  const [usageById, setUsageById] = useState<Record<string, UsageInfo>>({});
  const [activeStats, setActiveStats] = useState<AccountUsageStats | null>(null);
  const refreshRunning = useRef(false);
  const refreshQueued = useRef(false);
  const [agyUsage, setAgyUsage] = useState<AgyUsageInfo | null>(null);
  const [agyAccounts, setAgyAccounts] = useState<(AntigravityAccountInfo & { savedUsage: AgyUsageInfo | null })[]>([]);
  const [antigravityUsage, setAntigravityUsage] = useState<AntigravityUsageInfo | null>(null);
  const [claudeState, setClaudeState] = useState<ClaudeState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [autoWarmupAllEnabled, setAutoWarmupAllEnabled] = useState(readAutoWarmupAllEnabled);

  // Fetch each account's rate-limit usage in parallel; rows fill in as they land.
  const loadUsage = useCallback(async (list: AccountInfo[]) => {
    await runWithConcurrency(list, async account => {
      try {
        const usage = await invokeBackend<UsageInfo>("get_usage", {
          accountId: account.id,
        });
        const reading = quotaReading(usage);
        if (reading) setReadings(prev => ({ ...prev, [account.id]: reading }));
        setUsageById((prev) => ({ ...prev, [account.id]: usage }));
      } catch (err) {
        setUsageById((prev) => ({
          ...prev,
          [account.id]: {
            account_id: account.id,
            plan_type: account.plan_type,
            primary_used_percent: null,
            primary_window_minutes: null,
            primary_resets_at: null,
            secondary_used_percent: null,
            secondary_window_minutes: null,
            secondary_resets_at: null,
            has_credits: null,
            unlimited_credits: null,
            credits_balance: null,
            error: formatError(err),
          },
        }));
      }
    });
  }, []);

  const loadActiveStats = useCallback(async (list: AccountInfo[]) => {
    const active = list.find((account) => account.is_active);
    if (!active) {
      setActiveStats(null);
      return;
    }
    try {
      const stats = await invokeBackend<AccountUsageStats>("get_account_usage_stats", {
        accountId: active.id,
      });
      setActiveStats(stats);
    } catch {
      setActiveStats(null);
    }
  }, []);

  const loadAntigravityUsage = useCallback(async () => {
    const [agy, accounts] = await Promise.all([
      invokeBackend<AgyUsageInfo>("get_agy_usage").catch(() => null),
      invokeBackend<AntigravityAccountInfo[]>("list_antigravity_accounts").catch(() => []),
    ]);
    setAgyUsage(agy);
    const rows = await Promise.all(accounts.filter(account => account.agy_cli).map(async account => {
      const active = agy?.email ? account.email?.toLowerCase() === agy.email.toLowerCase() : account.is_active;
      const saved = active ? null : await invokeBackend<{ usage: AgyUsageInfo } | null>(
        "get_saved_agy_quota", { accountId: account.id },
      ).catch(() => null);
      return { ...account, savedUsage: saved?.usage ?? null };
    }));
    setAgyAccounts(rows);
    try {
      setAntigravityUsage(await invokeBackend<AntigravityUsageInfo>("get_antigravity_usage"));
    } catch {
      setAntigravityUsage(null);
    }
  }, []);

  const selectProvider = async (provider: "agy" | "claude", accountId: string) => {
    try {
      await invokeBackend("open_main_window");
      const { emitTo } = await import("@tauri-apps/api/event");
      await emitTo("main", "provider-tray-action", {provider, accountId});
    } catch (error) {
      setError(formatError(error));
    }
  };

  const loadClaudeUsage = useCallback(async () => {
    try { setClaudeState(await invokeBackend<ClaudeState>("get_claude_state")); }
    catch { setClaudeState(null); }
  }, []);

  const load = useCallback(async () => {
    if (refreshRunning.current) {
      refreshQueued.current = true;
      return;
    }
    refreshRunning.current = true;
    setRefreshing(true);
    try {
      do {
        refreshQueued.current = false;
        try {
          const list = await invokeBackend<AccountInfo[]>("list_accounts");
          setAccounts(list);
          setReadings(previous => retainUsageForAccounts(previous, list));
          setUsageById(previous => retainUsageForAccounts(previous, list));
          setError(null);
          setLoading(false);
          await Promise.all([loadUsage(list), loadActiveStats(list), loadAntigravityUsage(), loadClaudeUsage()]);
        } catch (err) {
          setError(formatError(err));
        }
      } while (refreshQueued.current && !document.hidden);
    } finally {
      refreshRunning.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, [loadActiveStats, loadAntigravityUsage, loadClaudeUsage, loadUsage]);

  const handleAutoWarmupToggle = useCallback(async () => {
    const next = !autoWarmupAllEnabled;
    setAutoWarmupAllEnabled(next);
    try {
      writeAutoWarmupAllEnabled(next);
      if (isTauriRuntime()) {
        const { emit } = await import("@tauri-apps/api/event");
        await emit(AUTO_WARMUP_ALL_CHANGED_EVENT, next);
      }
    } catch (err) {
      setAutoWarmupAllEnabled(!next);
      setError(formatError(err));
    }
  }, [autoWarmupAllEnabled]);

  // Reload when the tray is reopened or accounts change elsewhere.
  useEffect(() => subscribeToTauriEvents(subscribe => {
    subscribe(TRAY_REFRESH_EVENT, () => {
      syncThemeFromStorage();
      setAutoWarmupAllEnabled(readAutoWarmupAllEnabled());
      void load();
    });
    subscribe(ACCOUNTS_CHANGED_EVENT, () => { if (!document.hidden) void load(); });
    subscribe<ThemeMode>(THEME_CHANGED_EVENT, ({ payload }) => {
      if (payload === "light" || payload === "dark") {
        applyTheme(payload);
      }
    });
    subscribe<boolean>(
      AUTO_WARMUP_ALL_CHANGED_EVENT,
      ({ payload }) => {
        if (typeof payload === "boolean") {
          setAutoWarmupAllEnabled(payload);
        }
      }
    );
  }), [load]);

  const handleSwitch = useCallback(async (account: AccountInfo) => {
    if (account.is_active) {
      void invokeBackend("hide_tray_window");
      return;
    }
    try {
      setSwitchingId(account.id);
      setError(null);
      await invokeBackend("switch_account", { accountId: account.id });
      // Notify the main window immediately so its active-account state stays in
      // sync without waiting on the backend accounts-file watcher (~1s poll).
      const { emit } = await import("@tauri-apps/api/event");
      await emit(ACCOUNTS_CHANGED_EVENT);
      void invokeBackend("hide_tray_window");
    } catch (err) {
      const message = formatError(err);
      // Codex is running: hand off to the main window's force-close flow.
      if (message.startsWith(CODEX_RUNNING_PREFIX)) {
        const { emit } = await import("@tauri-apps/api/event");
        await emit(SWITCH_ACCOUNT_BLOCKED_EVENT, {
          accountId: account.id,
          error: message,
        });
        void invokeBackend("open_main_window"); // focus main + hide tray
        return;
      }
      setError(message);
    } finally {
      setSwitchingId(null);
    }
  }, []);

  const agyRows: TrayAccount[] = agyAccounts.map(account => {
    const active = agyUsage?.email ? account.email?.toLowerCase() === agyUsage.email.toLowerCase() : !agyUsage && account.is_active;
    const quota = agyQuota(active ? agyUsage : account.savedUsage);
    return { id: account.id, name: account.name, active, quota: quota && !active ? quota + " (last reported)" : quota,
      onSelect: active ? undefined : () => void selectProvider("agy", account.id) };
  });
  if (agyUsage && !agyRows.some(row => row.active)) {
    agyRows.push({ id: "agy:current", name: agyUsage.email || "Current login", active: true, quota: agyQuota(agyUsage) });
  }
  const claudeRows: TrayAccount[] = (claudeState?.accounts ?? []).map(account => ({
    id: account.id, name: account.name + (account.needs_login ? " · sign in again" : ""),
    active: account.matches_login, quota: claudeQuota(account.usage, !account.matches_login),
    onSelect: account.matches_login || account.needs_login ? undefined : () => void selectProvider("claude", account.id),
  }));
  if (claudeState?.current_email && !claudeRows.some(row => row.active)) {
    claudeRows.push({ id: "claude:current", name: claudeState.current_email, active: true, quota: claudeQuota(claudeState.usage) });
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden rounded-xl border border-gray-200 bg-white text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
      <div className="flex items-center gap-2 border-b border-gray-100 px-3 py-2 dark:border-gray-800">
        <div className="flex h-6 w-6 items-center justify-center rounded-md bg-black text-xs font-bold text-white">
          C
        </div>
        <span className="text-sm font-semibold">AI Account Switcher</span>
        <button
          onClick={() => void handleAutoWarmupToggle()}
          aria-pressed={autoWarmupAllEnabled}
          title={
            autoWarmupAllEnabled
              ? "Disable auto warm-up for all accounts"
              : "Enable auto warm-up for all accounts"
          }
          className={`ml-auto rounded-md px-2 py-1 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
            autoWarmupAllEnabled
              ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-900/20 dark:text-emerald-300 dark:hover:bg-emerald-900/30"
              : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          }`}
        >
          Auto: {autoWarmupAllEnabled ? "on" : "off"}
        </button>
        <button
          onClick={() => void load()}
          disabled={refreshing}
          title="Refresh usage"
          className="flex h-6 w-6 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
        >
          <span className={`text-base leading-none ${refreshing ? "inline-block animate-spin" : ""}`}>
            ↻
          </span>
        </button>
      </div>

      <div className="flex items-center gap-1 border-b border-gray-100 p-1.5 dark:border-gray-800">
        <button
          onClick={() => void invokeBackend("open_main_window")}
          className="flex-1 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-gray-100 dark:hover:bg-gray-800"
        >
          Open AI Account Switcher
        </button>
        <button
          onClick={() => void invokeBackend("open_codex_app")}
          className="rounded-lg px-2 py-1.5 text-sm text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
        >
          Open Codex
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-1.5">
        <strong className="block px-2 text-xs">Codex</strong>
        {loading ? (
          <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
            Loading...
          </div>
        ) : accounts.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-gray-500 dark:text-gray-400">
            No accounts configured
          </div>
        ) : (
          accounts
            .slice()
            .sort((a, b) => compareAccountAvailability(a, b, usageById[a.id], usageById[b.id]))
            .map((account, idx, sorted) => {
            const plan = formatPlan(account.plan_type);
            const latest = usageById[account.id];
            const cached = latest?.error ? readings[account.id] : undefined;
            const usage = cached?.usage ?? latest;
            const stats = activeStats?.account_id === account.id ? activeStats : null;
            const windows =
              usage && !usage.error
                ? ([
                    {
                      label: "Session",
                      used: usage.primary_used_percent,
                      resetAt: usage.primary_resets_at,
                    },
                    {
                      label: "Weekly",
                      used: usage.secondary_used_percent,
                      resetAt: usage.secondary_resets_at,
                    },
                  ].filter((w) => w.used != null) as {
                    label: string;
                    used: number;
                    resetAt: number | null;
                  }[])
                : [];

            return (
              <React.Fragment key={account.id}>
                <button
                  onClick={() => void handleSwitch(account)}
                  disabled={switchingId !== null}
                  className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-60 ${
                    account.is_active
                      ? "bg-gray-100 dark:bg-gray-800"
                      : "hover:bg-gray-100 dark:hover:bg-gray-800"
                  }`}
                >
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                  {account.is_active && (
                    <svg
                      className="h-4 w-4 text-emerald-500"
                      viewBox="0 0 20 20"
                      fill="currentColor"
                    >
                      <path
                        fillRule="evenodd"
                        d="M16.7 5.3a1 1 0 010 1.4l-7.5 7.5a1 1 0 01-1.4 0L3.3 9.7a1 1 0 011.4-1.4l3.3 3.3 6.8-6.8a1 1 0 011.4 0z"
                        clipRule="evenodd"
                      />
                    </svg>
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {account.name}
                    </span>
                    {plan && (
                      <span className="shrink-0 rounded bg-gray-200 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-200">
                        {plan}
                      </span>
                    )}
                  </span>
                  {cached && latest?.error && <span className="block text-xs">{usageFailureLabel(latest.error)} · {lastReportedLabel(cached)}</span>}
                  {windows.length > 0 ? (
                    <span className="mt-1.5 block space-y-1.5">
                      {windows.map((w) => {
                        const remaining = Math.max(0, 100 - w.used);
                        const tone = remainingTone(remaining);
                        const reset = formatResetAt(w.resetAt);
                        return (
                          <span key={w.label} className="block">
                            <span className="flex items-center gap-1">
                              <span className="text-[11px] font-medium text-gray-700 dark:text-gray-200">
                                {w.label}
                              </span>
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${tone.dot}`}
                              />
                            </span>
                            <span className="mt-0.5 block h-1.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800">
                              <span
                                className={`block h-full rounded-full ${tone.bar}`}
                                style={{ width: `${Math.min(remaining, 100)}%` }}
                              />
                            </span>
                            <span className="mt-0.5 flex justify-between text-[11px] text-gray-500 dark:text-gray-400">
                              <span className={tone.text}>
                                {remaining.toFixed(0)}% left
                              </span>
                              {reset && (
                                <span>
                                  {reset === "now" ? "Resets now" : `Resets in ${reset}`}
                                </span>
                              )}
                            </span>
                          </span>
                        );
                      })}
                    </span>
                  ) : usage?.error ? (
                    <span className="block truncate text-xs text-red-500 dark:text-red-400">
                      {usageFailureLabel(usage.error)}
                    </span>
                  ) : account.email ? (
                    <span className="block truncate text-xs text-gray-500 dark:text-gray-400">
                      {account.email}
                    </span>
                  ) : null}
                  {account.is_active && stats?.available && (
                    <span className="mt-2 grid grid-cols-2 gap-1.5">
                      <span className="rounded-md bg-white px-2 py-1 text-[11px] text-gray-600 shadow-sm dark:bg-gray-950 dark:text-gray-300">
                        <span className="block font-medium text-gray-900 dark:text-gray-100">
                          {formatTokens(sumDailyTokens(stats, 1))}
                        </span>
                        <span>today</span>
                      </span>
                      <span className="rounded-md bg-white px-2 py-1 text-[11px] text-gray-600 shadow-sm dark:bg-gray-950 dark:text-gray-300">
                        <span className="block font-medium text-gray-900 dark:text-gray-100">
                          {formatTokens(sumDailyTokens(stats, 7))}
                        </span>
                        <span>last 7 days</span>
                      </span>
                    </span>
                  )}
                </span>
                {switchingId === account.id && (
                  <span className="shrink-0 text-xs text-gray-400">...</span>
                )}
              </button>
                {/* Separator after the active account when more accounts follow */}
                {account.is_active && idx < sorted.length - 1 && (
                  <div className="my-1 mx-2 border-t border-gray-100 dark:border-gray-800" />
                )}
              </React.Fragment>
            );
          })
        )}

        <ProviderTraySection title="agy" rows={agyRows} />
        <ProviderTraySection title="Claude Code" rows={claudeRows} />
        {antigravityUsage && (
          <div className="mt-2 border-t border-gray-100 px-2 pt-2 dark:border-gray-800">
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
              Antigravity {antigravityUsage.plan_name ? `- ${antigravityUsage.plan_name}` : ""}
            </div>
            <div className="space-y-1.5">
              {visibleAntigravityModels(antigravityUsage).map((model) => {
                const tone = remainingTone(model.remaining_percent);
                const reset = formatAntigravityReset(model.reset_at);
                return (
                  <div key={`${model.model_id}-${model.label}`}>
                    <div className="flex justify-between gap-2 text-[11px] text-gray-600 dark:text-gray-300">
                      <span className="truncate">{model.label}</span>
                      <span className={tone.text}>{Math.round(model.remaining_percent)}%</span>
                    </div>
                    <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800">
                      <div className={`h-full rounded-full ${tone.bar}`} style={{ width: `${model.remaining_percent}%` }} />
                    </div>
                    {reset && <div className="mt-0.5 text-[10px] text-gray-500 dark:text-gray-400">{reset}</div>}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="border-t border-gray-100 px-3 py-2 text-xs text-red-600 dark:border-gray-800 dark:text-red-400">
          {error}
        </div>
      )}

      <div className="flex justify-end border-t border-gray-100 p-1.5 dark:border-gray-800">
        <button
          onClick={() => void invokeBackend("quit_app")}
          className="rounded-lg px-2 py-1.5 text-sm text-gray-500 transition-colors hover:bg-gray-100 hover:text-red-600 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-red-400"
        >
          Quit
        </button>
      </div>
    </div>
  );
}

export default TrayMenu;
