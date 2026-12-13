import type { Context } from "@earendil-works/chord/context";
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";
import {
  type CommitObservation,
  CompactionEntry,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import {
  Dreamer,
  type DreamerStatus,
  type MemoryAccess,
  MemoryForest,
  type MemoryLeaf,
  type MemoryLeafStore,
  MemoryQueryError,
  type MemorySearchInput,
  type MemorySearchResult,
  type MemoryZoomInput,
  type MemoryZoomNode,
  type MemoryZoomResult,
  memoryViewBlocks,
  type Summarize,
  searchMemory,
  storeLeafReader,
  topNodes,
  zoomMemory,
} from "@eevee/memory";
import { MEMORY_INGEST_PAGE, MemoryIngest } from "./memory-ingest.ts";
import type { RouterMemorySummaries } from "./memory-summaries.ts";
import { usageTotals } from "./usage.ts";

export const MEMORY_SYNC_DEBOUNCE_MS = 250;

export type RouterMemoryStatus = DreamerStatus & {
  readonly ready: boolean;
  readonly leafCount: number;
};

export type MemoryCompactionView = {
  readonly entryId: number;
  readonly at: number;
  readonly lines: string[];
  readonly opening?: string;
};

export type RouterMemoryOverview = {
  readonly status: RouterMemoryStatus;
  readonly usage: { readonly totalTokens: number; readonly cost: number };
  readonly nodes: MemoryZoomNode[];
  readonly lastView?: MemoryCompactionView;
};

function compactionView(entry: EntryRecord): MemoryCompactionView | undefined {
  if (!CompactionEntry.is(entry)) return undefined;
  const message = entry.model?.find((item) => item.role === "user");
  if (message?.role !== "user") return undefined;
  const blocks = memoryViewBlocks(contentText(message.content));
  return blocks === undefined ? undefined : { entryId: entry.id, at: message.timestamp, ...blocks };
}

export type MemoryReportReply = {
  readonly leafId: number;
  readonly conversationId: number;
  readonly entryId: number;
  readonly at: number;
  readonly text: string;
};

const replyText = (message: AssistantMessage): string =>
  message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();

export type RouterMemoryOptions = {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly store: MemoryLeafStore;
  readonly summaries: RouterMemorySummaries;
  readonly summarizer: () => Summarize | undefined;
  readonly context: Context;
  readonly opening?: (context: Context) => Promise<string | undefined>;
  readonly onError?: (error: unknown) => void;
};

export class RouterMemory implements MemoryAccess {
  readonly store: MemoryLeafStore;
  readonly summaries: RouterMemorySummaries;
  readonly ingest: MemoryIngest;
  readonly forest: MemoryForest;
  readonly dreamer: Dreamer;
  readonly #context: Context;
  readonly #options: RouterMemoryOptions;
  readonly #observation: CommitObservation;
  readonly #root: Conversation;
  readonly #harness: Harness;
  readonly #listeners = new Set<() => void>();
  #lastView: MemoryCompactionView | undefined;
  #viewScannedTo = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: RouterMemoryOptions) {
    const { harness, root, store, summaries } = options;
    this.store = store;
    this.summaries = summaries;
    this.#options = options;
    this.#context = options.context;
    this.#root = root;
    this.#harness = harness;
    this.ingest = new MemoryIngest(store, (minEntryId, cursor, context) =>
      root.entries(
        { minEntryId: minEntryId as EntryId, order: "ascending" },
        MEMORY_INGEST_PAGE,
        cursor,
        context,
      ),
    );
    this.forest = new MemoryForest(storeLeafReader(store), summaries);
    this.dreamer = new Dreamer({
      forest: this.forest,
      summaries,
      summarizer: options.summarizer,
      onChange: () => this.#changed(),
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    });
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (
          publication.changes.some(
            (change) => change.type === "entry" && change.value.conversationId === root.id,
          )
        )
          this.request();
      },
      end: () => undefined,
    });
  }

  start(): void {
    this.request();
    this.dreamer.wake();
  }

  request(): void {
    if (this.#closed || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.sync(this.#context).catch((error: unknown) => {
        if (!this.#closed) this.#options.onError?.(error);
      });
    }, MEMORY_SYNC_DEBOUNCE_MS);
  }

  async sync(context: Context): Promise<void> {
    if (this.#closed) return;
    const added = await this.ingest.sync(context);
    if (added > 0 && !this.#closed) {
      this.dreamer.wake();
      this.#changed();
    }
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        this.onError(error);
      }
    }
  }

  pendingBefore(firstKept: number): MemoryLeaf | undefined {
    return this.ingest.pendingBefore(firstKept);
  }

  opening(context: Context): Promise<string | undefined> {
    return this.#options.opening?.(context) ?? Promise.resolve(undefined);
  }

  onError(error: unknown): void {
    if (!this.#closed) this.#options.onError?.(error);
  }

  status(): RouterMemoryStatus {
    const { ready, leafCount } = this.store.status();
    return { ...this.dreamer.status(), ready, leafCount };
  }

  async search(input: MemorySearchInput, context: Context): Promise<MemorySearchResult> {
    await this.sync(context);
    return searchMemory(this.store, input);
  }

  async zoom(input: MemoryZoomInput, context: Context): Promise<MemoryZoomResult> {
    await this.sync(context);
    return zoomMemory(this.store, this.forest, input);
  }

  async overview(context: Context): Promise<RouterMemoryOverview> {
    await this.sync(context);
    const status = this.status();
    const lastView = await this.latestView(context);
    return {
      status,
      usage: usageTotals(this.summaries.usage()),
      nodes: status.ready ? topNodes(this.forest, status.leafCount) : [],
      ...(lastView === undefined ? {} : { lastView }),
    };
  }

  async reportReply(leafId: number, context: Context): Promise<MemoryReportReply> {
    await this.sync(context);
    const report = this.store.getLeaf(leafId)?.report;
    const entryId = report?.answerEntryId;
    if (report === undefined || entryId === undefined)
      throw new MemoryQueryError("not_found", `Memory entry ${leafId} has no Worker reply.`);
    const conversation = await this.#harness.conversation(
      report.conversationId as ConversationId,
      context,
    );
    const page = await conversation?.entries(
      { minEntryId: entryId as EntryId, maxEntryId: entryId as EntryId },
      1,
      undefined,
      context,
    );
    const message = page?.items[0]?.model?.findLast((item) => item.role === "assistant");
    if (message?.role !== "assistant")
      throw new MemoryQueryError(
        "not_found",
        `The Worker reply for memory entry ${leafId} is no longer available.`,
      );
    return {
      leafId,
      conversationId: report.conversationId,
      entryId,
      at: message.timestamp,
      text: replyText(message),
    };
  }

  async latestView(context: Context): Promise<MemoryCompactionView | undefined> {
    const after = this.#viewScannedTo;
    let cursor: Cursor | undefined;
    do {
      const page = await this.#root.entries(
        { minEntryId: (after + 1) as EntryId, order: "descending" },
        MEMORY_INGEST_PAGE,
        cursor,
        context,
      );
      for (const entry of page.items) {
        this.#viewScannedTo = Math.max(this.#viewScannedTo, entry.id);
        const view = compactionView(entry);
        if (view === undefined) continue;
        this.#lastView = view;
        return view;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return this.#lastView;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#observation.detach();
    await this.dreamer.close();
    this.store.close();
  }
}
