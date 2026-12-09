import { useEffect, useRef } from "react";
import { isTauriRuntime } from "../lib/platform";

export function useProviderTrayAction(provider: "agy" | "claude", sectionId: string, switchAccount: (id: string) => void, loadAccounts: () => Promise<void>) {
  const latest = useRef({ switchAccount, loadAccounts });
  latest.current = { switchAccount, loadAccounts };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let stopped = false;
    const unsubscribe: (() => void)[] = [];
    const keep = (stop: () => void) => { if (stopped) stop(); else unsubscribe.push(stop); };
    void (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      keep(await listen<{ provider: string; accountId: string | null }>("provider-tray-action", ({ payload }) => {
        if (stopped || payload.provider !== provider) return;
        document.getElementById(sectionId)?.scrollIntoView({ block: "start" });
        if (payload.accountId) latest.current.switchAccount(payload.accountId);
      }));
      keep(await listen("accounts-changed", () => { if (!stopped) void latest.current.loadAccounts(); }));
    })().catch((error) => console.warn("Could not listen for tray actions", error));
    return () => { stopped = true; unsubscribe.forEach((stop) => stop()); };
  }, [provider, sectionId]);
}
