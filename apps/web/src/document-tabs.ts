import type { WorkspaceFile } from "@eevee/protocol";
import { asRecord } from "./transcript.ts";

export type DocumentTab =
  | { kind: "today"; date: string }
  | { kind: "file"; workspaceId: string; file: Omit<WorkspaceFile, "workspace"> };

export type DocumentTabs = { tabs: DocumentTab[]; active: string | null };

const TODAY_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export const documentTabsKey = (projectId: string) => `eevee:doc-tabs:${projectId}`;

export function documentTabId(tab: DocumentTab) {
  if (tab.kind === "today") return `today:${tab.date}`;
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
  id: string,
  tab: DocumentTab,
): DocumentTabs {
  const index = state.tabs.findIndex((item) => documentTabId(item) === id);
  const nextId = documentTabId(tab);
  if (index < 0 || state.tabs.some((item) => documentTabId(item) === nextId)) {
    return openDocumentTab(state, tab);
  }
  return { active: nextId, tabs: state.tabs.map((item, i) => (i === index ? tab : item)) };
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
  workspaceIds: ReadonlySet<string>,
): DocumentTabs {
  return state.tabs.reduce(
    (current, tab) =>
      tab.kind === "today" || workspaceIds.has(tab.workspaceId)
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
      const { kind, date, workspaceId, file } = asRecord(value);
      let tab: DocumentTab;
      if (kind === "today" && typeof date === "string" && TODAY_DATE.test(date)) {
        tab = { kind, date };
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
