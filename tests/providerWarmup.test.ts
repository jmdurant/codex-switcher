import assert from "node:assert/strict";
import test from "node:test";
import { agyWarmupWindow, claudeWarmupWindow } from "../src/lib/providerWarmup.ts";

const now = Date.UTC(2026, 11, 10);
const hour = 3600_000;
const weekly = { remaining_percent: 60, reset_at: new Date(now + 24 * hour).toISOString() };
const five_hour = { remaining_percent: 100, reset_at: null };

test("agy requires a recent Gemini report and weekly quota before warming an unused bucket", () => {
  const group = { weekly, five_hour };
  assert.deepEqual(agyWarmupWindow(group, now, now), { key: null, interval: 5 * hour });
  assert.equal(agyWarmupWindow(group, now - hour, now), null);
  assert.equal(agyWarmupWindow({ ...group, weekly: { ...weekly, remaining_percent: 0 } }, now, now), null);
  assert.equal(agyWarmupWindow({ ...group, five_hour: { ...five_hour, reset_at: new Date(now + hour).toISOString() } }, now, now), null);
});

test("Claude can warm after the last reported reset with weekly headroom", () => {
  const usage = { stale: true, observed_at: (now - hour) / 1000, five_hour: null,
    seven_day: { used_percent: 10, resets_at: (now + hour) / 1000 } };
  assert.ok(claudeWarmupWindow(usage, now / 1000, now));
  assert.equal(claudeWarmupWindow(usage, (now + hour) / 1000, now), null);
  assert.equal(claudeWarmupWindow({ ...usage, seven_day: null }, now / 1000, now), null);
  assert.equal(claudeWarmupWindow({ ...usage, seven_day: { ...usage.seven_day, used_percent: 100 } }, now / 1000, now), null);
});
