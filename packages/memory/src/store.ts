import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type ConversationId,
  defineDoc,
  defineDocFamily,
  type EntryId,
  type EntryRecord,
  type Harness,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { type Leaf, type LeafDraft, LeafProjector } from "./leaf.ts";
import {
  type MemorySearchOptions,
  type MemorySearchPage,
  pageSearch,
  type SearchHit,
  SearchIndex,
  searchLeaves,
} from "./search.ts";
import {
  endOf,
  isLeftHalf,
  labelOf,
  leafSpan,
  parentOf,
  parseLabel,
  partnerOf,
  type Span,
} from "./span.ts";
import { type Budget, parseMemorySpans } from "./view.ts";

export const CURRENT_EXTRACTOR_VERSION = 2;

export type SourceAnchors = {
  fromEntryId?: string;
  toEntryId?: string;
};

type NodeProvenance = SourceAnchors & { extractorVersion?: number };

type PreparedView = {
  spans: (Span & SourceAnchors)[];
  firstKeptEntryId: number;
  extractorVersion: number;
  budget: Budget;
  fallbackReason?: string;
};

export type ActiveView = PreparedView & {
  compactionEntryId: number;
  committedAt: number;
};

export type NodeUsage = {
  readonly modelKey: string;
  readonly usage: Usage;
};

export type MemoryMetaState = {
  buckets: string[];
  usage: Record<string, JsonRepresentation<Usage>>;
  activeView?: ActiveView;
  preparedViews?: Record<string, PreparedView>;
};

export type MemoryBucketState = {
  nodes: Record<string, string>;
  provenance?: Record<string, NodeProvenance>;
};

const BUCKET_SIZE = 64;

export const MemoryMetaDoc = defineDoc<MemoryMetaState>({
  kind: `eevee.memory-meta.v${CURRENT_EXTRACTOR_VERSION}`,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ buckets: [], usage: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export const MemoryBucketDoc = defineDocFamily<MemoryBucketState, null>({
  kind: `eevee.memory-bucket.v${CURRENT_EXTRACTOR_VERSION}`,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  family: true,
  initial: () => ({ nodes: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

const bucketKey = (span: Span): string =>
  `${span.size}:${Math.floor(span.start / span.size / BUCKET_SIZE)}`;

export function addUsage(
  total: JsonRepresentation<Usage>,
  usage: Usage | JsonRepresentation<Usage>,
): void {
  total.input += usage.input;
  total.output += usage.output;
  total.cacheRead += usage.cacheRead;
  total.cacheWrite += usage.cacheWrite;
  total.totalTokens += usage.totalTokens;
  if (usage.cacheWrite1h !== undefined) {
    total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  }
  if (usage.reasoning !== undefined) {
    total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
  }
  if (usage.imageOutput !== undefined) {
    total.imageOutput = (total.imageOutput ?? 0) + usage.imageOutput;
  }
  total.cost.input += usage.cost.input;
  total.cost.output += usage.cost.output;
  total.cost.cacheRead += usage.cost.cacheRead;
  total.cost.cacheWrite += usage.cost.cacheWrite;
  total.cost.total += usage.cost.total;
}

export function accumulateUsage(
  totals: Record<string, JsonRepresentation<Usage>>,
  modelKey: string,
  usage: Usage | JsonRepresentation<Usage>,
): void {
  const existing = Object.hasOwn(totals, modelKey) ? totals[modelKey] : undefined;
  if (existing === undefined) {
    const copy = copyJson(usage, {
      omitUndefinedProperties: true,
    }) as JsonRepresentation<Usage>;
    try {
      Object.defineProperty(totals, modelKey, {
        value: copy,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } catch (error) {
      // Chord Draft proxies reject defineProperty while their set trap safely isolates reserved keys.
      if (error instanceof TypeError && Object.isExtensible(totals)) {
        totals[modelKey] = copy;
      } else {
        throw error;
      }
    }
  } else {
    addUsage(existing, usage);
  }
}

export class MemoryStore {
  readonly conversationId: ConversationId;
  readonly #harness: Pick<Harness, "snapshot" | "commit">;
  readonly #nodes = new Map<string, string>();
  readonly #provenance = new Map<string, NodeProvenance>();
  readonly #preparedTasks = new Set<string>();
  readonly #usage: Record<string, JsonRepresentation<Usage>> = {};
  readonly #leaves: Leaf[] = [];
  readonly #searchIndex = new SearchIndex();
  #scanned: number | undefined;
  #head: EntryRecord | undefined;
  #activeView: ActiveView | undefined;

  private constructor(
    harness: Pick<Harness, "snapshot" | "commit">,
    conversationId: ConversationId,
  ) {
    this.#harness = harness;
    this.conversationId = conversationId;
  }

  static async open(
    harness: Pick<Harness, "snapshot" | "commit">,
    conversationId: ConversationId,
    context: Context,
  ): Promise<MemoryStore> {
    const meta = await harness.snapshot(MemoryMetaDoc, conversationId, context);
    const keys = meta?.buckets ?? [];
    const buckets = await Promise.all(
      keys.map((key) => harness.snapshot(MemoryBucketDoc, conversationId, key, context)),
    );
    const store = new MemoryStore(harness, conversationId);
    store.#activeView = meta?.activeView;
    for (const id of Object.keys(meta?.preparedViews ?? {})) store.#preparedTasks.add(id);
    for (const [modelKey, usage] of Object.entries(meta?.usage ?? {})) {
      store.#usage[modelKey] = structuredClone(usage);
    }
    for (const bucket of buckets) {
      if (bucket === undefined) continue;
      for (const [label, text] of Object.entries(bucket.nodes)) {
        store.#nodes.set(label, text);
      }
      for (const [label, provenance] of Object.entries(bucket.provenance ?? {})) {
        store.#provenance.set(label, provenance);
      }
    }
    return store;
  }

  readonly #projector = new LeafProjector();

  ingest(entries: readonly EntryRecord[]): void {
    const newest = entries.at(-1)?.id;
    if (newest === undefined) return;
    const drafts: LeafDraft[] = [];
    for (const entry of entries) {
      if (this.#scanned !== undefined && entry.id <= this.#scanned) continue;
      this.observeHead(entry);
      drafts.push(...this.#projector.extract(entry));
    }
    this.append(drafts, newest);
  }

  scannedThrough(): number | undefined {
    return this.#scanned;
  }

  observeHead(entry: EntryRecord): void {
    if (entry.head !== undefined && (this.#head === undefined || this.#head.id < entry.id)) {
      this.#head = entry;
    }
  }

  activeView(): ActiveView | undefined {
    return this.#activeView;
  }

  activeSpans(...boundary: [] | [EntryRecord | undefined]): readonly Span[] | undefined {
    const view = this.#activeView;
    if (view === undefined)
      return parseMemorySpans(boundary.length === 0 ? this.#head : boundary[0]);
    return boundary.length === 0 || boundary[0]?.id === view.compactionEntryId
      ? view.spans
      : undefined;
  }

  async prepareView(
    taskId: TaskId,
    firstKeptEntryId: EntryId,
    spans: readonly Span[],
    budget: Budget,
    fallbackReason: string | undefined,
    context: Context,
  ): Promise<void> {
    const key = String(taskId);
    const candidate = {
      firstKeptEntryId,
      spans: spans.map((span) => ({ ...span, ...this.sourceAnchors(span) })),
      budget,
      extractorVersion: CURRENT_EXTRACTOR_VERSION,
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
    };
    await this.#harness.commit(async (tx) => {
      const meta = await tx.doc(MemoryMetaDoc, this.conversationId);
      meta.preparedViews ??= {};
      meta.preparedViews[key] = candidate;
    }, context);
    this.#preparedTasks.add(key);
  }

  async syncActiveView(context: Context): Promise<void> {
    if (this.#preparedTasks.size === 0) return;
    const result = await this.#harness.commit(async (tx) => {
      const meta = await tx.doc(MemoryMetaDoc, this.conversationId);
      const resolved: string[] = [];
      for (const [id, view] of Object.entries(meta.preparedViews ?? {})) {
        const task = await tx.task(Number(id) as TaskId);
        if (task !== undefined && task.state.outcome === undefined) continue;
        const outcome = task?.state.outcome;
        const result = outcome?.status === "completed" ? outcome.result : undefined;
        let entryId: EntryId | undefined;
        if (result && typeof result === "object" && !Array.isArray(result)) {
          if (typeof result.entryId === "number") entryId = result.entryId as EntryId;
          if (typeof result.submissionId === "number") {
            const submission = await tx.submission(result.submissionId as SubmissionId);
            if (submission?.status === "queued") continue;
            if (submission?.type === "write" && submission.status === "done") {
              entryId = submission.entry;
            }
          }
        }
        const entry = entryId === undefined ? undefined : await tx.entry(CompactionEntry, entryId);
        const message = entry?.model?.[0];
        if (
          entry !== undefined &&
          entry.conversationId === this.conversationId &&
          entry.head === view.firstKeptEntryId &&
          message !== undefined &&
          (meta.activeView === undefined || entry.id > meta.activeView.compactionEntryId)
        ) {
          meta.activeView = {
            ...(copyJson(view) as PreparedView),
            compactionEntryId: entry.id,
            committedAt: message.timestamp,
          };
        }
        resolved.push(id);
        delete meta.preparedViews?.[id];
      }
      return {
        resolved,
        view: meta.activeView === undefined ? undefined : (copyJson(meta.activeView) as ActiveView),
      };
    }, context);
    for (const id of result.resolved) this.#preparedTasks.delete(id);
    this.#activeView = result.view;
  }

  append(drafts: readonly LeafDraft[], scannedThrough: number): Leaf[] {
    const scanned = this.#scanned ?? Number.NEGATIVE_INFINITY;
    let index = this.#leaves.length;
    const added: Leaf[] = [];
    for (const draft of drafts) {
      if (draft.entry <= scanned) continue;
      const leaf = { ...draft, index: index++ };
      this.#searchIndex.append(leaf);
      this.#leaves.push(leaf);
      added.push(leaf);
    }
    if (scannedThrough > scanned) this.#scanned = scannedThrough;
    return added;
  }

  leafCount(): number {
    return this.#leaves.length;
  }

  leaf(index: number): Leaf | undefined {
    return this.#leaves[index];
  }

  leavesBefore(entry: number): number {
    let low = 0;
    let high = this.#leaves.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if ((this.#leaves[mid] as Leaf).entry < entry) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  node(span: Span): string | undefined {
    return this.#nodes.get(labelOf(span));
  }

  sourceAnchors(span: Span): SourceAnchors {
    const from = this.leaf(span.start);
    const to = this.leaf(endOf(span) - 1);
    return {
      ...(from === undefined ? {} : { fromEntryId: String(from.entry) }),
      ...(to === undefined ? {} : { toEntryId: String(to.entry) }),
    };
  }

  nodeProvenance(span: Span): NodeProvenance | undefined {
    return this.#provenance.get(labelOf(span));
  }

  nodeCount(): number {
    return this.#nodes.size;
  }

  usage(): Record<string, JsonRepresentation<Usage>> {
    return structuredClone(this.#usage);
  }

  async putNode(
    span: Span,
    text: string,
    context: Context,
    usage?: NodeUsage,
    provenance?: NodeProvenance,
  ): Promise<void> {
    const label = labelOf(span);
    if (this.#nodes.has(label)) return;
    const key = bucketKey(span);
    const result = await this.#harness.commit(async (tx) => {
      const bucket = await tx.doc(MemoryBucketDoc, this.conversationId, key, null);
      const inserted = bucket.nodes[label] === undefined;
      if (inserted) {
        bucket.nodes[label] = text;
        if (provenance !== undefined) {
          bucket.provenance ??= {};
          bucket.provenance[label] = provenance;
        }
        const meta = await tx.doc(MemoryMetaDoc, this.conversationId);
        if (!meta.buckets.includes(key)) meta.buckets.push(key);
        if (usage !== undefined) accumulateUsage(meta.usage, usage.modelKey, usage.usage);
      }
      const anchors = bucket.provenance?.[label];
      return {
        text: bucket.nodes[label] as string,
        inserted,
        provenance: anchors === undefined ? undefined : { ...anchors },
      };
    }, context);
    this.#nodes.set(label, result.text);
    if (result.provenance !== undefined) this.#provenance.set(label, result.provenance);
    if (result.inserted && usage !== undefined) {
      accumulateUsage(this.#usage, usage.modelKey, usage.usage);
    }
  }

  pendingLeaves(): number[] {
    const pending: number[] = [];
    for (const leaf of this.#leaves) {
      if (!this.#nodes.has(labelOf(leafSpan(leaf.index)))) {
        pending.push(leaf.index);
      }
    }
    return pending;
  }

  pendingMerges(): Span[] {
    const pending: Span[] = [];
    for (const label of this.#nodes.keys()) {
      const span = parseLabel(label);
      if (span === undefined || !isLeftHalf(span)) continue;
      if (!this.#nodes.has(labelOf(partnerOf(span)))) continue;
      const parent = parentOf(span);
      if (this.#nodes.has(labelOf(parent))) continue;
      pending.push(parent);
    }
    pending.sort((a, b) => a.start - b.start || a.size - b.size);
    return pending;
  }

  search(options: MemorySearchOptions): SearchHit[] {
    return searchLeaves(this.#leaves, options, this.#searchIndex);
  }

  searchPage(options: MemorySearchOptions): MemorySearchPage {
    return pageSearch((paged) => this.search(paged), options);
  }
}
