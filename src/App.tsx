import { subscribeToTauriEvents } from "./lib/tauriEvents";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useAccounts } from "./hooks/useAccounts";
import { useForceCloseCodexProcesses } from "./hooks/useForceCloseCodexProcesses";
import { AccountCard, AddAccountModal, AntigravityAccounts, ClaudeAccounts, CurrentCodexLogin, UpdateChecker } from "./components";
import { RemoveAccountModal } from "./components/RemoveAccountModal";
import type { AccountWithUsage, CodexProcessInfo, DockDisplayMode, UsageInfo } from "./types";
import {
  exportFullBackupFile,
  importFullBackupFile,
  isTauriRuntime,
  invokeBackend,
} from "./lib/platform";
import {
  applyTheme,
  readStoredTheme,
  THEME_CHANGED_EVENT,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from "./lib/theme";
import {
  AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
  AUTO_WARMUP_ALL_CHANGED_EVENT,
  AUTO_WARMUP_LEDGER_STORAGE_KEY,
  TIMED_WARMUP_LEDGER_STORAGE_KEY,
  normalizeTimedWarmupTimes,
  readAutoWarmupAllEnabled,
  readAutoWarmupIntervalMs,
  readTimedWarmupEnabled,
  readTimedWarmupTimes,
  readUsageRefreshIntervalMs,
  writeAutoWarmupAllEnabled,
  writeAutoWarmupIntervalMs,
  writeTimedWarmupEnabled,
  writeTimedWarmupTimes,
  writeUsageRefreshIntervalMs,
  USAGE_REFRESH_INTERVAL_PRESETS,
  AUTO_WARMUP_INTERVAL_PRESETS,
} from "./lib/autoWarmup";
import {
  getAutoWarmupWindowKey,
  getAutoWarmupWindowKind,
  getDueAutoWarmupWindow,
  type AutoWarmupWindow,
  type AutoWarmupWindowKind,
} from "./lib/autoWarmupPolicy";
import { compareAccountAvailability } from "./lib/accountPriority";
import { QuotaOptions } from "./components/QuotaOptions";
import { QuotaSettings } from "./components/QuotaSettings";
import { STAGGER_STORAGE_KEY, hasFiveHourWindow, readStaggerLedger, selectStaggerWarmup, canStaggerWarm, reserveStaggerWarmup } from "./lib/staggeredWarmup";
import { useAutoQuotaSwitch } from "./hooks/useAutoQuotaSwitch";
import { useAutoSwitchPreference } from "./hooks/useProviderAutoSwitch";
import { normalizeAutoQuotaPolicy } from "./lib/quotaOptions";
import "./App.css";

const AUTO_WARMUP_CHECK_INTERVAL_MS = 30 * 1000;
const AUTO_WARMUP_RETRY_BACKOFF_MS = 60 * 1000;
const LIMIT_FULL_THRESHOLD = 99.5;
const ACCOUNT_SEARCH_THRESHOLD = 8;
const SWITCH_ACCOUNT_BLOCKED_EVENT = "switch-account-blocked";
const CLOSE_BEHAVIOR_REQUESTED_EVENT = "close-behavior-requested";
interface SwitchAccountBlockedPayload {
  accountId?: string;
  error?: string;
}
interface CloseBehaviorRequestedPayload {
  requestId?: number;
}
type AutoWarmupLedger = Record<
  string,
  {
    lastSuccessfulWarmupAt?: number;
    lastAutoWindowKey?: string;
    lastAutoWindowKind?: AutoWarmupWindowKind;
  }
>;
const appWindow = getCurrentWindow();
type ResizeDirection = "East" | "North" | "NorthEast" | "NorthWest" | "South" | "SouthEast" | "SouthWest" | "West";
const isMacOs =
  typeof navigator !== "undefined" &&
  /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent);

function readStoredStringArray(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readStoredAutoWarmupLedger(): AutoWarmupLedger {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AUTO_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const entries: Array<[string, AutoWarmupLedger[string]]> = [];
    for (const [accountId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;

      const entry: AutoWarmupLedger[string] = {};
      if (
        "lastSuccessfulWarmupAt" in value &&
        typeof value.lastSuccessfulWarmupAt === "number"
      ) {
        entry.lastSuccessfulWarmupAt = value.lastSuccessfulWarmupAt;
      }
      if ("lastAutoWindowKey" in value && typeof value.lastAutoWindowKey === "string") {
        entry.lastAutoWindowKey = value.lastAutoWindowKey;
      }
      if (
        "lastAutoWindowKind" in value &&
        (value.lastAutoWindowKind === "session" || value.lastAutoWindowKind === "weekly")
      ) {
        entry.lastAutoWindowKind = value.lastAutoWindowKind;
      }

      if (Object.keys(entry).length > 0) entries.push([accountId, entry]);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function readStoredTimedWarmupLedger(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TIMED_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string"
      )
    );
  } catch {
    return {};
  }
}

function isLimitFull(usedPercent: number | null | undefined): boolean {
  return usedPercent !== null && usedPercent !== undefined && usedPercent >= LIMIT_FULL_THRESHOLD;
}

function getPreferredUsedPercent(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_used_percent ?? usage?.secondary_used_percent;
}

function getPreferredResetsAt(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_resets_at ?? usage?.secondary_resets_at;
}

function getTimedWarmupTargets(accounts: AccountWithUsage[]): AccountWithUsage[] {
  return accounts.filter(
    (account) =>
      account.usage &&
      !account.usageLoading &&
      !account.usage.error &&
      !isLimitFull(account.usage.secondary_used_percent)
  );
}

function matchesAccountSearch(
  account: AccountWithUsage,
  normalizedQuery: string
): boolean {
  if (!normalizedQuery) return true;

  return (
    account.name.toLowerCase().includes(normalizedQuery) ||
    account.email?.toLowerCase().includes(normalizedQuery) === true
  );
}

function App() {
  // Usage refresh interval — read from storage once on mount; the interval
  // state re-mounts the useAccounts timer whenever the user changes it.
  const [usageRefreshIntervalMs, setUsageRefreshIntervalMs] = useState(
    () => readUsageRefreshIntervalMs()
  );
  // Custom interval input (ms), shown when user picks "Custom"
  const [customIntervalMinutes, setCustomIntervalMinutes] = useState("");
  const switchInFlightRef = useRef(false);
  const [staggerRunning, setStaggerRunning] = useState(false);
  const staggerRunningRef = useRef(false);
  const staggerModeRef = useRef(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [quotaSettingsOpen, setQuotaSettingsOpen] = useState(false);
  const [agyAutoEnabled, setAgyAutoEnabled] = useAutoSwitchPreference("ai-account-switcher.agy-auto-switch", true);
  const [agyAutoStatus, setAgyAutoStatus] = useState<{ checking: boolean; status: string | null }>({ checking: false, status: null });
  const [claudeAutoEnabled, setClaudeAutoEnabled] = useAutoSwitchPreference("ai-account-switcher.claude-auto-switch", true);
  const [claudeAutoStatus, setClaudeAutoStatus] = useState<{ checking: boolean; status: string | null }>({ checking: false, status: null });
  const agySwitchingAvailable = isTauriRuntime();
  const [autoQuotaEnabled, setAutoQuotaEnabled] = useState(() => {
    try { const stored = localStorage.getItem("ai-account-switcher.auto-quota-selection-v2"); return stored === null || stored === "true"; }
    catch { return false; }
  });
  const [autoQuotaPolicy, setAutoQuotaPolicy] = useState(() => {
    try { return normalizeAutoQuotaPolicy(JSON.parse(localStorage.getItem("ai-account-switcher.auto-quota-policy") ?? "null")); }
    catch { return normalizeAutoQuotaPolicy(null); }
  });
  staggerModeRef.current = autoQuotaEnabled && autoQuotaPolicy.useExpiringFiveHourQuota;
  // Auto warm-up minimum interval between successive warm-ups per account.
  const [autoWarmupIntervalMs, setAutoWarmupIntervalMs] = useState(
    () => readAutoWarmupIntervalMs()
  );
  const [customWarmupIntervalMinutes, setCustomWarmupIntervalMinutes] = useState("");

  const {
    accounts,
    statsRefreshVersions,
    loading,
    error,
    loadAccounts,
    refreshUsage,
    refreshSingleUsage,
    warmupAccount,
    warmupAllAccounts,
    switchAccount,
    switchStatus,
    deleteAccount,
    renameAccount,
    importFromFile,
    exportAccountsSlimText,
    importAccountsSlimText,
    startOAuthLogin,
    startOAuthRelogin,
    completeOAuthLogin,
    cancelOAuthLogin,
    loadMaskedAccountIds,
    saveMaskedAccountIds,
  } = useAccounts(usageRefreshIntervalMs);

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [reloginAccountId, setReloginAccountId] = useState<string | null>(null);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [configModalMode, setConfigModalMode] = useState<"slim_export" | "slim_import">(
    "slim_export"
  );
  const [configPayload, setConfigPayload] = useState("");
  const [configModalError, setConfigModalError] = useState<string | null>(null);
  const [configCopied, setConfigCopied] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [processInfo, setProcessInfo] = useState<CodexProcessInfo | null>(null);
  const [pendingTraySwitchAccountId, setPendingTraySwitchAccountId] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isOpeningCodex, setIsOpeningCodex] = useState(false);
  const [isExportingSlim, setIsExportingSlim] = useState(false);
  const [isImportingSlim, setIsImportingSlim] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [isImportingFull, setIsImportingFull] = useState(false);
  const [isWarmingAll, setIsWarmingAll] = useState(false);
  const [warmingUpId, setWarmingUpId] = useState<string | null>(null);
  const [refreshSuccess, setRefreshSuccess] = useState(false);
  const [warmupToast, setWarmupToast] = useState<{
    message: string;
    isError: boolean;
  } | null>(null);
  const [autoWarmupAllEnabled, setAutoWarmupAllEnabled] = useState(() => {
    return readAutoWarmupAllEnabled();
  });
  const [autoWarmupAccountIds, setAutoWarmupAccountIds] = useState<Set<string>>(
    () => new Set(readStoredStringArray(AUTO_WARMUP_ACCOUNTS_STORAGE_KEY))
  );
  const [autoWarmupLedger, setAutoWarmupLedger] =
    useState<AutoWarmupLedger>(() => readStoredAutoWarmupLedger());
  const [autoWarmupRunningIds, setAutoWarmupRunningIds] = useState<Set<string>>(
    new Set()
  );
  const [timedWarmupEnabled, setTimedWarmupEnabled] = useState(() =>
    readTimedWarmupEnabled()
  );
  const [timedWarmupTimes, setTimedWarmupTimes] = useState<string[]>(() =>
    readTimedWarmupTimes()
  );
  const [isTimedWarmupOpen, setIsTimedWarmupOpen] = useState(false);
  const [timedWarmupRunning, setTimedWarmupRunning] = useState(false);
  const [timedWarmupDraft, setTimedWarmupDraft] = useState("");
  const [maskedAccounts, setMaskedAccounts] = useState<Set<string>>(new Set());
  const [accountSearchQuery, setAccountSearchQuery] = useState("");
  const [isAccountSearchOpen, setIsAccountSearchOpen] = useState(false);
  const isAccountSearchEnabled = accounts.length >= ACCOUNT_SEARCH_THRESHOLD;
  const [otherAccountsSort, setOtherAccountsSort] = useState<
    | "availability"
    | "deadline_asc"
    | "deadline_desc"
    | "remaining_desc"
    | "remaining_asc"
    | "subscription_asc"
    | "subscription_desc"
  >("availability");
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const [isNavMenuOpen, setIsNavMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const sortMenuRef = useRef<HTMLDivElement | null>(null);
  const [isSortMenuOpen, setIsSortMenuOpen] = useState(false);
  const navMenuRef = useRef<HTMLDivElement | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredTheme);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const [closeBehaviorPromptOpen, setCloseBehaviorPromptOpen] = useState(false);
  const [closeBehaviorDontAskAgain, setCloseBehaviorDontAskAgain] = useState(false);
  const [isCompletingCloseBehavior, setIsCompletingCloseBehavior] = useState(false);

  // App settings: open-after-switch, launch-at-login, start-minimized
  const [openCodexAfterSwitch, setOpenCodexAfterSwitch] = useState(false);
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  const [startMinimized, setStartMinimized] = useState(false);
  const [continueInterruptedGoals, setContinueInterruptedGoals] = useState(true);
  const [dockDisplayMode, setDockDisplayMode] = useState<DockDisplayMode | null>(null);
  const [savingDockDisplayMode, setSavingDockDisplayMode] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime() || !isActionsMenuOpen) return;
    let cancelled = false;
    void invokeBackend<DockDisplayMode | null>("get_dock_display_mode")
      .then((mode) => { if (!cancelled) setDockDisplayMode(mode); })
      .catch(() => { if (!cancelled) setDockDisplayMode(null); });
    return () => { cancelled = true; };
  }, [isActionsMenuOpen]);
  const accountsRef = useRef(accounts);
  const autoWarmupAccountIdsRef = useRef(autoWarmupAccountIds);
  const autoWarmupLedgerRef = useRef(autoWarmupLedger);
  const autoWarmupRunningIdsRef = useRef(autoWarmupRunningIds);
  const autoWarmupRetryAfterRef = useRef<Record<string, number>>({});
  const timedWarmupRunningRef = useRef(timedWarmupRunning);
  // Tracks the last calendar date (YYYY-MM-DD) each scheduled time fired on,
  // so each time triggers at most once per day.
  const timedWarmupLastFireRef = useRef<Record<string, string>>(readStoredTimedWarmupLedger());

  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);

  useEffect(() => {
    if (!isAccountSearchEnabled && accountSearchQuery) {
      setAccountSearchQuery("");
    }
  }, [accountSearchQuery, isAccountSearchEnabled]);

  useEffect(() => {
    autoWarmupAccountIdsRef.current = autoWarmupAccountIds;
  }, [autoWarmupAccountIds]);

  useEffect(() => {
    autoWarmupRunningIdsRef.current = autoWarmupRunningIds;
  }, [autoWarmupRunningIds]);

  useEffect(() => {
    timedWarmupRunningRef.current = timedWarmupRunning;
  }, [timedWarmupRunning]);

  useEffect(() => {
    try {
      writeTimedWarmupEnabled(timedWarmupEnabled);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupEnabled]);

  useEffect(() => {
    try {
      writeTimedWarmupTimes(timedWarmupTimes);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupTimes]);

  useEffect(() => {
    if (loading || error) return;

    const validAccountIds = new Set(accounts.map((account) => account.id));

    setAutoWarmupAccountIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => validAccountIds.has(id)));
      return next.size === prev.size ? prev : next;
    });

    setAutoWarmupLedger((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([accountId]) => validAccountIds.has(accountId))
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });

    for (const accountId of Object.keys(autoWarmupRetryAfterRef.current)) {
      if (!validAccountIds.has(accountId)) {
        delete autoWarmupRetryAfterRef.current[accountId];
      }
    }
  }, [accounts, error, loading]);

  useEffect(() => {
    autoWarmupLedgerRef.current = autoWarmupLedger;
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_LEDGER_STORAGE_KEY,
        JSON.stringify(autoWarmupLedger)
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }
  }, [autoWarmupLedger]);

  useEffect(() => {
    try {
      writeAutoWarmupAllEnabled(autoWarmupAllEnabled);
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(AUTO_WARMUP_ALL_CHANGED_EVENT, autoWarmupAllEnabled))
        .catch((err) => console.error("Failed to sync tray auto warm-up:", err));
    }
  }, [autoWarmupAllEnabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
        JSON.stringify(Array.from(autoWarmupAccountIds))
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }
  }, [autoWarmupAccountIds]);

  const handleTitlebarDrag = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!isTauriRuntime() || event.button !== 0) return;
      void appWindow.startDragging();
    },
    []
  );

  const handleTitlebarDoubleClick = useCallback(() => {
    if (!isTauriRuntime()) return;
    void appWindow.toggleMaximize();
  }, []);

  const handleResizeMouseDown = useCallback((event: React.MouseEvent, direction: ResizeDirection) => {
    if (!isTauriRuntime() || event.button !== 0) return;
    event.preventDefault();
    void appWindow.startResizeDragging(direction);
  }, []);

  const toggleMask = (accountId: string) => {
    setMaskedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const allMasked =
    accounts.length > 0 && accounts.every((account) => maskedAccounts.has(account.id));

  const toggleMaskAll = () => {
    setMaskedAccounts((prev) => {
      const shouldMaskAll = !accounts.every((account) => prev.has(account.id));
      const next = shouldMaskAll ? new Set(accounts.map((account) => account.id)) : new Set<string>();
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const checkProcesses = useCallback(async () => {
    try {
      const info = await invokeBackend<CodexProcessInfo>("check_codex_processes");
      setProcessInfo((prev) => {
        if (
          prev &&
          prev.can_switch === info.can_switch &&
          prev.count === info.count &&
          prev.background_count === info.background_count &&
          prev.pids.length === info.pids.length &&
          prev.pids.every((pid, index) => pid === info.pids[index])
        ) {
          return prev;
        }
        return info;
      });
      return info;
    } catch (err) {
      console.error("Failed to check processes:", err);
      return null;
    }
  }, []);

  // Check processes on mount and periodically
  useEffect(() => {
    let pending = false;
    const pollVisibleWindow = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        await checkProcesses();
      } finally {
        pending = false;
      }
    };
    void pollVisibleWindow();
    document.addEventListener("visibilitychange", pollVisibleWindow);
    const interval = setInterval(pollVisibleWindow, 5000);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", pollVisibleWindow);
    };
  }, [checkProcesses]);

  // Load masked accounts from storage on mount
  useEffect(() => {
    loadMaskedAccountIds().then((ids) => {
      if (ids.length > 0) {
        setMaskedAccounts(new Set(ids));
      }
    });
  }, [loadMaskedAccountIds]);

  // Load app settings on mount — handlers are defined after showWarmupToast/formatWarmupError below
  useEffect(() => {
    if (!isTauriRuntime()) return;
    invokeBackend<{ openCodexAfterSwitch: boolean; launchAtLogin: boolean; startMinimized: boolean; continueInterruptedGoals: boolean }>(
      "get_app_settings"
    ).then((s) => {
      setOpenCodexAfterSwitch(s.openCodexAfterSwitch);
      setLaunchAtLogin(s.launchAtLogin);
      setStartMinimized(s.startMinimized);
      setContinueInterruptedGoals(s.continueInterruptedGoals);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!isActionsMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!actionsMenuRef.current) return;
      if (!actionsMenuRef.current.contains(event.target as Node)) {
        setIsActionsMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isActionsMenuOpen]);

  useEffect(() => {
    if (!isNavMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!navMenuRef.current) return;
      if (!navMenuRef.current.contains(event.target as Node)) {
        setIsNavMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isNavMenuOpen]);

  useEffect(() => {
    if (!isTimedWarmupOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!navMenuRef.current) return;
      if (!navMenuRef.current.contains(event.target as Node)) {
        setIsTimedWarmupOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isTimedWarmupOpen]);

  useEffect(() => {
    if (!isSortMenuOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (!sortMenuRef.current) return;
      if (!sortMenuRef.current.contains(event.target as Node)) {
        setIsSortMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isSortMenuOpen]);

  useEffect(() => {
    applyTheme(themeMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // Ignore storage errors; theme still works for current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(THEME_CHANGED_EVENT, themeMode))
        .catch((err) => console.error("Failed to sync tray theme:", err));
    }
  }, [themeMode]);

  useEffect(() => {
    if (!isTauriRuntime() || isMacOs) return;

    let disposed = false;
    let unlisten: (() => void) | undefined;

    const syncMaximizedState = async () => {
      try {
        const maximized = await appWindow.isMaximized();
        if (!disposed) setIsWindowMaximized(maximized);
      } catch (err) {
        console.error("Failed to read window state:", err);
      }
    };

    void syncMaximizedState();

    appWindow
      .onResized(() => {
        void syncMaximizedState();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        console.error("Failed to watch window resize:", err);
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleSwitch = async (accountId: string, force = false, reopenIde = true, trace?: (event: string, detail?: Record<string, unknown>) => void, expectedActive?: string) => {
    if (switchInFlightRef.current) { trace?.("switch_aborted", { reason: "switch_already_in_flight" }); return false; }
    switchInFlightRef.current = true;
    setSwitchingId(accountId);
    let switched = false;
    try {
      if (!force) {
        const latestProcessInfo = await checkProcesses();
        if (!latestProcessInfo) {
          trace?.("switch_aborted", { reason: "process_check_failed" });
          showWarmupToast("Could not check running Codex sessions. Try again.", true);
          return false;
        }
        if (!latestProcessInfo.can_switch) {
          trace?.("switch_aborted", { reason: "running_codex_requires_confirmation", processCount: latestProcessInfo.count });
          setPendingTraySwitchAccountId(accountId);
          setForceCloseConfirmOpen(true);
          return false;
        }
      }
      trace?.("switch_backend_started", { force, reopenIde });
      const outcome = await switchAccount(accountId, force, reopenIde, expectedActive);
      switched = outcome.switched;
      if (outcome.warning) showWarmupToast(outcome.warning, !outcome.activation_verified);
      else if (outcome.switched) showWarmupToast("Account activated and verified in the running Codex daemon.");
    } catch (err) {
      trace?.("switch_backend_failed", { error: formatWarmupError(err) });
      console.error("Failed to switch account:", err);
      showWarmupToast(`Switch failed: ${formatWarmupError(err)}`, true);
    } finally {
      setSwitchingId(null);
      switchInFlightRef.current = false;
    }
    return switched;
  };

  const handleDelete = (accountId: string) => {
    setDeleteConfirmId(accountId);
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setRefreshSuccess(false);
    try {
      await refreshUsage(undefined, { refreshMetadata: true });
      setRefreshSuccess(true);
      setTimeout(() => setRefreshSuccess(false), 2000);
    } catch (err) {
      showWarmupToast(`Refresh failed: ${formatWarmupError(err)}`, true);
    } finally {
      setIsRefreshing(false);
    }
  };

  const showWarmupToast = useCallback((message: string, isError = false) => {
    // Multi-line toasts (contain newlines) stay for 8 s; short ones for 2.5 s.
    const duration = message.includes("\n") ? 8000 : 2500;
    setWarmupToast({ message, isError });
    setTimeout(() => setWarmupToast(null), duration);
  }, []);

  const formatWarmupError = useCallback((err: unknown) => {
    if (!err) return "Unknown error";
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }, []);

  // Settings toggle handlers — must be after showWarmupToast / formatWarmupError
  const handleToggleDockDisplayMode = useCallback(async () => {
    setSavingDockDisplayMode(true);
    try {
      const mode = await invokeBackend<DockDisplayMode | null>("set_dock_display_mode", {
        mode: dockDisplayMode === "show_in_dock" ? "menu_bar_only" : "show_in_dock",
      });
      setDockDisplayMode(mode);
    } catch (err) {
      showWarmupToast(`Failed to save setting: ${formatWarmupError(err)}`, true);
    } finally {
      setSavingDockDisplayMode(false);
    }
  }, [dockDisplayMode, formatWarmupError, showWarmupToast]);

  const handleToggleOpenCodexAfterSwitch = useCallback(async () => {
    const next = !openCodexAfterSwitch;
    setOpenCodexAfterSwitch(next);
    try {
      await invokeBackend("set_app_settings", { openCodexAfterSwitch: next });
    } catch (err) {
      setOpenCodexAfterSwitch(!next);
      showWarmupToast(`Failed to save setting: ${formatWarmupError(err)}`, true);
    }
  }, [openCodexAfterSwitch, formatWarmupError, showWarmupToast]);

  const handleToggleContinueInterruptedGoals = useCallback(async () => {
    const next = !continueInterruptedGoals;
    setContinueInterruptedGoals(next);
    try {
      await invokeBackend("set_app_settings", { continueInterruptedGoals: next });
    } catch (err) {
      setContinueInterruptedGoals(!next);
      showWarmupToast(`Failed to save setting: ${formatWarmupError(err)}`, true);
    }
  }, [continueInterruptedGoals, formatWarmupError, showWarmupToast]);

  const handleToggleLaunchAtLogin = useCallback(async () => {
    const next = !launchAtLogin;
    setLaunchAtLogin(next);
    try {
      const result = await invokeBackend<{ launchAtLogin: boolean }>("set_app_settings", { launchAtLogin: next });
      setLaunchAtLogin(result.launchAtLogin);
    } catch (err) {
      setLaunchAtLogin(!next);
      showWarmupToast(`Failed to save setting: ${formatWarmupError(err)}`, true);
    }
  }, [launchAtLogin, formatWarmupError, showWarmupToast]);

  const handleToggleStartMinimized = useCallback(async () => {
    const next = !startMinimized;
    setStartMinimized(next);
    try {
      await invokeBackend("set_app_settings", { startMinimized: next });
    } catch (err) {
      setStartMinimized(!next);
      showWarmupToast(`Failed to save setting: ${formatWarmupError(err)}`, true);
    }
  }, [startMinimized, formatWarmupError, showWarmupToast]);

  const markSuccessfulWarmup = useCallback(
    (accountId: string, timestamp = Date.now(), window?: AutoWarmupWindow) => {
      delete autoWarmupRetryAfterRef.current[accountId];
      setAutoWarmupLedger((prev) => ({
        ...prev,
        [accountId]: {
          lastSuccessfulWarmupAt: timestamp,
          ...(window
            ? {
                lastAutoWindowKey: getAutoWarmupWindowKey(window),
                lastAutoWindowKind: window.kind,
              }
            : {}),
        },
      }));
    },
    []
  );

  const {
    forceCloseConfirmOpen,
    setForceCloseConfirmOpen,
    isForceClosingCodex,
    forceCloseCodexProcesses,
  } = useForceCloseCodexProcesses({
    processCount: processInfo?.count ?? 0,
    checkProcesses,
    showToast: showWarmupToast,
    formatError: formatWarmupError,
  });

  const autoQuota = useAutoQuotaSwitch({
    enabled: autoQuotaEnabled,
    policy: autoQuotaPolicy,
    busy: switchingId !== null || isForceClosingCodex || forceCloseConfirmOpen || deleteConfirmId !== null || loading || staggerRunning,
    busyReason: switchingId !== null ? "switch_in_progress" : isForceClosingCodex ? "closing_codex" :
      forceCloseConfirmOpen ? "close_confirmation_open" : deleteConfirmId !== null ? "account_removal_open" : loading ? "loading_accounts" :
      staggerRunning ? "staggered_warmup" : undefined,
    accounts,
    onSwitch: async (accountId, cancelled, trace, expectedActive) => {
      const processes = await checkProcesses();
      if (!processes) { trace("switch_aborted", { reason: "process_check_failed" }); return false; }
      if (cancelled()) { trace("switch_aborted", { reason: "cancelled_after_process_check" }); return false; }
      trace("switch_process_check", { canSwitch: processes.can_switch, processCount: processes.count });
      const switched = await handleSwitch(accountId, !processes.can_switch, false, trace, expectedActive);
      return switched;
    },
    onError: (message) => showWarmupToast(`Auto-selection failed: ${message}`, true),
  });

  useEffect(() => subscribeToTauriEvents(subscribe => {
    subscribe<SwitchAccountBlockedPayload>(
      SWITCH_ACCOUNT_BLOCKED_EVENT,
      async (event) => {
        const latestProcessInfo = await checkProcesses();
        const accountId = event.payload?.accountId;

        if (accountId && latestProcessInfo && !latestProcessInfo.can_switch) {
          setPendingTraySwitchAccountId(accountId);
          setForceCloseConfirmOpen(true);
          return;
        }

        if (accountId && latestProcessInfo?.can_switch) {
          try {
            setSwitchingId(accountId);
            const outcome = await switchAccount(accountId, false);
            setPendingTraySwitchAccountId(null);
            showWarmupToast(outcome.warning ?? "Account activated and verified from tray.");
          } catch (err) {
            console.error("Failed to retry tray account switch:", err);
            showWarmupToast(`Switch failed: ${formatWarmupError(err)}`, true);
          } finally {
            setSwitchingId(null);
          }
          return;
        }

        showWarmupToast(
          event.payload?.error || "Account switch was blocked.",
          true
        );
      }
    );
    subscribe<boolean>(
      AUTO_WARMUP_ALL_CHANGED_EVENT,
      ({ payload }) => {
        if (typeof payload === "boolean") {
          setAutoWarmupAllEnabled(payload);
        }
      }
    );
    subscribe<CloseBehaviorRequestedPayload>(
      CLOSE_BEHAVIOR_REQUESTED_EVENT,
      ({ payload }) => {
        const requestId = payload?.requestId;
        if (typeof requestId === "number") {
          void invokeBackend("ack_close_behavior_prompt", { requestId });
        }
        setCloseBehaviorDontAskAgain(false);
        setCloseBehaviorPromptOpen(true);
      }
    );
  }), [checkProcesses, formatWarmupError, setForceCloseConfirmOpen, showWarmupToast, switchAccount]);

  const handleCloseBehaviorChoice = useCallback(
    async (mode: DockDisplayMode) => {
      try {
        setIsCompletingCloseBehavior(true);
        await invokeBackend("complete_close_behavior", {
          mode,
          dontAskAgain: closeBehaviorDontAskAgain,
        });
        setCloseBehaviorPromptOpen(false);
      } catch (err) {
        console.error("Failed to complete close behavior:", err);
        showWarmupToast(`Close failed: ${formatWarmupError(err)}`, true);
      } finally {
        setIsCompletingCloseBehavior(false);
      }
    },
    [closeBehaviorDontAskAgain, formatWarmupError, showWarmupToast]
  );

  const handleForceCloseConfirm = async () => {
    const accountId = pendingTraySwitchAccountId;
    if (!accountId) {
      await forceCloseCodexProcesses();
      return;
    }
    try {
      const switched = await handleSwitch(accountId, true);
      if (switched) showWarmupToast("Switched account after force closing Codex.");
    } finally {
      setPendingTraySwitchAccountId(null);
    }
  };

  const handleWarmupAccount = async (accountId: string, accountName: string) => {
    try {
      setWarmingUpId(accountId);
      await warmupAccount(accountId);
      markSuccessfulWarmup(accountId);
      showWarmupToast(`Warm-up sent for ${accountName}`);
    } catch (err) {
      console.error("Failed to warm up account:", err);
      showWarmupToast(
        `Warm-up failed for ${accountName}: ${formatWarmupError(err)}`,
        true
      );
    } finally {
      setWarmingUpId(null);
    }
  };

  const handleWarmupAll = async () => {
    try {
      setIsWarmingAll(true);
      const summary = await warmupAllAccounts();
      if (summary.total_accounts === 0) {
        showWarmupToast("No accounts available for warm-up", true);
        return;
      }

      const warmedAt = Date.now();
      const failedAccountIds = new Set(summary.failed_account_ids);
      accounts.forEach((account) => {
        if (!failedAccountIds.has(account.id)) {
          markSuccessfulWarmup(account.id, warmedAt);
        }
      });

      if (summary.failed_account_ids.length === 0) {
        showWarmupToast(
          `Warm-up sent for all ${summary.warmed_accounts} account${
            summary.warmed_accounts === 1 ? "" : "s"
          }`
        );
      } else {
        // Build per-account error details
        const failedNames = summary.failed_account_ids
          .map((id) => accounts.find((a) => a.id === id)?.name ?? id)
          .join("\n• ");
        showWarmupToast(
          `Warmed ${summary.warmed_accounts}/${summary.total_accounts}\nFailed:\n• ${failedNames}`,
          true
        );
      }
    } catch (err) {
      console.error("Failed to warm up all accounts:", err);
      showWarmupToast(`Warm-up all failed: ${formatWarmupError(err)}`, true);
    } finally {
      setIsWarmingAll(false);
    }
  };

  const toggleAutoWarmupAccount = (accountId: string) => {
    setAutoWarmupAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      return next;
    });
  };

  const getDueAutoWarmupForAccount = useCallback(
    (accountId: string, usage: UsageInfo | undefined) => {
      return getDueAutoWarmupWindow(
        usage,
        autoWarmupLedgerRef.current[accountId],
        Date.now(),
        autoWarmupIntervalMs
      );
    },
    [autoWarmupIntervalMs]
  );

  const formatWindowDuration = (minutes: number | null | undefined): string => {
    if (!minutes || minutes <= 0) return "";
    if (minutes < 24 * 60) {
      return `${Math.ceil(minutes / 60)}h`;
    }
    return `${Math.ceil(minutes / (24 * 60))}d`;
  };

  const getAutoWarmupLabel = useCallback(
    (
      usage: UsageInfo | undefined,
      isEnabled: boolean,
      isRunning: boolean
    ) => {
      if (isRunning) return "Warming...";
      if (staggerModeRef.current && (usage?.primary_window_minutes === 300 || usage?.secondary_window_minutes === 300)) return "Rotation managed";
      if (!isEnabled) return "off";
      if (!usage || usage.error) return "on";

      const windowKind = getAutoWarmupWindowKind(usage);
      if (windowKind === "session" && isLimitFull(usage.secondary_used_percent)) {
        const weeklyDuration = formatWindowDuration(usage.secondary_window_minutes);
        return weeklyDuration ? `Waiting ${weeklyDuration}` : "Waiting reset";
      }
      if (windowKind === "session") {
        return formatWindowDuration(usage.primary_window_minutes) || "5h";
      }
      if (windowKind === "weekly") {
        return formatWindowDuration(usage.secondary_window_minutes) || "7d";
      }

      return "on";
    },
    []
  );

  const headerAutoWarmupLabel = useMemo(() => {
    if (autoWarmupRunningIds.size > 0) return "Auto warming...";
    return autoWarmupAllEnabled || autoWarmupAccountIds.size > 0
      ? "Auto: on"
      : "Auto: off";
  }, [autoWarmupAccountIds.size, autoWarmupAllEnabled, autoWarmupRunningIds]);

  const timedWarmupTargetsReady = useMemo(
    () =>
      accounts.length > 0 &&
      accounts.every((account) => account.usage && !account.usageLoading),
    [accounts]
  );

  const timedWarmupTargetCount = useMemo(
    () => getTimedWarmupTargets(accounts).filter(a => !(autoQuotaEnabled && autoQuotaPolicy.useExpiringFiveHourQuota && hasFiveHourWindow(a))).length,
    [accounts, autoQuotaEnabled, autoQuotaPolicy.useExpiringFiveHourQuota]
  );

  const backOffAutoWarmupRetry = useCallback((accountId: string) => {
    autoWarmupRetryAfterRef.current[accountId] =
      Date.now() + AUTO_WARMUP_RETRY_BACKOFF_MS;
  }, []);

  const runAutoWarmupForAccount = useCallback(
    async (accountId: string, accountName: string) => {
      setAutoWarmupRunningIds((prev) => new Set(prev).add(accountId));

      try {
        let freshUsage: UsageInfo;
        try {
          freshUsage = await refreshSingleUsage(accountId);
        } catch (err) {
          console.error("Auto warm-up usage refresh failed:", err);
          backOffAutoWarmupRetry(accountId);
          return;
        }

        if (staggerModeRef.current && hasFiveHourWindow({usage:freshUsage} as AccountWithUsage)) return;
        const window = getDueAutoWarmupForAccount(accountId, freshUsage);
        if (!window) return;

        await warmupAccount(accountId);
        markSuccessfulWarmup(accountId, Date.now(), window);
        const modeLabel = window.kind === "session" ? "5h" : "weekly";
        showWarmupToast(`Auto ${modeLabel} warm-up sent for ${accountName}`);
      } catch (err) {
        console.error("Auto warm-up failed:", err);
        backOffAutoWarmupRetry(accountId);
        showWarmupToast(
          `Auto warm-up failed for ${accountName}: ${formatWarmupError(err)}`,
          true
        );
      } finally {
        setAutoWarmupRunningIds((prev) => {
          const next = new Set(prev);
          next.delete(accountId);
          return next;
        });
      }
    },
    [
      backOffAutoWarmupRetry,
      formatWarmupError,
      getDueAutoWarmupForAccount,
      markSuccessfulWarmup,
      refreshSingleUsage,
      showWarmupToast,
      warmupAccount,
    ]
  );

  useEffect(() => {
    if (!autoWarmupAllEnabled && autoWarmupAccountIds.size === 0) return;

    const checkAutoWarmup = () => {
      for (const account of accountsRef.current) {
        if (staggerModeRef.current && hasFiveHourWindow(account)) continue;
        const autoEnabled =
          autoWarmupAllEnabled || autoWarmupAccountIdsRef.current.has(account.id);
        if (!autoEnabled || autoWarmupRunningIdsRef.current.has(account.id)) continue;

        const retryAfter = autoWarmupRetryAfterRef.current[account.id];
        if (retryAfter && Date.now() < retryAfter) continue;

        if (!getDueAutoWarmupForAccount(account.id, account.usage)) continue;

        void runAutoWarmupForAccount(account.id, account.name);
      }
    };

    checkAutoWarmup();
    const interval = window.setInterval(
      checkAutoWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    autoWarmupAccountIds.size,
    autoWarmupAllEnabled,
    getDueAutoWarmupForAccount,
    runAutoWarmupForAccount,
  ]);

  useEffect(() => {
    if (!autoQuotaEnabled || !autoQuotaPolicy.useExpiringFiveHourQuota) return;
    let cancelled = false;
    const tick = async () => {
      if (cancelled || staggerRunningRef.current || switchInFlightRef.current || loading || !navigator.locks) return;
      staggerRunningRef.current = true;
      try {
        await navigator.locks.request(STAGGER_STORAGE_KEY, {ifAvailable:true}, async lock => {
          if (!lock || cancelled || !staggerModeRef.current || switchInFlightRef.current) return;
          const ledger = readStaggerLedger(localStorage.getItem(STAGGER_STORAGE_KEY));
          const target = selectStaggerWarmup(accountsRef.current, ledger, Date.now());
          if (!target || autoWarmupRunningIdsRef.current.size > 0 || timedWarmupRunningRef.current) return;
          setStaggerRunning(true);
          const usage = await refreshSingleUsage(target.id);
          const current = accountsRef.current.find(a => a.id === target.id);
          if (!current || cancelled || !staggerModeRef.current || switchInFlightRef.current ||
              !canStaggerWarm({...current,usage,usageLoading:false},ledger,Date.now())) return;
          // Claim before contact: a failed or interrupted request still occupies
          // its slot, preventing bursts and duplicate warm-ups after restart.
          localStorage.setItem(STAGGER_STORAGE_KEY, JSON.stringify(reserveStaggerWarmup(ledger,target.id,Date.now())));
          await warmupAccount(target.id);
          markSuccessfulWarmup(target.id,Date.now());
          await refreshSingleUsage(target.id);
          showWarmupToast("Prepared one five-hour account. Next warm-up is at least one hour away.");
        });
      } catch (error) {
        showWarmupToast(`Staggered warm-up could not complete: ${formatWarmupError(error)}`,true);
      } finally { staggerRunningRef.current = false; setStaggerRunning(false); }
    };
    void tick();
    const timer = window.setInterval(() => void tick(),30000);
    return () => {cancelled=true; window.clearInterval(timer);};
  }, [autoQuotaEnabled,autoQuotaPolicy.useExpiringFiveHourQuota,loading,refreshSingleUsage,warmupAccount,markSuccessfulWarmup,showWarmupToast,formatWarmupError]);

  const runTimedWarmup = useCallback(async () => {
    const targets = getTimedWarmupTargets(accountsRef.current).filter(a => !staggerModeRef.current || !hasFiveHourWindow(a));
    if (targets.length === 0) return;

    setTimedWarmupRunning(true);
    try {
      const warmedAt = Date.now();
      let warmed = 0;
      let failed = 0;
      for (const account of targets) {
        if (staggerModeRef.current && hasFiveHourWindow(account)) continue;
        try {
          await warmupAccount(account.id);
          markSuccessfulWarmup(account.id, warmedAt);
          warmed += 1;
        } catch (err) {
          console.error("Timed warm-up failed:", err);
          failed += 1;
        }
      }

      if (failed === 0) {
        showWarmupToast(
          `Timed warm-up sent for ${warmed} account${warmed === 1 ? "" : "s"}`
        );
      } else {
        showWarmupToast(`Timed warm-up: ${warmed} ok, ${failed} failed`, true);
      }
    } finally {
      setTimedWarmupRunning(false);
    }
  }, [markSuccessfulWarmup, showWarmupToast, warmupAccount]);

  useEffect(() => {
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return;

    const checkTimedWarmup = () => {
      if (timedWarmupRunningRef.current) return;

      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(
        now.getMinutes()
      ).padStart(2, "0")}`;

      // Only fire during the scheduled minute itself; a missed time (e.g. while
      // asleep) is skipped rather than warmed late at the wrong moment.
      if (!timedWarmupTimes.includes(currentTime)) return;
      if (timedWarmupLastFireRef.current[currentTime] === todayKey) return;
      if (!timedWarmupTargetsReady || timedWarmupTargetCount === 0) return;

      // Mark before running so a slow warm-up can't double-fire on the next tick.
      timedWarmupLastFireRef.current[currentTime] = todayKey;
      try {
        window.localStorage.setItem(
          TIMED_WARMUP_LEDGER_STORAGE_KEY,
          JSON.stringify(timedWarmupLastFireRef.current)
        );
      } catch {
        // Ignore storage errors; timed warm-up still works for the current session.
      }
      void runTimedWarmup();
    };

    checkTimedWarmup();
    const interval = window.setInterval(
      checkTimedWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    timedWarmupEnabled,
    timedWarmupTimes,
    timedWarmupTargetsReady,
    timedWarmupTargetCount,
    runTimedWarmup,
  ]);

  const handleAddTimedWarmupTime = useCallback(() => {
    const normalized = normalizeTimedWarmupTimes([timedWarmupDraft]);
    if (normalized.length === 0) return;
    setTimedWarmupTimes((prev) =>
      normalizeTimedWarmupTimes([...prev, normalized[0]])
    );
    setTimedWarmupDraft("");
  }, [timedWarmupDraft]);

  const handleRemoveTimedWarmupTime = useCallback((time: string) => {
    setTimedWarmupTimes((prev) => prev.filter((entry) => entry !== time));
  }, []);

  const timedWarmupLabel = useMemo(() => {
    if (timedWarmupRunning) return "Timed warming...";
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return "Timed: off";

    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const upcoming = timedWarmupTimes.find((time) => {
      const [hours, minutes] = time.split(":").map(Number);
      return hours * 60 + minutes > nowMinutes;
    });
    return `Timed: ${upcoming ?? timedWarmupTimes[0]}`;
  }, [timedWarmupEnabled, timedWarmupRunning, timedWarmupTimes]);

  const handleExportSlimText = async () => {
    setConfigModalMode("slim_export");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);

    try {
      setIsExportingSlim(true);
      const payload = await exportAccountsSlimText();
      setConfigPayload(payload);
      showWarmupToast(`Slim text exported (${accounts.length} accounts).`);
    } catch (err) {
      console.error("Failed to export slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast("Slim export failed", true);
    } finally {
      setIsExportingSlim(false);
    }
  };

  const openImportSlimTextModal = () => {
    setConfigModalMode("slim_import");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);
  };

  const handleImportSlimText = async () => {
    if (!configPayload.trim()) {
      setConfigModalError("Please paste the slim text string first.");
      return;
    }

    try {
      setIsImportingSlim(true);
      setConfigModalError(null);
      const summary = await importAccountsSlimText(configPayload);
      setMaskedAccounts(new Set());
      setIsConfigModalOpen(false);
      showWarmupToast(
        `Imported ${summary.imported_count}, skipped ${summary.skipped_count} (total ${summary.total_in_payload})`
      );
    } catch (err) {
      console.error("Failed to import slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast("Slim import failed", true);
    } finally {
      setIsImportingSlim(false);
    }
  };

  const handleExportFullFile = async () => {
    try {
      setIsExportingFull(true);
      const exported = await exportFullBackupFile();
      if (!exported) return;
      showWarmupToast("Full encrypted file exported.");
    } catch (err) {
      console.error("Failed to export full encrypted file:", err);
      showWarmupToast("Full export failed", true);
    } finally {
      setIsExportingFull(false);
    }
  };

  const handleImportFullFile = async () => {
    try {
      setIsImportingFull(true);
      const summary = await importFullBackupFile();
      if (!summary) return;
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
      const maskedIds = await loadMaskedAccountIds();
      setMaskedAccounts(new Set(maskedIds));
      showWarmupToast(
        `Imported ${summary.imported_count}, skipped ${summary.skipped_count} (total ${summary.total_in_payload})`
      );
    } catch (err) {
      console.error("Failed to import full encrypted file:", err);
      showWarmupToast("Full import failed", true);
    } finally {
      setIsImportingFull(false);
    }
  };

  const handleOpenCodexApp = async () => {
    try {
      setIsOpeningCodex(true);
      await invokeBackend("open_codex_app");
      showWarmupToast("Codex app opened.");
      setTimeout(() => {
        void checkProcesses();
      }, 1500);
    } catch (err) {
      console.error("Failed to open Codex app:", err);
      showWarmupToast(`Open Codex failed: ${formatWarmupError(err)}`, true);
    } finally {
      setIsOpeningCodex(false);
    }
  };

  const activeAccount = accounts.find((a) => a.is_active);
  const otherAccounts = accounts.filter((a) => !a.is_active);
  const hasRunningProcesses = processInfo && processInfo.count > 0;
  const pendingTraySwitchAccount = useMemo(
    () => accounts.find((account) => account.id === pendingTraySwitchAccountId),
    [accounts, pendingTraySwitchAccountId]
  );
  const forceCloseConfirmLabel = pendingTraySwitchAccount
    ? "Force close and switch account"
    : "Force close running Codex processes";

  const sortedOtherAccounts = useMemo(() => {
    const getResetDeadline = (resetAt: number | null | undefined) =>
      resetAt ?? Number.POSITIVE_INFINITY;

    const getSubscriptionDeadline = (expiresAt: string | null | undefined) => {
      if (!expiresAt) return null;
      const timestamp = new Date(expiresAt).getTime();
      return Number.isNaN(timestamp) ? null : timestamp;
    };

    const compareOptionalNumber = (
      aValue: number | null,
      bValue: number | null,
      direction: "asc" | "desc"
    ) => {
      if (aValue === null && bValue === null) return 0;
      if (aValue === null) return 1;
      if (bValue === null) return -1;
      return direction === "asc" ? aValue - bValue : bValue - aValue;
    };

    const getRemainingPercent = (usedPercent: number | null | undefined) => {
      if (usedPercent === null || usedPercent === undefined) {
        return Number.NEGATIVE_INFINITY;
      }
      return Math.max(0, 100 - usedPercent);
    };

    return [...otherAccounts].sort((a, b) => {
      if (otherAccountsSort === "availability") {
        return compareAccountAvailability(a, b, a.usage, b.usage);
      }
      if (
        otherAccountsSort === "subscription_asc" ||
        otherAccountsSort === "subscription_desc"
      ) {
        const subscriptionDiff = compareOptionalNumber(
          getSubscriptionDeadline(a.subscription_expires_at),
          getSubscriptionDeadline(b.subscription_expires_at),
          otherAccountsSort === "subscription_asc" ? "asc" : "desc"
        );
        if (subscriptionDiff !== 0) return subscriptionDiff;

        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) return deadlineDiff;

        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;

        return a.name.localeCompare(b.name);
      }

      if (otherAccountsSort === "deadline_asc" || otherAccountsSort === "deadline_desc") {
        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) {
          return otherAccountsSort === "deadline_asc" ? deadlineDiff : -deadlineDiff;
        }
        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;
        return a.name.localeCompare(b.name);
      }

      const remainingDiff =
        getRemainingPercent(getPreferredUsedPercent(b.usage)) -
        getRemainingPercent(getPreferredUsedPercent(a.usage));
      if (otherAccountsSort === "remaining_desc" && remainingDiff !== 0) {
        return remainingDiff;
      }
      if (otherAccountsSort === "remaining_asc" && remainingDiff !== 0) {
        return -remainingDiff;
      }
      const deadlineDiff =
        getResetDeadline(getPreferredResetsAt(a.usage)) -
        getResetDeadline(getPreferredResetsAt(b.usage));
      if (deadlineDiff !== 0) return deadlineDiff;
      return a.name.localeCompare(b.name);
    });
  }, [otherAccounts, otherAccountsSort]);

  const normalizedAccountSearchQuery = isAccountSearchEnabled
    ? accountSearchQuery.trim().toLowerCase()
    : "";
  const hasMatchingActiveAccount =
    activeAccount !== undefined &&
    matchesAccountSearch(activeAccount, normalizedAccountSearchQuery);
  const visibleOtherAccounts = useMemo(
    () =>
      sortedOtherAccounts.filter((account) =>
        matchesAccountSearch(account, normalizedAccountSearchQuery)
      ),
    [normalizedAccountSearchQuery, sortedOtherAccounts]
  );
  const hasNoMatchingAccounts =
    normalizedAccountSearchQuery.length > 0 &&
    !hasMatchingActiveAccount &&
    visibleOtherAccounts.length === 0;

  return (
    <div className="relative min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      {!isMacOs && isTauriRuntime() && (
        <div className="pointer-events-none fixed inset-0 z-[100]" aria-hidden="true">
          <div
            className="pointer-events-auto absolute inset-x-2 top-0 h-1 cursor-ns-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "North")}
          />
          <div
            className="pointer-events-auto absolute inset-x-2 bottom-0 h-1 cursor-ns-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "South")}
          />
          <div
            className="pointer-events-auto absolute inset-y-2 left-0 w-1 cursor-ew-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "West")}
          />
          <div
            className="pointer-events-auto absolute inset-y-2 right-0 w-1 cursor-ew-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "East")}
          />
          <div
            className="pointer-events-auto absolute left-0 top-0 h-2 w-2 cursor-nwse-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "NorthWest")}
          />
          <div
            className="pointer-events-auto absolute right-0 top-0 h-2 w-2 cursor-nesw-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "NorthEast")}
          />
          <div
            className="pointer-events-auto absolute bottom-0 left-0 h-2 w-2 cursor-nesw-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "SouthWest")}
          />
          <div
            className="pointer-events-auto absolute bottom-0 right-0 h-2 w-2 cursor-nwse-resize"
            onMouseDown={(event) => handleResizeMouseDown(event, "SouthEast")}
          />
        </div>
      )}
      <header className="sticky top-0 z-40 border-b border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900">
        <div className="flex h-9 items-center bg-white px-3 dark:bg-gray-900">
          <div
            onMouseDown={handleTitlebarDrag}
            onDoubleClick={handleTitlebarDoubleClick}
            className={`h-full flex-1 select-none cursor-default ${isMacOs ? "ml-18 mr-2" : "mr-3"}`}
          />
          {!isMacOs && (
            <div className="flex items-center gap-1">
              <button
                onClick={() => {
                  void appWindow.minimize();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
                title="Minimize"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path d="M5 12h14" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </button>
              <button
                onClick={() => {
                  void appWindow.toggleMaximize();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
                title={isWindowMaximized ? "Restore" : "Maximize"}
              >
                {isWindowMaximized ? (
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <path d="M9 9h10v10H9z" strokeWidth="2" />
                    <path d="M5 15V5h10" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <rect x="5" y="5" width="14" height="14" strokeWidth="2" />
                  </svg>
                )}
              </button>
              <button
                onClick={() => {
                  void appWindow.close();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-red-500 hover:text-white dark:text-gray-400 dark:hover:bg-red-500 dark:hover:text-white"
                title="Close"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path d="M6 6l12 12M18 6L6 18" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}
        </div>

        <div className="max-w-5xl xl:max-w-[120rem] mx-auto px-6 py-4">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_max-content] md:items-center md:gap-4">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 tracking-tight">
                    AI Account Switcher
                  </h1>
                  {processInfo && (
                    <div className="inline-flex items-center gap-1">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs border ${hasRunningProcesses
                            ? "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700"
                            : "bg-green-50 text-green-700 border-green-200 dark:bg-green-900/30 dark:text-green-300 dark:border-green-700"
                          }`}
                      >
                        <span
                          className={`inline-block w-1.5 h-1.5 rounded-full ${hasRunningProcesses ? "bg-amber-500" : "bg-green-500"
                            }`}
                        ></span>
                        <span>
                          {hasRunningProcesses
                            ? `${processInfo.count} Codex running`
                            : "0 Codex running"}
                        </span>
                      </span>
                      {hasRunningProcesses && (
                        <button
                          onClick={() => {
                            setPendingTraySwitchAccountId(null);
                            setForceCloseConfirmOpen(true);
                          }}
                          disabled={isForceClosingCodex}
                          className="inline-flex items-center rounded-md border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300 dark:hover:bg-red-900/30"
                          title="Force close running Codex processes"
                        >
                          Force close
                        </button>
                      )}
                    </div>
                  )}
                  {isTauriRuntime() && processInfo && !hasRunningProcesses && (
                    <button
                      onClick={handleOpenCodexApp}
                      disabled={isOpeningCodex}
                      className="inline-flex items-center rounded-md border border-green-200 bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700 transition-colors hover:bg-green-100 disabled:opacity-50 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300 dark:hover:bg-green-900/30"
                      title="Open Codex app"
                    >
                      {isOpeningCodex ? "Opening..." : "Open Codex"}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0 md:ml-4 md:w-max md:flex-nowrap md:justify-end">
              <button
                onClick={toggleMaskAll}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 shrink-0"
                title={allMasked ? "Show all account names and emails" : "Hide all account names and emails"}
              >
                {allMasked ? (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                    />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                )}
              </button>
              <button
                onClick={handleRefresh}
                disabled={isRefreshing}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 shrink-0"
                title={isRefreshing ? "Refreshing all usage" : "Refresh all usage"}
              >
                <span className={isRefreshing ? "animate-spin inline-block" : ""}>↻</span>
              </button>
              <button
                onClick={() => void handleWarmupAll()}
                disabled={isWarmingAll || accounts.length === 0}
                className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors disabled:opacity-50 shrink-0 ${
                  isWarmingAll
                    ? "bg-amber-100 text-amber-500 dark:bg-amber-900/30 dark:text-amber-300"
                    : "bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-900/20 dark:text-amber-300 dark:hover:bg-amber-900/40"
                }`}
                title={isWarmingAll ? "Warming up all accounts" : "Warm up all accounts"}
              >
                <span className={isWarmingAll ? "animate-pulse" : ""}>⚡</span>
              </button>
              {isAccountSearchEnabled && (
                <button
                  onClick={() => {
                    if (isAccountSearchOpen) {
                      setAccountSearchQuery("");
                    }
                    setIsAccountSearchOpen((prev) => !prev);
                  }}
                  className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors shrink-0 ${
                    isAccountSearchOpen
                      ? "bg-gray-900 text-white hover:bg-gray-800 dark:bg-black dark:text-white dark:hover:bg-neutral-900"
                      : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                  }`}
                  title={isAccountSearchOpen ? "Hide account search" : "Search accounts"}
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                  </svg>
                </button>
              )}

              <div className="relative" ref={navMenuRef}>
                <button
                  onClick={() => {
                    setIsTimedWarmupOpen(false);
                    setIsNavMenuOpen((prev) => !prev);
                  }}
                  className={`flex h-10 w-10 items-center justify-center rounded-lg transition-colors shrink-0 ${
                    isNavMenuOpen
                      ? "bg-gray-900 text-white hover:bg-gray-800 dark:bg-black dark:text-white dark:hover:bg-neutral-900"
                      : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                  }`}
                  title="Menu"
                >
                  <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                    <circle cx="12" cy="5" r="1.6" />
                    <circle cx="12" cy="12" r="1.6" />
                    <circle cx="12" cy="19" r="1.6" />
                  </svg>
                </button>
                {isNavMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-64 rounded-xl border border-gray-200 bg-white p-2 text-gray-700 shadow-xl dark:border-neutral-800 dark:bg-black dark:text-white">
                    <button
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setAutoWarmupAllEnabled((prev) => !prev);
                      }}
                      disabled={accounts.length === 0}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      <span>Auto Warm Up</span>
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                          autoWarmupAllEnabled
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                            : "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                        }`}
                      >
                        {headerAutoWarmupLabel}
                      </span>
                    </button>
                    <button
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setIsTimedWarmupOpen((prev) => !prev);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >
                      <span>Timer</span>
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                          timedWarmupEnabled
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                            : "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400"
                        }`}
                      >
                        {timedWarmupLabel}
                      </span>
                    </button>
                    <button
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setThemeMode((prev) => (prev === "dark" ? "light" : "dark"));
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >
                      <span>Appearance</span>
                      <span className="text-[11px] text-gray-400 dark:text-gray-500">
                        {themeMode === "dark" ? "☾ Dark" : "☀ Light"}
                      </span>
                    </button>
                  </div>
                )}
                {isTimedWarmupOpen && (
                  <div className="absolute right-0 z-20 mt-2 w-64 rounded-lg border border-gray-200 bg-white p-3 shadow-lg dark:border-gray-700 dark:bg-gray-900">
                    <label className="flex items-center justify-between text-sm font-medium text-gray-800 dark:text-gray-100">
                      <span>Timed warm-up</span>
                      <input
                        type="checkbox"
                        checked={timedWarmupEnabled}
                        onChange={(e) => setTimedWarmupEnabled(e.target.checked)}
                        className="h-4 w-4 accent-emerald-600"
                      />
                    </label>
                    <div className="mt-3 space-y-1">
                      {timedWarmupTimes.length === 0 ? (
                        <p className="text-xs italic text-gray-400 dark:text-gray-500">
                          No times added yet.
                        </p>
                      ) : (
                        timedWarmupTimes.map((time) => (
                          <div
                            key={time}
                            className="flex items-center justify-between rounded-md bg-gray-50 px-2 py-1 text-sm dark:bg-gray-800"
                          >
                            <span className="font-mono text-gray-800 dark:text-gray-100">
                              {time}
                            </span>
                            <button
                              onClick={() => handleRemoveTimedWarmupTime(time)}
                              className="text-gray-400 transition-colors hover:text-red-500"
                              title={`Remove ${time}`}
                            >
                              ✕
                            </button>
                          </div>
                        ))
                      )}
                    </div>

                    <div className="mt-3 flex items-center gap-2">
                      <input
                        type="time"
                        value={timedWarmupDraft}
                        onChange={(e) => setTimedWarmupDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleAddTimedWarmupTime();
                        }}
                        className="h-8 flex-1 rounded-md border border-gray-300 bg-white px-2 text-sm text-gray-800 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                      />
                      <button
                        onClick={handleAddTimedWarmupTime}
                        disabled={!timedWarmupDraft}
                        className="h-8 rounded-md bg-gray-900 px-3 text-xs font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-black dark:hover:bg-neutral-900"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <div className="relative" ref={actionsMenuRef}>
                <button
                  onClick={() => setIsActionsMenuOpen((prev) => !prev)}
                  className="h-10 px-4 py-2 text-sm font-medium rounded-lg bg-gray-900 text-white transition-colors hover:bg-gray-800 dark:bg-black dark:hover:bg-neutral-900 shrink-0 whitespace-nowrap"
                >
                  Settings ▾
                </button>
                {isActionsMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-64 rounded-xl border border-gray-200 bg-white p-2 text-gray-700 shadow-xl dark:border-neutral-800 dark:bg-black dark:text-white">
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        setIsAddModalOpen(true);
                      }}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >
                      + Add Account
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleExportSlimText();
                      }}
                      disabled={isExportingSlim}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isExportingSlim ? "Exporting..." : "Export Slim Text"}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        openImportSlimTextModal();
                      }}
                      disabled={isImportingSlim}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isImportingSlim ? "Importing..." : "Import Slim Text"}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleExportFullFile();
                      }}
                      disabled={isExportingFull}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isExportingFull ? "Exporting..." : "Export Full Encrypted File"}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleImportFullFile();
                      }}
                      disabled={isImportingFull}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isImportingFull ? "Importing..." : "Import Full Encrypted File"}
                    </button>

                    <button
                      onClick={() => { setIsActionsMenuOpen(false); setQuotaSettingsOpen(true); }}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >Quota &amp; switching</button>

                    {/* Settings toggles — Tauri only */}
                    {isTauriRuntime() && (
                      <>
                        <div className="my-1 border-t border-gray-200 dark:border-neutral-800" />
                        {dockDisplayMode !== null && (
                          <label className="flex items-center justify-between rounded-lg px-3 py-2 text-sm cursor-pointer hover:bg-gray-100 dark:hover:bg-neutral-900">
                            <span className="dark:text-white">Show in Dock</span>
                            <input
                              type="checkbox"
                              checked={dockDisplayMode === "show_in_dock"}
                              disabled={savingDockDisplayMode}
                              onChange={() => void handleToggleDockDisplayMode()}
                              className="h-4 w-4 accent-gray-900 dark:accent-gray-100 disabled:opacity-50"
                            />
                          </label>
                        )}
                        <label className="flex items-center justify-between rounded-lg px-3 py-2 text-sm cursor-pointer hover:bg-gray-100 dark:hover:bg-neutral-900">
                          <span className="dark:text-white">Open Codex after switch</span>
                          <input
                            type="checkbox"
                            checked={openCodexAfterSwitch}
                            onChange={() => void handleToggleOpenCodexAfterSwitch()}
                            className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm cursor-pointer hover:bg-gray-100 dark:hover:bg-neutral-900">
                          <span className="dark:text-white">Continue running goals after switch</span>
                          <input
                            type="checkbox"
                            checked={continueInterruptedGoals}
                            onChange={() => void handleToggleContinueInterruptedGoals()}
                            className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                          />
                        </label>
                        <label className="flex items-center justify-between rounded-lg px-3 py-2 text-sm cursor-pointer hover:bg-gray-100 dark:hover:bg-neutral-900">
                          <span className="dark:text-white">Launch at Login</span>
                          <input
                            type="checkbox"
                            checked={launchAtLogin}
                            onChange={() => void handleToggleLaunchAtLogin()}
                            className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                          />
                        </label>
                        <label className="flex items-center justify-between rounded-lg px-3 py-2 text-sm cursor-pointer hover:bg-gray-100 dark:hover:bg-neutral-900">
                          <span className="dark:text-white">Start Minimized</span>
                          <input
                            type="checkbox"
                            checked={startMinimized}
                            onChange={() => void handleToggleStartMinimized()}
                            className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                          />
                        </label>
                      </>
                    )}

                    {/* Usage refresh interval — always shown */}
                    <div className="my-1 border-t border-gray-200 dark:border-neutral-800" />
                    <div className="px-3 py-2">

                      <div className="mb-0.5 text-xs font-medium text-gray-700 dark:text-gray-200">
                        Usage bar refresh interval
                      </div>
                      <div className="mb-1.5 text-[11px] text-gray-400 dark:text-gray-500">
                        How often usage bars re-fetch. Does not affect auto warm-up.
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {USAGE_REFRESH_INTERVAL_PRESETS.map((preset) => (
                          <button
                            key={preset.ms}
                            onClick={() => {
                              setUsageRefreshIntervalMs(preset.ms);
                              writeUsageRefreshIntervalMs(preset.ms);
                              setCustomIntervalMinutes("");
                            }}
                            className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                              usageRefreshIntervalMs === preset.ms &&
                              customIntervalMinutes === ""
                                ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                                : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                            }`}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                      {/* Custom interval */}
                      <div className="mt-2 flex items-center gap-2">
                        <input
                          type="number"
                          min={1}
                          max={60}
                          placeholder="Custom min"
                          value={customIntervalMinutes}
                          onChange={(e) => setCustomIntervalMinutes(e.target.value)}
                          className="h-7 w-24 rounded-md border border-gray-300 bg-white px-2 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                        />
                        <button
                          onClick={() => {
                            const mins = Number(customIntervalMinutes);
                            if (!Number.isFinite(mins) || mins < 1 || mins > 60) return;
                            const ms = Math.round(mins * 60_000);
                            setUsageRefreshIntervalMs(ms);
                            writeUsageRefreshIntervalMs(ms);
                          }}
                          disabled={
                            !customIntervalMinutes ||
                            Number(customIntervalMinutes) < 1 ||
                            Number(customIntervalMinutes) > 60
                          }
                          className="h-7 rounded-md bg-gray-900 px-2 text-xs font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
                        >
                          Set
                        </button>
                        {customIntervalMinutes === "" &&
                          !USAGE_REFRESH_INTERVAL_PRESETS.some(
                            (p) => p.ms === usageRefreshIntervalMs
                          ) && (
                            <span className="text-xs text-gray-500 dark:text-gray-400">
                              {(usageRefreshIntervalMs / 60_000).toFixed(1)} min
                            </span>
                          )}
                      </div>
                    </div>
                    {/* ── Auto warm-up interval ── */}
                    <div className="my-1 border-t border-gray-200 dark:border-neutral-800" />
                    <div className="px-3 py-2">
                      <div className="mb-0.5 text-xs font-medium text-gray-700 dark:text-gray-200">
                        Auto warm-up interval
                      </div>
                      <div className="mb-1.5 text-[11px] text-gray-400 dark:text-gray-500">
                        Minimum gap between successive auto warm-ups per account.
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {AUTO_WARMUP_INTERVAL_PRESETS.map((preset) => (
                          <button
                            key={preset.ms}
                            onClick={() => {
                              setAutoWarmupIntervalMs(preset.ms);
                              writeAutoWarmupIntervalMs(preset.ms);
                              setCustomWarmupIntervalMinutes("");
                            }}
                            className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                              autoWarmupIntervalMs === preset.ms &&
                              customWarmupIntervalMinutes === ""
                                ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                                : "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                            }`}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <input
                          type="number"
                          min={5}
                          max={1440}
                          placeholder="Custom min"
                          value={customWarmupIntervalMinutes}
                          onChange={(e) => setCustomWarmupIntervalMinutes(e.target.value)}
                          className="h-7 w-24 rounded-md border border-gray-300 bg-white px-2 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                        />
                        <button
                          onClick={() => {
                            const mins = Number(customWarmupIntervalMinutes);
                            if (!Number.isFinite(mins) || mins < 5 || mins > 1440) return;
                            const ms = Math.round(mins * 60_000);
                            setAutoWarmupIntervalMs(ms);
                            writeAutoWarmupIntervalMs(ms);
                          }}
                          disabled={
                            !customWarmupIntervalMinutes ||
                            Number(customWarmupIntervalMinutes) < 5 ||
                            Number(customWarmupIntervalMinutes) > 1440
                          }
                          className="h-7 rounded-md bg-gray-900 px-2 text-xs font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
                        >
                          Set
                        </button>
                        {customWarmupIntervalMinutes === "" &&
                          !AUTO_WARMUP_INTERVAL_PRESETS.some(
                            (p) => p.ms === autoWarmupIntervalMs
                          ) && (
                            <span className="text-xs text-gray-500 dark:text-gray-400">
                              {(autoWarmupIntervalMs / 60_000).toFixed(0)} min
                            </span>
                          )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-5xl xl:max-w-[120rem] mx-auto px-6 pt-4 pb-8">
        {switchStatus && <p role="status" className="mb-4 rounded-lg border border-gray-300 px-4 py-3 text-sm dark:border-gray-700">{switchStatus}</p>}
        <QuotaSettings
          accounts={accounts}
          open={quotaSettingsOpen}
          onClose={() => setQuotaSettingsOpen(false)}
          autoEnabled={autoQuotaEnabled}
          agyAutoSwitch={agySwitchingAvailable ? { enabled: agyAutoEnabled, onChange: setAgyAutoEnabled, ...agyAutoStatus } : undefined}
          claudeAutoSwitch={isTauriRuntime() ? { enabled: claudeAutoEnabled, onChange: setClaudeAutoEnabled, ...claudeAutoStatus } : undefined}
          autoPolicy={autoQuotaPolicy}
          onAutoPolicyChange={(policy) => {
            const normalized = normalizeAutoQuotaPolicy(policy);
            setAutoQuotaPolicy(normalized);
            try { localStorage.setItem("ai-account-switcher.auto-quota-policy", JSON.stringify(normalized)); } catch {}
          }}
          onAutoEnabledChange={(enabled) => {
            setAutoQuotaEnabled(enabled);
            try { localStorage.setItem("ai-account-switcher.auto-quota-selection-v2", String(enabled)); } catch {}
          }}
        />
        <div className="grid grid-cols-1 items-start xl:grid-cols-3 xl:gap-6">
          <section aria-labelledby="codex-heading" className="min-w-0 xl:col-span-2">
            <h2 id="codex-heading" className="mb-4 text-lg font-semibold text-gray-900 dark:text-gray-100">Codex</h2>
            <CurrentCodexLogin
              accountsRevision={accounts.map((account) => `${account.id}:${account.is_active}`).join(",")}
              maskedAccountIds={maskedAccounts}
              onCaptured={async (account) => {
                await loadAccounts(true);
                // Capture has succeeded; usage failures belong on this account's card.
                await refreshSingleUsage(account.id).catch(() => {});
              }}
            />
            {!activeAccount && accounts.length > 0 && <button aria-haspopup="dialog" className="mb-4 rounded-lg border px-3 py-2 text-sm dark:text-gray-200" onClick={() => setCompareOpen(true)}>Compare options</button>}
            {compareOpen && <QuotaOptions
              onClose={() => setCompareOpen(false)}
              accounts={accounts}
              maskedAccountIds={maskedAccounts}
              busy={switchingId !== null || isForceClosingCodex || forceCloseConfirmOpen || autoQuota.switching}
              autoEnabled={autoQuotaEnabled}
              autoPolicy={autoQuotaPolicy}
              autoStatus={autoQuota.status}
              onSwitch={async (accountId) => {
                setCompareOpen(false);
                await handleSwitch(accountId);
              }}
            />}
            {loading && accounts.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20">
                <div className="animate-spin h-10 w-10 border-2 border-gray-900 dark:border-gray-100 border-t-transparent rounded-full mb-4"></div>
                <p className="text-gray-500 dark:text-gray-400">Loading accounts...</p>
              </div>
            ) : error ? (
              <div className="text-center py-20">
                <div className="text-red-600 dark:text-red-300 mb-2">Failed to load accounts</div>
                <p className="text-sm text-gray-500 dark:text-gray-400">{error}</p>
              </div>
            ) : accounts.length === 0 ? (
              <div className="text-center py-20">
                <div className="h-16 w-16 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center mx-auto mb-4">
                  <span className="text-3xl">👤</span>
                </div>
                <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-2">
                  No accounts yet
                </h2>
                <p className="text-gray-500 dark:text-gray-400 mb-6">
                  Add your first Codex account to get started
                </p>
                <button
                  onClick={() => setIsAddModalOpen(true)}
                  className="px-6 py-3 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
                >
                  Add Account
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                {hasNoMatchingAccounts && (
                  <div className="rounded-2xl border border-dashed border-gray-300 px-6 py-12 text-center dark:border-gray-700">
                    <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                      No matching accounts
                    </h2>
                    <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                      Try a different account name or email address.
                    </p>
                  </div>
                )}

                {isAccountSearchEnabled && isAccountSearchOpen && (
                  <div className="relative w-full">
                    <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-gray-400 dark:text-gray-500">
                      <svg
                        className="h-4 w-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        aria-hidden="true"
                      >
                        <circle cx="11" cy="11" r="7" />
                        <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                      </svg>
                    </span>
                    <input
                      type="search"
                      value={accountSearchQuery}
                      onChange={(event) => setAccountSearchQuery(event.target.value)}
                      placeholder="Search accounts by name or email"
                      aria-label="Search accounts"
                      autoFocus
                      className="w-full rounded-xl border border-gray-300 bg-white py-2.5 pl-10 pr-10 text-sm text-gray-900 shadow-sm transition-colors placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-200 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:border-gray-600 dark:focus:ring-gray-800"
                    />
                    {accountSearchQuery.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setAccountSearchQuery("")}
                        aria-label="Clear account search"
                        className="absolute inset-y-0 right-2 flex items-center px-2 text-gray-400 transition-colors hover:text-gray-700 dark:text-gray-500 dark:hover:text-gray-200"
                      >
                        <svg
                          className="h-4 w-4"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          aria-hidden="true"
                        >
                          <path d="m8 8 8 8M16 8l-8 8" strokeLinecap="round" />
                        </svg>
                      </button>
                    )}
                  </div>
                )}

                {/* Active Account */}
                {activeAccount &&
                  matchesAccountSearch(activeAccount, normalizedAccountSearchQuery) && (
                    <section>
                      <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-4">
                        Active Account
                      </h2>
                      <AccountCard
                        account={activeAccount}
                        onCompare={() => setCompareOpen(true)}
                        statsRefreshVersion={statsRefreshVersions[activeAccount.id] ?? 0}
                        onSwitch={(force) => void handleSwitch(activeAccount.id, force)}
                        onWarmup={() =>
                          handleWarmupAccount(activeAccount.id, activeAccount.name)
                        }
                        onDelete={() => handleDelete(activeAccount.id)}
                        onRefresh={() =>
                          refreshSingleUsage(activeAccount.id, { refreshMetadata: true })
                        }
                        onRelogin={() => setReloginAccountId(activeAccount.id)}
                        onRename={(newName) => renameAccount(activeAccount.id, newName)}
                        switching={switchingId === activeAccount.id}
                        codexRunning={hasRunningProcesses ?? false}
                        warmingUp={
                          isWarmingAll ||
                          warmingUpId === activeAccount.id ||
                          autoWarmupRunningIds.has(activeAccount.id)
                        }
                        masked={maskedAccounts.has(activeAccount.id)}
                        onToggleMask={() => toggleMask(activeAccount.id)}
                        autoWarmupEnabled={
                          autoWarmupAllEnabled || autoWarmupAccountIds.has(activeAccount.id)
                        }
                        autoWarmupManagedByAll={autoWarmupAllEnabled}
                        autoWarmupLabel={getAutoWarmupLabel(
                          activeAccount.usage,
                          autoWarmupAllEnabled || autoWarmupAccountIds.has(activeAccount.id),
                          autoWarmupRunningIds.has(activeAccount.id)
                        )}
                        onToggleAutoWarmup={() => toggleAutoWarmupAccount(activeAccount.id)}
                      />
                    </section>
                  )}

                {/* Other Accounts */}
                {visibleOtherAccounts.length > 0 && (
                  <section>
                    <div className="flex items-center justify-between gap-3 mb-4">
                      <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                        Other Accounts ({
                          normalizedAccountSearchQuery
                            ? `${visibleOtherAccounts.length} of ${otherAccounts.length}`
                            : otherAccounts.length
                        })
                      </h2>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-500 dark:text-gray-400">Sort</span>
                        <div className="relative" ref={sortMenuRef}>
                          <button
                            onClick={() => setIsSortMenuOpen((prev) => !prev)}
                            className="flex items-center gap-2 pl-3 pr-2.5 py-2 rounded-xl border border-gray-300 dark:border-gray-700 bg-gradient-to-b from-white to-gray-50 dark:from-gray-900 dark:to-gray-800 text-xs sm:text-sm font-medium text-gray-700 dark:text-gray-200 shadow-sm hover:border-gray-400 dark:hover:border-gray-600 transition-all focus:outline-none focus:ring-2 focus:ring-gray-300 dark:focus:ring-gray-600"
                          >
                            <span>
                              {otherAccountsSort === "availability" && "Availability & plan priority"}
                              {otherAccountsSort === "deadline_asc" && "Reset: earliest to latest"}
                              {otherAccountsSort === "deadline_desc" && "Reset: latest to earliest"}
                              {otherAccountsSort === "remaining_desc" && "% remaining: high → low"}
                              {otherAccountsSort === "remaining_asc" && "% remaining: low → high"}
                              {otherAccountsSort === "subscription_asc" && "Expiry: earliest to latest"}
                              {otherAccountsSort === "subscription_desc" && "Expiry: latest to earliest"}
                            </span>
                            <svg className={`h-4 w-4 shrink-0 transition-transform ${isSortMenuOpen ? "rotate-180" : ""}`} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M6 8l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </button>
                          {isSortMenuOpen && (
                            <div className="absolute right-0 z-30 mt-1 w-56 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg py-1 text-sm">
                              {(
                                [
                                  { value: "availability",       label: "Availability & plan priority" },
                                  { value: "deadline_asc",       label: "Reset: earliest to latest" },
                                  { value: "deadline_desc",      label: "Reset: latest to earliest" },
                                  { value: "remaining_desc",     label: "% remaining: high → low" },
                                  { value: "remaining_asc",      label: "% remaining: low → high" },
                                  { value: "subscription_asc",   label: "Expiry: earliest to latest" },
                                  { value: "subscription_desc",  label: "Expiry: latest to earliest" },
                                ] as const
                              ).map((opt) => (
                                <button
                                  key={opt.value}
                                  onClick={() => {
                                    setOtherAccountsSort(opt.value);
                                    setIsSortMenuOpen(false);
                                  }}
                                  className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs font-medium transition-colors hover:bg-gray-100 dark:hover:bg-gray-800 ${
                                    otherAccountsSort === opt.value
                                      ? "text-gray-900 dark:text-gray-100"
                                      : "text-gray-600 dark:text-gray-400"
                                  }`}
                                >
                                  {opt.label}
                                  {otherAccountsSort === opt.value && (
                                    <svg className="h-3.5 w-3.5 shrink-0 text-gray-900 dark:text-gray-100" viewBox="0 0 20 20" fill="currentColor">
                                      <path fillRule="evenodd" d="M16.7 5.3a1 1 0 010 1.4l-7.5 7.5a1 1 0 01-1.4 0L3.3 9.7a1 1 0 011.4-1.4l3.3 3.3 6.8-6.8a1 1 0 011.4 0z" clipRule="evenodd" />
                                    </svg>
                                  )}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {visibleOtherAccounts.map((account) => (
                        <AccountCard
                          key={account.id}
                          account={account}
                          statsRefreshVersion={statsRefreshVersions[account.id] ?? 0}
                          onSwitch={(force) => void handleSwitch(account.id, force)}
                          onWarmup={() => handleWarmupAccount(account.id, account.name)}
                          onDelete={() => handleDelete(account.id)}
                          onRefresh={() =>
                            refreshSingleUsage(account.id, { refreshMetadata: true })
                          }
                          onRelogin={() => setReloginAccountId(account.id)}
                          onRename={(newName) => renameAccount(account.id, newName)}
                          switching={switchingId === account.id}
                          codexRunning={hasRunningProcesses ?? false}
                          warmingUp={
                            isWarmingAll ||
                            warmingUpId === account.id ||
                            autoWarmupRunningIds.has(account.id)
                          }
                          masked={maskedAccounts.has(account.id)}
                          onToggleMask={() => toggleMask(account.id)}
                          autoWarmupEnabled={
                            autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id)
                          }
                          autoWarmupManagedByAll={autoWarmupAllEnabled}
                          autoWarmupLabel={getAutoWarmupLabel(
                            account.usage,
                            autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id),
                            autoWarmupRunningIds.has(account.id)
                          )}
                          onToggleAutoWarmup={() => toggleAutoWarmupAccount(account.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}
              </div>
            )}
          </section>
          <div className="min-w-0 xl:space-y-8">
            <ClaudeAccounts autoEnabled={claudeAutoEnabled} onAutoStatus={setClaudeAutoStatus} />
            <AntigravityAccounts autoEnabled={agyAutoEnabled} onAutoStatus={setAgyAutoStatus} />
          </div>
        </div>
      </main>

      {/* Refresh Success Toast */}
      {refreshSuccess && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 px-4 py-3 bg-green-600 text-white rounded-lg shadow-lg text-sm flex items-center gap-2">
          <span>✓</span> Usage refreshed successfully
        </div>
      )}

      {/* Warm-up Toast */}
      {warmupToast && (
        <div
          className={`fixed bottom-20 left-1/2 -translate-x-1/2 px-4 py-3 rounded-lg shadow-lg text-sm max-w-sm whitespace-pre-wrap ${
            warmupToast.isError
              ? "bg-red-600 text-white"
              : "bg-amber-100 text-amber-900 border border-amber-300 dark:bg-amber-900/30 dark:text-amber-200 dark:border-amber-700"
          }`}
        >
          {warmupToast.message}
        </div>
      )}

      {deleteConfirmId && (
        <RemoveAccountModal
          key={deleteConfirmId}
          accountName={maskedAccounts.has(deleteConfirmId) ? "this account" : accounts.find(account => account.id === deleteConfirmId)?.name ?? "this account"}
          active={accounts.some(account => account.id === deleteConfirmId && account.is_active)}
          onRemove={() => deleteAccount(deleteConfirmId)}
          onClose={() => setDeleteConfirmId(null)}
        />
      )}

      {forceCloseConfirmOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                Force close running Codex processes?
              </h2>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                This will force close {processInfo?.count ?? 0} Codex process
                {(processInfo?.count ?? 0) === 1 ? "" : "es"} that currently
                block account switching.
              </p>
              {pendingTraySwitchAccount && (
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  After closing Codex, AI Account Switcher will switch to{" "}
                  <span className="font-medium text-gray-900 dark:text-gray-100">
                    {pendingTraySwitchAccount.name}
                  </span>
                  .
                </p>
              )}
              <p className="text-sm text-red-600 dark:text-red-300">
                Unsaved Codex work may be lost.
              </p>
            </div>
            <div className="flex justify-end gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => {
                  setPendingTraySwitchAccountId(null);
                  setForceCloseConfirmOpen(false);
                }}
                disabled={isForceClosingCodex}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  void handleForceCloseConfirm();
                }}
                disabled={isForceClosingCodex}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-red-600 hover:bg-red-700 text-white transition-colors disabled:opacity-50"
              >
                {isForceClosingCodex
                  ? "Force closing..."
                  : forceCloseConfirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {closeBehaviorPromptOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                Keep AI Account Switcher in the Dock?
              </h2>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                When the window is closed, AI Account Switcher can stay in the Dock or live only in the menu bar.
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                You can always change this later from the tray popup.
              </p>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                <input
                  type="checkbox"
                  checked={closeBehaviorDontAskAgain}
                  onChange={(event) => setCloseBehaviorDontAskAgain(event.target.checked)}
                  className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                />
                <span>Don't ask again</span>
              </label>
            </div>
            <div className="flex flex-col gap-2 p-5 border-t border-gray-100 dark:border-gray-800 sm:flex-row sm:justify-end">
              <button
                onClick={() => setCloseBehaviorPromptOpen(false)}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("show_in_dock")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                Keep in Dock
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("menu_bar_only")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
              >
                Menu Bar Only
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Account Modal */}
      <AddAccountModal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        onImportFile={importFromFile}
        onStartOAuth={startOAuthLogin}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
      />

      <AddAccountModal
        isOpen={reloginAccountId !== null}
        mode="relogin"
        accountName={accounts.find((account) => account.id === reloginAccountId)?.name}
        accountEmail={accounts.find((account) => account.id === reloginAccountId)?.email ?? undefined}
        onClose={() => setReloginAccountId(null)}
        onImportFile={importFromFile}
        onStartOAuth={() => {
          if (!reloginAccountId) throw new Error("No account selected for re-login");
          return startOAuthRelogin(reloginAccountId);
        }}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
      />

      {/* Import/Export Config Modal */}
      {isConfigModalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-2xl mx-4 shadow-xl">
            <div className="flex items-center justify-between p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {configModalMode === "slim_export" ? "Export Slim Text" : "Import Slim Text"}
              </h2>
              <button
                onClick={() => setIsConfigModalOpen(false)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
              >
                ✕
              </button>
            </div>
            <div className="p-5 space-y-4">
              {configModalMode === "slim_import" ? (
                <p className="text-sm text-amber-700 dark:text-amber-200 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-700 rounded-lg px-3 py-2">
                  Existing accounts are kept. Only missing accounts are imported.
                </p>
              ) : (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  This slim string contains account secrets. Keep it private.
                </p>
              )}
              <textarea
                value={configPayload}
                onChange={(e) => setConfigPayload(e.target.value)}
                readOnly={configModalMode === "slim_export"}
                placeholder={
                  configModalMode === "slim_export"
                    ? isExportingSlim
                      ? "Generating..."
                      : "Export string will appear here"
                    : "Paste config string here"
                }
                className="w-full h-48 px-4 py-3 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-sm text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-gray-500 focus:ring-1 focus:ring-gray-400 dark:focus:ring-gray-500 font-mono"
              />
              {configModalError && (
                <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg text-red-600 dark:text-red-300 text-sm">
                  {configModalError}
                </div>
              )}
            </div>
            <div className="flex gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => setIsConfigModalOpen(false)}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors"
              >
                Close
              </button>
              {configModalMode === "slim_export" ? (
                <button
                  onClick={async () => {
                    if (!configPayload) return;
                    try {
                      await navigator.clipboard.writeText(configPayload);
                      setConfigCopied(true);
                      setTimeout(() => setConfigCopied(false), 1500);
                    } catch {
                      setConfigModalError("Clipboard unavailable. Please copy manually.");
                    }
                  }}
                  disabled={!configPayload || isExportingSlim}
                  className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
                >
                  {configCopied ? "Copied" : "Copy String"}
                </button>
              ) : (
                <button
                  onClick={handleImportSlimText}
                  disabled={isImportingSlim}
                  className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
                >
                  {isImportingSlim ? "Importing..." : "Import Missing Accounts"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      <UpdateChecker />

    </div>
  );
}

export default App;
