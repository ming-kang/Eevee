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
import {
  type Activity,
  agentKey,
  followStream,
  SharedStore,
  StoreCache,
  type StreamStatus,
  useShared,
} from "./shared.ts";

type AgentClient = Pick<EeveeClient, "streamAgent" | "listAgentEntries">;
type Gap = Extract<TranscriptItem, { kind: "gap" }>;

export type AgentSnapshot = StreamStatus & {
  view?: ConversationViewPayload;
  live?: LiveState;
  items: readonly TranscriptItem[];
  entries: readonly EntryRecord[];
  hasOlder: boolean;
  loadingOlder: boolean;
  historyError?: unknown;
};

export class AgentStore extends SharedStore<AgentSnapshot> {
  #projectId: ProjectId;
  #owner: AgentRef;
  #api: AgentClient;
  #transcript: ConversationTranscript;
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
    return new ConversationTranscript(
      httpEntryLoader((options) =>
        this.#api.listAgentEntries(this.#projectId, this.#owner, options),
      ),
      { pageSize: 60 },
    );
  }

  #flush = (change?: Partial<AgentSnapshot>) => {
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    const pending = this.#pending;
    this.#pending = undefined;
    this.patch({ ...pending, ...change });
  };

  #rows(items: readonly TranscriptItem[]) {
    const current = this.getSnapshot();
    const entries =
      items === current.items
        ? current.entries
        : items.flatMap((item) => (item.kind === "entry" ? [item.entry] : []));
    return { items, entries, hasOlder: items[0]?.kind === "earlier" };
  }

  #receive(view: ConversationViewPayload, batch: boolean) {
    const previous = this.getSnapshot().view;
    if (previous && previous.conversation.id !== view.conversation.id) {
      this.#transcript = this.#createTranscript();
      this.patch({ historyError: undefined, loadingOlder: false });
    }
    const { items } = this.#transcript.merge(asConversationView(view));
    this.#pending = {
      ...this.#rows(items),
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

  #load = async (gap?: Gap) => {
    const signal = this.#signal;
    if (!signal || signal.aborted || this.getSnapshot().loadingOlder) return;
    const transcript = this.#transcript;
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    this.patch({ loadingOlder: true, historyError: undefined });
    try {
      const result = await (gap
        ? transcript.fillGap(gap, context)
        : transcript.loadEarlier(context));
      if (signal.aborted || transcript !== this.#transcript) return;
      this.#flush({ ...this.#rows(result.items), loadingOlder: false });
    } catch (historyError) {
      if (!signal.aborted && transcript === this.#transcript)
        this.patch({ loadingOlder: false, historyError });
    }
  };
  loadAround = async (entryId: number, request: AbortSignal): Promise<boolean> => {
    const { view, entries } = this.getSnapshot();
    const end = entries.at(-1)?.id;
    const transcript = this.#transcript;
    if (
      !this.#signal ||
      !view ||
      !end ||
      !Number.isSafeInteger(entryId) ||
      entryId < 1 ||
      entryId > end
    )
      return false;
    const signal = AbortSignal.any([this.#signal, request]);
    if (signal.aborted) return false;
    if (entries.some((entry) => entry.id === entryId)) return true;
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
    const before = older.entries[radius + 1]?.id;
    const window = [...older.entries.slice(0, radius + 1).reverse(), ...newer.entries.slice(1)];
    const { items } = transcript.merge(syntheticWindowView(view, window, before));
    this.#flush(this.#rows(items));
    return true;
  };

  loadOlder = () => this.#load();
  fillGap = (gap: Gap) => this.#load(gap);
}

const agents = new StoreCache<AgentStore>(12);
export function useAgent(projectId: ProjectId, owner: AgentRef, { active }: Activity = {}) {
  const store = agents.get(
    agentKey(projectId, owner),
    () => new AgentStore(projectId, owner, client),
  );
  return {
    ...useShared(store, active),
    loadOlder: store.loadOlder,
    fillGap: store.fillGap,
    loadAround: store.loadAround,
  };
}
