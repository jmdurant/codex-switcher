import test from "node:test";
import assert from "node:assert/strict";
import { claudeWindowRemaining } from "../src/lib/claudeQuota.ts";

test("inactive five-hour estimates require an observed reset deadline", () => {
  const window = { used_percent: 35, resets_at: 200 };
  assert.deepEqual(claudeWindowRemaining(window, true, 199), { remaining: 65, estimated: false });
  assert.deepEqual(claudeWindowRemaining(window, true, 200), { remaining: 100, estimated: true });
  assert.equal(claudeWindowRemaining(window, false, 200), null);
  assert.equal(claudeWindowRemaining(null, true, 201), null);
});
