import assert from "node:assert/strict";
import test from "node:test";
import { quotaReading, usageFailureLabel } from "../src/lib/usageDisplay.ts";
import type { UsageInfo } from "../src/types/index.ts";

const good = {account_id: "a", error: null, secondary_used_percent: 100} as UsageInfo;
test("failed checks only retain a display reading for the same account", () => {
  const reading = quotaReading(good, undefined, 100);
  const failed = {...good, secondary_used_percent: null, error: "API error: 429"};
  assert.equal(quotaReading(failed, reading), reading);
  assert.equal(reading?.checkedAt, 100);
  assert.equal(failed.secondary_used_percent, null);
  assert.equal(quotaReading({...failed, account_id: "b"}, reading), undefined);
  assert.equal(quotaReading({...good, secondary_used_percent: null}, reading)?.usage.secondary_used_percent, null);
});
test("quota failures distinguish a temporary error from rejected credentials", () => {
  assert.equal(usageFailureLabel("API error: 401"), "Quota check unsuccessful");
  assert.equal(usageFailureLabel("API error: 429"), "Quota check rate limited");
  assert.equal(usageFailureLabel("Failed to parse usage response"), "Quota response format changed");
  assert.equal(usageFailureLabel("This saved session has ended. Re-login to this account to reconnect it."), "Saved sign-in needs renewal");
});
