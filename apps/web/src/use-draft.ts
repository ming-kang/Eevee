import type { InputMode } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { errorMessage } from "./api.ts";
import { clearOverflowPrefix, loadOverflow, storeOverflow } from "./draft-overflow.ts";
import {
  type Draft,
  emptyDraft,
  hasDraft,
  readDraft,
  readDraftOverflow,
  reviseDraft,
  routerDraftKey,
  submitDraft,
  ticketDraftKey,
  withRequestId,
  writeDraft,
  writeDraftOverflow,
} from "./drafts.ts";
import { removeStorage, removeStoragePrefix } from "./storage.ts";

const unsaved = "Draft is kept for this visit but could not be saved for reload.";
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
  let state = { draft, busy: overflow, error: "", storageError: "" };
  const listeners = new Set<() => void>();
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  function update(next: Partial<typeof state>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }

  function persistNow(target: Draft) {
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
      if (state.draft === target && state.storageError !== "") {
        update({ storageError: "" });
      }
    } else if (writeDraftOverflow(undefined, key, target.text)) {
      overflow = true;
      if (state.draft === target && state.storageError !== "") {
        update({ storageError: "" });
      }
      void storeOverflow(key, target).catch(() => {
        if (state.draft === target) update({ storageError: unsaved });
      });
    } else if (state.draft === target) {
      update({ storageError: unsaved });
    }
  }

  function flush() {
    if (dirty) persistNow(state.draft);
  }

  function schedulePersist(target: Draft) {
    ensureFlushHooks();
    flushers.add(flush);
    dirty = true;
    if (persistTimer !== undefined) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      if (dirty) persistNow(state.draft);
    }, PERSIST_DEBOUNCE_MS);
    update({ draft: target });
  }

  let restored = !overflow;
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (overflow && !restored) {
        restored = true;
        void loadOverflow(key).then(
          (saved) =>
            update({ ...(saved ? { draft: saved } : { storageError: unsaved }), busy: false }),
          () => update({ storageError: unsaved, busy: false }),
        );
      }
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => state,
    change(next: (draft: Draft) => Draft) {
      if (!state.busy) schedulePersist(reviseDraft(state.draft, next(state.draft)));
    },
    async send(send: (draft: Draft) => Promise<unknown>, mode: InputMode = "steer") {
      if (state.busy || !hasDraft(state.draft)) return;
      const submitted = withRequestId(state.draft, () => crypto.randomUUID(), mode);
      if (submitted !== state.draft) persistNow(submitted);
      update({ draft: submitted, busy: true, error: "" });
      try {
        await submitDraft(submitted, send, () => {
          const cleared = emptyDraft();
          update({ draft: cleared });
          persistNow(cleared);
        });
      } catch (error) {
        update({ error: errorMessage(error) });
      } finally {
        update({ busy: false });
      }
    },
    discard() {
      if (persistTimer !== undefined) {
        clearTimeout(persistTimer);
        persistTimer = undefined;
      }
      dirty = false;
      flushers.delete(flush);
      overflow = false;
      update({ draft: emptyDraft(), busy: false, error: "", storageError: "" });
      removeStorage(key);
      void storeOverflow(key).catch(() => undefined);
    },
  };
}

type DraftStore = ReturnType<typeof openDraft>;

const drafts = new Map<string, DraftStore>();

export function discardDraft(key: string) {
  const store = drafts.get(key);
  if (store) {
    store.discard();
    drafts.delete(key);
    return;
  }
  removeStorage(key);
  void storeOverflow(key).catch(() => undefined);
}

export function clearProjectDrafts(projectId: string) {
  discardDraft(routerDraftKey(projectId));
  for (const prefix of [ticketDraftKey(projectId, ""), `eevee:draft:worker:${projectId}:`]) {
    for (const key of [...drafts.keys()]) if (key.startsWith(prefix)) discardDraft(key);
    removeStoragePrefix(prefix);
    void clearOverflowPrefix(prefix).catch(() => undefined);
  }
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
