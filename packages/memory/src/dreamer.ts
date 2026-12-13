import type { Usage } from "@earendil-works/pi-ai";
import {
  type ForestNode,
  MAX_SUMMARY_TOKENS,
  type MemoryForest,
  type MemorySummaryReader,
  nodeLines,
  summaryKey,
} from "./forest.ts";
import { childrenOf, labelOf, type Span } from "./span.ts";
import { estimateTokens } from "./text.ts";
import type { MemorySource } from "./types.ts";

export const DREAMER_CONCURRENCY = 2;
export const DREAMER_RETRY_DELAYS_MS = [15_000, 60_000, 240_000] as const;
export const DREAMER_MAX_ATTEMPTS = 3;
const SCAN_DEBOUNCE_MS = 50;

export type SummaryFailure = {
  readonly count: number;
  readonly nextRetryAt: number;
  readonly lastError: string;
};

export type SummaryUsage = { readonly modelKey: string; readonly usage: Usage };

export type SummaryTask =
  | {
      readonly kind: "leaf";
      readonly span: string;
      readonly source: MemorySource;
      readonly at: number;
      readonly text: string;
    }
  | {
      readonly kind: "branch";
      readonly span: string;
      readonly from: number;
      readonly to: number;
      readonly first: string;
      readonly second: string;
    };

export type SummaryOutput = { readonly text: string; readonly usage: readonly SummaryUsage[] };

export type Summarize = (task: SummaryTask, signal: AbortSignal) => Promise<SummaryOutput>;

export interface MemorySummaryStore extends MemorySummaryReader {
  failure(key: string): SummaryFailure | undefined;
  failures(): Readonly<Record<string, SummaryFailure>>;
  commitSummary(key: string, summary: string, usage: readonly SummaryUsage[]): Promise<void>;
  commitFailure(
    key: string,
    failure: SummaryFailure,
    usage: readonly SummaryUsage[],
  ): Promise<void>;
  clearFailures(): Promise<void>;
}

export class SummaryRejected extends Error {
  readonly usage: readonly SummaryUsage[];

  constructor(message: string, usage: readonly SummaryUsage[]) {
    super(message);
    this.name = "SummaryRejected";
    this.usage = usage;
  }
}

export type DreamerStatus = {
  readonly active: boolean;
  readonly inFlight: number;
  readonly pending: number;
  readonly failed: number;
  readonly lastError?: string;
};

export type DreamerOptions = {
  readonly forest: MemoryForest;
  readonly summaries: MemorySummaryStore;
  readonly summarizer: () => Summarize | undefined;
  readonly now?: () => number;
  readonly concurrency?: number;
  readonly onChange?: () => void;
  readonly onError?: (error: unknown) => void;
};

export function summaryTask(forest: MemoryForest, span: Span): SummaryTask | undefined {
  if (span.size === 1) {
    const leaf = forest.leaf(span.start);
    if (leaf === undefined) return undefined;
    return { kind: "leaf", span: labelOf(span), source: leaf.source, at: leaf.at, text: leaf.text };
  }
  const [first, second] = childrenOf(span).map((child) => forest.node(child)) as [
    ForestNode,
    ForestNode,
  ];
  if (first.state !== "ready" || second.state !== "ready") return undefined;
  return {
    kind: "branch",
    span: labelOf(span),
    from: first.from,
    to: second.to,
    first: nodeLines(first),
    second: nodeLines(second),
  };
}

export function acceptSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") throw new Error("The summary was empty");
  const tokens = estimateTokens(trimmed);
  if (tokens > MAX_SUMMARY_TOKENS) {
    throw new Error(`The summary ran to ${tokens} tokens, over the ${MAX_SUMMARY_TOKENS} limit`);
  }
  return trimmed;
}

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500);

export class Dreamer {
  readonly #options: DreamerOptions;
  readonly #now: () => number;
  readonly #inFlight = new Map<string, AbortController>();
  readonly #running = new Set<Promise<void>>();
  #generation = 0;
  #scanTimer: ReturnType<typeof setTimeout> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #lastError: { readonly key: string; readonly message: string } | undefined;
  #closed = false;

  constructor(options: DreamerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  wake(): void {
    if (this.#closed || this.#scanTimer !== undefined) return;
    this.#scanTimer = setTimeout(() => {
      this.#scanTimer = undefined;
      this.#scan();
    }, SCAN_DEBOUNCE_MS);
  }

  async restart(options: { readonly retryFailed?: boolean } = {}): Promise<void> {
    this.#abortAll();
    await this.idle();
    if (options.retryFailed === true) await this.#options.summaries.clearFailures();
    this.#lastError = undefined;
    this.wake();
  }

  status(): DreamerStatus {
    const failures = Object.values(this.#options.summaries.failures());
    return {
      active: !this.#closed && this.#options.summarizer() !== undefined,
      inFlight: this.#inFlight.size,
      pending: this.#options.forest.pendingCount(),
      failed: failures.filter((failure) => failure.count >= DREAMER_MAX_ATTEMPTS).length,
      ...(this.#lastError === undefined
        ? {}
        : { lastError: `${this.#lastError.key}: ${this.#lastError.message}` }),
    };
  }

  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearTimers();
    this.#abortAll();
    await this.idle();
  }

  #clearTimers(): void {
    if (this.#scanTimer !== undefined) {
      clearTimeout(this.#scanTimer);
      this.#scanTimer = undefined;
    }
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
  }

  #abortAll(): void {
    this.#generation++;
    this.#clearTimers();
    for (const controller of this.#inFlight.values()) controller.abort();
    this.#inFlight.clear();
  }

  #eligible(span: Span, now: number): boolean {
    const key = summaryKey(span);
    if (this.#inFlight.has(key)) return false;
    const failure = this.#options.summaries.failure(key);
    return (
      failure === undefined || (failure.count < DREAMER_MAX_ATTEMPTS && failure.nextRetryAt <= now)
    );
  }

  #scan(): void {
    if (this.#closed) return;
    const summarize = this.#options.summarizer();
    if (summarize === undefined) return;
    const limit = this.#options.concurrency ?? DREAMER_CONCURRENCY;
    const now = this.#now();
    if (this.#inFlight.size < limit) {
      const due = this.#options.forest.pendingSpans((span) => this.#eligible(span, now));
      for (const span of due.slice(0, limit - this.#inFlight.size)) this.#start(span, summarize);
    }
    this.#scheduleRetry(now);
  }

  #scheduleRetry(now: number): void {
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const waits = Object.values(this.#options.summaries.failures())
      .filter((failure) => failure.count < DREAMER_MAX_ATTEMPTS && failure.nextRetryAt > now)
      .map((failure) => failure.nextRetryAt - now);
    if (waits.length === 0) return;
    this.#retryTimer = setTimeout(
      () => {
        this.#retryTimer = undefined;
        this.wake();
      },
      Math.min(...waits),
    );
    this.#retryTimer.unref?.();
  }

  #start(span: Span, summarize: Summarize): void {
    const key = summaryKey(span);
    const task = summaryTask(this.#options.forest, span);
    if (task === undefined) return;
    const controller = new AbortController();
    const generation = this.#generation;
    this.#inFlight.set(key, controller);
    const run = this.#run(key, task, summarize, controller, generation).finally(() => {
      this.#running.delete(run);
      if (this.#inFlight.get(key) === controller) this.#inFlight.delete(key);
      if (!this.#closed && generation === this.#generation) this.wake();
    });
    this.#running.add(run);
  }

  async #run(
    key: string,
    task: SummaryTask,
    summarize: Summarize,
    controller: AbortController,
    generation: number,
  ): Promise<void> {
    const current = () => !controller.signal.aborted && generation === this.#generation;
    let usage: readonly SummaryUsage[] = [];
    try {
      const output = await summarize(task, controller.signal);
      usage = output.usage;
      if (!current()) return;
      let text: string;
      try {
        text = acceptSummary(output.text);
      } catch (error) {
        throw new SummaryRejected(errorText(error), usage);
      }
      await this.#options.summaries.commitSummary(key, text, usage);
      if (this.#lastError?.key === key) this.#lastError = undefined;
      this.#options.onChange?.();
    } catch (error) {
      if (!current()) return;
      const previous = this.#options.summaries.failure(key);
      const count = (previous?.count ?? 0) + 1;
      const delay =
        DREAMER_RETRY_DELAYS_MS[Math.min(count, DREAMER_RETRY_DELAYS_MS.length) - 1] ?? 0;
      const lastError = errorText(error);
      this.#lastError = { key, message: lastError };
      try {
        await this.#options.summaries.commitFailure(
          key,
          { count, nextRetryAt: this.#now() + delay, lastError },
          error instanceof SummaryRejected ? error.usage : usage,
        );
      } catch (commitError) {
        this.#options.onError?.(commitError);
      }
      this.#options.onChange?.();
    }
  }
}
