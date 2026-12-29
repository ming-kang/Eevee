import {
  deepEqualJson,
  type InputMode,
  type ProjectId,
  type SendMessageRequest,
} from "@eevee/protocol";
import { errorDetail } from "../lib/errors.ts";
import { canSend, type Draft, emptyDraft, payload, prepare } from "./draft-model.ts";
import { type DraftShelf, draftStorage } from "./draft-storage.ts";

type State = DraftShelf & {
  sending: boolean;
  error?: string;
  loading?: boolean;
  unsaved?: boolean;
  focus?: boolean;
  compact?: { text: string; error?: string };
};

type Storage = Pick<ReturnType<typeof draftStorage>, "load" | "save"> & { discard?: () => void };
export function openDraft(storage: Storage) {
  let state: State = { draft: emptyDraft(), sending: false };
  let discarded = false;
  const listeners = new Set<() => void>();
  const update = (next: Partial<State>) => {
    if (discarded) return;
    state = { ...state, ...next };
    for (const notify of listeners) notify();
  };
  try {
    const saved = storage.load();
    if (saved instanceof Promise) {
      update({ loading: true });
      void saved.then(
        (shelf) => update({ ...shelf, loading: false }),
        () => update({ loading: false, unsaved: true }),
      );
    } else update(saved);
  } catch {
    update({ unsaved: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  async function persist() {
    if (discarded) return;
    clearTimeout(timer);
    timer = undefined;
    const seq = ++revision;
    let unsaved = false;
    try {
      await storage.save(state);
    } catch {
      unsaved = true;
    }
    if (seq === revision && !!state.unsaved !== unsaved) update({ unsaved });
  }
  function flush() {
    if (timer !== undefined) void persist();
  }
  function replace(draft: Draft) {
    if (discarded || state.loading || state.draft === draft) return;
    update({ draft, error: state.outbox ? state.error : undefined });
    clearTimeout(timer);
    timer = setTimeout(persist, 200);
  }
  function change(edit: (draft: Draft) => Draft) {
    if (discarded) return;
    const draft = edit(state.draft);
    if (draft === state.draft || (state.draft.submission && deepEqualJson(draft, state.draft)))
      return;
    replace({ ...draft, submission: undefined });
  }
  async function send(
    post: (input: SendMessageRequest) => Promise<unknown>,
    mode: InputMode,
    retry = false,
  ) {
    if (discarded || state.loading || state.sending || retry !== !!state.outbox) return;
    const candidate = state.outbox ?? state.draft;
    if (!canSend(candidate)) return;
    const outbox = prepare(candidate, mode);
    const next = retry ? state.draft : (outbox.returned?.previous ?? emptyDraft());
    update({ sending: true, draft: next, outbox, error: undefined });
    await persist();
    if (discarded) return;
    try {
      await post(payload(outbox));
      update({ sending: false, outbox: undefined });
    } catch (error) {
      if (discarded) return;
      const restore = !retry && state.draft === next;
      update({
        sending: false,
        error: errorDetail(error),
        ...(restore && { draft: outbox, outbox: undefined }),
      });
      throw error;
    } finally {
      await persist();
    }
  }
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    change,
    replace,
    flush,
    send,
    discard() {
      if (discarded) return;
      discarded = true;
      clearTimeout(timer);
      timer = undefined;
      state = { draft: emptyDraft(), sending: false };
      storage.discard?.();
      for (const notify of listeners) notify();
      listeners.clear();
    },
    setCompact: (compact?: State["compact"]) => update({ compact }),
    discardUnconfirmed() {
      if (state.sending) return;
      update({ outbox: undefined, error: undefined });
      void persist();
    },
    focus: (focus: boolean) => update({ focus }),
  };
}

export type DraftStore = ReturnType<typeof openDraft>;
const stores = new Map<ProjectId, DraftStore>();
const storageFor = (projectId: ProjectId) => draftStorage(`eevee-next:draft:${projectId}`);
export function discardProjectDraft(projectId: ProjectId): void {
  const store = stores.get(projectId);
  stores.delete(projectId);
  if (store) store.discard();
  else storageFor(projectId).discard();
}
export function draftStore(projectId: ProjectId) {
  let store = stores.get(projectId);
  if (!store) {
    store = openDraft(storageFor(projectId));
    stores.set(projectId, store);
  }
  return store;
}

if (typeof window !== "undefined") {
  const flush = () => {
    for (const store of stores.values()) store.flush();
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
  });
}
