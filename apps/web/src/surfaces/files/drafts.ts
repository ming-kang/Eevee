import { isWorkspaceKey, type ProjectId } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { type FileRef, rowId } from "./tree-model.ts";

export type Draft = FileRef & { binding: number; mtimeMs: number; sha256: string; text: string };
export type DocumentId = FileRef & { projectId: ProjectId };
const prefix = "eevee:editor:";
const keyOf = ({ projectId, ...file }: DocumentId) => `${prefix}${projectId}/${rowId(file)}`;

export function draftStorage(storage: () => Storage) {
  const drafts = new Map<string, Draft>();
  const unsynced = new Set<string>();
  const saving = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const handle of listeners) handle();
  };
  const subscribe = (handle: () => void) => {
    listeners.add(handle);
    return () => {
      listeners.delete(handle);
    };
  };
  try {
    const store = storage();
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key?.startsWith(prefix)) continue;
      try {
        const value: Draft = JSON.parse(store.getItem(key) ?? "null");
        if (
          value &&
          typeof value.text === "string" &&
          typeof value.path === "string" &&
          isWorkspaceKey(value.workspace) &&
          Number.isSafeInteger(value.binding) &&
          Number.isFinite(value.mtimeMs) &&
          typeof value.sha256 === "string" &&
          /^[0-9a-f]{64}$/.test(value.sha256) &&
          key.endsWith(`/${rowId(value)}`)
        )
          drafts.set(key, value);
      } catch {}
    }
  } catch {}
  const update = (id: DocumentId, draft?: Draft) => {
    const key = keyOf(id);
    if (draft) drafts.set(key, draft);
    else drafts.delete(key);
    try {
      if (draft) storage().setItem(key, JSON.stringify(draft));
      else storage().removeItem(key);
      unsynced.delete(key);
    } catch {
      if (draft) unsynced.add(key);
      else unsynced.delete(key);
    }
    notify();
  };
  return {
    subscribe,
    update,
    read: (id: DocumentId) => drafts.get(keyOf(id)),
    hasUnsynced: () => unsynced.size > 0,
    failed: (id: DocumentId) => unsynced.has(keyOf(id)),
    saving: (id: DocumentId) => saving.has(keyOf(id)),
    list: (projectId: ProjectId) =>
      [...drafts.entries()]
        .filter(([key]) => key.startsWith(`${prefix}${projectId}/`))
        .map(([, draft]) => draft),
    async save(id: DocumentId, draft: Draft, write: () => Promise<unknown>) {
      const key = keyOf(id);
      if (saving.has(key) || drafts.get(key) !== draft) return false;
      saving.add(key);
      notify();
      try {
        await write();
        if (drafts.get(key) !== draft) return false;
        update(id);
        return true;
      } finally {
        saving.delete(key);
        notify();
      }
    },
  };
}
export const edits = draftStorage(() => sessionStorage);
export function useFileDraft(id: DocumentId) {
  const draft = useSyncExternalStore(edits.subscribe, () => edits.read(id));
  const saving = useSyncExternalStore(edits.subscribe, () => edits.saving(id));
  return { draft, saving, failed: edits.failed(id) };
}
export function useDraftPaths(projectId: ProjectId) {
  return useSyncExternalStore(edits.subscribe, () =>
    JSON.stringify(edits.list(projectId).map(rowId)),
  );
}
