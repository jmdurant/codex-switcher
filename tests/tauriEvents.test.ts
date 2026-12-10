import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { subscribeToTauriEvents } from "../src/lib/tauriEvents.ts";

test("listeners are released when registration completes after cleanup", async t => {
  const listeners = new Map<number, () => void>();
  const registration = Promise.withResolvers<number>();
  const started = Promise.withResolvers<void>();
  let deliveries = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    __TAURI_INTERNALS__: {
      transformCallback(handler: () => void) { listeners.set(1, handler); return 1; },
      invoke(command: string) {
        if (command === "plugin:event|listen") {
          started.resolve();
          return registration.promise;
        }
        assert.equal(command, "plugin:event|unlisten");
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener(_name: string, id: number) { listeners.delete(id); },
    },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const stop = subscribeToTauriEvents(subscribe => {
    subscribe("accounts-changed", () => { deliveries++; });
  });
  await started.promise;
  listeners.get(1)!();
  stop!();
  listeners.get(1)!();
  registration.resolve(1);
  await nextTurn();
  assert.equal(deliveries, 1);
  assert.equal(listeners.size, 0);
});
