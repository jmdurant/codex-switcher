import test from "node:test";
import assert from "node:assert/strict";
import { RESUME_POLL_LIMIT, RESUME_POLL_MS, resumeStatusText } from "../src/lib/resumeStatus.ts";

test("a long running turn and a completed session show no failures", () => {
  assert.equal(resumeStatusText({
    resume_verified: true, resume_verified_sessions: 2, resume_still_running_sessions: 1,
  }, 2), "1 session still running. 1 session verified.");
  assert.ok(RESUME_POLL_LIMIT * RESUME_POLL_MS > 60000 + 2000 + 4000);
});

test("recovered sessions are counted once alongside failed and unverified sessions", () => {
  assert.equal(resumeStatusText({
    resume_verified_sessions: 2, resume_recovered_sessions: 2, resume_failed_sessions: 1,
    resume_unverified_sessions: 1, resume_pending_sessions: 1,
  }, 5), "2 sessions recovered. 1 session failed to recover. 2 sessions unverified. Check the companion extension output for details.");
});

test("missing reports and older desktop results remain distinguishable", () => {
  assert.match(resumeStatusText({}, 1), /^1 session unverified\./);
  assert.equal(resumeStatusText({resume_verified: true}, 2), "2 sessions verified.");
});
