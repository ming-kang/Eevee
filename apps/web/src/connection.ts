import { API_PREFIX } from "@eevee/protocol";
import { EeveeConnectionError } from "@eevee/protocol/client";

const CHECK_INTERVAL_MS = 2000;
const CHECK_TIMEOUT_MS = 5000;

const watchers = new Set<() => void>();
const recovered = new Set<() => void>();
let offline = false;
let checking = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function setOffline(next: boolean) {
  if (offline === next) return;
  offline = next;
  for (const notify of [...watchers]) notify();
}

function unreachable(response: Response) {
  return (
    response.status >= 500 && !response.headers.get("content-type")?.includes("application/json")
  );
}

async function reachable() {
  try {
    const response = await fetch(`${API_PREFIX}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function announceRecovery() {
  checking = false;
  setOffline(false);
  for (const listener of [...recovered]) listener();
}

async function check() {
  timer = undefined;
  if (await reachable()) {
    if (offline) announceRecovery();
    else timer = setTimeout(announceRecovery, CHECK_INTERVAL_MS);
    return;
  }
  setOffline(true);
  timer = setTimeout(check, CHECK_INTERVAL_MS);
}

export function suspectConnection() {
  if (checking) return;
  checking = true;
  void check();
}

globalThis.document?.addEventListener("visibilitychange", () => {
  if (!offline || document.hidden || timer === undefined) return;
  clearTimeout(timer);
  void check();
});

export function isOffline() {
  return offline;
}

export function watchConnection(listener: () => void) {
  watchers.add(listener);
  return () => {
    watchers.delete(listener);
  };
}

export function onReconnect(listener: () => void) {
  recovered.add(listener);
  return () => {
    recovered.delete(listener);
  };
}

export const connectedFetch: typeof fetch = async (input, init) => {
  try {
    const response = await fetch(input, init);
    if (unreachable(response)) throw new TypeError(`HTTP ${response.status}`);
    return response;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    suspectConnection();
    throw new EeveeConnectionError({ cause: error });
  }
};

export function reconnecting(connect: () => void) {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  const attempt = () => {
    if (!waiting || offline) return;
    waiting = false;
    clearTimeout(retry);
    connect();
  };
  const unsubscribe = onReconnect(attempt);
  return {
    schedule(delayMs: number) {
      waiting = true;
      clearTimeout(retry);
      retry = setTimeout(attempt, delayMs);
    },
    stop() {
      waiting = false;
      clearTimeout(retry);
      unsubscribe();
    },
  };
}

export async function whenReachable<T>(load: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await load();
    } catch (error) {
      if (await reachable()) throw error;
      const back = new Promise<void>((resolve) => {
        const stop = onReconnect(() => {
          stop();
          resolve();
        });
      });
      suspectConnection();
      await back;
    }
  }
}
