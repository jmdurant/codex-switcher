import { useEffect, useRef, useState } from "react";
import { isTauriRuntime, invokeBackend, completeIdeResume, prepareIdeResume, type IdeResumePreparation } from "../lib/platform";

export interface ProviderSwitchOutcome {
  state: "waiting" | "switched";
  message: string;
}

export class ProviderResumePending extends Error {}

const CAPTURE_LIFETIME_MS = 4 * 60_000;

export function useProviderIdeResume(tool: "claude" | "agy", confirmAccountSwitch: boolean) {
  const capture = useRef<{ key: string; resume: IdeResumePreparation; expires: number } | null>(null);
  const expiry = useRef<number | undefined>(undefined);
  const [pendingManual, setPendingManual] = useState(false);

  const [confirmTarget, setConfirmTarget] = useState<string | null>(null);
  const approved = useRef<string | null>(null);
  const confirm = (action: (id: string) => void) => {
    if (!confirmTarget) return;
    approved.current = confirmTarget;
    setConfirmTarget(null);
    action(confirmTarget);
  };

  const finish = async (resume: boolean) => {
    const pending = capture.current;
    capture.current = null;
    window.clearTimeout(expiry.current);
    setPendingManual(false);
    return completeIdeResume(pending?.resume ?? null, resume, resume && tool === "agy" && pending?.key === "auto");
  };
  useEffect(() => () => window.clearTimeout(expiry.current), []);

  const switchRunningAccount = (accountId: string) =>
    invokeBackend<string>("switch_running_provider_account", { provider: tool, accountId });

  const run = async (key: string, operation: () => Promise<ProviderSwitchOutcome>): Promise<string> => {
    if (capture.current && (capture.current.key !== key || capture.current.expires <= Date.now())) {
      await finish(false);
    }
    if (key === approved.current) {
      approved.current = null;
      return switchRunningAccount(key);
    }
    try {
      const outcome = await operation();
      const completed = await finish(outcome.state === "switched");
      if (completed?.resumedSessions) {
        return `Account switched. Resume requested for ${completed.resumedSessions} integrated terminal${completed.resumedSessions === 1 ? "" : "s"}.`;
      }
      return outcome.message;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const blocked = tool === "agy"
        ? message.includes("Quit agy and Antigravity before switching")
        : message.includes("Quit all Claude Code sessions and Claude windows before capturing or switching");
      if (!blocked) {
        await finish(false);
        throw error;
      }
      if (key !== "auto" && isTauriRuntime()) {
        if (!confirmAccountSwitch) return switchRunningAccount(key);
        setConfirmTarget(key);
        throw new ProviderResumePending("");
      }
      if (!capture.current) {
        const resume = await prepareIdeResume(tool);
        if (!resume?.requestId || resume.capturedSessions === 0) {
          await completeIdeResume(resume, false);
          if (resume?.diagnostics?.length) throw new Error([message, ...resume.diagnostics].join(" "));
          throw error;
        }
        const expires = Date.now() + CAPTURE_LIFETIME_MS;
        capture.current = { key, resume, expires };
        setPendingManual(key !== "auto");
        expiry.current = window.setTimeout(() => void finish(false), CAPTURE_LIFETIME_MS);
      }
      const instruction = key === "auto" ? "Auto-switch will retry." : "Click Switch again to finish.";
      throw new ProviderResumePending(`IDE session captured. ${tool === "agy" ? "Quit agy and Antigravity." : "Quit Claude Code."} ${instruction} ${capture.current?.resume.diagnostics?.join(" ") ?? ""}`.trim());
    }
  };

  return { run, confirmTarget, confirm, dismiss: () => setConfirmTarget(null), pendingManual: pendingManual || !!confirmTarget, cancel: () => finish(false) };
}
