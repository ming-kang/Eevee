import type { Context } from "@earendil-works/chord/context";
import type { Cursor, EntryRecord, Page } from "@earendil-works/pi-durable";
import { estimateTokens, type MemoryLeaf, type MemoryLeafStore } from "@eevee/memory";
import { MEMORY_PROJECTION_VERSION, MemoryProjection } from "./memory-projection.ts";

export const MEMORY_INGEST_PAGE = 256;

export type MemoryEntryPager = (
  minEntryId: number,
  cursor: Cursor | undefined,
  context: Context,
) => Promise<Page<EntryRecord, Cursor>>;

export class MemoryIngest {
  readonly store: MemoryLeafStore;
  readonly #pager: MemoryEntryPager;
  #projection: MemoryProjection;
  #current: Promise<number> | undefined;
  #queued: Promise<number> | undefined;

  constructor(store: MemoryLeafStore, pager: MemoryEntryPager) {
    this.store = store;
    this.#pager = pager;
    if (store.status().projectionVersion !== MEMORY_PROJECTION_VERSION)
      store.reset(MEMORY_PROJECTION_VERSION);
    this.#projection = new MemoryProjection(store.status().cursorEntryId);
  }

  sync(context: Context): Promise<number> {
    if (this.#queued !== undefined) return this.#queued;
    const current = this.#current;
    if (current === undefined) return this.#start(context);
    const queued = current
      .catch(() => 0)
      .then(() => {
        this.#queued = undefined;
        return this.#start(context);
      });
    this.#queued = queued;
    return queued;
  }

  pendingBefore(firstKept: number): MemoryLeaf | undefined {
    const draft = this.#projection.pendingBefore(firstKept);
    if (draft === undefined) return undefined;
    return { ...draft, id: this.store.status().leafCount, tokens: estimateTokens(draft.text) };
  }

  #start(context: Context): Promise<number> {
    const run = this.#pass(context).finally(() => {
      if (this.#current === run) this.#current = undefined;
    });
    this.#current = run;
    return run;
  }

  async #pass(context: Context): Promise<number> {
    let added = 0;
    let cursor: Cursor | undefined;
    const minEntryId = this.#projection.scannedEntryId + 1;
    try {
      do {
        const page = await this.#pager(minEntryId, cursor, context);
        for (const entry of page.items) this.#projection.push(entry);
        cursor = page.next;
        const status = this.store.status();
        const leaves = this.#projection.take().map((draft, index) => ({
          ...draft,
          id: status.leafCount + index,
          tokens: estimateTokens(draft.text),
        }));
        const ready = status.ready || cursor === undefined;
        const cursorEntryId = this.#projection.cursorEntryId;
        if (leaves.length > 0 || cursorEntryId !== status.cursorEntryId || ready !== status.ready) {
          this.store.appendBatch({ leaves, cursorEntryId, ready });
        }
        added += leaves.length;
      } while (cursor !== undefined);
    } catch (error) {
      this.#projection = new MemoryProjection(this.store.status().cursorEntryId);
      throw error;
    }
    return added;
  }
}
