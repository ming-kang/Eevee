import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitChange,
  type CommitObservation,
  type Harness,
  ReadOnlySession,
  SessionFailed,
} from "@earendil-works/pi-durable";

type SerialPassRetryOptions = {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly shouldRetry?: (error: unknown) => boolean;
};

type SerialPassOptions = {
  readonly onError?: (error: unknown) => void;
  readonly retry?: SerialPassRetryOptions;
};

export class SerialPass {
  readonly #run: () => Promise<void>;
  readonly #options: SerialPassOptions;
  #pending: Promise<void> | undefined;
  #running = false;
  #requested = false;
  #closed = false;
  #retryAttempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(run: () => Promise<void>, options: SerialPassOptions = {}) {
    this.#run = run;
    this.#options = options;
  }

  request(): void {
    if (this.#closed) return;
    this.#clearTimer();
    this.#requested = true;
    // Session observers cannot call back into the Session until advance returns.
    this.#pending ??= Promise.resolve().then(() => this.#drain());
  }

  requestAfter(delayMs: number): void {
    if (this.#closed || this.#requested) return;
    this.#clearTimer();
    this.#timer = setTimeout(() => this.request(), delayMs);
    this.#timer.unref?.();
  }

  close(): void {
    this.#closed = true;
    this.#requested = false;
    this.#clearTimer();
    if (!this.#running) this.#pending = undefined;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get active(): boolean {
    return this.#pending !== undefined || this.#timer !== undefined;
  }

  idle(): Promise<void> {
    return this.#pending ?? Promise.resolve();
  }

  async #drain(): Promise<void> {
    this.#running = true;
    try {
      while (this.#requested) {
        this.#requested = false;
        try {
          await this.#run();
          this.#retryAttempt = 0;
        } catch (error) {
          this.#options.onError?.(error);
          if (this.#options.retry) this.#scheduleRetry(error, this.#options.retry);
        }
      }
    } finally {
      this.#running = false;
      this.#pending = undefined;
    }
  }

  #scheduleRetry(error: unknown, retry: SerialPassRetryOptions): void {
    this.#requested = false;
    if (
      this.#closed ||
      this.#retryAttempt >= retry.maxRetries ||
      retry.shouldRetry?.(error) === false
    ) {
      this.#retryAttempt = 0;
      return;
    }
    const delayMs = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** this.#retryAttempt);
    this.#retryAttempt += 1;
    this.requestAfter(delayMs);
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

export type DurablePassOptions = {
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
  readonly retry?: Partial<SerialPassRetryOptions>;
};

export function durablePass(
  run: () => Promise<void>,
  { context = BACKGROUND_CONTEXT, retry, onError }: DurablePassOptions,
): SerialPass {
  return new SerialPass(run, {
    onError,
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

export abstract class DocumentPass {
  protected readonly harness: Harness;
  protected readonly context: Context;
  protected readonly pass: SerialPass;
  readonly #unsubscribeClose: () => void;
  readonly #observation: CommitObservation;

  protected constructor(
    harness: Harness,
    options: DurablePassOptions,
    matches: (change: Extract<CommitChange, { type: "document" }>) => boolean,
  ) {
    this.harness = harness;
    this.context = options.context ?? BACKGROUND_CONTEXT;
    this.pass = durablePass(() => this.run(), options);
    const stop = () => this.pass.close();
    this.#unsubscribeClose = harness.subscribeClose(stop);
    this.#observation = harness.observeCommits({
      advance: ({ changes }) => {
        if (changes.some((change) => change.type === "document" && matches(change))) this.request();
      },
      end: stop,
    });
  }

  protected abstract run(): Promise<void>;

  request(): void {
    this.pass.request();
  }

  close(): void {
    this.#unsubscribeClose();
    this.#observation.detach();
    this.pass.close();
  }

  idle(): Promise<void> {
    return this.pass.idle();
  }

  get active(): boolean {
    return this.pass.active;
  }
}
