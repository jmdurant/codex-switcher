import type { EventCallback, UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./platform.ts";

type Subscribe = <T>(name: string, handler: EventCallback<T>) => void;

export function subscribeToTauriEvents(register: (subscribe: Subscribe) => void) {
  if (!isTauriRuntime()) return;
  let disposed = false;
  const listeners: UnlistenFn[] = [];
  void import("@tauri-apps/api/event").then(({ listen }) => {
    if (disposed) return;
    register(<T>(name: string, handler: EventCallback<T>) => {
      void listen<T>(name, event => {
        if (!disposed) handler(event);
      }).then(stop => {
        if (disposed) stop();
        else listeners.push(stop);
      }).catch(error => console.warn(`Could not subscribe to ${name}`, error));
    });
  }).catch(error => console.warn("Could not load Tauri events", error));
  return () => {
    disposed = true;
    listeners.forEach(stop => stop());
  };
}
