import type { ProjectId } from "@eevee/protocol";

export type DocumentDraft = {
  readonly content: string;
  readonly saved: string;
  readonly mtimeMs: number;
  readonly binding: number;
};

export const isDirty = (draft: DocumentDraft | undefined) =>
  draft !== undefined && draft.content !== draft.saved;

const NONE: ReadonlySet<string> = new Set();

export function createDocumentDrafts() {
  const drafts = new Map<ProjectId, Map<string, DocumentDraft>>();
  const dirty = new Map<ProjectId, ReadonlySet<string>>();
  const listeners = new Set<() => void>();
  const get = (projectId: ProjectId, id: string) => drafts.get(projectId)?.get(id);
  function set(projectId: ProjectId, id: string, draft: DocumentDraft | undefined) {
    if (get(projectId, id) === draft) return;
    const project = drafts.get(projectId) ?? new Map<string, DocumentDraft>();
    if (draft) project.set(id, draft);
    else project.delete(id);
    if (project.size) drafts.set(projectId, project);
    else drafts.delete(projectId);
    const unsaved = dirty.get(projectId) ?? NONE;
    if (unsaved.has(id) !== isDirty(draft)) {
      const next = new Set(unsaved);
      if (!next.delete(id)) next.add(id);
      if (next.size) dirty.set(projectId, next);
      else dirty.delete(projectId);
    }
    for (const notify of listeners) notify();
  }
  return {
    get,
    set,
    saved(projectId: ProjectId, id: string, saved: string, mtimeMs: number, binding: number) {
      const draft = get(projectId, id);
      if (draft?.binding === binding) set(projectId, id, { ...draft, saved, mtimeMs });
    },
    dirty: (projectId: ProjectId) => dirty.get(projectId) ?? NONE,
    dirtyProjects: () => [...dirty.keys()],
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type LeaveRequest = {
  readonly id: string;
  readonly name: string;
  readonly proceed: () => void;
};

export function requestLeave(
  pending: LeaveRequest | undefined,
  id: string,
  dirty: ReadonlySet<string>,
): "ignore" | "confirm" | "proceed" {
  if (pending) return "ignore";
  return dirty.has(id) ? "confirm" : "proceed";
}

export function settleLeave(
  pending: LeaveRequest,
  open: ReadonlySet<string>,
  dirty: ReadonlySet<string>,
): "drop" | "wait" | "proceed" {
  if (!open.has(pending.id)) return "drop";
  return dirty.has(pending.id) ? "wait" : "proceed";
}
