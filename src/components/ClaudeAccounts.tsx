import type { ReactNode } from "react";
import { sortProviderAccounts, claudeSortWindows, type AccountSort } from "../lib/providerAccountSort";
import { ProviderAccountSettings } from "./ProviderAccountSettings";
import { ProviderWarmup } from "./ProviderWarmup";
import { claudeWarmupWindow } from "../lib/providerWarmup";
import { claudeWindowRemaining } from "../lib/claudeQuota";
import { ProviderSwitchDialog } from "./ProviderSwitchDialog";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ClaudeState, ClaudeUsage } from "../types";
import { invokeBackend, isMacOs, isTauriRuntime, openExternalUrl } from "../lib/platform";
import { useProviderAutoSwitch } from "../hooks/useProviderAutoSwitch";
import { ProviderResumePending, useProviderIdeResume, type ProviderSwitchOutcome } from "../hooks/useProviderIdeResume";
import { useProviderTrayAction } from "../hooks/useProviderTrayAction";

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function ClaudeUsageView({ usage, inactive = false }: { usage: ClaudeUsage; inactive?: boolean }) {
  const windows = [{ label: "5-hour", value: usage.five_hour }, { label: "Weekly", value: usage.seven_day }];
  return <div className="space-y-2">
    {windows.map(({ label, value }) => {
      const quota = claudeWindowRemaining(value, inactive && label === "5-hour");
      if (!value || !quota) return <p key={label} className="flex justify-between text-xs text-gray-500"><span>{label}</span><span>Unavailable</span></p>;
      const { estimated, remaining } = quota;
      return <div key={label}>
        <div className="flex justify-between gap-2 text-xs text-gray-600 dark:text-gray-300">
          <span>{label}</span><span>{Math.round(remaining)}% left{estimated ? " (estimated)" : ""}</span>
        </div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800">
          <div className={`h-full rounded-full ${remaining <= 10 ? "bg-red-500" : remaining <= 30 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${remaining}%` }} />
        </div>
        <p className="mt-1 text-[11px] text-gray-500">{estimated ? "Scheduled reset passed" : "Resets"} {new Date(value.resets_at * 1000).toLocaleString()}</p>
      </div>;
    })}
    <p className={`text-[11px] ${usage.stale ? "text-amber-600 dark:text-amber-400" : "text-gray-500"}`}>
      {usage.stale ? "Last reported" : "Reported"} {new Date(usage.observed_at * 1000).toLocaleString()}
      {usage.stale ? " · waiting for fresh limits" : " · from Claude Code"}
    </p>
  </div>;
}

export function ClaudeAccounts({ confirmAccountSwitch, autoEnabled, onAutoStatus, sort, sortControl }: {
  confirmAccountSwitch: boolean;
  sort: AccountSort;
  sortControl: ReactNode;
  autoEnabled: boolean;
  onAutoStatus: (result: { checking: boolean; status: string | null }) => void;
}) {
  const [state, setState] = useState<ClaudeState | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const request = useRef(0);
  const working = useRef(false);
  const load = useCallback(async (refresh = false) => {
    const id = ++request.current;
    if (refresh) setLoading(true);
    try {
      const result = await invokeBackend<ClaudeState>("get_claude_state", { refresh });
      if (id === request.current) { setState(result); setError(null); }
    } catch (error) {
      if (id === request.current) setError(message(error));
    } finally { if (id === request.current) setLoading(false); }
  }, []);
  const desktop = isTauriRuntime();
  const guidedSignIn = desktop;
  const refreshTray = () => {
    if (desktop) void invokeBackend("refresh_claude_tray").catch(() => undefined);
  };
  const ideResume = useProviderIdeResume("claude", confirmAccountSwitch);
  const auto = useProviderAutoSwitch(
    autoEnabled,
    desktop && state?.usage_tracking_enabled === true && state.accounts.length >= 2,
    busy || removeId !== null || ideResume.pendingManual,
    async () => {
      working.current = true;
      try {
        const outcome = await invokeBackend<ProviderSwitchOutcome>("auto_switch_claude_account");
        await load();
        if (outcome.state === "switched") refreshTray();
        return outcome.message;
      } finally {
        working.current = false;
      }
    },
  );
  useEffect(() => {
    onAutoStatus({ checking: auto.checking, status: auto.status });
  }, [auto.checking, auto.status, onAutoStatus]);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (!working.current) void load(); }, 60_000);
    return () => { window.clearInterval(timer); request.current += 1; };
  }, [load]);

  const run = async (command: string, args: Record<string, unknown>, success: string) => {
    if (working.current) return;
    working.current = true;
    request.current += 1;
    setBusy(true); setError(null); setNotice(null);
    const addingAccount = command === "add_provider_account";
    if (addingAccount) setNotice(isMacOs
      ? "Finish signing in through Terminal. Your current Claude login will stay in place."
      : "Complete Claude sign-in in the terminal that opens. The app will save the login when sign-in finishes.");
    try {
      if (command === "switch_claude_account") {
        success = await ideResume.run(String(args.accountId), async () => {
          await invokeBackend(command, args);
          return { state: "switched", message: success };
        });
      } else {
        if (ideResume.pendingManual) await ideResume.cancel();
        await invokeBackend(command, args);
      }
      if (command === "capture_claude_account") setName("");
      setRemoveId(null);
      await load(command === "switch_claude_account" || command === "capture_claude_account");
      refreshTray();
      setNotice(success);
    } catch (error) {
      if (addingAccount) {
        await load();
        setNotice(null);
      }
      if (error instanceof ProviderResumePending) setNotice(error.message);
      else setError(message(error));
    }
    finally { working.current = false; setBusy(false); }
  };

  const switchAccount = (id: string) => void run("switch_claude_account", { accountId: id }, "Claude account switched.");
  useProviderTrayAction("claude", "claude-heading", (id) => {
    if (state?.accounts.some((account) => account.id === id && !account.needs_login)) switchAccount(id);
  }, load);

  const button = "rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800";
  const openClaudeUsage = () => void openExternalUrl("https://claude.ai/settings/usage").catch(error => setError(message(error)));
  const currentAccount = state?.accounts.find(account => account.matches_login);
  const warmup = (account: NonNullable<typeof currentAccount>) => <ProviderWarmup key={account.id} provider="claude" id={account.id}
    disabled={busy || auto.checking || account.needs_login || !!state?.warning || !state?.usage_tracking_enabled}
    getWindow={() => claudeWarmupWindow(account.usage, account.last_five_hour_reset)} />;
  const removeControls = (id: string) => <>
          <button className={button} disabled={busy || auto.checking} onClick={() => {
            if (removeId !== id) { setRemoveId(id); return; }
            void run("delete_claude_account", { accountId: id }, "Saved account removed. Your Claude login is unchanged.");
          }}>{removeId === id ? "Confirm remove" : "Remove"}</button>
          {removeId === id && <button className={button} onClick={() => setRemoveId(null)}>Cancel</button>}
  </>;
  const now = Date.now();
  const savedAccounts = sortProviderAccounts(state?.accounts.filter(account => !account.matches_login) ?? [], sort, account => claudeSortWindows(account, now));
  return <section className="min-w-0 border-t border-gray-200 pt-2 xl:border-t-0 xl:pt-0 dark:border-gray-800" aria-labelledby="claude-heading">
    <div className="flex items-center justify-between gap-2">
      <h2 id="claude-heading" className="text-lg font-semibold text-gray-900 dark:text-gray-100">Claude Code</h2>
      {sortControl}
    </div>
    <div className={`mt-1 rounded-xl border bg-white px-5 py-3 dark:bg-gray-900 ${state?.current_email || currentAccount ? "border-emerald-400" : "border-gray-200 dark:border-gray-700"}`}>
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0 break-words">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Subscription usage</h3>
            <button type="button" onClick={openClaudeUsage} className="text-xs text-blue-700 hover:underline dark:text-blue-400"
              title="Review and redeem available resets for the account signed in at claude.ai">
              Limit resets <span aria-hidden="true">↗</span>
            </button>
          </div>
          <p className="mt-1 text-xs text-gray-500">Current CLI login: {state?.current_email ?? (loading ? "Checking…" : "No subscription login found")}</p>
        </div>
        <ProviderAccountSettings provider="Claude" onClose={() => setRemoveId(id => id === currentAccount?.id ? null : id)}>
          <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); void run("capture_claude_account", { name: name.trim() }, "Claude login captured. Capturing the same account updates its saved login."); }}>
            <input aria-label="Claude account name" placeholder="Account name (optional)" value={name} onChange={(e) => setName(e.target.value)} disabled={busy || auto.checking}
              className="min-w-0 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" />
            <button type="submit" disabled={busy || auto.checking} className={button}>{busy ? "Working…" : "Capture Session"}</button>
            {guidedSignIn && <button type="button" disabled={busy || auto.checking} className={button}
              onClick={event => {
                event.currentTarget.closest("details")?.removeAttribute("open");
                void run("add_provider_account", { provider: "claude" }, isMacOs
                  ? "Claude account saved. Choose Switch to use it."
                  : "Claude account added.");
              }}>Add Claude account</button>}
            {guidedSignIn && isMacOs && <p className="text-xs text-gray-500 dark:text-gray-400">
              Add saves a separate login. Your current account stays signed in.
            </p>}
          </form>
          {currentAccount && warmup(currentAccount)}
          <button disabled={busy || loading || auto.checking} className={button} onClick={() => void load(true).then(refreshTray)}>{loading ? "Refreshing…" : "Refresh"}</button>
          <button disabled={busy || !state || auto.checking} className={button} onClick={() => void run("set_claude_usage_tracking", { enabled: !state?.usage_tracking_enabled }, state?.usage_tracking_enabled ? "Usage tracking disabled. Your previous status line was restored." : isMacOs ? "Usage tracking enabled." : "Usage tracking enabled. Restart Claude Code and send a message to report usage.")}>
            {state?.usage_tracking_enabled ? "Disable usage tracking" : "Enable usage tracking"}
          </button>
          {currentAccount && removeControls(currentAccount.id)}
          <button className={button} onClick={openClaudeUsage}>Open Claude usage</button>
        </ProviderAccountSettings>
      </div>
      {state?.usage ? <ClaudeUsageView usage={state.usage} /> : <p className="text-sm text-gray-500">
        {loading ? "Checking Claude Code…"
          : !state?.usage_tracking_enabled ? "Enable usage tracking to collect limits reported by Claude Code. Your existing status line is preserved."
          : !state.current_email ? "Sign in or switch to a saved account to see its limits."
          : isMacOs ? "Claude Code hasn’t reported limits yet. Try Settings → Refresh or send a message in Claude Code."
          : "Waiting for Claude Code to report its 5-hour and weekly limits after a response."}
      </p>}
      <p className="mt-3 text-xs text-gray-500">{isMacOs && state?.usage_tracking_enabled
        ? "The switcher checks the current login’s limits about once a minute. Saved accounts show their last report."
        : "Usage updates while Claude Code is active. API keys and cloud-provider logins use their own billing and limits."}</p>
    </div>
    {state?.warning && <p role="status" className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">{state.warning}</p>}
    {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">{error}</p>}
    {notice && <p role="status" className="mt-3 text-sm text-emerald-700 dark:text-emerald-400">{notice}</p>}
    {!loading && state?.accounts.length === 0 && <p className="mt-2 text-sm text-gray-500">No Claude Code accounts captured yet.</p>}
    <div className="mt-2 space-y-2 empty:hidden">
      {savedAccounts.map((account) => <div key={account.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-900">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
            <span className="break-all">{account.name}</span>
            {account.is_selected && <span className="text-xs text-emerald-600 dark:text-emerald-400">Selected</span>}
          </div>
          <p className="mt-1 text-xs text-gray-500">{[account.email, account.plan].filter(Boolean).join(" · ")}</p>
          {account.needs_login && <p className="mt-1 text-xs text-amber-600">Sign in and capture again to renew this login.</p>}
        </div>
        <div className="flex gap-2">
          <button className={button} disabled={busy || auto.checking || account.needs_login} onClick={() => switchAccount(account.id)}>Switch</button>
          <ProviderAccountSettings provider={account.name + " (Claude)"} onClose={() => setRemoveId(id => id === account.id ? null : id)}>
            {warmup(account)}
            {removeControls(account.id)}
          </ProviderAccountSettings>
        </div>
        <div className="w-full border-t border-gray-100 pt-3 dark:border-gray-800">
          {account.usage ? <ClaudeUsageView usage={account.usage} inactive /> :
            <p className="text-xs text-gray-500">No 5-hour or weekly quota report for this login yet.</p>}
        </div>
      </div>)}
    </div>
      {ideResume.confirmTarget && <ProviderSwitchDialog provider="Claude Code"
        account={state?.accounts?.find(a => a.id === ideResume.confirmTarget)?.name}
        cancel={ideResume.dismiss} confirm={() => ideResume.confirm(switchAccount)} />}
  </section>;
}
