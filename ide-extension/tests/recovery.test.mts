import assert from "node:assert/strict";
import test from "node:test";
import { effectiveMode, matchTurn, validRules } from "../src/recovery.ts";

const rule = { provider: "codex", action: "networkGoal", mode: "ask", message: "network worker stopped" } as const;
test("custom rules only classify failed turn errors and respect structured error codes", () => {
  const turn = { id: "1", status: "failed", error: { message: "Network worker stopped today", codexErrorInfo: "other" } };
  assert.equal(matchTurn(turn, [rule]), rule);
  assert.equal(matchTurn({...turn, status: "completed"}, [rule]), undefined);
  assert.equal(matchTurn({...turn, error: {...turn.error, codexErrorInfo:"usageLimitExceeded"}}, [rule]), undefined);
  assert.equal(matchTurn({...turn, error: {...turn.error, codexErrorInfo:"serverOverloaded"}}, [rule])?.action, "capacityRetry");
  assert.equal(matchTurn(turn, [{ ...rule, mode: "off" }]), undefined);
});
test("custom rules respect the built-in mode and provider capabilities", () => {
  assert.equal(effectiveMode("ask","automatic"), "ask");
  assert.equal(effectiveMode("automatic","ask"), "ask");
  assert.equal(effectiveMode("off","automatic"), "off");
  assert.deepEqual(validRules([rule, {...rule, provider:"agy"}, {...rule, message:" "}, {...rule, action:"shell"}]), [rule]);
});
