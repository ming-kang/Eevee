import type { GitFileStatusCode, ProjectId, WorkspaceFile } from "@eevee/protocol";
import type { FileFocus } from "./document-quote.ts";
import { asRecord } from "./transcript.ts";

export type DocumentTab = {
  kind: "file";
  workspaceId: string;
  file: Omit<WorkspaceFile, "workspace">;
  visit?: number;
};

export type DocumentTabs = { tabs: DocumentTab[]; active: string | null };

export const documentTabsKey = (projectId: ProjectId) => `eevee:doc-tabs:${projectId}`;

export function documentTabId(tab: DocumentTab) {
  return `file:${encodeURIComponent(tab.workspaceId)}:${tab.file.path}`;
}

export function openDocumentTab(state: DocumentTabs, tab: DocumentTab): DocumentTabs {
  const active = documentTabId(tab);
  const index = state.tabs.findIndex((item) => documentTabId(item) === active);
  const opened = { ...tab, visit: (state.tabs[index]?.visit ?? 0) + 1 };
  return {
    active,
    tabs:
      index < 0
        ? [...state.tabs, opened]
        : state.tabs.map((item, i) => (i === index ? opened : item)),
  };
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
      workspaceIds.has(tab.workspaceId) ? current : closeDocumentTab(current, documentTabId(tab)),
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
      const { kind, workspaceId, file } = asRecord(value);
      if (kind !== "file" || typeof workspaceId !== "string" || !workspaceId) continue;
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
      const tab: DocumentTab = {
        kind,
        workspaceId,
        file: { path, name, dir, label, mimeType, size },
      };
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

type PreviewMode = {
  focus?: FileFocus;
  visit?: number;
  mode: "file" | "diff" | "pending" | "dirty" | "unavailable";
};

export type PreviewRevision = {
  readonly visit?: number;
  readonly revision: number;
};

export function syncPreviewRevision(
  current: PreviewRevision,
  visit: number | undefined,
  hasDraft: boolean,
): PreviewRevision {
  if (current.visit === visit) return current;
  return { visit, revision: hasDraft ? current.revision : current.revision + 1 };
}

export function previewMode(
  previous: PreviewMode | undefined,
  focus: FileFocus | undefined,
  visit: number | undefined,
  status: GitFileStatusCode | "pending" | undefined,
  dirty: boolean,
): PreviewMode {
  const sameVisit = previous !== undefined && previous.visit === visit;
  if (sameVisit && focus === undefined) {
    const mode =
      status === "D" && !dirty
        ? "diff"
        : previous.mode === "diff" && !dirty && status !== undefined && status !== "pending"
          ? "diff"
          : "file";
    return previous.focus === undefined && previous.mode === mode
      ? previous
      : { focus: undefined, visit, mode };
  }
  const current = sameVisit && previous.focus === focus ? previous : undefined;
  const requested = current?.mode ?? (focus?.diff || focus?.revision === "HEAD" ? "diff" : "file");
  let mode = requested;
  if (status === "D" && !dirty) mode = "diff";
  else if (requested === "dirty" && !dirty) mode = "file";
  else if (requested === "diff" || requested === "pending") {
    if (dirty) mode = "dirty";
    else if (status === "pending") mode = "pending";
    else mode = status ? "diff" : "unavailable";
  }
  return current?.mode === mode ? current : { focus, visit, mode };
}
