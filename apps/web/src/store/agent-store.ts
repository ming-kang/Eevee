import {
  type AgentRef,
  asConversationView,
  BACKGROUND_CONTEXT,
  ConversationTranscript,
  type ConversationViewPayload,
  type EntryRecord,
  httpEntryLoader,
  type LiveState,
  liveStateOf,
  type ProjectId,
  syntheticWindowView,
  type TranscriptItem,
  withAbortSignal,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { client } from "../lib/client.ts";
import { earlierDialogue } from "./router-boundary.ts";
import {
  type Activity,
  agentKey,
  followStream,
  SharedStore,
  StoreCache,
  type StreamStatus,
  useShared,
} from "./shared.ts";
import { historyPageSize, TranscriptWindow } from "./transcript-window.ts";

type AgentClient = Pick<EeveeClient, "streamAgent" | "listAgentEntries">;
type Gap = Extract<TranscriptItem, { kind: "gap" }>;

export type AgentSnapshot = StreamStatus & {
  view?: ConversationViewPayload;
  live?: LiveState;
  items: readonly TranscriptItem[];
  entries: readonly EntryRecord[];
  hasOlder: boolean;
  loadingOlder: boolean;
};

export class AgentStore extends SharedStore<AgentSnapshot> {
  #projectId: ProjectId;
  #owner: AgentRef;
  #api: AgentClient;
  #transcript: TranscriptWindow;
  #signal?: AbortSignal;
  #pending?: Partial<AgentSnapshot>;
  #frame?: number;

  constructor(projectId: ProjectId, owner: AgentRef, api: AgentClient) {
    super({ entries: [], items: [], hasOlder: false, loadingOlder: false, connection: "closed" });
    this.#projectId = projectId;
    this.#owner = owner;
    this.#api = api;
    this.#transcript = this.#createTranscript();
  }

  #createTranscript() {
    return new TranscriptWindow(
      () =>
        new ConversationTranscript(
          httpEntryLoader(async (options) => {
            const page = await this.#api.listAgentEntries(this.#projectId, this.#owner, options);
            options.signal?.throwIfAborted();
            return page;
          }),
          { pageSize: historyPageSize },
        ),
    );
  }

  #flush = (change?: Partial<AgentSnapshot>) => {
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    const pending = this.#pending;
    this.#pending = undefined;
    this.patch({ ...pending, ...change });
  };

  setAnchor = (id?: number, visible?: readonly number[]) => {
    this.#transcript.anchor = id;
    if (visible) this.#transcript.visible = visible;
  };

  #rows(input: readonly TranscriptItem[], frontier?: number) {
    const visible = this.#transcript.visible;
    const span = frontier && this.#owner.kind === "router" ? [frontier, ...visible] : visible;
    const items = this.#transcript.bound(input, frontier, span);
    const current = this.getSnapshot();
    const entries =
      items === current.items
        ? current.entries
        : items.flatMap((item) => (item.kind === "entry" ? [item.entry] : []));
    return { items, entries, hasOlder: items[0]?.kind === "earlier" };
  }

  #receive(view: ConversationViewPayload, batch: boolean) {
    const previous = this.#pending?.view ?? this.getSnapshot().view;
    if (previous && previous.conversation.id !== view.conversation.id) {
      this.#transcript = this.#createTranscript();
      this.patch({ loadingOlder: false });
    }
    const items = this.#transcript.merge(asConversationView(view));
    const rows =
      items === (this.#pending?.items ?? this.getSnapshot().items)
        ? this.#pending
        : this.#rows(items);
    this.#pending = {
      ...rows,
      view,
      live: liveStateOf(view),
      connection: "open",
      error: undefined,
    };
    if (!batch || typeof requestAnimationFrame === "undefined") this.#flush();
    else this.#frame ??= requestAnimationFrame(() => this.#flush());
  }

  protected start(signal: AbortSignal) {
    this.#signal = signal;
    this.patch({ connection: "connecting", error: undefined });
    signal.addEventListener(
      "abort",
      () => this.#flush({ connection: "closed", loadingOlder: false }),
      { once: true },
    );
    void followStream(
      signal,
      () =>
        this.#api.streamAgent(this.#projectId, this.#owner, {
          signal,
          from: this.#transcript.resume?.from,
        }),
      (event, first) => {
        switch (event.type) {
          case "snapshot":
          case "patch":
            this.#receive(event.view, event.type === "patch");
            break;
          case "failed":
            this.#flush({ connection: "error", error: new Error(event.message) });
            break;
          case "reset":
            if (!first) throw new Error(event.reason);
            this.#flush({ connection: "error", error: new Error(event.reason) });
            return "done";
          case "end":
            if (event.reason !== "terminal" && event.reason !== "completed") {
              throw new Error(event.message ?? event.reason);
            }
            this.#flush({
              connection: "closed",
              ...(event.message && { error: new Error(event.message) }),
            });
            return "done";
        }
      },
      (error) => this.#flush({ connection: "error", error }),
    );
  }

  async #backward(signal: AbortSignal, gap?: Gap) {
    const { entries, view } = this.getSnapshot();
    const edge = gap?.upTo ?? entries[0]?.id ?? (view?.before && view.before + 1);
    if (!edge || !view) return;
    const transcript = this.#transcript;
    const page = await this.#api.listAgentEntries(this.#projectId, this.#owner, {
      order: "descending",
      maxEntryId: edge - 1,
      minEntryId: gap?.after,
      limit: historyPageSize + 1,
      signal,
    });
    if (signal.aborted || transcript !== this.#transcript) return;
    const older = page.entries.filter((entry) => entry.id !== gap?.after);
    const count = page.nextCursor
      ? Math.max(0, older.length - 1)
      : Math.min(historyPageSize, older.length);
    const before = older[count]?.id ?? gap?.after;
    const window = older.slice(0, count).reverse();
    if (!window.length) return;
    return transcript.merge(syntheticWindowView(view, window, before));
  }

  #load = async (request?: AbortSignal, gap?: Gap, reverse = false, frontier?: number) => {
    const stream = this.#signal;
    if (!stream || stream.aborted || request?.aborted || this.getSnapshot().loadingOlder) return;
    const signal = request ? AbortSignal.any([request, stream]) : stream;
    const transcript = this.#transcript;
    this.patch({ loadingOlder: true });
    try {
      const items = await (gap && !reverse
        ? transcript.forward(gap, withAbortSignal(signal, BACKGROUND_CONTEXT))
        : this.#backward(signal, gap));
      if (stream.aborted || transcript !== this.#transcript) return;
      const stalled = !signal.aborted && (!items || items === this.getSnapshot().items);
      this.#flush({
        ...(!signal.aborted && items && this.#rows(items, frontier)),
        loadingOlder: false,
      });
      if (stalled) return { error: null };
    } catch (error) {
      if (!stream.aborted && transcript === this.#transcript) {
        this.patch({ loadingOlder: false });
        if (!signal.aborted) return { error };
      }
    }
  };
  loadAround = async (entryId: number, request: AbortSignal): Promise<boolean> => {
    const { view, entries } = this.getSnapshot();
    const end = entries.at(-1)?.id;
    const transcript = this.#transcript;
    if (
      request.aborted ||
      !view ||
      !end ||
      !Number.isSafeInteger(entryId) ||
      entryId < 1 ||
      entryId > end
    )
      return false;
    if (entries.some((entry) => entry.id === entryId)) return true;
    if (!this.#signal || this.#signal.aborted) return false;
    const signal = AbortSignal.any([this.#signal, request]);
    const radius = 30;
    const [older, newer] = await Promise.all([
      this.#api.listAgentEntries(this.#projectId, this.#owner, {
        order: "descending",
        maxEntryId: entryId,
        limit: radius + 2,
        signal,
      }),
      this.#api.listAgentEntries(this.#projectId, this.#owner, {
        order: "ascending",
        minEntryId: entryId,
        maxEntryId: end,
        limit: radius + 1,
        signal,
      }),
    ]);
    if (
      signal.aborted ||
      transcript !== this.#transcript ||
      older.entries[0]?.id !== entryId ||
      newer.entries[0]?.id !== entryId
    )
      return false;
    const count = older.nextCursor ? older.entries.length - 1 : radius + 1;
    if (!count) return false;
    const before = older.entries[count]?.id;
    const window = [...older.entries.slice(0, count).reverse(), ...newer.entries.slice(1)];
    transcript.anchor = entryId;
    transcript.visible = [];
    const items = transcript.merge(syntheticWindowView(view, window, before));
    this.#flush(this.#rows(items));
    return true;
  };

  loadOlder = (signal?: AbortSignal, frontier?: number) =>
    this.#load(signal, undefined, false, frontier);
  fillGap = (gap: Gap, reverse = false, signal?: AbortSignal, frontier?: number) =>
    this.#load(signal, gap, reverse, frontier);
}

const agents = new StoreCache<AgentStore>(12);
export function useAgent(projectId: ProjectId, owner: AgentRef, { active }: Activity = {}) {
  const store = agents.get(
    agentKey(projectId, owner),
    () => new AgentStore(projectId, owner, client),
  );
  return {
    ...useShared(store, active),
    subscribed: store.retained,
    loadOlder: store.loadOlder,
    fillGap: store.fillGap,
    loadAround: store.loadAround,
    async loadDialogue(before: number, signal: AbortSignal) {
      const conversationId = store.getSnapshot().view?.conversation.id;
      if (!conversationId || owner.kind !== "router" || !store.retained || signal.aborted) return;
      try {
        const target = await earlierDialogue(
          (query) => client.getRouterTree(projectId, query, signal),
          conversationId,
          before,
        );
        if (
          target &&
          !signal.aborted &&
          store.getSnapshot().view?.conversation.id === conversationId
        )
          await store.loadAround(target, signal);
      } catch (error) {
        if (!signal.aborted) return { error };
      }
    },
    setAnchor: store.setAnchor,
  };
}
