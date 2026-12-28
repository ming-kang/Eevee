import type { InputMode, ProjectId } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { loadOverflow, storeOverflow } from "./draft-overflow.ts";
import {
  type Draft,
  emptyDraft,
  hasDraft,
  leaveDraft,
  readDraft,
  readDraftOverflow,
  reviseDraft,
  routerDraftKey,
  withRequestId,
  writeDraft,
  writeDraftOverflow,
} from "./drafts.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import type { LocaleKey } from "./i18n-core.ts";
import { removeStorage } from "./storage.ts";

const unsaved: LocaleKey = "Draft is kept for this visit but could not be saved for reload.";
const PERSIST_DEBOUNCE_MS = 250;

const flushers = new Set<() => void>();
let flushHookInstalled = false;

function ensureFlushHooks() {
  if (flushHookInstalled || typeof window === "undefined") return;
  flushHookInstalled = true;
  const flushAll = () => {
    for (const flush of flushers) flush();
  };
  window.addEventListener("pagehide", flushAll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAll();
  });
}

function openDraft(key: string) {
  const draft = readDraft(undefined, key);
  let overflow = readDraftOverflow(undefined, key);
  let state: {
    draft: Draft;
    busy: boolean;
    error?: Problem;
    storageError?: LocaleKey;
  } = { draft, busy: overflow };
  const listeners = new Set<() => void>();
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let generation = 0;
  let revision = 0;

  function update(next: Partial<typeof state>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }

  async function persistNow(target: Draft) {
    const writing = ++revision;
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    dirty = false;
    if (writeDraft(undefined, key, target)) {
      if (overflow) {
        overflow = false;
        void storeOverflow(key).catch(() => undefined);
      }
      if (state.draft === target && state.storageError) {
        update({ storageError: undefined });
      }
    } else {
      try {
        await storeOverflow(key, target);
        if (revision !== writing) return;
        overflow = writeDraftOverflow(undefined, key);
        if (state.draft === target) update({ storageError: overflow ? undefined : unsaved });
      } catch {
        if (state.draft === target) update({ storageError: unsaved });
      }
    }
  }

  function flush() {
    if (dirty) void persistNow(state.draft);
  }

  function schedulePersist(target: Draft) {
    ensureFlushHooks();
    flushers.add(flush);
    dirty = true;
    if (persistTimer !== undefined) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      if (dirty) void persistNow(state.draft);
    }, PERSIST_DEBOUNCE_MS);
    update({
      draft: target,
      error: target.requestId === state.draft.requestId ? state.error : undefined,
    });
  }

  let restored = !overflow;
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (overflow && !restored) {
        restored = true;
        const loading = revision;
        void loadOverflow(key).then(
          (saved) => {
            if (loading === revision)
              update({ ...(saved ? { draft: saved } : { storageError: unsaved }), busy: false });
          },
          () => {
            if (loading === revision) update({ storageError: unsaved, busy: false });
          },
        );
      }
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
    generation: () => generation,
    change(next: (draft: Draft) => Draft) {
      if (!state.busy) schedulePersist(reviseDraft(state.draft, next(state.draft)));
    },
    swap(next: (draft: Draft) => Draft) {
      if (state.busy) return;
      generation++;
      schedulePersist(next(state.draft));
    },
    async send(send: (draft: Draft) => Promise<unknown>, mode: InputMode = "steer") {
      if (state.busy || !hasDraft(state.draft)) return;
      const submitted = withRequestId(state.draft, () => crypto.randomUUID(), mode);
      const firstAttempt = submitted !== state.draft;
      update({ draft: submitted, busy: true, error: undefined });
      if (firstAttempt) await persistNow(submitted);
      if (state.draft !== submitted) return;
      try {
        await send(submitted);
        if (state.draft !== submitted) return;
        const cleared = leaveDraft(submitted);
        generation++;
        update({ draft: cleared, busy: false });
        await persistNow(cleared);
      } catch (error) {
        if (state.draft === submitted) update({ error: toProblem(error), busy: false });
      }
    },
    discard() {
      generation++;
      revision++;
      if (persistTimer !== undefined) {
        clearTimeout(persistTimer);
        persistTimer = undefined;
      }
      dirty = false;
      flushers.delete(flush);
      overflow = false;
      update({
        draft: emptyDraft(),
        busy: false,
        error: undefined,
        storageError: undefined,
      });
      removeStorage(key);
      void storeOverflow(key).catch(() => undefined);
    },
  };
}

type DraftStore = ReturnType<typeof openDraft>;

const drafts = new Map<string, DraftStore>();

function discardDraft(key: string) {
  const store = drafts.get(key);
  if (store) {
    store.discard();
    drafts.delete(key);
    return;
  }
  removeStorage(key);
  void storeOverflow(key).catch(() => undefined);
}

export function clearProjectDrafts(projectId: ProjectId) {
  discardDraft(routerDraftKey(projectId));
}

export function getDraftStore(key: string): DraftStore {
  let store = drafts.get(key);
  if (!store) {
    store = openDraft(key);
    drafts.set(key, store);
  }
  return store;
}

export function useDraft(key: string) {
  const store = getDraftStore(key);
  return { ...useSyncExternalStore(store.subscribe, store.snapshot), store };
}
