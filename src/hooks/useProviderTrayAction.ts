import { useEffect, useRef } from "react";
import { subscribeToTauriEvents } from "../lib/tauriEvents";

export function useProviderTrayAction(provider: "agy" | "claude", sectionId: string, switchAccount: (id: string) => void, loadAccounts: () => Promise<void>) {
  const latest = useRef({ switchAccount, loadAccounts });
  latest.current = { switchAccount, loadAccounts };

  useEffect(() => subscribeToTauriEvents(subscribe => {
    subscribe<{ provider: string; accountId: string | null }>("provider-tray-action", ({ payload }) => {
      if (payload.provider !== provider) return;
      document.getElementById(sectionId)?.scrollIntoView({ block: "start" });
      if (payload.accountId) latest.current.switchAccount(payload.accountId);
    });
    subscribe("accounts-changed", () => void latest.current.loadAccounts());
  }), [provider, sectionId]);
}
