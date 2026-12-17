import { useEffect, useRef, useState } from "react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import type { AutoQuotaPolicy } from "../lib/quotaOptions";
import type { AccountInfo } from "../types";
import { AgentAccessSettings } from "./AgentAccessSettings";

interface ProviderAutoSwitch {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  checking: boolean;
  status: string | null;
}

interface Props {
  accounts: AccountInfo[];
  open: boolean;
  onClose: () => void;
  autoEnabled: boolean;
  autoPolicy: AutoQuotaPolicy;
  onAutoEnabledChange: (enabled: boolean) => void;
  onAutoPolicyChange: (policy: AutoQuotaPolicy) => void;
  agyAutoSwitch?: ProviderAutoSwitch;
  claudeAutoSwitch?: ProviderAutoSwitch;
}

export function QuotaSettings({ accounts, open, onClose, autoEnabled, autoPolicy, onAutoEnabledChange, onAutoPolicyChange, agyAutoSwitch, claudeAutoSwitch }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [companions, setCompanions] = useState<string>("Checking…");
  useEffect(() => {
    if (!open || !isTauriRuntime()) return;
    let closed = false;
    let timer: number;
    async function refresh() {
      try {
        const clients = await invokeBackend<{ideKind: string; extensionVersion?: string}[]>("get_ide_companions");
        if (!closed) setCompanions(clients.map(client =>
          `${client.ideKind === "antigravity" ? "Antigravity" : "VS Code"} (${client.extensionVersion ?? "version unreported"})`
        ).join(", ") || "No connected editor windows");
      } catch {
        if (!closed) setCompanions("Connection status unavailable");
      }
      if (!closed) timer = window.setTimeout(refresh, 3000);
    }
    void refresh();
    return () => { closed = true; window.clearTimeout(timer); };
  }, [open]);
  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
    if (!open && dialog.current?.open) dialog.current.close();
  }, [open]);
  return <dialog ref={dialog} onCancel={onClose} onClose={onClose} aria-labelledby="quota-settings-title"
    className="fixed inset-0 m-auto max-h-[85vh] w-[calc(100%_-_2rem)] max-w-lg overflow-y-auto rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-xl backdrop:bg-black/40 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
    <div className="flex items-center justify-between gap-4">
      <h2 id="quota-settings-title" className="text-lg font-semibold">Quota &amp; switching</h2>
      <button autoFocus onClick={onClose} className="rounded-lg border border-gray-300 px-3 py-1 text-sm dark:border-gray-600">Done</button>
    </div>
    <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">Changes are saved automatically.</p>
    <div className="mt-3 border-t border-gray-200 pt-3 dark:border-gray-700">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={autoEnabled} onChange={event => onAutoEnabledChange(event.target.checked)} />
        Auto-select the best available Codex account
      </label>
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Checks quota every 30 seconds while the switcher is running. When a window reaches 0% remaining, it switches to a verified available account. It may close running Codex sessions and attempt to resume supported IDE sessions. Banked resets stay manual.</p>
      <fieldset disabled={!autoEnabled} className="mt-3 space-y-2 border-l-2 border-gray-200 pl-3 disabled:opacity-50 dark:border-gray-700">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={autoPolicy.useExpiringFiveHourQuota} onChange={event => onAutoPolicyChange({ ...autoPolicy, useExpiringFiveHourQuota: event.target.checked })} />
          Use expiring 5-hour quota first
        </label>
        <label className="flex flex-wrap items-center gap-2 text-sm">
          Switch when the reset is within
          <select className="rounded border border-gray-300 bg-white px-2 py-1 dark:border-gray-600 dark:bg-gray-900" disabled={!autoPolicy.useExpiringFiveHourQuota} value={autoPolicy.leadMinutes} onChange={event => onAutoPolicyChange({ ...autoPolicy, leadMinutes: Number(event.target.value) })}>
            <option value={15}>15 minutes</option><option value={30}>30 minutes</option><option value={60}>1 hour</option><option value={120}>2 hours</option>
          </select>
        </label>
        <p className="text-xs text-gray-500 dark:text-gray-400">Can switch early even while your current account has plenty of quota. Uses the earliest eligible 5-hour reset, then stays until either limit is exhausted or that window resets, using all remaining quota. Weekly quota must still be available and is consumed too. Cooldowns still apply. This routes your work; it does not generate extra work to spend quota.</p>
        <p className="text-xs text-gray-500 dark:text-gray-400">Fresh unused five-hour accounts are warmed one at a time, at least one hour apart. This manages their automatic and timed warm-ups; individual warm-up toggles are not required. Between expiring windows, the account with the most usable quota fills the gap. Weekly-only accounts win ties. Already-running windows keep their existing reset times.</p>
      </fieldset>

    </div>
    {[
      { name: "agy", preference: agyAutoSwitch, detail: "When either model group runs out, switch to a saved account with quota after agy and Antigravity exit." },
      { name: "Claude", preference: claudeAutoSwitch, detail: "Requires usage tracking, two captured logins, and a recent quota report for the alternate account. On exhaustion, linked IDE sessions copy their conversation history to the incoming account and continue there. Standalone sessions must exit first." },
    ].map(({ name, preference, detail }) => preference && <div key={name} className="mt-3 border-t border-gray-200 pt-3 dark:border-gray-700">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={preference.enabled} disabled={preference.checking} onChange={(event) => preference.onChange(event.target.checked)} />
        Auto-switch {name} accounts
      </label>
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{detail}</p>
      {preference.enabled && (preference.checking || preference.status) && <p role="status" className="mt-1 text-xs text-gray-500 dark:text-gray-400">{preference.checking ? `Checking ${name} quota…` : preference.status}</p>}
    </div>)}
    {isTauriRuntime() && <p className="mt-3 text-sm"><strong>Editor companions</strong> · {companions}</p>}
    {open && <AgentAccessSettings accounts={accounts} />}
  </dialog>;
}
