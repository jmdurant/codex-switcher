import { sortProviderAccounts, agySortWindows, type AccountSort } from "../lib/providerAccountSort";
import { ProviderAccountSettings } from "./ProviderAccountSettings";
import { ProviderWarmup } from "./ProviderWarmup";
import { agyWarmupWindow } from "../lib/providerWarmup";
import { ProviderSwitchDialog } from "./ProviderSwitchDialog";
import { useCallback, useEffect, useState } from "react";
import type { AgyQuotaGroup, AgyUsageInfo, AntigravityAccountInfo, AntigravityUsageInfo } from "../types";
import { useProviderAutoSwitch } from "../hooks/useProviderAutoSwitch";
import { ProviderResumePending, useProviderIdeResume, type ProviderSwitchOutcome } from "../hooks/useProviderIdeResume";
import { useProviderTrayAction } from "../hooks/useProviderTrayAction";
import {
  completeIdeResume,
  invokeBackend,
  isTauriRuntime,
  prepareIdeResume,
} from "../lib/platform";

const HIDDEN_MODELS_STORAGE_KEY = "antigravity-hidden-model-ids";

interface AntigravityProcessInfo {
  count: number;
  can_switch: boolean;
  process_names: string[];
}

interface KillAntigravityProcessesResult {
  targeted_count: number;
  killed_process_names: string[];
  failed_process_names: string[];
}

function readHiddenModelIds(): Set<string> {
  try {
    const value = JSON.parse(window.localStorage.getItem(HIDDEN_MODELS_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function formatCredits(value: number | null): string {
  return value === null ? "--" : new Intl.NumberFormat().format(value);
}

function formatModelReset(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function AgyQuota({ title, group }: { title: string; group: AgyQuotaGroup | null }) {
  const windows = [{ label: "5-hour", value: group?.five_hour }, { label: "Weekly", value: group?.weekly }];
  return (
    <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
      <h4 className="mb-2 text-sm font-medium text-gray-900 dark:text-gray-100">{title}</h4>
      <div className="space-y-3">
        {windows.map(({ label, value }) => {
          const expired = value?.reset_at && Date.parse(value.reset_at) <= Date.now();
          const percent = expired ? undefined : value?.remaining_percent;
          const reset = formatModelReset(value?.reset_at ?? null);
          return <div key={label} className="text-xs text-gray-600 dark:text-gray-300">
            <div className="flex items-baseline justify-between gap-2">
              <span>{label}</span>
              <span className="font-medium tabular-nums">{percent === undefined ? "Unavailable" : `${percent}% left`}</span>
            </div>
            {percent !== undefined && <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
              <div className={`h-full ${percent <= 10 ? "bg-red-500" : percent <= 30 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${percent}%` }} />
            </div>}
            {reset && !expired && <p className="mt-1 text-gray-500 dark:text-gray-400">Resets {reset}</p>}
          </div>;
        })}
      </div>
    </div>
  );
}

interface SavedAgyQuota {
  usage: AgyUsageInfo;
  reported_at: string;
}

function SavedAgyQuotaView({ accountId, refresh, report, onReport }: {
  accountId: string;
  refresh: number;
  report?: SavedAgyQuota | null;
  onReport: (id: string, report: SavedAgyQuota | null) => void;
}) {
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    let stopped = false;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const next = await invokeBackend<SavedAgyQuota | null>("get_saved_agy_quota", { accountId });
        if (!stopped) onReport(accountId, next);
      } catch { /* Keep the last successful reading if a refresh fails. */ }
      finally {
        pending = false;
        if (!stopped) setChecking(false);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [accountId, refresh, onReport]);
  return <div className="my-2">
    {report ? <>
      <div className="grid gap-2 sm:grid-cols-2">
        <AgyQuota title="Gemini models" group={report.usage.gemini} />
        <AgyQuota title="Claude and GPT models" group={report.usage.claude_and_gpt} />
      </div>
      <p className="mt-2 text-[11px] text-gray-500">Last reported {new Date(report.reported_at).toLocaleString()}</p>
    </> : <p className="text-xs text-gray-500">{checking ? "Checking saved quota…" : "No 5-hour or weekly quota report for this login yet."}</p>}
  </div>;
}

function compareModelVersions(left: string, right: string): number {
  const leftParts = left.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const rightParts = right.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.localeCompare(right);
}

function defaultVisibleModelIds(models: AntigravityUsageInfo["models"]): Set<string> {
  const groups = ["argon", "flash", "pro", "claude"];
  return new Set(
    groups.flatMap((group) => {
      const matches = models.filter((model) => model.label.toLowerCase().includes(group));
      if (matches.length === 0) return [];
      const latest = matches.reduce((current, candidate) =>
        compareModelVersions(candidate.label, current.label) > 0 ? candidate : current
      );
      return [latest.model_id];
    })
  );
}

export function AntigravityAccounts({ confirmAccountSwitch, autoEnabled, onAutoStatus, sort }: {
  confirmAccountSwitch: boolean;
  sort: AccountSort;
  autoEnabled: boolean;
  onAutoStatus: (result: { checking: boolean; status: string | null }) => void;
}) {
  const [accounts, setAccounts] = useState<AntigravityAccountInfo[]>([]);
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(true);
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [usage, setUsage] = useState<AntigravityUsageInfo | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<string | null>(null);
  const [hiddenModelIds, setHiddenModelIds] = useState<Set<string>>(readHiddenModelIds);
  const [forceCloseCandidate, setForceCloseCandidate] = useState<string | null>(null);
  const [processInfo, setProcessInfo] = useState<AntigravityProcessInfo | null>(null);
  const [forceClosing, setForceClosing] = useState(false);
  const [modelSelectionInitialized, setModelSelectionInitialized] = useState(
    () => window.localStorage.getItem(HIDDEN_MODELS_STORAGE_KEY) !== null
  );

  const loadAccounts = useCallback(async () => {
    try {
      setError(null);
      setAccounts(await invokeBackend<AntigravityAccountInfo[]>("list_antigravity_accounts"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  const refreshUsage = useCallback(async () => {
    try {
      setRefreshingUsage(true);
      setUsageError(null);
      setUsage(await invokeBackend<AntigravityUsageInfo>("get_antigravity_usage"));
    } catch (err) {
      setUsage(null);
      setUsageError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingUsage(false);
    }
  }, []);

  useEffect(() => {
    void refreshUsage();
    const timer = window.setInterval(() => void refreshUsage(), 60_000);
    return () => window.clearInterval(timer);
  }, [refreshUsage]);

  useEffect(() => {
    if (!usage?.models.length || modelSelectionInitialized) return;

    const visibleIds = defaultVisibleModelIds(usage.models);
    const hiddenIds = usage.models
      .filter((model) => !visibleIds.has(model.model_id))
      .map((model) => model.model_id);
    setHiddenModelIds(new Set(hiddenIds));
    window.localStorage.setItem(HIDDEN_MODELS_STORAGE_KEY, JSON.stringify(hiddenIds));
    setModelSelectionInitialized(true);
  }, [modelSelectionInitialized, usage]);

  const toggleModelVisibility = (modelId: string) => {
    setHiddenModelIds((current) => {
      const next = new Set(current);
      if (next.has(modelId)) {
        next.delete(modelId);
      } else {
        next.add(modelId);
      }
      window.localStorage.setItem(HIDDEN_MODELS_STORAGE_KEY, JSON.stringify(Array.from(next)));
      setModelSelectionInitialized(true);
      return next;
    });
  };

  const visibleModels = usage?.models.filter((model) => !hiddenModelIds.has(model.model_id)) ?? [];

  const [savedReports, setSavedReports] = useState<Record<string, SavedAgyQuota | null>>({});
  const onReport = useCallback((id: string, report: SavedAgyQuota | null) => {
    setSavedReports(previous => ({ ...previous, [id]: report }));
  }, []);
  const agyAccounts = accounts.filter((account) => account.agy_cli);
  const agyAccountId = agyAccounts.find((account) => account.is_active)?.id ?? null;
  const [agyUsage, setAgyUsage] = useState<{ reportedAt: number; accountId: string | null; usage: AgyUsageInfo } | null>(null);
  const [agyUsageError, setAgyUsageError] = useState<string | null>(null);
  const [refreshingAgy, setRefreshingAgy] = useState(false);
  const [agyRefresh, setAgyRefresh] = useState(0);
  const agyResume = useProviderIdeResume("agy", confirmAccountSwitch);
  const auto = useProviderAutoSwitch(
    autoEnabled,
    isTauriRuntime() && agyAccounts.length >= 2,
    capturing || workingId !== null || forceCloseCandidate !== null || deleteCandidate !== null || agyResume.pendingManual,
    async () => {
      const result = await agyResume.run("auto", () => invokeBackend<ProviderSwitchOutcome>("auto_switch_agy_account"));
      await loadAccounts();
      return result;
    },
  );
  useEffect(() => {
    onAutoStatus({ checking: auto.checking, status: auto.status });
  }, [auto.checking, auto.status, onAutoStatus]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let stopped = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      setRefreshingAgy(true);
      try {
        const usage = await invokeBackend<AgyUsageInfo>("get_agy_usage");
        if (!stopped) {
          setAgyUsage({ reportedAt: Date.now(), accountId: agyAccountId, usage });
          setAgyUsageError(null);
        }
      } catch (err) {
        if (!stopped) {
          setAgyUsage(null);
          setAgyUsageError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        pending = false;
        if (!stopped) setRefreshingAgy(false);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [agyAccountId, agyRefresh]);
  const currentAgyUsage = agyUsage?.accountId === agyAccountId ? agyUsage.usage : null;

  const capture = async (agy: boolean, signIn = false) => {
    if (auto.checking) return;
    try {
      setCapturing(true);
      setError(null);
      setNotice(signIn ? "Sign in to your other Google account in the terminal, then exit agy to save it. Follow the instructions in that terminal." : null);
      if (agyResume.pendingManual) await agyResume.cancel();
      if (signIn) {
        await invokeBackend("add_provider_account", { provider: "agy" });
        setNotice("agy account added.");
      } else {
        await invokeBackend("capture_current_antigravity_account", { name: name.trim(), agy });
        setName("");
      }
      await loadAccounts();
      if (agy) setAgyRefresh((count) => count + 1);
    } catch (err) {
      if (signIn) {
        await loadAccounts();
        setAgyRefresh((count) => count + 1);
        setNotice(null);
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCapturing(false);
    }
  };

  const switchAccount = async (accountId: string, force = false): Promise<boolean> => {
    if (auto.checking) return false;
    const switchingAgy = agyAccounts.some((account) => account.id === accountId);
    try {
      setWorkingId(accountId);
      setError(null);
      setNotice(null);
      if (switchingAgy) {
        const result = await agyResume.run(accountId, async () => {
          await invokeBackend("switch_antigravity_account", { accountId, force });
          return { state: "switched", message: "agy account switched." };
        });
        setAgyUsage(null);
        setAgyUsageError(null);
        setNotice(result);
      } else {
        await invokeBackend("switch_antigravity_account", { accountId, force });
        setNotice("Antigravity IDE profile switched.");
      }
      await loadAccounts();
      if (switchingAgy) setAgyRefresh((count) => count + 1);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ProviderResumePending) {
        setNotice(err.message);
      } else if (!force && message.includes("before switching the Antigravity account")) {
        try {
          setProcessInfo(await invokeBackend<AntigravityProcessInfo>("check_antigravity_processes"));
          setForceCloseCandidate(accountId);
        } catch {
          setError(message);
        }
      } else {
        setError(message);
      }
      return false;
    } finally {
      setWorkingId(null);
    }
  };

  const forceCloseAndSwitch = async () => {
    const accountId = forceCloseCandidate;
    if (!accountId) return;

    const ideResume = await prepareIdeResume("agy");
    let processesClosed = false;

    try {
      setForceClosing(true);
      setError(null);
      const result = await invokeBackend<KillAntigravityProcessesResult>("kill_antigravity_processes");
      if (result.failed_process_names.length > 0) {
        setError(`Could not close ${result.failed_process_names.join(", ")}.`);
        return;
      }
      const latest = await invokeBackend<AntigravityProcessInfo>("check_antigravity_processes");
      if (!latest.can_switch) {
        setProcessInfo(latest);
        setError("Antigravity processes are still running.");
        return;
      }
      processesClosed = true;
      await switchAccount(accountId, true);
      setForceCloseCandidate(null);
      setProcessInfo(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      await completeIdeResume(ideResume, processesClosed);
      setForceClosing(false);
    }
  };

  const deleteAccount = async (accountId: string) => {
    if (auto.checking) return;
    if (deleteCandidate !== accountId) {
      setDeleteCandidate(accountId);
      return;
    }

    try {
      setWorkingId(accountId);
      setError(null);
      setNotice(null);
      if (agyResume.pendingManual) await agyResume.cancel();
      await invokeBackend("delete_antigravity_account", { accountId });
      setDeleteCandidate(null);
      await loadAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkingId(null);
    }
  };

  useProviderTrayAction("agy", "antigravity-accounts", (id) => {
    if (!capturing && workingId === null && agyAccounts.some((account) => account.id === id)) void switchAccount(id);
  }, loadAccounts);

  if (!isTauriRuntime()) return null;

  const currentAgyAccount = currentAgyUsage?.email
    ? agyAccounts.find(account => account.email?.toLowerCase() === currentAgyUsage.email?.toLowerCase())
    : agyAccounts.find(account => account.is_active);
  const currentIdeProfile = accounts.find(account => !account.agy_cli && account.is_active);
  const removeControl = (id: string) => (
              <button
                onClick={() => void deleteAccount(id)}
                disabled={workingId !== null || auto.checking}
                className="rounded-lg px-2 py-1.5 text-sm font-medium text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/30"
              >
                {deleteCandidate === id ? "Confirm remove" : "Remove"}
              </button>
  );
  const now = Date.now();
  const accountGroups = [
    { title: "", accounts: sortProviderAccounts(agyAccounts.filter(account => account.id !== currentAgyAccount?.id), sort, account => agySortWindows(savedReports[account.id]?.usage, now)) },
    { title: "Saved Antigravity IDE profiles", accounts: accounts.filter((account) => !account.agy_cli && !account.is_active) },
  ];

  return (
    <section id="antigravity-accounts" className="min-w-0 border-t border-gray-200 pt-2 xl:border-t-0 xl:pt-0 dark:border-gray-800">
      <div className="flex flex-col gap-4">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Antigravity / Gemini</h2>
      </div>

      <div className={`mt-1 rounded-xl border bg-white px-5 py-3 shadow-sm dark:bg-gray-900 ${currentAgyUsage?.email || currentAgyAccount ? "border-emerald-400" : "border-gray-200 dark:border-gray-700"}`}>
        <div className="mb-2 flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Subscription usage</h3>
            <p className="mt-1 break-all text-xs text-gray-500 dark:text-gray-400">
              Current CLI login{currentAgyUsage?.email ? " · " + currentAgyUsage.email : currentAgyAccount ? " · Last selected " + (currentAgyAccount.email ?? currentAgyAccount.name) : ""}
            </p>
          </div>
          <ProviderAccountSettings provider="agy" onClose={() => setDeleteCandidate(id => id === currentAgyAccount?.id ? null : id)}>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-label="agy account name (optional)"
              placeholder="Account name"
              className="min-w-20 flex-1 rounded-lg border border-gray-300 bg-white px-2 py-2 text-xs 2xl:px-3 2xl:text-sm text-gray-900 outline-none focus:border-gray-500 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
            />
            <button
              onClick={() => void capture(true)}
              disabled={capturing || auto.checking}
              className="shrink-0 rounded-lg bg-gray-900 px-2 py-2 text-xs 2xl:px-3 2xl:text-sm font-medium text-white transition-colors hover:bg-gray-800 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
            >
              {capturing ? "Capturing..." : "Capture agy"}
            </button>
            <button
              onClick={() => void capture(true, true)}
              disabled={capturing || workingId !== null || auto.checking}
              className="shrink-0 rounded-lg border border-gray-300 px-2 py-2 text-xs 2xl:px-3 2xl:text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Add agy account
            </button>
            <button
              onClick={() => void capture(false)}
              disabled={capturing || auto.checking}
              className="shrink-0 rounded-lg border border-gray-300 px-2 py-2 text-xs 2xl:px-3 2xl:text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Capture IDE
            </button>
            <button onClick={() => setAgyRefresh((count) => count + 1)} disabled={refreshingAgy}
              className="rounded-md border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800">
              {refreshingAgy ? "Refreshing…" : "Refresh"}
            </button>
            {currentAgyAccount && <ProviderWarmup key={currentAgyAccount.id} provider="agy" id={currentAgyAccount.id} disabled={capturing || !!workingId || auto.checking}
              getWindow={() => agyWarmupWindow(currentAgyUsage?.gemini, agyUsage?.reportedAt ?? 0)} />}
            {currentAgyAccount && removeControl(currentAgyAccount.id)}
          </ProviderAccountSettings>
        </div>
        {currentAgyUsage ? <div className="grid gap-3 sm:grid-cols-2">
          <AgyQuota title="Gemini models" group={currentAgyUsage.gemini} />
          <AgyQuota title="Claude and GPT models" group={currentAgyUsage.claude_and_gpt} />
        </div> : <p role="status" className="text-sm text-gray-500 dark:text-gray-400">
          {refreshingAgy ? "Checking agy quota…" : agyUsageError ?? "Quota is unavailable."}
        </p>}
        {!loading && agyAccounts.length < 2 && (
          <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
            {agyAccounts.length === 0
              ? "To switch this CLI login, use Settings → Capture agy for each Google account while signed in to agy."
              : "Sign in to your other Google account in agy and choose Settings → Capture agy to make it available for switching."}
          </p>
        )}
      </div>

      {(usage || currentIdeProfile) && <div className="mt-2 rounded-xl border border-emerald-400 bg-white px-5 py-3 shadow-sm dark:bg-gray-900">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-2 w-2 rounded-full bg-green-500" />
              <div className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                Antigravity desktop
              </div>
            </div>
            <div className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              {[currentIdeProfile?.name, usage?.plan_name].filter(Boolean).join(" · ") || "Live model quota"}
            </div>
          </div>
          <button
            onClick={() => void refreshUsage()}
            disabled={refreshingUsage}
            className="rounded-md border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
          >
            {refreshingUsage ? "Refreshing..." : "Refresh"}
          </button>
        </div>
        {usage && (usage.prompt_credits_monthly !== null || usage.flow_credits_monthly !== null) && (
          <div className="mb-3 grid grid-cols-2 gap-2">
            {usage.prompt_credits_monthly !== null && (
              <div className="rounded-md bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
                <div className="text-xs text-gray-500 dark:text-gray-400">Monthly prompt credits</div>
                <div className="mt-0.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
                  {formatCredits(usage.prompt_credits_available)} <span className="font-normal text-gray-400">/ {formatCredits(usage.prompt_credits_monthly)}</span>
                </div>
              </div>
            )}
            {usage.flow_credits_monthly !== null && (
              <div className="rounded-md bg-gray-50 px-3 py-2 dark:bg-gray-800/70">
                <div className="text-xs text-gray-500 dark:text-gray-400">Monthly flow credits</div>
                <div className="mt-0.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
                  {formatCredits(usage.flow_credits_available)} <span className="font-normal text-gray-400">/ {formatCredits(usage.flow_credits_monthly)}</span>
                </div>
              </div>
            )}
          </div>
        )}
        {usage?.models.length ? (
          <>
          <details className="mb-3">
            <summary className="cursor-pointer text-xs font-medium text-gray-500 dark:text-gray-400">
              Choose displayed models ({visibleModels.length} of {usage.models.length})
            </summary>
            <div className="mt-2 grid gap-1 sm:grid-cols-2">
              {usage.models.map((model) => (
                <label key={model.model_id} className="flex min-w-0 items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                  <input
                    type="checkbox"
                    checked={!hiddenModelIds.has(model.model_id)}
                    onChange={() => toggleModelVisibility(model.model_id)}
                    className="h-3.5 w-3.5 accent-gray-900 dark:accent-gray-100"
                  />
                  <span className="truncate">{model.label}</span>
                </label>
              ))}
            </div>
          </details>
          <div className="space-y-2">
            {visibleModels.map((model) => (
              <div key={`${model.model_id}-${model.label}`} className="grid grid-cols-[minmax(0,1fr)_3rem] items-center gap-3 text-xs">
                <div className="min-w-0">
                  <div className="mb-1 flex justify-between gap-2 text-gray-600 dark:text-gray-300">
                    <span className="truncate">{model.label}</span>
                    {formatModelReset(model.reset_at) && <span className="shrink-0 text-gray-400 dark:text-gray-500">resets {formatModelReset(model.reset_at)}</span>}
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                    <div className="h-full bg-emerald-500" style={{ width: `${model.remaining_percent}%` }} />
                  </div>
                </div>
                <span className="text-right font-medium text-gray-700 dark:text-gray-200">{Math.round(model.remaining_percent)}%</span>
              </div>
            ))}
            {visibleModels.length === 0 && <p className="text-xs text-gray-500 dark:text-gray-400">No models selected.</p>}
          </div>
          </>
        ) : usageError ? (
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">Open Antigravity desktop to load live quota.</p>
        ) : (
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">No model quota is available from the current Antigravity session.</p>
        )}
        {currentIdeProfile && removeControl(currentIdeProfile.id)}
      </div>}

      {notice && <p role="status" className="mt-2 text-sm text-emerald-700 dark:text-emerald-400">{notice}</p>}
      {error && (
        <p className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          {error}
        </p>
      )}

      {!loading && accounts.length === 0 && !error && (
        <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
          No Antigravity sessions captured yet.
        </p>
      )}

      {accountGroups.filter((group) => group.accounts.length > 0).map((group) => (
        <div key={group.title} className="mt-2 space-y-2">
          {group.title && <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{group.title}</h3>}
          {group.accounts.map((account) => (
            <div key={account.id} className="rounded-xl border border-gray-200 bg-white px-5 py-3 transition-all duration-200 hover:border-gray-300 dark:border-gray-700 dark:bg-gray-900 dark:hover:border-gray-600">
              <div className={account.agy_cli ? "flex flex-wrap items-center justify-between gap-2" : undefined}>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{account.name}</p>
                  {account.email && account.email !== account.name && <p className="truncate text-xs text-gray-500 dark:text-gray-400">{account.email}</p>}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => void switchAccount(account.id)}
                    disabled={workingId !== null || capturing || auto.checking}
                    className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
                  >
                    {workingId === account.id ? "Switching..." : account.agy_cli ? "Switch" : "Switch IDE"}
                  </button>
                  {account.agy_cli ? <ProviderAccountSettings provider={account.name + " (agy)"} onClose={() => setDeleteCandidate(id => id === account.id ? null : id)}>
                    {account.can_warm_inactive && <ProviderWarmup provider="agy" id={account.id}
                      getWindow={() => agyWarmupWindow(savedReports[account.id]?.usage.gemini, Date.parse(savedReports[account.id]?.reported_at ?? ""))} />}
                    {removeControl(account.id)}
                  </ProviderAccountSettings> : removeControl(account.id)}
                </div>
              </div>
              {account.agy_cli && <SavedAgyQuotaView onReport={onReport} accountId={account.id} refresh={agyRefresh} report={savedReports[account.id]} />}
            </div>
          ))}
        </div>
      ))}

      {agyResume.confirmTarget && <ProviderSwitchDialog provider="agy"
        account={agyAccounts?.find(a => a.id === agyResume.confirmTarget)?.name}
        cancel={agyResume.dismiss} confirm={() => agyResume.confirm(id => void switchAccount(id))} />}
      {forceCloseCandidate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="mx-4 w-full max-w-md rounded-2xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900">
            <div className="border-b border-gray-100 p-5 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                Close Antigravity before switching?
              </h2>
            </div>
            <div className="space-y-3 p-5 text-sm text-gray-600 dark:text-gray-300">
              <p>
                This will force close {processInfo?.count ?? 0} Antigravity or agy process{(processInfo?.count ?? 0) === 1 ? "" : "es"} before switching accounts.
              </p>
              {processInfo?.process_names.length ? (
                <p className="text-xs text-gray-500 dark:text-gray-400">{processInfo.process_names.join(", ")}</p>
              ) : null}
              <p className="text-red-600 dark:text-red-300">Unsaved desktop work or CLI output may be lost.</p>
            </div>
            <div className="flex justify-end gap-3 border-t border-gray-100 p-5 dark:border-gray-800">
              <button
                onClick={() => {
                  setForceCloseCandidate(null);
                  setProcessInfo(null);
                }}
                disabled={forceClosing}
                className="rounded-lg bg-gray-100 px-4 py-2.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Cancel
              </button>
              <button
                onClick={() => void forceCloseAndSwitch()}
                disabled={forceClosing}
                className="rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
              >
                {forceClosing ? "Closing..." : "Close & Switch"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
