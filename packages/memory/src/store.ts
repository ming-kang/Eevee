import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type ConversationId,
  type Cursor,
  defineDoc,
  defineDocFamily,
  type EntryId,
  type EntryRecord,
  type Harness,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { type Leaf, type LeafDraft, type LeafKind, LeafProjector, type ToolFacts } from "./leaf.ts";
import {
  type MemorySearchOptions,
  type MemorySearchPage,
  pageSearch,
  queryTerms,
  type SearchHit,
  searchCandidates,
} from "./search.ts";
import {
  endOf,
  fourWayChildren,
  fourWayParentOf,
  isSummarySpan,
  isVirtualSpan,
  labelOf,
  leafSpan,
  parseLabel,
  type Span,
  splitSpan,
} from "./span.ts";
import { type Budget, parseMemoryLines, parseMemorySpans } from "./view.ts";

export const CURRENT_EXTRACTOR_VERSION = 3;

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

export type LeafStorageInput = LeafDraft & { readonly index: number };

export type LeafStorage = {
  count(): number;
  insertLeaves(leaves: readonly LeafStorageInput[]): void;
  leaf(index: number): Leaf | undefined;
  matchingLeaves(terms: readonly string[], before: number): Iterable<Leaf>;
  truncate(count: number): void;
  close(): void;
};

export type LeafStorageFactory = (conversationId: ConversationId) => LeafStorage | undefined;

type StoreHarness = Pick<Harness, "snapshot" | "commit"> & Partial<Pick<Harness, "conversation">>;

export type LeafRef = {
  entry: number;
  kind: LeafKind;
  at: number;
  results?: number[];
};

export type MemoryMetaState = {
  buckets: string[];
  usage: Record<string, JsonRepresentation<Usage>>;
  activeView?: ActiveView;
  preparedViews?: Record<string, PreparedView>;
  leafRefs?: LeafRef[];
  scannedThrough?: number;
};

const SCAN_PAGE = 200;

type PublishPlan = {
  leaves: Leaf[];
  newRefs: LeafRef[];
  baseRows: number;
};

function refOf(draft: LeafDraft): LeafRef {
  return {
    entry: draft.entry,
    kind: draft.kind,
    at: draft.at,
    ...(draft.results === undefined ? {} : { results: [...draft.results] }),
  };
}

function matchesRef(draft: LeafDraft, ref: LeafRef): boolean {
  return (
    draft.entry === ref.entry &&
    draft.kind === ref.kind &&
    draft.at === ref.at &&
    JSON.stringify(draft.results ?? null) === JSON.stringify(ref.results ?? null)
  );
}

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

/** Where forests from before turn-grouped leaves kept their Dreamer usage; read, never written. */
export const PreTurnMemoryUsageDoc = defineDoc<{
  usage: Record<string, JsonRepresentation<Usage>>;
}>({
  kind: "eevee.memory-meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ usage: {} }),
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
  readonly #harness: StoreHarness;
  readonly #nodes = new Map<string, string>();
  readonly #provenance = new Map<string, NodeProvenance>();
  readonly #preparedTasks = new Set<string>();
  readonly #usage: Record<string, JsonRepresentation<Usage>> = {};
  readonly #leaves: Leaf[] = [];
  readonly #leafStorage: LeafStorage | undefined;
  readonly #toolFacts: ToolFacts | undefined;
  #projector: LeafProjector;
  #scanned: number | undefined;
  #stableThrough: number | undefined;
  #refs: LeafRef[] = [];
  #persistedRefCount = 0;
  #refsDirty = false;
  #closed = false;
  #head: EntryRecord | undefined;
  #activeView: ActiveView | undefined;

  private constructor(
    harness: StoreHarness,
    conversationId: ConversationId,
    leafStorage: LeafStorage | undefined,
    toolFacts: ToolFacts | undefined,
  ) {
    this.#harness = harness;
    this.conversationId = conversationId;
    this.#leafStorage = leafStorage;
    this.#toolFacts = toolFacts;
    this.#projector = new LeafProjector(toolFacts);
  }

  static async open(
    harness: StoreHarness,
    conversationId: ConversationId,
    context: Context,
    leafStorage?: LeafStorageFactory,
    toolFacts?: ToolFacts,
  ): Promise<MemoryStore> {
    const meta = await harness.snapshot(MemoryMetaDoc, conversationId, context);
    const keys = meta?.buckets ?? [];
    const buckets = await Promise.all(
      keys.map((key) => harness.snapshot(MemoryBucketDoc, conversationId, key, context)),
    );
    const storage = leafStorage?.(conversationId);
    const store = new MemoryStore(harness, conversationId, storage, toolFacts);
    store.#activeView = meta?.activeView;
    for (const id of Object.keys(meta?.preparedViews ?? {})) store.#preparedTasks.add(id);
    for (const [modelKey, usage] of Object.entries(meta?.usage ?? {})) {
      store.#usage[modelKey] = structuredClone(usage);
    }
    for (const bucket of buckets) {
      if (bucket === undefined) continue;
      for (const [label, text] of Object.entries(bucket.nodes)) {
        const span = parseLabel(label);
        if (span !== undefined && isVirtualSpan(span)) continue;
        store.#nodes.set(label, text);
      }
      for (const [label, provenance] of Object.entries(bucket.provenance ?? {})) {
        const span = parseLabel(label);
        if (span !== undefined && isVirtualSpan(span)) continue;
        store.#provenance.set(label, provenance);
      }
    }
    if (storage !== undefined) {
      try {
        const refs = (meta?.leafRefs ?? []).map((ref) => ({
          entry: ref.entry,
          kind: ref.kind,
          at: ref.at,
          ...(ref.results === undefined ? {} : { results: [...ref.results] }),
        }));
        for (const ref of refs) {
          const covered = ref.results?.at(-1) ?? ref.entry;
          store.#coveredThrough.push(Math.max(store.#coveredThrough.at(-1) ?? 0, covered));
        }
        store.#refs = refs;
        store.#persistedRefCount = refs.length;
        store.#stableThrough = meta?.scannedThrough ?? store.#coveredThrough.at(-1);
        const rows = storage.count();
        if (rows > refs.length) {
          storage.truncate(refs.length);
        } else if (rows < refs.length) {
          await store.#rebuildStorage(context);
        }
        store.#scanned = store.#stableThrough;
      } catch (error) {
        storage.close();
        throw error;
      }
    }
    return store;
  }

  readonly #coveredThrough: number[] = [];

  ingest(entries: readonly EntryRecord[]): void {
    const extracted = this.#extractDrafts(entries);
    if (extracted === undefined) return;
    const stable = this.#stableCandidate(extracted.newest);
    const plan = this.#preparePublish(extracted.drafts);
    if (this.#leafStorage !== undefined) {
      try {
        this.#leafStorage.insertLeaves(plan.leaves);
      } catch (error) {
        this.#resetToStable();
        throw error;
      }
      this.#applyPublish(plan, extracted.newest, stable);
      this.#refsDirty = true;
      return;
    }
    this.#applyPublish(plan, extracted.newest, stable);
  }

  async ingestAsync(entries: readonly EntryRecord[], context: Context): Promise<void> {
    const storage = this.#leafStorage;
    if (storage === undefined) {
      this.ingest(entries);
      return;
    }
    const extracted = this.#extractDrafts(entries);
    if (extracted === undefined) return;
    const stable = this.#stableCandidate(extracted.newest);
    const plan = this.#preparePublish(extracted.drafts);
    try {
      storage.insertLeaves(plan.leaves);
    } catch (error) {
      this.#resetToStable();
      throw error;
    }
    const baseRefCount = this.#persistedRefCount;
    const appendedRefs = [...this.#refs.slice(baseRefCount), ...plan.newRefs];
    try {
      await this.#commitLeafRefs(context, baseRefCount, appendedRefs, stable);
    } catch (error) {
      storage.truncate(plan.baseRows);
      this.#resetToStable();
      throw error;
    }
    this.#applyPublish(plan, extracted.newest, stable);
    this.#persistedRefCount = baseRefCount + appendedRefs.length;
    this.#refsDirty = false;
  }

  async flushLeafRefs(context: Context): Promise<void> {
    if (this.#leafStorage === undefined || !this.#refsDirty) return;
    const baseRefCount = this.#persistedRefCount;
    const appendedRefs = this.#refs.slice(baseRefCount);
    await this.#commitLeafRefs(context, baseRefCount, appendedRefs, this.#stableThrough);
    this.#persistedRefCount = baseRefCount + appendedRefs.length;
    this.#refsDirty = false;
  }

  async #commitLeafRefs(
    context: Context,
    baseRefCount: number,
    appendedRefs: readonly LeafRef[],
    stable: number | undefined,
  ): Promise<void> {
    const copies = appendedRefs.map((ref) => ({
      entry: ref.entry,
      kind: ref.kind,
      at: ref.at,
      ...(ref.results === undefined ? {} : { results: [...ref.results] }),
    }));
    await this.#harness.commit(async (tx) => {
      const meta = await tx.doc(MemoryMetaDoc, this.conversationId);
      meta.leafRefs ??= [];
      if (meta.leafRefs.length !== baseRefCount)
        throw new Error("Memory leaf progress changed during ingestion");
      for (const ref of copies) meta.leafRefs.push(ref);
      if (stable !== undefined) {
        meta.scannedThrough = Math.max(meta.scannedThrough ?? -1, stable);
      }
    }, context);
  }

  scannedThrough(): number | undefined {
    return this.#scanned;
  }

  stableThrough(): number | undefined {
    return this.#stableThrough;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#leafStorage?.close();
  }

  #extractDrafts(
    entries: readonly EntryRecord[],
  ): { drafts: LeafDraft[]; newest: number } | undefined {
    const newest = entries.at(-1)?.id;
    if (newest === undefined) return undefined;
    const drafts: LeafDraft[] = [];
    for (const entry of entries) {
      if (this.#scanned !== undefined && entry.id <= this.#scanned) continue;
      this.observeHead(entry);
      drafts.push(...this.#projector.extract(entry));
    }
    return { drafts, newest };
  }

  #stableCandidate(newest: number): number {
    const pending = this.#projector.pendingEntry();
    const capped = pending === undefined ? newest : Math.min(newest, pending - 1);
    return this.#stableThrough === undefined ? capped : Math.max(this.#stableThrough, capped);
  }

  #preparePublish(drafts: readonly LeafDraft[]): PublishPlan {
    const base = this.leafCount();
    const leaves = drafts.map((draft, index) => ({ ...draft, index: base + index }));
    return {
      leaves,
      newRefs: this.#leafStorage === undefined ? [] : leaves.map(refOf),
      baseRows: this.#leafStorage?.count() ?? 0,
    };
  }

  #applyPublish(plan: PublishPlan, fedThrough: number, stable: number): void {
    for (const leaf of plan.leaves) {
      const covered = leaf.results?.at(-1) ?? leaf.entry;
      this.#coveredThrough.push(Math.max(this.#coveredThrough.at(-1) ?? 0, covered));
      if (this.#leafStorage === undefined) this.#leaves.push(leaf);
    }
    for (const ref of plan.newRefs) this.#refs.push(ref);
    if (stable > (this.#stableThrough ?? Number.NEGATIVE_INFINITY)) {
      this.#stableThrough = stable;
    }
    if (fedThrough > (this.#scanned ?? Number.NEGATIVE_INFINITY)) {
      this.#scanned = fedThrough;
    }
  }

  #resetToStable(): void {
    this.#projector = new LeafProjector(this.#toolFacts);
    this.#scanned = this.#stableThrough;
  }

  async #rebuildStorage(context: Context): Promise<void> {
    const storage = this.#leafStorage as LeafStorage;
    const stable = this.#stableThrough;
    if (stable === undefined) {
      throw new Error("Cannot rebuild leaf storage without a stable scanned watermark");
    }
    if (this.#harness.conversation === undefined) {
      throw new Error("Rebuilding leaf storage requires Harness.conversation");
    }
    const conversation = await this.#harness.conversation(this.conversationId, context);
    if (conversation === undefined) {
      throw new Error("Cannot rebuild leaf storage for an unknown conversation");
    }
    const projector = new LeafProjector(this.#toolFacts);
    let ordinal = 0;
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries(
        { maxEntryId: stable as EntryId, order: "ascending" },
        SCAN_PAGE,
        cursor,
        context,
      );
      const rows: LeafStorageInput[] = [];
      for (const entry of page.items) {
        for (const draft of projector.extract(entry)) {
          const ref = this.#refs[ordinal];
          if (ref === undefined || !matchesRef(draft, ref)) {
            throw new Error("Rebuilt leaf does not match the persisted leaf reference");
          }
          rows.push({ ...draft, index: ordinal });
          ordinal++;
        }
      }
      storage.insertLeaves(rows);
      cursor = page.next;
    } while (cursor !== undefined);
    if (ordinal !== this.#refs.length) {
      throw new Error("Rebuilt leaf does not match the persisted leaf reference");
    }
  }

  observeHead(entry: EntryRecord): void {
    if (entry.head !== undefined && (this.#head === undefined || this.#head.id < entry.id)) {
      this.#head = entry;
    }
  }

  async committedLines(context: Context) {
    const head = await this.#harness.commit(
      (tx) => tx.latestHeadMarker(this.conversationId),
      context,
    );
    return parseMemoryLines(head) ?? [];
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
    const plan = this.#preparePublish(drafts.filter((draft) => draft.entry > scanned));
    this.#leafStorage?.insertLeaves(plan.leaves);
    this.#applyPublish(plan, scannedThrough, scannedThrough);
    if (this.#leafStorage !== undefined) this.#refsDirty = true;
    return plan.leaves;
  }

  leafCount(): number {
    return this.#leafStorage === undefined ? this.#leaves.length : this.#refs.length;
  }

  leaf(index: number): Leaf | undefined {
    if (this.#closed) return undefined;
    if (this.#leafStorage !== undefined) {
      return index < 0 || index >= this.#refs.length ? undefined : this.#leafStorage.leaf(index);
    }
    return this.#leaves[index];
  }

  leavesBefore(entry: number): number {
    let low = 0;
    let high = this.leafCount();
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if ((this.#coveredThrough[mid] as number) < entry) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  node(span: Span): string | undefined {
    const stored = this.#nodes.get(labelOf(span));
    if (stored !== undefined) return stored;
    if (!isVirtualSpan(span)) return undefined;
    const [left, right] = splitSpan(span);
    const leftText = this.#nodes.get(labelOf(left));
    const rightText = this.#nodes.get(labelOf(right));
    return leftText === undefined || rightText === undefined
      ? undefined
      : `${leftText}\n${rightText}`;
  }

  sourceAnchors(span: Span): SourceAnchors {
    const from = this.leaf(span.start);
    const to = this.leaf(endOf(span) - 1);
    return {
      ...(from === undefined ? {} : { fromEntryId: String(from.entry) }),
      ...(to === undefined ? {} : { toEntryId: String(to.results?.at(-1) ?? to.entry) }),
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
    if (isVirtualSpan(span)) return;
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
    for (let index = 0; index < this.leafCount(); index++) {
      if (!this.#nodes.has(labelOf(leafSpan(index)))) {
        pending.push(index);
      }
    }
    return pending;
  }

  pendingMerges(): Span[] {
    const parents = new Map<string, Span>();
    for (const label of this.#nodes.keys()) {
      const span = parseLabel(label);
      if (span === undefined || !isSummarySpan(span)) continue;
      const parent = fourWayParentOf(span);
      parents.set(labelOf(parent), parent);
    }
    const pending: Span[] = [];
    for (const parent of parents.values()) {
      if (this.#nodes.has(labelOf(parent))) continue;
      if (fourWayChildren(parent).every((child) => this.#nodes.has(labelOf(child)))) {
        pending.push(parent);
      }
    }
    pending.sort((a, b) => a.start - b.start || a.size - b.size);
    return pending;
  }

  search(options: MemorySearchOptions): SearchHit[] {
    if (this.#closed) return [];
    const count = this.leafCount();
    const snapshot = Math.min(count, options.snapshot ?? options.before ?? count);
    const candidates: Iterable<Leaf> =
      this.#leafStorage === undefined
        ? this.#leaves
        : this.#leafStorage.matchingLeaves(
            queryTerms(options.query)
              .map((term) => term.toLowerCase())
              .filter((term) => term !== ""),
            snapshot,
          );
    return searchCandidates(candidates, options, snapshot);
  }

  searchPage(options: MemorySearchOptions): MemorySearchPage {
    return pageSearch((paged) => this.search(paged), options);
  }
}
