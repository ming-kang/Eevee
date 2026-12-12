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
import { sourceOf } from "./leaf.ts";
import {
  fourWayChildren,
  fourWayParentOf,
  isSummarySpan,
  labelOf,
  leafSpan,
  mergeDue,
  type Span,
} from "./span.ts";
import { CURRENT_EXTRACTOR_VERSION, type MemoryStore, type NodeUsage } from "./store.ts";
import { type Summarize, SummaryResponseError, type SummaryTask } from "./summarizer.ts";
import { clipMiddle, estimateTokens, fitTokens, oneLine } from "./text.ts";
import { freeLeafLine, LINE_TOKENS, leafPreview } from "./view.ts";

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
    await store.ingestAsync(page.items, context);
    cursor = page.next;
  } while (cursor !== undefined);
  await store.syncActiveView(context);
}

type PendingNode = {
  readonly span: Span;
  readonly kind: "merge" | "leaf";
  readonly seq: number;
  state: "queued" | "in_flight" | "retrying";
  plan: NodePlan;
  retryCount: number;
  retryAt: number;
  lastError?: string;
  lastErrorSeq?: number;
};

type NodePlan =
  | { readonly kind: "free"; readonly text: string; readonly usage?: NodeUsage }
  | { readonly kind: "model" };

type IngestBatch = { context: Context; explicit: boolean; result: PromiseWithResolvers<void> };

function isHigherPriorityMerge(a: Span, aDue: number, b: Span, bDue: number): boolean {
  if (aDue !== bDue) return aDue > bDue;
  if (a.start !== b.start) return a.start < b.start;
  return a.size < b.size;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Dreamer {
  readonly #shutdown = new AbortController();
  readonly #signal: AbortSignal;
  readonly #deps: DreamerDeps;
  readonly #pending = new Map<string, PendingNode>();
  readonly #running = new Set<Promise<void>>();
  readonly #freeLeaves = new Set<PendingNode>();
  readonly #modelLeaves = new Set<PendingNode>();
  readonly #freeMerges = new Set<PendingNode>();
  readonly #modelMerges = new Set<PendingNode>();
  readonly #inFlightNodes = new Set<PendingNode>();
  readonly #failingNodes = new Set<PendingNode>();
  readonly #retryNodes = new Set<PendingNode>();
  readonly #observation: CommitObservation | undefined;
  #nextLeaf: number;
  #nextSeq = 0;
  #modelRunning = 0;
  #freeRunning = 0;
  #ingestLoop: Promise<void> | undefined;
  #queuedIngest: IngestBatch | undefined;
  #ingestRetryCount = 0;
  #ingestRetryAt = 0;
  #ingestError: { readonly message: string; readonly seq: number } | undefined;
  #errorSeq = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #ingestTimer: ReturnType<typeof setTimeout> | undefined;
  #nextRetryAt = Number.POSITIVE_INFINITY;
  #retryScheduleDirty = false;
  #pruneNodeCount = 0;
  #closed = false;

  constructor(deps: DreamerDeps) {
    this.#deps = deps;
    const parent = deps.context.abortSignal;
    this.#signal = parent
      ? AbortSignal.any([parent, this.#shutdown.signal])
      : this.#shutdown.signal;
    for (const span of deps.store.pendingMerges()) {
      this.#enqueue(span);
    }
    for (const index of deps.store.pendingLeaves()) {
      this.#enqueue(leafSpan(index));
    }
    this.#pruneNodeCount = deps.store.nodeCount();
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
    if (this.#closed) return Promise.reject(new Error("Dreamer is closed"));
    return this.#request(context);
  }

  wake(): void {
    if (this.#closed || this.#now() < this.#ingestRetryAt) return;
    void this.#request().catch(() => {});
  }

  async readable(): Promise<void> {
    await this.#ingestLoop;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#shutdown.abort();
    this.#observation?.detach();
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
    if (this.#ingestTimer !== undefined) clearTimeout(this.#ingestTimer);
    const pending = [...this.#running];
    if (this.#ingestLoop !== undefined) pending.push(this.#ingestLoop);
    await Promise.allSettled(pending);
  }

  async idle(): Promise<void> {
    while (true) {
      if (this.#ingestLoop !== undefined) await this.#ingestLoop;
      this.#pump();
      if (this.#running.size === 0) {
        if (this.#ingestLoop === undefined) return;
        continue;
      }
      await Promise.allSettled([...this.#running]);
    }
  }

  #request(context?: Context): Promise<void> {
    this.#queuedIngest ??= {
      context: context ?? this.#deps.context,
      explicit: false,
      result: Promise.withResolvers<void>(),
    };
    const batch = this.#queuedIngest;
    if (context) batch.explicit = true;
    this.#ingestLoop ??= Promise.resolve().then(() => this.#drain());
    return batch.result.promise;
  }

  async #drain(): Promise<void> {
    try {
      while (this.#queuedIngest) {
        const batch = this.#queuedIngest;
        this.#queuedIngest = undefined;
        if (this.#ingestTimer) clearTimeout(this.#ingestTimer);
        this.#ingestTimer = undefined;
        this.#ingestRetryAt = 0;
        try {
          await ingestEntries(this.#deps.store, this.#deps.pager, batch.context);
          this.#ingestError = undefined;
          this.#ingestRetryCount = 0;
          batch.result.resolve();
        } catch (error) {
          const report = !this.#ingestError;
          this.#ingestError = { message: errorMessage(error), seq: ++this.#errorSeq };
          this.#ingestRetryCount++;
          batch.result.reject(error);
          if (report) this.#report(error, { phase: "ingest" });
          this.#retryBackgroundIngest();
        }
        this.#pump();
      }
    } finally {
      this.#ingestLoop = undefined;
    }
  }

  #retryBackgroundIngest(): void {
    if (this.#queuedIngest?.explicit) return;
    this.#queuedIngest?.result.resolve();
    this.#queuedIngest = undefined;
    if (this.#ingestTimer !== undefined) clearTimeout(this.#ingestTimer);
    this.#ingestTimer = undefined;
    if (this.#closed || this.#ingestRetryCount === 0) return;
    const delay = this.#backoffMs(this.#ingestRetryCount);
    this.#ingestRetryAt = this.#now() + delay;
    this.#ingestTimer = setTimeout(() => {
      this.#ingestTimer = undefined;
      this.#ingestRetryAt = 0;
      this.wake();
    }, delay);
    this.#ingestTimer.unref();
  }

  #backoffMs(retryCount: number): number {
    const baseMs = this.#deps.retryBaseMs ?? RETRY_MS;
    const maxMs = this.#deps.retryMaxMs ?? MAX_RETRY_MS;
    return Math.min(baseMs * 2 ** (retryCount - 1), maxMs);
  }

  status(): DreamerStatus {
    this.#pruneStored();
    let lastError = this.#ingestError?.message;
    let lastErrorSeq = this.#ingestError?.seq ?? -1;
    for (const node of this.#failingNodes) {
      if (node.lastError !== undefined && (node.lastErrorSeq ?? 0) > lastErrorSeq) {
        lastError = node.lastError;
        lastErrorSeq = node.lastErrorSeq ?? 0;
      }
    }
    const failing = this.#ingestError !== undefined || this.#failingNodes.size > 0;
    return {
      active: !this.#closed && this.#deps.summarizer() !== undefined,
      inFlight: this.#inFlightNodes.size,
      queuedLeaves: this.#freeLeaves.size + this.#modelLeaves.size,
      queuedMerges: this.#freeMerges.size + this.#modelMerges.size,
      retrying: this.#failingNodes.size,
      failing,
      ...(failing && lastError !== undefined ? { lastError } : {}),
    };
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #hasFailure(): boolean {
    return this.#ingestError !== undefined || this.#failingNodes.size > 0;
  }

  #pruneStored(): void {
    const count = this.#deps.store.nodeCount();
    if (count === this.#pruneNodeCount) return;
    this.#pruneNodeCount = count;
    const ready = [
      this.#freeLeaves,
      this.#modelLeaves,
      this.#freeMerges,
      this.#modelMerges,
      this.#retryNodes,
    ];
    for (const set of ready) {
      for (const node of [...set]) {
        if (this.#pending.get(labelOf(node.span)) !== node) continue;
        if (node.state === "in_flight") continue;
        if (this.#deps.store.node(node.span) !== undefined) this.#removePending(node);
      }
    }
  }

  #readySetFor(node: PendingNode, free: boolean): Set<PendingNode> {
    if (node.kind === "leaf") return free ? this.#freeLeaves : this.#modelLeaves;
    return free ? this.#freeMerges : this.#modelMerges;
  }

  #removeReady(node: PendingNode): void {
    this.#freeLeaves.delete(node);
    this.#modelLeaves.delete(node);
    this.#freeMerges.delete(node);
    this.#modelMerges.delete(node);
  }

  #removePending(node: PendingNode): void {
    const label = labelOf(node.span);
    if (this.#pending.get(label) === node) this.#pending.delete(label);
    this.#removeReady(node);
    this.#inFlightNodes.delete(node);
    this.#failingNodes.delete(node);
    if (this.#retryNodes.delete(node) && node.retryAt === this.#nextRetryAt) {
      this.#retryScheduleDirty = true;
    }
  }

  #addReady(node: PendingNode): void {
    this.#readySetFor(node, node.plan.kind === "free").add(node);
  }

  #enqueue(span: Span): void {
    if (!isSummarySpan(span)) return;
    const label = labelOf(span);
    if (this.#pending.has(label) || this.#deps.store.node(span) !== undefined) return;
    const plan = this.#plan(span);
    if (!plan) return;
    const node: PendingNode = {
      span,
      kind: span.size === 1 ? "leaf" : "merge",
      seq: this.#nextSeq++,
      state: "queued",
      plan,
      retryCount: 0,
      retryAt: 0,
    };
    this.#pending.set(label, node);
    this.#addReady(node);
  }

  #pump(): void {
    if (this.#closed) return;
    const count = this.#deps.store.leafCount();
    while (this.#nextLeaf < count) {
      this.#enqueue(leafSpan(this.#nextLeaf++));
    }
    this.#promoteDueRetries();
    const summarize = this.#deps.summarizer();
    const limit = this.#deps.concurrency ?? CONCURRENCY;
    while (true) {
      const modelAvailable = summarize !== undefined && this.#modelRunning < limit;
      const freeAvailable = this.#freeRunning < limit;
      if (!modelAvailable && !freeAvailable) break;
      const node = this.#selectNext(modelAvailable, freeAvailable);
      if (!node) break;
      const item = node.plan;
      this.#readySetFor(node, item.kind === "free").delete(node);
      node.state = "in_flight";
      this.#inFlightNodes.add(node);
      if (item.kind === "free") {
        this.#freeRunning++;
        this.#track(
          node,
          true,
          this.#settle(node.span, item.text, item.usage).catch((error) =>
            this.#defer(node, error, "store"),
          ),
        );
      } else if (summarize !== undefined) {
        this.#modelRunning++;
        this.#track(node, false, this.#build(node, summarize));
      } else {
        node.state = "queued";
        this.#inFlightNodes.delete(node);
        this.#readySetFor(node, false).add(node);
        break;
      }
    }
    this.#scheduleRetry();
    this.#changed();
  }

  #promoteDueRetries(): void {
    if (this.#retryNodes.size === 0) return;
    if (this.#retryScheduleDirty) this.#refreshNextRetryAt();
    const now = this.#now();
    if (this.#nextRetryAt > now) return;
    const due: PendingNode[] = [];
    let soonest = Number.POSITIVE_INFINITY;
    for (const node of this.#retryNodes) {
      if (node.retryAt <= now) due.push(node);
      else soonest = Math.min(soonest, node.retryAt);
    }
    this.#nextRetryAt = soonest;
    this.#retryScheduleDirty = false;
    for (const node of due) {
      if (this.#pending.get(labelOf(node.span)) !== node) continue;
      this.#retryNodes.delete(node);
      node.state = "queued";
      this.#addReady(node);
    }
  }

  #refreshNextRetryAt(): void {
    let soonest = Number.POSITIVE_INFINITY;
    for (const node of this.#retryNodes) soonest = Math.min(soonest, node.retryAt);
    this.#nextRetryAt = soonest;
    this.#retryScheduleDirty = false;
  }

  #changed(): void {
    if (!this.#closed) this.#deps.onChange?.();
  }

  #track(node: PendingNode, free: boolean, work: Promise<void>): void {
    const run = work.finally(() => {
      if (free) this.#freeRunning--;
      else this.#modelRunning--;
      this.#inFlightNodes.delete(node);
      if (this.#pending.get(labelOf(node.span)) === node && node.state === "in_flight") {
        if (this.#deps.store.node(node.span) !== undefined || !this.#closed) {
          this.#removePending(node);
        } else if (node.retryCount > 0) {
          node.state = "retrying";
          this.#retryNodes.add(node);
          if (node.retryAt < this.#nextRetryAt) this.#nextRetryAt = node.retryAt;
        } else {
          node.state = "queued";
          this.#addReady(node);
        }
      }
      this.#running.delete(run);
      this.#pump();
    });
    this.#running.add(run);
  }

  #isStored(node: PendingNode): boolean {
    return this.#deps.store.node(node.span) !== undefined;
  }

  #bestMerge(
    set: Set<PendingNode>,
    totalLeaves: number,
  ): { node: PendingNode; due: number } | undefined {
    let best: { node: PendingNode; due: number } | undefined;
    for (const node of set) {
      if (this.#pending.get(labelOf(node.span)) !== node || node.state !== "queued") {
        set.delete(node);
        continue;
      }
      if (this.#isStored(node)) {
        this.#removePending(node);
        continue;
      }
      const due = mergeDue(node.span, totalLeaves);
      if (best === undefined || isHigherPriorityMerge(node.span, due, best.node.span, best.due)) {
        best = { node, due };
      }
    }
    return best;
  }

  #leafHead(set: Set<PendingNode>): PendingNode | undefined {
    for (const node of set) {
      if (this.#pending.get(labelOf(node.span)) !== node || node.state !== "queued") {
        set.delete(node);
        continue;
      }
      if (this.#isStored(node)) {
        this.#removePending(node);
        continue;
      }
      return node;
    }
    return undefined;
  }

  #selectNext(modelAvailable: boolean, freeAvailable: boolean): PendingNode | undefined {
    const totalLeaves = this.#deps.store.leafCount();
    const freeMerge = freeAvailable ? this.#bestMerge(this.#freeMerges, totalLeaves) : undefined;
    const modelMerge = modelAvailable ? this.#bestMerge(this.#modelMerges, totalLeaves) : undefined;
    if (freeMerge && modelMerge) {
      return isHigherPriorityMerge(
        freeMerge.node.span,
        freeMerge.due,
        modelMerge.node.span,
        modelMerge.due,
      )
        ? freeMerge.node
        : modelMerge.node;
    }
    if (freeMerge || modelMerge) return freeMerge?.node ?? modelMerge?.node;
    const freeLeaf = freeAvailable ? this.#leafHead(this.#freeLeaves) : undefined;
    const modelLeaf = modelAvailable ? this.#leafHead(this.#modelLeaves) : undefined;
    if (freeLeaf && modelLeaf) return freeLeaf.seq < modelLeaf.seq ? freeLeaf : modelLeaf;
    return freeLeaf ?? modelLeaf;
  }

  #plan(span: Span): NodePlan | undefined {
    const { store } = this.#deps;
    if (span.size === 1) {
      const leaf = store.leaf(span.start);
      if (leaf === undefined) return undefined;
      const text = freeLeafLine(leaf);
      return text === undefined ? { kind: "model" } : { kind: "free", text };
    }
    const children = fourWayChildren(span).map((child) => store.node(child));
    if (children.some((child) => child === undefined)) return undefined;
    const joined = children.join("\n");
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
    const children = fourWayChildren(span).map((child) => store.node(child));
    if (children.some((child) => child === undefined)) return undefined;
    return { input: children as string[], context: [] };
  }

  async #build(node: PendingNode, summarize: Summarize): Promise<void> {
    const task = this.#task(node.span);
    if (task === undefined) return;
    let text: string;
    let usage: NodeUsage | undefined;
    try {
      const result = await summarize(task, this.#signal);
      text = fitTokens(oneLine(result.text), LINE_TOKENS);
      if (text === "") throw new Error("The summary came back empty");
      if (result.usage !== undefined && result.modelKey !== undefined) {
        usage = { modelKey: result.modelKey, usage: result.usage };
      }
    } catch (error) {
      this.#defer(node, error, "summarize");
      return;
    }
    if (this.#closed) return;
    node.plan = { kind: "free", text, ...(usage ? { usage } : {}) };
    node.retryCount = 0;
    try {
      await this.#settle(node.span, text, usage);
    } catch (error) {
      this.#defer(node, error, "store");
    }
  }

  async #settle(span: Span, text: string, usage?: NodeUsage): Promise<void> {
    const { store } = this.#deps;
    await store.putNode(span, text, this.#deps.context, usage, {
      ...store.sourceAnchors(span),
      extractorVersion: CURRENT_EXTRACTOR_VERSION,
    });
    const pending = this.#pending.get(labelOf(span));
    if (pending !== undefined) this.#removePending(pending);
    this.#pruneNodeCount = store.nodeCount();
    const parent = fourWayParentOf(span);
    if (
      store.node(parent) === undefined &&
      fourWayChildren(parent).every((child) => store.node(child) !== undefined)
    ) {
      this.#enqueue(parent);
    }
  }

  #defer(node: PendingNode, error: unknown, phase: "summarize" | "store"): void {
    if (this.#closed) return;
    const wasFailing = this.#hasFailure();
    const { span } = node;
    const retryCount = node.retryCount + 1;
    const maxMs = this.#deps.retryMaxMs ?? MAX_RETRY_MS;
    const permanent =
      error instanceof SummaryResponseError && !isRetryableAssistantError(error.response);
    const delay = permanent ? maxMs : this.#backoffMs(retryCount);
    const message = errorMessage(error);
    const seq = ++this.#errorSeq;
    const retryAt = this.#now() + delay;
    this.#removeReady(node);
    this.#inFlightNodes.delete(node);
    node.state = "retrying";
    node.retryCount = retryCount;
    node.retryAt = retryAt;
    node.lastError = message;
    node.lastErrorSeq = seq;
    this.#failingNodes.add(node);
    this.#retryNodes.add(node);
    if (retryAt < this.#nextRetryAt) this.#nextRetryAt = retryAt;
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
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
    if (this.#closed || this.#retryNodes.size === 0) return;
    if (this.#retryScheduleDirty) this.#refreshNextRetryAt();
    if (!Number.isFinite(this.#nextRetryAt)) return;
    const now = this.#now();
    this.#retryTimer = setTimeout(
      () => {
        this.#retryTimer = undefined;
        this.#pump();
      },
      Math.max(0, this.#nextRetryAt - now),
    );
    this.#retryTimer.unref();
  }
}
