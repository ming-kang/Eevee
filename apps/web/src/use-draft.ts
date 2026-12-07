import { useSyncExternalStore } from "react";
import { errorMessage } from "./api.ts";
import { loadOverflow, storeOverflow } from "./draft-overflow.ts";
import {
  type Draft,
  emptyDraft,
  hasDraft,
  readDraft,
  readDraftOverflow,
  submitDraft,
  writeDraft,
  writeDraftOverflow,
} from "./drafts.ts";

const unsaved = "Draft is kept for this visit but could not be saved for reload.";

function openDraft(key: string) {
  let draft: Draft;
  let storageError = "";
  let overflow = false;
  try {
    draft = readDraft(localStorage, key);
    overflow = readDraftOverflow(localStorage, key);
  } catch {
    draft = emptyDraft();
    storageError = "Draft storage is unavailable.";
  }
  let state = { draft, busy: overflow, error: "", storageError };
  const listeners = new Set<() => void>();

  function update(next: Partial<typeof state>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }

  function persist(draft: Draft) {
    try {
      writeDraft(localStorage, key, draft);
      if (overflow) {
        overflow = false;
        void storeOverflow(key).catch(() => undefined);
      }
      update({ draft, storageError: "" });
    } catch {
      try {
        writeDraftOverflow(localStorage, key, draft.text);
        overflow = true;
        update({ draft, storageError: "" });
        void storeOverflow(key, draft).catch(() => {
          if (state.draft === draft) update({ storageError: unsaved });
        });
      } catch {
        update({ draft, storageError: unsaved });
      }
    }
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
      if (!state.busy) persist(next(state.draft));
    },
    async send(send: (draft: Draft) => Promise<unknown>) {
      if (state.busy || !hasDraft(state.draft)) return;
      const submitted = state.draft;
      update({ busy: true, error: "" });
      try {
        await submitDraft(submitted, send, () => persist(emptyDraft()));
      } catch (error) {
        update({ error: errorMessage(error) });
      } finally {
        update({ busy: false });
      }
    },
  };
}

const drafts = new Map<string, ReturnType<typeof openDraft>>();

export function useDraft(key: string) {
  let store = drafts.get(key);
  if (!store) {
    store = openDraft(key);
    drafts.set(key, store);
  }
  return { ...useSyncExternalStore(store.subscribe, store.snapshot), store };
}
