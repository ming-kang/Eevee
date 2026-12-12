import type { Context } from "@earendil-works/chord/context";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type {
  CommitObservation,
  Cursor,
  EntryId,
  EntryRecord,
  Harness,
  Page,
} from "@earendil-works/pi-durable";
import { leafOf, proseOf, sourceOf } from "./leaf.ts";
import { labelOf, leafSpan, mergeDue, parentOf, partnerOf, type Span, splitSpan } from "./span.ts";
import { CURRENT_EXTRACTOR_VERSION, type MemoryStore, type NodeUsage } from "./store.ts";
import { type Summarize, SummaryResponseError, type SummaryTask } from "./summarizer.ts";
import { clipMiddle, estimateTokens, fitTokens, oneLine } from "./text.ts";
import { LINE_TOKENS, leafPreview } from "./view.ts";

export type EntryPager = (
  minEntryId: EntryId | undefined,
  cursor: Cursor | undefined,
  context: Context,
) => Promise<Page<EntryRecord, Cursor>>;

export type DreamerErrorInfo = {
  readonly phase: "ingest" | "summarize" | "store";
  readonly span?: Span;
};

export type DreamerStatus = {
  readonly active: boolean;
  readonly inFlight: number;
  readonly queuedLeaves: number;
  readonly queuedMerges: number;
  readonly retrying: number;
  readonly failing: boolean;
  readonly lastError?: string;
};

export type DreamerDeps = {
  readonly store: MemoryStore;
  readonly pager: EntryPager;
  readonly summarizer: () => Summarize | undefined;
  readonly context: Context;
  readonly label?: string;
  readonly harness?: Pick<Harness, "observeCommits">;
  readonly concurrency?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown, info: DreamerErrorInfo) => void;
  /** Called after any pass that may have changed leaves, nodes, the active view or the queue. */
  readonly onChange?: () => void;
};

export const ENTRY_PAGE = 200;

const CONCURRENCY = 4;
const LEAF_CONTEXT_LINES = 2;
const SOURCE_CHARS = 60_000;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;

export async function ingestEntries(
  store: MemoryStore,
  pager: EntryPager,
  context: Context,
): Promise<void> {
  const scanned = store.scannedThrough();
  const from = scanned === undefined ? undefined : ((scanned + 1) as EntryId);
  let cursor: Cursor | undefined;
  do {
    const page = await pager(from, cursor, context);
    const newest = page.items.at(-1)?.id;
    if (newest !== undefined) {
      for (const entry of page.items) store.observeHead(entry);
      store.append(
        page.items.flatMap((entry) => leafOf(entry) ?? []),
        newest,
      );
    }
    cursor = page.next;
  } while (cursor !== undefined);
  await store.syncActiveView(context);
}

type PendingNode = {
  readonly span: Span;
  readonly kind: "merge" | "leaf";
  state: "queued" | "in_flight" | "retrying";
  needsModel: boolean;
  cachedPlan?: NodePlan;
  retryCount: number;
  retryAt: number;
  lastError?: string;
  lastErrorSeq?: number;
};

type NodePlan =
  | { readonly kind: "drop" }
  | { readonly kind: "free"; readonly text: string }
  | { readonly kind: "model" };

type WorkItem =
  | { readonly kind: "free"; readonly span: Span; readonly text: string }
  | { readonly kind: "model"; readonly span: Span };

function isHigherPriorityMerge(a: Span, aDue: number, b: Span, bDue: number): boolean {
  if (aDue !== bDue) return aDue > bDue;
  if (a.start !== b.start) return a.start < b.start;
  return a.size < b.size;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Dreamer {
  readonly #deps: DreamerDeps;
  readonly #pending = new Map<string, PendingNode>();
  readonly #running = new Set<Promise<void>>();
  readonly #observation: CommitObservation | undefined;
  #nextLeaf: number;
  #ingesting: Promise<void> = Promise.resolve();
  #ingestError: { readonly message: string; readonly seq: number } | undefined;
  #errorSeq = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(deps: DreamerDeps) {
    this.#deps = deps;
    for (const span of deps.store.pendingMerges()) {
      this.#enqueue(span);
    }
    for (const index of deps.store.pendingLeaves()) {
      this.#enqueue(leafSpan(index));
    }
    this.#nextLeaf = deps.store.leafCount();
    this.#observation = deps.harness?.observeCommits({
      advance: (publication) => {
        if (
          publication.changes.some(
            (change) =>
              change.type === "entry" && change.value.conversationId === deps.store.conversationId,
          )
        ) {
          this.wake();
        }
      },
      end: () => {},
    });
  }

  sync(context: Context = this.#deps.context): Promise<void> {
    const next = this.#ingesting.then(async () => {
      await ingestEntries(this.#deps.store, this.#deps.pager, context);
      this.#ingestError = undefined;
    });
    this.#ingesting = next.catch(() => {});
    return next;
  }

  wake(): void {
    if (this.#closed) return;
    this.sync().then(
      () => {
        this.#pump();
      },
      (error) => {
        if (this.#closed) return;
        this.#ingestError = { message: errorMessage(error), seq: ++this.#errorSeq };
        this.#report(error, { phase: "ingest" });
        this.#changed();
      },
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#observation?.detach();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    await Promise.allSettled([this.#ingesting, ...this.#running]);
  }

  async idle(): Promise<void> {
    await this.#ingesting;
    this.#pump();
    while (this.#running.size > 0) {
      await Promise.allSettled([...this.#running]);
    }
  }

  status(): DreamerStatus {
    this.#pruneStored();
    let inFlight = 0;
    let queuedLeaves = 0;
    let queuedMerges = 0;
    let retrying = 0;
    let lastError = this.#ingestError?.message;
    let lastErrorSeq = this.#ingestError?.seq ?? -1;

    for (const node of this.#pending.values()) {
      if (node.state === "in_flight") {
        inFlight++;
      } else if (node.state === "queued") {
        if (node.kind === "leaf") queuedLeaves++;
        else queuedMerges++;
      }
      if (node.state === "retrying" || node.retryCount > 0) {
        retrying++;
        if (node.lastError !== undefined && (node.lastErrorSeq ?? 0) > lastErrorSeq) {
          lastError = node.lastError;
          lastErrorSeq = node.lastErrorSeq ?? 0;
        }
      }
    }

    const failing = this.#ingestError !== undefined || retrying > 0;
    return {
      active: !this.#closed && this.#deps.summarizer() !== undefined,
      inFlight,
      queuedLeaves,
      queuedMerges,
      retrying,
      failing,
      ...(failing && lastError !== undefined ? { lastError } : {}),
    };
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #hasFailure(): boolean {
    if (this.#ingestError !== undefined) return true;
    for (const node of this.#pending.values()) {
      if (node.state === "retrying" || node.retryCount > 0) return true;
    }
    return false;
  }

  #pruneStored(): void {
    const { store } = this.#deps;
    for (const [label, node] of this.#pending) {
      if (node.state !== "in_flight" && store.node(node.span) !== undefined) {
        this.#pending.delete(label);
      }
    }
  }

  #enqueue(span: Span): void {
    const label = labelOf(span);
    if (this.#pending.has(label) || this.#deps.store.node(span) !== undefined) return;
    this.#pending.set(label, {
      span,
      kind: span.size === 1 ? "leaf" : "merge",
      state: "queued",
      needsModel: false,
      retryCount: 0,
      retryAt: 0,
    });
  }

  #pump(): void {
    if (this.#closed) return;
    const count = this.#deps.store.leafCount();
    while (this.#nextLeaf < count) {
      this.#enqueue(leafSpan(this.#nextLeaf++));
    }
    const summarize = this.#deps.summarizer();
    const limit = this.#deps.concurrency ?? CONCURRENCY;
    while (this.#running.size < limit) {
      const next = this.#selectNext(this.#now(), summarize !== undefined);
      if (next === undefined) break;
      const { node, item } = next;
      const label = labelOf(item.span);
      node.state = "in_flight";
      if (item.kind === "free") {
        this.#track(
          label,
          this.#settle(item.span, item.text).catch((error) =>
            this.#defer(item.span, error, "store"),
          ),
        );
      } else if (summarize !== undefined) {
        this.#track(label, this.#build(item.span, summarize));
      } else {
        node.state = node.retryCount > 0 ? "retrying" : "queued";
        break;
      }
    }
    this.#scheduleRetry();
    this.#changed();
  }

  #changed(): void {
    if (!this.#closed) this.#deps.onChange?.();
  }

  #track(label: string, work: Promise<void>): void {
    const run = work.finally(() => {
      const node = this.#pending.get(label);
      if (node?.state === "in_flight") {
        if (this.#deps.store.node(node.span) !== undefined || !this.#closed) {
          this.#pending.delete(label);
        } else {
          node.state = node.retryCount > 0 ? "retrying" : "queued";
        }
      }
      this.#running.delete(run);
      this.#pump();
    });
    this.#running.add(run);
  }

  #selectNext(now: number, hasModel: boolean): { node: PendingNode; item: WorkItem } | undefined {
    const { store } = this.#deps;
    const totalLeaves = store.leafCount();
    let bestMerge: { node: PendingNode; due: number; item: WorkItem } | undefined;
    let bestLeaf: { node: PendingNode; item: WorkItem } | undefined;

    for (const [label, node] of this.#pending) {
      if (node.state === "in_flight") continue;
      if (store.node(node.span) !== undefined) {
        this.#pending.delete(label);
        continue;
      }
      if (node.state === "retrying" && node.retryAt > now) continue;

      let plan = node.cachedPlan;
      if (plan === undefined) {
        plan = node.needsModel ? ({ kind: "model" } as const) : this.#plan(node.span);
        if (plan.kind !== "drop") node.cachedPlan = plan;
      }
      if (plan.kind === "drop") {
        this.#pending.delete(label);
        continue;
      }
      if (plan.kind === "model") {
        node.needsModel = true;
        if (!hasModel) continue;
      }

      const item: WorkItem =
        plan.kind === "free"
          ? { kind: "free", span: node.span, text: plan.text }
          : { kind: "model", span: node.span };

      if (node.kind === "merge") {
        const due = mergeDue(node.span, totalLeaves);
        if (
          bestMerge === undefined ||
          isHigherPriorityMerge(node.span, due, bestMerge.item.span, bestMerge.due)
        ) {
          bestMerge = { node, due, item };
        }
      } else if (bestLeaf === undefined) {
        bestLeaf = { node, item };
      }
    }

    return bestMerge ?? bestLeaf;
  }

  #plan(span: Span): NodePlan {
    const { store } = this.#deps;
    if (span.size === 1) {
      const leaf = store.leaf(span.start);
      if (leaf === undefined) return { kind: "drop" };
      const line = oneLine(sourceOf(leaf));
      if (estimateTokens(line) <= LINE_TOKENS) return { kind: "free", text: line };
      const prose = oneLine(proseOf(leaf));
      return estimateTokens(prose) <= LINE_TOKENS
        ? { kind: "free", text: fitTokens(line, LINE_TOKENS) }
        : { kind: "model" };
    }
    const [left, right] = splitSpan(span).map((child) => store.node(child));
    if (left === undefined || right === undefined) return { kind: "drop" };
    const joined = `${left}\n${right}`;
    return estimateTokens(oneLine(joined)) <= LINE_TOKENS
      ? { kind: "free", text: joined }
      : { kind: "model" };
  }

  #contextBefore(start: number): string[] {
    const { store } = this.#deps;
    const from = Math.max(0, start - LEAF_CONTEXT_LINES);
    const context: string[] = [];
    for (let index = from; index < start; index++) {
      const built = store.node(leafSpan(index));
      if (built !== undefined) {
        context.push(oneLine(built));
        continue;
      }
      const leaf = store.leaf(index);
      if (leaf !== undefined) context.push(leafPreview(leaf));
    }
    return context;
  }

  #task(span: Span): SummaryTask | undefined {
    const { store } = this.#deps;
    if (span.size === 1) {
      const leaf = store.leaf(span.start);
      return (
        leaf && {
          input: [clipMiddle(sourceOf(leaf), SOURCE_CHARS)],
          context: this.#contextBefore(span.start),
        }
      );
    }
    const [left, right] = splitSpan(span).map((child) => store.node(child));
    if (left === undefined || right === undefined) return undefined;
    return { input: [left, right], context: [] };
  }

  async #build(span: Span, summarize: Summarize): Promise<void> {
    const task = this.#task(span);
    if (task === undefined) return;
    let text: string;
    let usage: NodeUsage | undefined;
    try {
      const result = await summarize(task, this.#deps.context.abortSignal);
      text = fitTokens(oneLine(result.text), LINE_TOKENS);
      if (text === "") throw new Error("The summary came back empty");
      if (result.usage !== undefined && result.modelKey !== undefined) {
        usage = { modelKey: result.modelKey, usage: result.usage };
      }
    } catch (error) {
      this.#defer(span, error, "summarize");
      return;
    }
    if (this.#closed) return;
    try {
      await this.#settle(span, text, usage);
    } catch (error) {
      this.#defer(span, error, "store");
    }
  }

  async #settle(span: Span, text: string, usage?: NodeUsage): Promise<void> {
    const { store } = this.#deps;
    await store.putNode(span, text, this.#deps.context, usage, {
      ...store.sourceAnchors(span),
      extractorVersion: CURRENT_EXTRACTOR_VERSION,
    });
    this.#pending.delete(labelOf(span));
    const parent = parentOf(span);
    if (store.node(partnerOf(span)) !== undefined && store.node(parent) === undefined) {
      this.#enqueue(parent);
    }
  }

  #defer(span: Span, error: unknown, phase: "summarize" | "store"): void {
    if (this.#closed) return;
    const wasFailing = this.#hasFailure();
    const label = labelOf(span);
    const existing = this.#pending.get(label);
    const retryCount = (existing?.retryCount ?? 0) + 1;
    const baseMs = this.#deps.retryBaseMs ?? RETRY_MS;
    const maxMs = this.#deps.retryMaxMs ?? MAX_RETRY_MS;
    const permanent =
      error instanceof SummaryResponseError && !isRetryableAssistantError(error.response);
    const delay = permanent ? maxMs : Math.min(baseMs * 2 ** (retryCount - 1), maxMs);
    const message = errorMessage(error);
    const seq = ++this.#errorSeq;
    if (existing !== undefined) {
      existing.state = "retrying";
      existing.retryCount = retryCount;
      existing.retryAt = this.#now() + delay;
      existing.lastError = message;
      existing.lastErrorSeq = seq;
    } else {
      this.#pending.set(label, {
        span,
        kind: span.size === 1 ? "leaf" : "merge",
        state: "retrying",
        needsModel: phase === "summarize",
        retryCount,
        retryAt: this.#now() + delay,
        lastError: message,
        lastErrorSeq: seq,
      });
    }
    if (!wasFailing) {
      this.#report(error, { phase, span });
    }
  }

  #report(error: unknown, info: DreamerErrorInfo): void {
    if (this.#deps.onError !== undefined) {
      this.#deps.onError(error, info);
      return;
    }
    const prefix = this.#deps.label ? `[${this.#deps.label}] ` : "";
    const detail =
      info.phase === "ingest"
        ? "Dreamer could not read entries."
        : `Dreamer could not ${info.phase} ${info.span ? labelOf(info.span) : "node"}; it will be tried again.`;
    console.error(`${prefix}${detail}`, error);
  }

  #scheduleRetry(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#closed) return;
    const now = this.#now();
    let soonest = Number.POSITIVE_INFINITY;
    for (const node of this.#pending.values()) {
      if (node.state === "retrying" && node.retryAt > now && node.retryAt < soonest) {
        soonest = node.retryAt;
      }
    }
    if (!Number.isFinite(soonest)) return;
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        this.#pump();
      },
      Math.max(0, soonest - now),
    );
    this.#timer.unref();
  }
}
