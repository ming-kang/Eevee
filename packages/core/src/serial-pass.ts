import type { Context } from "@earendil-works/chord/context";
import { ReadOnlySession, SessionFailed } from "@earendil-works/pi-durable";

export type SerialPassRetryOptions = {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly shouldRetry?: (error: unknown) => boolean;
};

export type SerialPassOptions = {
  readonly onError?: (error: unknown) => void;
  readonly retry?: SerialPassRetryOptions;
};

export function durablePass(
  run: () => Promise<void>,
  context: Context,
  options: { onError?: (error: unknown) => void; retry?: Partial<SerialPassRetryOptions> },
): SerialPass {
  const retry = options.retry;
  return new SerialPass(run, {
    ...(options.onError && { onError: options.onError }),
    retry: {
      maxRetries: Infinity,
      baseDelayMs: 100,
      maxDelayMs: 30_000,
      ...retry,
      shouldRetry: (error) =>
        !context.abortSignal?.aborted &&
        !(error instanceof SessionFailed || error instanceof ReadOnlySession) &&
        (retry?.shouldRetry?.(error) ?? true),
    },
  });
}

export class SerialPass {
  readonly #run: () => Promise<void>;
  readonly #onError?: (error: unknown) => void;
  readonly #retry?: SerialPassRetryOptions;
  #scheduled = false;
  #running = false;
  #requested = false;
  #closed = false;
  #retryAttempt = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #idleWaiters = new Set<() => void>();

  constructor(run: () => Promise<void>, options: SerialPassOptions = {}) {
    this.#run = run;
    this.#onError = options.onError;
    this.#retry = options.retry;
  }

  request(): void {
    if (this.#closed) return;
    this.#clearRetryTimer();
    this.#requested = true;
    this.#schedule();
  }

  close(): void {
    this.#closed = true;
    this.#requested = false;
    this.#scheduled = false;
    this.#retryAttempt = 0;
    this.#clearRetryTimer();
    this.#flushIdle();
  }

  get active(): boolean {
    return this.#scheduled || this.#running || this.#retryTimer !== undefined;
  }

  async idle(): Promise<void> {
    if (!this.#scheduled && !this.#running) return;
    await new Promise<void>((resolve) => {
      this.#idleWaiters.add(resolve);
    });
  }

  #schedule(): void {
    if (this.#closed || this.#running || this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => this.#start());
  }

  #start(): void {
    if (!this.#scheduled) return;
    this.#scheduled = false;
    if (this.#closed || !this.#requested || this.#running) {
      this.#flushIdle();
      return;
    }
    this.#running = true;
    void this.#drain();
  }

  async #drain(): Promise<void> {
    try {
      while (this.#requested && !this.#closed) {
        this.#requested = false;
        try {
          await this.#run();
          this.#retryAttempt = 0;
        } catch (error) {
          this.#onError?.(error);
          if (this.#retry !== undefined) {
            this.#scheduleRetry(error);
            break;
          }
        }
      }
    } finally {
      this.#running = false;
      this.#flushIdle();
    }
  }

  #scheduleRetry(error: unknown): void {
    this.#requested = false;
    const retry = this.#retry;
    if (
      retry === undefined ||
      this.#closed ||
      this.#retryAttempt >= retry.maxRetries ||
      retry.shouldRetry?.(error) === false
    ) {
      this.#retryAttempt = 0;
      return;
    }
    const delayMs = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** this.#retryAttempt);
    this.#retryAttempt += 1;
    this.#clearRetryTimer();
    this.#retryTimer = setTimeout(() => this.request(), delayMs);
    this.#retryTimer.unref?.();
  }

  #clearRetryTimer(): void {
    if (this.#retryTimer === undefined) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }

  #flushIdle(): void {
    if (this.#running || this.#scheduled) return;
    const waiters = [...this.#idleWaiters];
    this.#idleWaiters.clear();
    for (const resolve of waiters) resolve();
  }
}
