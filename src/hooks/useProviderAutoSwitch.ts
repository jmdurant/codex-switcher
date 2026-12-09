import { useEffect, useRef, useState } from "react";

export function useAutoSwitchPreference(key: string, fallback = false) {
  const [enabled, setEnabled] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      return stored === null ? fallback : stored === "true";
    } catch { return fallback; }
  });
  const setPreference = (next: boolean) => {
    try { localStorage.setItem(key, String(next)); } catch { /* Preference applies for this run. */ }
    setEnabled(next);
  };
  return [enabled, setPreference] as const;
}

export function useProviderAutoSwitch(
  enabled: boolean,
  available: boolean,
  busy: boolean,
  check: () => Promise<string>,
) {
  const [status, setStatus] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const running = useRef(false);
  const latest = useRef({ busy, check });
  latest.current = { busy, check };

  useEffect(() => {
    if (!enabled || !available) return;
    let stopped = false;
    const tick = async () => {
      if (running.current || latest.current.busy) return;
      running.current = true;
      setChecking(true);
      try {
        const result = await latest.current.check();
        if (!stopped) setStatus(result);
      } catch (error) {
        if (!stopped) setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        running.current = false;
        setChecking(false);
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 30_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [available, enabled]);

  return { checking, status: enabled ? status : null };
}
