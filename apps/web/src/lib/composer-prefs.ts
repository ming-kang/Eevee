import type { WhenBusy } from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";

export const DEFAULT_WHEN_BUSY: WhenBusy = "followUp";
export const WHEN_BUSY_STORAGE_KEY = "eevee-when-busy";

export function parseWhenBusy(raw: string | null | undefined): WhenBusy {
  return raw === "steer" ? "steer" : DEFAULT_WHEN_BUSY;
}

export function readWhenBusy(storage?: Pick<Storage, "getItem">): WhenBusy {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  try {
    return parseWhenBusy(store?.getItem(WHEN_BUSY_STORAGE_KEY));
  } catch {
    return DEFAULT_WHEN_BUSY;
  }
}

let currentWhenBusy: WhenBusy = readWhenBusy();
const listeners = new Set<(next: WhenBusy) => void>();

export function setBusyDeliveryMode(next: WhenBusy): void {
  if (currentWhenBusy === next) return;
  currentWhenBusy = next;
  try {
    window.localStorage.setItem(WHEN_BUSY_STORAGE_KEY, next);
  } catch {
    // storage unavailable
  }
  for (const listener of listeners) {
    listener(next);
  }
}

export function useBusyDeliveryMode(): {
  readonly mode: WhenBusy;
  readonly setMode: (next: WhenBusy) => void;
} {
  const [mode, setModeState] = useState<WhenBusy>(currentWhenBusy);

  useEffect(() => {
    listeners.add(setModeState);
    setModeState(currentWhenBusy);
    return () => {
      listeners.delete(setModeState);
    };
  }, []);

  const setMode = useCallback((next: WhenBusy) => {
    setBusyDeliveryMode(next);
  }, []);

  return { mode, setMode };
}
