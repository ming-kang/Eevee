import {
  type GitFileStatusCode,
  type ProjectId,
  resolveWorkspaceIndex,
  TicketId,
  type WorkspaceFile,
} from "@eevee/protocol";
import { workspaceHint } from "./address.ts";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import { type CenterView, type FileSpot, type Place, START } from "./place.ts";
import { asRecord } from "./transcript-tools.ts";

export type DocumentTab = {
  workspaceId: string;
  file: Omit<WorkspaceFile, "workspace">;
  visit?: number;
};

export type OpenTabs = {
  readonly documents: readonly DocumentTab[];
  readonly ticket?: BoardSelection;
  readonly shown?: CenterView;
  readonly file?: string;
};

export const openTabsKey = (projectId: ProjectId) => `eevee:open-tabs:${projectId}`;

const documentId = (workspaceId: string, path: string) =>
  `${encodeURIComponent(workspaceId)}:${path}`;
export const documentTabId = (tab: DocumentTab) => documentId(tab.workspaceId, tab.file.path);

export function spotId(workspaces: readonly string[], file: FileSpot | undefined) {
  if (!file) return;
  const workspaceId = workspaces[resolveWorkspaceIndex(workspaces, file.workspace ?? "0") ?? -1];
  return workspaceId === undefined ? undefined : documentId(workspaceId, file.path);
}

export function tabSpot(workspaces: readonly string[], tab: DocumentTab): FileSpot {
  const workspace = workspaceHint(workspaces, workspaces.indexOf(tab.workspaceId));
  return { path: tab.file.path, ...(workspace && { workspace }) };
}

export function openDocumentTab(tabs: OpenTabs, tab: DocumentTab): OpenTabs {
  const id = documentTabId(tab);
  const known = tabs.documents.find((item) => documentTabId(item) === id);
  const opened = { ...tab, visit: (known?.visit ?? 0) + 1 };
  return {
    ...tabs,
    documents: known
      ? tabs.documents.map((item) => (item === known ? opened : item))
      : [...tabs.documents, opened],
  };
}

export function closeDocumentTab(
  tabs: OpenTabs,
  id: string,
): { tabs: OpenTabs; next?: DocumentTab } {
  const index = tabs.documents.findIndex((tab) => documentTabId(tab) === id);
  if (index < 0) return { tabs };
  const documents = tabs.documents.filter((_, i) => i !== index);
  return { tabs: { ...tabs, documents }, next: documents[index] ?? documents[index - 1] };
}

export function closeOtherTabs(tabs: OpenTabs, kept: ReadonlySet<string>): OpenTabs {
  return { ...tabs, documents: tabs.documents.filter((tab) => kept.has(documentTabId(tab))) };
}

const CLOSED_LIMIT = 10;

export function rememberClosed(
  closed: readonly DocumentTab[],
  tabs: readonly DocumentTab[],
): DocumentTab[] {
  const ids = new Set(tabs.map(documentTabId));
  return [...tabs, ...closed.filter((tab) => !ids.has(documentTabId(tab)))].slice(0, CLOSED_LIMIT);
}

export function documentTabLabels(tabs: readonly DocumentTab[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const group of Map.groupBy(tabs, ({ file }) => file.name).values()) {
    const folders = group.map(({ workspaceId, file }) =>
      [...workspaceId.split(/[\\/]/), ...file.path.split("/").slice(0, -1)].filter(Boolean),
    );
    const deepest = Math.max(...folders.map(({ length }) => length));
    let depth = 0;
    const folder = (index: number) =>
      depth ? (folders[index]?.slice(-depth).join("/") ?? "") : "";
    while (
      group.length > 1 &&
      depth < deepest &&
      new Set(group.map((_, index) => folder(index))).size < group.length
    )
      depth++;
    for (const [index, tab] of group.entries()) {
      const parent = folder(index);
      labels.set(documentTabId(tab), parent ? `${tab.file.name} · ${parent}` : tab.file.name);
    }
  }
  return labels;
}

export function pruneDocumentTabs(tabs: OpenTabs, workspaceIds: ReadonlySet<string>): OpenTabs {
  const documents = tabs.documents.filter((tab) => workspaceIds.has(tab.workspaceId));
  return documents.length === tabs.documents.length ? tabs : { ...tabs, documents };
}

export function rememberedPlace(tabs: OpenTabs, workspaces: readonly string[]): Place {
  if (tabs.shown === "ticket" && tabs.ticket)
    return { ...START, center: "ticket", selection: tabs.ticket };
  const tab = tabs.documents.find((item) => documentTabId(item) === tabs.file);
  if (tabs.shown !== "document" || !tab || !workspaces.includes(tab.workspaceId)) return START;
  return { ...START, center: "document", file: tabSpot(workspaces, tab) };
}

function parseDocumentTab(value: unknown): DocumentTab | undefined {
  const { workspaceId, file } = asRecord(value);
  const { path, name, dir, label, mimeType, size } = asRecord(file);
  const filled = (text: unknown): text is string => typeof text === "string" && text !== "";
  if (
    !filled(workspaceId) ||
    !filled(path) ||
    !filled(name) ||
    typeof dir !== "string" ||
    !filled(label) ||
    !filled(mimeType) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    return;
  return { workspaceId, file: { path, name, dir, label, mimeType, size } };
}

export function parseOpenTabs(raw: string | null): OpenTabs {
  if (!raw) return { documents: [] };
  try {
    const { documents, ticket, shown, file } = asRecord(JSON.parse(raw));
    const tabs = new Map<string, DocumentTab>();
    for (const value of Array.isArray(documents) ? documents : []) {
      const tab = parseDocumentTab(value);
      if (tab && !tabs.has(documentTabId(tab))) tabs.set(documentTabId(tab), tab);
    }
    const { id } = asRecord(ticket);
    return {
      documents: [...tabs.values()],
      ...(TicketId.is(id) && { ticket: { id } }),
      ...((shown === "board" || shown === "document" || shown === "ticket") && { shown }),
      ...(typeof file === "string" && { file }),
    };
  } catch {
    return { documents: [] };
  }
}

export function serializeOpenTabs({ documents, ticket, shown, file }: OpenTabs) {
  return JSON.stringify({ documents, ...(ticket && { ticket: { id: ticket.id } }), shown, file });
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
    else if (focus?.deliveredAt !== undefined && focus.revision !== "HEAD")
      mode = status && status !== "U" ? "diff" : "file";
    else mode = status ? "diff" : "unavailable";
  }
  return current?.mode === mode ? current : { focus, visit, mode };
}
