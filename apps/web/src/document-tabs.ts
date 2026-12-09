import type { WorkspaceFile } from "@eevee/protocol";
import { asRecord } from "./transcript.ts";

export type DocumentTab =
  | { kind: "note"; noteId: string }
  | { kind: "draft-note"; draftId: string }
  | { kind: "file"; workspaceId: string; file: Omit<WorkspaceFile, "workspace"> };

export type DocumentTabs = { tabs: DocumentTab[]; active: string | null };

export const documentTabsKey = (projectId: string) => `eevee:doc-tabs:${projectId}`;

export function documentTabId(tab: DocumentTab) {
  if (tab.kind === "note") return `note:${tab.noteId}`;
  if (tab.kind === "draft-note") return `draft-note:${tab.draftId}`;
  return `file:${encodeURIComponent(tab.workspaceId)}:${tab.file.path}`;
}

export function openDocumentTab(state: DocumentTabs, tab: DocumentTab): DocumentTabs {
  const active = documentTabId(tab);
  const index = state.tabs.findIndex((item) => documentTabId(item) === active);
  return {
    active,
    tabs:
      index < 0 ? [...state.tabs, tab] : state.tabs.map((item, i) => (i === index ? tab : item)),
  };
}

export function replaceDocumentTab(
  state: DocumentTabs,
  oldId: string,
  nextTab: DocumentTab,
): DocumentTabs {
  const nextId = documentTabId(nextTab);
  const oldIndex = state.tabs.findIndex((item) => documentTabId(item) === oldId);
  if (oldIndex < 0) return openDocumentTab(state, nextTab);
  const tabs: DocumentTab[] = [];
  for (let i = 0; i < state.tabs.length; i++) {
    const item = state.tabs[i];
    if (!item) continue;
    if (i === oldIndex) {
      if (!tabs.some((existing) => documentTabId(existing) === nextId)) tabs.push(nextTab);
    } else if (documentTabId(item) !== nextId) {
      tabs.push(item);
    }
  }
  return {
    tabs,
    active: state.active === oldId ? nextId : state.active,
  };
}

export function deriveNoteTitle(content: string, fallback: string): string {
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^#+\s+/, "")
      .replace(/^>\s+/, "")
      .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .trim();
    if (cleaned) return cleaned.length > 60 ? `${cleaned.slice(0, 59)}…` : cleaned;
  }
  return fallback;
}

export function closeDocumentTab(state: DocumentTabs, id: string): DocumentTabs {
  const index = state.tabs.findIndex((tab) => documentTabId(tab) === id);
  if (index < 0) return state;
  const tabs = state.tabs.filter((_, i) => i !== index);
  const next = tabs[index] ?? tabs[index - 1];
  return { tabs, active: state.active === id ? (next ? documentTabId(next) : null) : state.active };
}

export function pruneDocumentTabs(
  state: DocumentTabs,
  noteIds: ReadonlySet<string>,
  workspaceIds: ReadonlySet<string>,
): DocumentTabs {
  return state.tabs.reduce(
    (current, tab) =>
      tab.kind === "draft-note" ||
      (tab.kind === "note" ? noteIds.has(tab.noteId) : workspaceIds.has(tab.workspaceId))
        ? current
        : closeDocumentTab(current, documentTabId(tab)),
    state,
  );
}

export function parseDocumentTabs(raw: string | null): DocumentTabs {
  const empty: DocumentTabs = { tabs: [], active: null };
  if (!raw) return empty;
  try {
    const { tabs: saved, active } = asRecord(JSON.parse(raw));
    if (!Array.isArray(saved)) return empty;
    const tabs = new Map<string, DocumentTab>();
    for (const value of saved) {
      const { kind, noteId, workspaceId, file } = asRecord(value);
      let tab: DocumentTab;
      if (kind === "note" && typeof noteId === "string" && noteId) {
        tab = { kind, noteId };
      } else if (kind === "file" && typeof workspaceId === "string" && workspaceId) {
        const { path, name, dir, label, mimeType, size } = asRecord(file);
        if (
          typeof path !== "string" ||
          !path ||
          typeof name !== "string" ||
          !name ||
          typeof dir !== "string" ||
          typeof label !== "string" ||
          !label ||
          typeof mimeType !== "string" ||
          !mimeType ||
          typeof size !== "number" ||
          !Number.isSafeInteger(size) ||
          size < 0
        )
          continue;
        tab = { kind, workspaceId, file: { path, name, dir, label, mimeType, size } };
      } else continue;
      const id = documentTabId(tab);
      if (!tabs.has(id)) tabs.set(id, tab);
    }
    return {
      tabs: [...tabs.values()],
      active: typeof active === "string" && tabs.has(active) ? active : null,
    };
  } catch {
    return empty;
  }
}
