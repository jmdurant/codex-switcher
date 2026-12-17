export interface ResumeStatus {
  resume_verified?: boolean;
  resume_verified_sessions?: number;
  resume_still_running_sessions?: number;
  resume_recovered_sessions?: number;
  resume_failed_sessions?: number;
  resume_unverified_sessions?: number;
  resume_pending_sessions?: number;
}

// The extension can take 60s to finish watching a turn, plus one heartbeat
// and a final read. Give it time to publish that result before giving up.
export const RESUME_POLL_MS = 2000;
export const RESUME_POLL_LIMIT = 36;

export function resumeStatusText(status: ResumeStatus, expected: number): string {
  const running = status.resume_still_running_sessions ?? 0;
  const recovered = status.resume_recovered_sessions ?? 0;
  const verified = status.resume_verified_sessions ?? (status.resume_verified ? expected : 0);
  const failed = status.resume_failed_sessions ?? 0;
  // Include missing reports once polling ends. Neither silence nor an
  // unreadable terminal is proof that the session failed.
  const unverified = Math.max(status.resume_unverified_sessions ?? 0, expected - verified - failed);
  const parts: string[] = [];
  const add = (count: number, label: string) => {
    if (count > 0) parts.push(`${count} session${count === 1 ? "" : "s"} ${label}.`);
  };
  add(running, "still running");
  add(recovered, "recovered");
  add(verified - running - recovered, "verified");
  add(failed, "failed to recover");
  add(unverified, "unverified");
  if (failed || unverified) parts.push("Check the companion extension output for details.");
  return parts.join(" ");
}
