import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type {
  CommitObservation,
  Conversation,
  ConversationId,
  EntryId,
  Harness,
} from "@earendil-works/pi-durable";
import {
  Dreamer,
  findLatestMemoryView,
  type MemoryAccess,
  type MemoryEntryView,
  MemoryForest,
  type MemoryLeaf,
  type MemoryLeafStore,
  MemoryQueryError,
  type MemorySearchInput,
  type MemorySearchResult,
  type MemoryZoomInput,
  type MemoryZoomResult,
  memoryViewOfEntry,
  type Summarize,
  searchMemory,
  storeLeafReader,
  topNodes,
  zoomMemory,
} from "@eevee/memory";
import type {
  MemoryCompactionView,
  MemoryOverviewResponse,
  MemoryReportReply,
  RouterMemoryStatus,
} from "@eevee/protocol";
import { MEMORY_INGEST_PAGE, MemoryIngest } from "./memory-ingest.ts";
import type { RouterMemorySummaries } from "./memory-summaries.ts";
import { usageTotals } from "./usage.ts";

export type {
  MemoryCompactionView,
  MemoryReportReply,
  RouterMemoryStatus,
} from "@eevee/protocol";

export const MEMORY_SYNC_DEBOUNCE_MS = 250;

export type RouterMemoryOverview = MemoryOverviewResponse;

function toCompactionView(view: MemoryEntryView): MemoryCompactionView {
  return {
    entryId: view.entryId,
    at: view.at,
    lines: view.lines,
    ...(view.opening === undefined ? {} : { opening: view.opening }),
  };
}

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
  #dirty = true;
  #syncing: Promise<void> | undefined;
  #lastView: MemoryCompactionView | undefined;
  #viewLoaded = false;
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
        let sawRootEntry = false;
        for (const change of publication.changes) {
          if (change.type !== "entry" || change.value.conversationId !== root.id) continue;
          sawRootEntry = true;
          const view = memoryViewOfEntry(change.value);
          if (view !== undefined) {
            this.#lastView = toCompactionView(view);
            this.#viewLoaded = true;
          }
        }
        if (sawRootEntry) {
          this.#dirty = true;
          this.request();
        }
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
      this.#syncIfDirty(this.#context).catch((error: unknown) => {
        if (!this.#closed) this.#options.onError?.(error);
      });
    }, MEMORY_SYNC_DEBOUNCE_MS);
  }

  async sync(context: Context): Promise<void> {
    if (this.#closed) return;
    this.#dirty = false;
    const run = this.ingest.sync(context).then(
      (added) => {
        if (added > 0 && !this.#closed) {
          this.dreamer.wake();
          this.#changed();
        }
      },
      (error) => {
        this.#dirty = true;
        throw error;
      },
    );
    this.#syncing = run;
    try {
      await run;
    } finally {
      if (this.#syncing === run) this.#syncing = undefined;
    }
  }

  async #syncIfDirty(context: Context): Promise<void> {
    while (!this.#closed) {
      if (this.#dirty || !this.store.status().ready) {
        await this.sync(context);
        return;
      }
      const syncing = this.#syncing;
      if (syncing === undefined) return;
      await syncing.catch(() => undefined);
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
    await this.#syncIfDirty(context);
    return searchMemory(this.store, input);
  }

  async zoom(input: MemoryZoomInput, context: Context): Promise<MemoryZoomResult> {
    await this.#syncIfDirty(context);
    return zoomMemory(this.store, this.forest, input);
  }

  async overview(context: Context): Promise<RouterMemoryOverview> {
    await this.#syncIfDirty(context);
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
    await this.#syncIfDirty(context);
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
      text: contentText(message.content).trim(),
    };
  }

  async latestView(context: Context): Promise<MemoryCompactionView | undefined> {
    if (this.#viewLoaded) return this.#lastView;
    const found = await findLatestMemoryView((cursor) =>
      this.#root.entries({ order: "descending" }, MEMORY_INGEST_PAGE, cursor, context),
    );
    if (!this.#viewLoaded) {
      this.#lastView = found === undefined ? undefined : toCompactionView(found);
      this.#viewLoaded = true;
    }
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
