import {
  type ProjectId,
  TicketId,
  type Workspace,
  type WorkspaceFile,
  type WorkspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import { spotRoot } from "./address.ts";
import type { BoardSelection } from "./board.ts";
import {
  type CenterView,
  documentPlace,
  type FileSpot,
  type Place,
  START,
  tasksPlace,
  ticketPlace,
} from "./place.ts";
import { asRecord } from "./transcript-tools.ts";

export type DocumentTab = {
  root: Workspace;
  file: Omit<WorkspaceFile, "workspace">;
  visit?: number;
};

export type TabPlace = {
  readonly center: CenterView;
  readonly selection?: BoardSelection;
  readonly documentId?: string;
};

export type CenterTab =
  DocumentTab | { readonly ticketId: TicketId } | { readonly reader: "tasks" };

export type SavedTabs = {
  readonly items: readonly CenterTab[];
  readonly active?: string;
};

export type OpenTabs = SavedTabs & {
  readonly closed: readonly CenterTab[];
  readonly lastDocumentId?: string;
  readonly walkedId?: string;
};

export const openTabsKey = (projectId: ProjectId) => `eevee:open-tabs:${projectId}`;

const documentId = (workspaceId: WorkspaceKey, path: string) =>
  `${encodeURIComponent(workspaceId)}:${path}`;
export const documentTabId = (tab: DocumentTab) => documentId(tab.root.key, tab.file.path);
export function isTabBound(workspaces: readonly Workspace[], { root }: DocumentTab) {
  return workspaceRoot(workspaces, root.key)?.binding === root.binding;
}

export function tabId(tab: CenterTab) {
  if ("reader" in tab) return tab.reader;
  return "ticketId" in tab ? tab.ticketId : documentTabId(tab);
}
export function tabPlace(tab: CenterTab) {
  if ("reader" in tab) return tasksPlace();
  return "ticketId" in tab ? ticketPlace({ id: tab.ticketId }) : documentPlace(tabSpot(tab));
}

/** The project's workspaces, then those only an open tab still belongs to. */
export function openRoots(workspaces: readonly Workspace[], documents: readonly DocumentTab[]) {
  const roots = new Map(workspaces.map((root) => [root.key, root]));
  for (const { root } of documents) if (!roots.has(root.key)) roots.set(root.key, root);
  return [...roots.values()];
}

export function spotId(workspaces: readonly Workspace[], file: FileSpot | undefined) {
  if (!file) return;
  const root = spotRoot(workspaces, file);
  return root && documentId(root.key, file.path);
}

export function tabSpot(tab: DocumentTab): FileSpot {
  return { path: tab.file.path, key: tab.root.key };
}

export function fileSpot({ workspace, path }: Pick<WorkspaceFile, "workspace" | "path">): FileSpot {
  return { path, key: workspace };
}

export function restoreTabs({ items, active }: SavedTabs, place: TabPlace): OpenTabs {
  const lastDocumentId = items.some((tab) => "file" in tab && documentTabId(tab) === active)
    ? active
    : undefined;
  return followPlace({ items, closed: [], lastDocumentId }, place);
}

export function followPlace(tabs: OpenTabs, { center, selection, documentId }: TabPlace): OpenTabs {
  const page: CenterTab | undefined =
    center === "tasks"
      ? { reader: center }
      : center === "ticket" && selection
        ? { ticketId: selection.id }
        : undefined;
  const active = center === "document" ? (documentId ?? tabs.lastDocumentId) : page && tabId(page);
  if (tabs.active === active) return tabs;
  const items =
    page && !tabs.items.some((tab) => tabId(tab) === active) ? [...tabs.items, page] : tabs.items;
  return { ...tabs, items, active, lastDocumentId: documentId ?? tabs.lastDocumentId };
}

export function forgetTicketTab(tabs: OpenTabs, id: TicketId): OpenTabs {
  const keep = (tab: CenterTab) => tabId(tab) !== id;
  return { ...tabs, items: tabs.items.filter(keep), closed: tabs.closed.filter(keep) };
}

export function openDocumentTab(tabs: OpenTabs, tab: DocumentTab): OpenTabs {
  const id = documentTabId(tab);
  const known = tabs.items.find(
    (item): item is DocumentTab => "file" in item && documentTabId(item) === id,
  );
  const opened = { ...tab, root: known?.root ?? tab.root, visit: (known?.visit ?? 0) + 1 };
  return {
    ...tabs,
    items: known
      ? tabs.items.map((item) => (item === known ? opened : item))
      : [...tabs.items, opened],
  };
}

export function stepToChange(
  tabs: OpenTabs,
  tab: DocumentTab,
  dirty: ReadonlySet<string>,
  from?: string,
): OpenTabs {
  const id = documentTabId(tab);
  const isNew = !tabs.items.some((item) => tabId(item) === id);
  const passed = from !== undefined && from === tabs.walkedId && !dirty.has(from);
  const { items } = openDocumentTab(tabs, tab);
  return {
    ...tabs,
    items: passed && from !== id ? items.filter((item) => tabId(item) !== from) : items,
    walkedId: isNew ? id : passed ? undefined : tabs.walkedId,
  };
}

const CLOSED_LIMIT = 10;

export function rememberClosed(
  closed: readonly CenterTab[],
  tabs: readonly CenterTab[],
): CenterTab[] {
  const ids = new Set(tabs.map(tabId));
  return [...tabs, ...closed.filter((tab) => !ids.has(tabId(tab)))].slice(0, CLOSED_LIMIT);
}

export function closeTab(tabs: OpenTabs, id: string): { tabs: OpenTabs; next?: CenterTab } {
  const index = tabs.items.findIndex((tab) => tabId(tab) === id);
  const closing = tabs.items[index];
  if (!closing) return { tabs };
  const items = tabs.items.filter((tab) => tab !== closing);
  return {
    tabs: { ...tabs, items, closed: rememberClosed(tabs.closed, [closing]) },
    next: items[index] ?? items[index - 1],
  };
}

export function closeOtherTabs(tabs: OpenTabs, kept: ReadonlySet<string>): OpenTabs {
  const { keep = [], close = [] } = Object.groupBy(tabs.items, (tab) =>
    kept.has(tabId(tab)) ? "keep" : "close",
  );
  return { ...tabs, items: keep, closed: rememberClosed(tabs.closed, close) };
}

export function lastClosedTab(
  { items, closed }: OpenTabs,
  workspaces: readonly Workspace[],
): CenterTab | undefined {
  const open = new Set(items.map(tabId));
  return closed.find(
    (tab) => !open.has(tabId(tab)) && (!("file" in tab) || workspaceRoot(workspaces, tab.root.key)),
  );
}

export function documentTabLabels(tabs: readonly DocumentTab[]) {
  const labels = new Map<string, { title: string; folder?: string }>();
  for (const [name, group] of Map.groupBy(tabs, ({ file }) => file.name)) {
    if (group.length === 1 && group[0]) {
      labels.set(documentTabId(group[0]), { title: name });
      continue;
    }
    const parents = group.map((tab) => ({
      tab,
      parts: [...tab.root.path.split(/[\\/]/), ...tab.file.path.split("/").slice(0, -1)].filter(
        Boolean,
      ),
    }));
    for (const { tab, parts } of parents) {
      let folder = "";
      for (let depth = 1; depth <= parts.length; depth++) {
        folder = parts.slice(-depth).join("/");
        const ambiguous = parents.some(
          (other) => other.tab !== tab && other.parts.slice(-depth).join("/") === folder,
        );
        if (!ambiguous) break;
      }
      labels.set(documentTabId(tab), { title: `${folder}/${name}`, folder: folder || "/" });
    }
  }
  return labels;
}

export function pruneDocumentTabs(
  tabs: OpenTabs,
  workspaces: readonly Workspace[],
  dirty: ReadonlySet<string>,
): OpenTabs {
  const items: CenterTab[] = [];
  for (const tab of tabs.items) {
    if (!("file" in tab) || dirty.has(documentTabId(tab))) {
      items.push(tab);
      continue;
    }
    const root = workspaceRoot(workspaces, tab.root.key);
    if (root) items.push(root.binding === tab.root.binding ? tab : { ...tab, root });
  }
  return items.length === tabs.items.length && items.every((tab, i) => tab === tabs.items[i])
    ? tabs
    : { ...tabs, items };
}

export function rememberedPlace(saved: SavedTabs, workspaces: readonly Workspace[]): Place {
  const tab = saved.items.find((item) => tabId(item) === saved.active);
  if (!tab || ("file" in tab && !workspaceRoot(workspaces, tab.root.key))) return START;
  return tabPlace(tab);
}

function parseDocumentTab(value: unknown): DocumentTab | undefined {
  const { root, file } = asRecord(value);
  const { key, path: directory, binding } = asRecord(root);
  const { path, name, dir, label, mimeType, size } = asRecord(file);
  const filled = (text: unknown): text is string => typeof text === "string" && text !== "";
  if (
    !filled(key) ||
    !/^ws-[0-9a-z]+$/.test(key) ||
    !filled(directory) ||
    typeof binding !== "number" ||
    !Number.isSafeInteger(binding) ||
    binding < 1 ||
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
  return {
    root: { key: key as WorkspaceKey, path: directory, binding },
    file: { path, name, dir, label, mimeType, size },
  };
}

export function parseSavedTabs(raw: string | null): SavedTabs {
  if (!raw) return { items: [] };
  try {
    const { items, active } = asRecord(JSON.parse(raw));
    const tabs = new Map<string, CenterTab>();
    for (const value of Array.isArray(items) ? items : []) {
      const { ticketId, reader } = asRecord(value);
      const tab: CenterTab | undefined =
        reader === "tasks"
          ? { reader }
          : TicketId.is(ticketId)
            ? { ticketId }
            : parseDocumentTab(value);
      if (tab && !tabs.has(tabId(tab))) tabs.set(tabId(tab), tab);
    }
    return {
      items: [...tabs.values()],
      ...(typeof active === "string" && tabs.has(active) && { active }),
    };
  } catch {
    return { items: [] };
  }
}

export function serializeTabs({ items, active }: SavedTabs) {
  return JSON.stringify({ items, active });
}
