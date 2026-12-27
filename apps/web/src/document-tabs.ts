import { type ProjectId, TicketId, type WorkspaceFile, workspaceRoot } from "@eevee/protocol";
import { pinSpot, spotRoot } from "./address.ts";
import type { BoardSelection } from "./board.ts";
import { type CenterView, type FileSpot, type Place, START } from "./place.ts";
import { asRecord } from "./transcript-tools.ts";

export type DocumentTab = {
  workspaceId: string;
  file: Omit<WorkspaceFile, "workspace">;
  visit?: number;
};

export type TabPlace = {
  readonly center: CenterView;
  readonly selection?: BoardSelection;
  readonly documentId?: string;
};

export type OpenTabs = {
  readonly documents: readonly DocumentTab[];
  readonly closed: readonly DocumentTab[];
  readonly ticket?: BoardSelection;
  readonly lastDocumentId?: string;
  readonly walkedId?: string;
  readonly followed?: TabPlace;
};

export type SavedTabs = {
  readonly documents: readonly DocumentTab[];
  readonly ticket?: BoardSelection;
  readonly shown?: CenterView;
  readonly file?: string;
};

export const openTabsKey = (projectId: ProjectId) => `eevee:open-tabs:${projectId}`;

const documentId = (workspaceId: string, path: string) =>
  `${encodeURIComponent(workspaceId)}:${path}`;
export const documentTabId = (tab: DocumentTab) => documentId(tab.workspaceId, tab.file.path);

/** The project's workspaces, then those only an open tab still belongs to. */
export const openRoots = (workspaces: readonly string[], documents: readonly DocumentTab[]) => [
  ...new Set([...workspaces, ...documents.map(({ workspaceId }) => workspaceId)]),
];

export function spotId(workspaces: readonly string[], file: FileSpot | undefined) {
  if (!file) return;
  const workspaceId = spotRoot(workspaces, file);
  return workspaceId === undefined ? undefined : documentId(workspaceId, file.path);
}

export function tabSpot(workspaces: readonly string[], tab: DocumentTab): FileSpot {
  return { path: tab.file.path, ...pinSpot(workspaces, tab.workspaceId) };
}

export function fileSpot(
  workspaces: readonly string[],
  { workspace, path }: Pick<WorkspaceFile, "workspace" | "path">,
): FileSpot {
  const root = workspaceRoot(workspaces, workspace);
  return { path, ...(root === undefined ? { key: workspace } : pinSpot(workspaces, root)) };
}

export const restoreTabs = ({ documents, ticket, file }: SavedTabs, place: TabPlace): OpenTabs =>
  followPlace({ documents, closed: [], ticket, lastDocumentId: file }, place);

export function followPlace(tabs: OpenTabs, place: TabPlace): OpenTabs {
  const { followed } = tabs;
  const { center, selection, documentId } = place;
  if (
    followed?.center === center &&
    followed.selection === selection &&
    followed.documentId === documentId
  )
    return tabs;
  return {
    ...tabs,
    followed: place,
    lastDocumentId: documentId ?? tabs.lastDocumentId,
    ...(center === "board" && selection ? { ticket: selection } : {}),
  };
}

export function forgetTicketTab(tabs: OpenTabs, id = tabs.ticket?.id): OpenTabs {
  return tabs.ticket && tabs.ticket.id === id ? { ...tabs, ticket: undefined } : tabs;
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

export function stepToChange(
  tabs: OpenTabs,
  tab: DocumentTab,
  dirty: ReadonlySet<string>,
  from?: string,
): OpenTabs {
  const id = documentTabId(tab);
  const isNew = !tabs.documents.some((item) => documentTabId(item) === id);
  const passed = from !== undefined && from === tabs.walkedId && !dirty.has(from);
  const { documents } = openDocumentTab(tabs, tab);
  return {
    ...tabs,
    documents:
      passed && from !== id ? documents.filter((item) => documentTabId(item) !== from) : documents,
    walkedId: isNew ? id : passed ? undefined : tabs.walkedId,
  };
}

const CLOSED_LIMIT = 10;

export function rememberClosed(
  closed: readonly DocumentTab[],
  tabs: readonly DocumentTab[],
): DocumentTab[] {
  const ids = new Set(tabs.map(documentTabId));
  return [...tabs, ...closed.filter((tab) => !ids.has(documentTabId(tab)))].slice(0, CLOSED_LIMIT);
}

export function closeDocumentTab(
  tabs: OpenTabs,
  id: string,
): { tabs: OpenTabs; next?: DocumentTab } {
  const index = tabs.documents.findIndex((tab) => documentTabId(tab) === id);
  const closing = tabs.documents[index];
  if (!closing) return { tabs };
  const documents = tabs.documents.filter((tab) => tab !== closing);
  return {
    tabs: { ...tabs, documents, closed: rememberClosed(tabs.closed, [closing]) },
    next: documents[index] ?? documents[index - 1],
  };
}

export function closeOtherTabs(tabs: OpenTabs, kept: ReadonlySet<string>): OpenTabs {
  const { keep = [], close = [] } = Object.groupBy(tabs.documents, (tab) =>
    kept.has(documentTabId(tab)) ? "keep" : "close",
  );
  return { ...tabs, documents: keep, closed: rememberClosed(tabs.closed, close) };
}

export function lastClosedTab(
  { documents, closed }: OpenTabs,
  workspaces: readonly string[],
): DocumentTab | undefined {
  const open = new Set(documents.map(documentTabId));
  return closed.find(
    (tab) => !open.has(documentTabId(tab)) && workspaces.includes(tab.workspaceId),
  );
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

export function pruneDocumentTabs(
  tabs: OpenTabs,
  workspaceIds: ReadonlySet<string>,
  dirty: ReadonlySet<string>,
): OpenTabs {
  const documents = tabs.documents.filter(
    (tab) => workspaceIds.has(tab.workspaceId) || dirty.has(documentTabId(tab)),
  );
  return documents.length === tabs.documents.length ? tabs : { ...tabs, documents };
}

export function rememberedPlace(saved: SavedTabs, workspaces: readonly string[]): Place {
  const tab = saved.documents.find((item) => documentTabId(item) === saved.file);
  if (saved.shown !== "document" || !tab || !workspaces.includes(tab.workspaceId)) return START;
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

export function parseSavedTabs(raw: string | null): SavedTabs {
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
      ...((shown === "board" || shown === "document") && { shown }),
      ...(typeof file === "string" && { file }),
    };
  } catch {
    return { documents: [] };
  }
}

export function serializeTabs(
  { documents, ticket, lastDocumentId }: Pick<OpenTabs, "documents" | "ticket" | "lastDocumentId">,
  { center, documentId }: TabPlace,
) {
  return JSON.stringify({
    documents,
    ...(ticket && { ticket: { id: ticket.id } }),
    shown: center,
    file: documentId ?? lastDocumentId,
  });
}
