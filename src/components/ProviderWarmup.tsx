import { createContext, useContext, useEffect, useRef, useState } from "react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";

export const AutoWarmupAllContext = createContext(false);

type Window = { key: string | null; interval: number };
type Props = {
  provider: "agy" | "claude";
  id: string;
  getWindow: () => Window | null;
  disabled?: boolean;
};

export function ProviderWarmup({ provider, id, getWindow, disabled }: Props) {
  const prefix = `provider-warmup:${provider}:${id}`;
  const allEnabled = useContext(AutoWarmupAllContext);
  const [accountEnabled, setAccountEnabled] = useState(() => localStorage.getItem(prefix) === "true");
  const enabled = allEnabled || accountEnabled;
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const pending = useRef(false);
  const quota = useRef(getWindow);
  quota.current = getWindow;
  useEffect(() => {
    if (!isTauriRuntime() || !enabled || disabled) return;
    let cancelled = false;
    const check = async () => {
      const attempt = async () => {
        if (cancelled || pending.current || (!allEnabled && localStorage.getItem(prefix) !== "true")) return;
        const due = quota.current();
        if (!due) return;
        const ledgerKey = prefix + ":attempt";
        const previous = JSON.parse(localStorage.getItem(ledgerKey) ?? "null");
        const now = Date.now();
        if (previous?.retryAfter > now) return;
        if (previous && !previous.retryAfter &&
            (now - previous.at < due.interval || (due.key && previous.key === due.key))) return;
        localStorage.setItem(ledgerKey, JSON.stringify({ at: now, key: due.key }));
        pending.current = true;
        setRunning(true);
        try {
          await invokeBackend("warm_provider_account", { provider, accountId: id });
          setStatus("Warmed at " + new Date().toLocaleTimeString());
        } catch (error) {
          localStorage.setItem(ledgerKey, JSON.stringify({ retryAfter: Date.now() + 15 * 60_000 }));
          throw error;
        } finally {
          pending.current = false;
          setRunning(false);
        }
      };
      try {
        if (navigator.locks) await navigator.locks.request(`provider-warmup:${provider}`, attempt);
        else await attempt();
      } catch (error) { setStatus(String(error)); }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [prefix, provider, id, enabled, allEnabled, disabled]);
  if (!isTauriRuntime()) return null;
  return <div className="my-2 text-xs text-gray-600 dark:text-gray-300">
    <label className="inline-flex items-center gap-2">
      <input type="checkbox" disabled={allEnabled} checked={enabled} onChange={e => {
        localStorage.setItem(prefix, String(e.target.checked));
        setAccountEnabled(e.target.checked);
      }} />
      Auto warm-up · {provider === "agy" ? "Gemini Hydrogen Low" : "Claude Haiku"}
      {allEnabled && " (all accounts)"}
    </label>
    {enabled && <span role="status" className="ml-2">{running ? "Warming…" : status || "Waiting for eligible quota"}</span>}
  </div>;
}
