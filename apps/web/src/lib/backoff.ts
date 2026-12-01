import type { StreamEndEvent } from "@eevee/protocol";

const DEFAULT_INITIAL_BACKOFF_MS = 600;
const DEFAULT_MAX_BACKOFF_MS = 8_000;

export type BackoffStreamControl = {
  readonly signal: AbortSignal;
  readonly resetBackoff: () => void;
  readonly stop: () => void;
};

export type BackoffStreamOptions = {
  readonly signal: AbortSignal;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly onError?: (err: unknown) => void;
};

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function isTerminalStreamEnd(reason: StreamEndEvent["reason"]): boolean {
  return reason === "ended" || reason === "terminal" || reason === "completed";
}

export async function runBackoffStream(
  options: BackoffStreamOptions,
  connect: (control: BackoffStreamControl) => Promise<void>,
): Promise<void> {
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_BACKOFF_MS;
  let delayMs = initialDelayMs;
  let stopped = false;

  const control: BackoffStreamControl = {
    signal: options.signal,
    resetBackoff: () => {
      delayMs = initialDelayMs;
    },
    stop: () => {
      stopped = true;
    },
  };

  while (!stopped && !options.signal.aborted) {
    try {
      await connect(control);
    } catch (err) {
      if (stopped || options.signal.aborted) return;
      options.onError?.(err);
    }
    if (stopped || options.signal.aborted) return;
    await sleepWithAbort(delayMs, options.signal);
    delayMs = Math.min(delayMs * 2, maxDelayMs);
  }
}
