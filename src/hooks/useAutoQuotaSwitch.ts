import { useEffect, useRef, useState } from "react";
import type { AccountWithUsage, UsageInfo } from "../types";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import { findAutoQuotaSwitch } from "../lib/autoQuotaSwitch";
import type { AutoQuotaPolicy } from "../lib/quotaOptions";

interface Options {
  enabled: boolean;
  policy: AutoQuotaPolicy;
  busy: boolean;
  busyReason?: string;
  accounts: AccountWithUsage[];
  onSwitch: (id: string, cancelled: () => boolean, trace: (event: string, detail?: Record<string, unknown>) => void, expectedActive: string) => Promise<boolean>;
  onError: (message: string) => void;
}

export function useAutoQuotaSwitch(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const running = useRef(false);
  const retryAfter = useRef(0);
  const recent = useRef(new Map<string, number>());
  const [switching, setSwitching] = useState(false);
  const [status, setStatus] = useState("Waiting for the next quota check.");
  useEffect(() => {
    const trace = (event: string, detail: Record<string, unknown> = {}) => {
      if (!isTauriRuntime()) return;
      void invokeBackend<void>("log_auto_quota_event", { event, detail }).catch(error =>
        console.warn("Auto-quota trace write failed:", error));
    };
    if (!options.enabled) { trace("disabled"); return; }
    let stopped = false;
    let lastCheck = 0;
    let signalPending = false;
    let nextTimerCheck = Date.now() + 30_000;
    const tick = async (trigger: "timer" | "quota_event" = "timer") => {
      if (stopped) return;
      if (running.current) { trace("check_skipped", { reason: "already_running" }); return; }
      if (latest.current.busy) { trace("check_skipped", { reason: "app_busy", busyReason: latest.current.busyReason }); return; }
      if (Date.now() < retryAfter.current) { trace("check_skipped", { reason: "cooldown", retryAfter: retryAfter.current }); return; }
      signalPending = false;
      lastCheck = Date.now();
      running.current = true;
      const activeId = latest.current.accounts.find(a => a.is_active)?.id;
      const cancelled = () => stopped || !latest.current.enabled || latest.current.busy || latest.current.accounts.find(a => a.is_active)?.id !== activeId;
      try {
        trace("check_started", { activeId, trigger, policy: options.policy });
        setStatus("Checking quota…");
        const now = Date.now();
        for (const [id, expiry] of recent.current) if (expiry <= now) recent.current.delete(id);
        let blockedReason: string | undefined;
        const decision = await findAutoQuotaSwitch({
          listAccounts: () => invokeBackend<AccountWithUsage[]>("list_accounts"),
          getCurrentLogin: () => invokeBackend<{ account: { id: string }; is_managed: boolean } | null>("get_current_codex_login"),
          getUsage: (accountId) => invokeBackend<UsageInfo>("get_usage", { accountId }),
          now: Date.now,
          cancelled,
          trace,
          blocked: reason => { blockedReason = reason; },
        }, new Set(recent.current.keys()), options.policy, trigger);
        if (cancelled()) {
          trace("check_cancelled", { activeId, stopped, enabled: latest.current.enabled, busy: latest.current.busy,
            busyReason: latest.current.busyReason,
            currentActiveId: latest.current.accounts.find(a => a.is_active)?.id });
          return;
        }
        if (!decision) {
          trace("check_finished_without_switch", { activeId });
          setStatus(blockedReason ?? "No switch needed or no suitable verified alternative. Checking every 30 seconds.");
          return;
        }
        // Back off even on failure, so a failed close/switch never becomes a loop.
        retryAfter.current = Date.now() + 60000;
        setSwitching(true);
        trace("switch_started", { activeId: decision.from.id, targetId: decision.to.id, reason: decision.reason });
        setStatus(decision.reason === "expiring_five_hour" ? "Switching to use five-hour quota before it resets…" : "Switching to the best verified alternative…");
        const switched = await latest.current.onSwitch(decision.to.id, cancelled, trace, decision.from.id);
        trace("switch_finished", { activeId: decision.from.id, targetId: decision.to.id, switched });
        if (switched) {
          recent.current.set(decision.from.id, Date.now() + 5 * 60000);
          setStatus("Account selection updated. Check the activation notice for daemon verification and session resume status. Cooling down for one minute.");
        } else {
          retryAfter.current = Date.now() + 5 * 60000;
          setStatus("Switch could not complete. Will retry after five minutes.");
        }
      } catch (error) {
        trace("check_failed", { activeId, error: error instanceof Error ? error.message : String(error) });
        retryAfter.current = Date.now() + 60000;
        if (!stopped) {
          setStatus("Quota check failed. Will retry after one minute.");
          latest.current.onError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        running.current = false;
        setSwitching(false);
      }
    };
    void tick();
    const timer = window.setInterval(() => {
      nextTimerCheck = Date.now() + 30_000;
      void tick();
    }, 30_000);
    let signalTimer: number | undefined;
    let cursor: number | null = null;
    const pollSignal = async () => {
      let delay = 30_000;
      try {
        const signal: { cursor: number; changed: boolean } | null =
          await invokeBackend("read_codex_quota_signal", { after: cursor });
        if (stopped) return;
        if (signal) {
          cursor = signal.cursor;
          delay = 3000;
          signalPending ||= signal.changed;
          if (signalPending && Date.now() - lastCheck >= 10_000 && nextTimerCheck - Date.now() > 3000 && !running.current &&
              !latest.current.busy && Date.now() >= retryAfter.current) {
            void tick("quota_event");
          }
        }
      } catch { /* Older installations and unavailable diagnostics use the regular timer. */ }
      if (!stopped) signalTimer = window.setTimeout(pollSignal, delay);
    };
    if (isTauriRuntime()) void pollSignal();
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearTimeout(signalTimer);
    };
  }, [options.enabled, options.policy.useExpiringFiveHourQuota, options.policy.leadMinutes]);
  return { switching, status };
}
