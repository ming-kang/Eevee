import { useSyncExternalStore } from "react";
import { readStorage, writeStorage } from "./storage.ts";

export function createStoredFlag(key: string) {
  const listeners = new Set<() => void>();
  let value: boolean | undefined;
  const get = () => {
    value ??= readStorage(key) === "true";
    return value;
  };
  return {
    get,
    set(next: boolean) {
      if (get() === next) return;
      value = next;
      writeStorage(key, String(next));
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type StoredFlag = ReturnType<typeof createStoredFlag>;

export const wrapLines = createStoredFlag("eevee-wrap-lines");

export function useStoredFlag(flag: StoredFlag) {
  return useSyncExternalStore(flag.subscribe, flag.get, flag.get);
}
