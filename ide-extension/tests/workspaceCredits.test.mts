import assert from "node:assert/strict";
import test from "node:test";
import { TerminalScreen } from "../src/terminalScreen.ts";
const error = "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.";
test("recognizes only the live workspace credits dialog with explicit No shortcut", async () => {
  const screen = new TerminalScreen(120, 24);
  try {
    screen.write(error + "\r\nUsage limit reached\r\n1. Yes (y)\r\n› 2. No (default) (n)");
    assert.equal((await screen.snapshot()).workspaceCreditsDialog, true);
    screen.write("\x1b[2J\x1b[H› Type your message");
    assert.equal((await screen.snapshot()).workspaceCreditsDialog, false);
    screen.write("\x1b[2J\x1b[HDelete this file?\r\n2. No (default) (n)");
    assert.equal((await screen.snapshot()).workspaceCreditsDialog, false);
  } finally { screen.dispose(); }
});
