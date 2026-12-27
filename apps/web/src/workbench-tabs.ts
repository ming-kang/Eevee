import {
  type ProjectSummary,
  type TicketId,
  type TicketSummary,
  type WorkspaceFile,
  workspaceRoot,
} from "@eevee/protocol";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useDirtyDocuments, useDocumentLeave } from "./document-leave.tsx";
import {
  type CenterTab,
  closeOtherTabs,
  closeTab,
  documentTabId,
  followPlace,
  forgetTicketTab,
  lastClosedTab,
  openDocumentTab,
  openRoots,
  openTabsKey,
  parseSavedTabs,
  pruneDocumentTabs,
  restoreTabs,
  serializeTabs,
  spotId,
  stepToChange,
  tabId,
  tabPlace,
} from "./document-tabs.ts";
import { useI18n } from "./i18n.tsx";
import type { LayoutKind } from "./layout.ts";
import { navigation } from "./navigation.ts";
import {
  documentPlace,
  type EnterPlace,
  isReader,
  type LeavePlace,
  type Place,
  readerTitle,
  START,
} from "./place.ts";
import { readStorage, writeStorage } from "./storage.ts";
import { showToast } from "./toast.ts";

export function useWorkbenchTabs({
  project: { id: projectId, workspaces },
  place,
  tickets,
  layout,
  loaded,
  removed,
  enter,
  leave,
}: {
  project: ProjectSummary;
  place: Place;
  tickets: ReadonlyMap<TicketId, TicketSummary>;
  layout: LayoutKind;
  loaded: boolean;
  removed: boolean;
  enter: EnterPlace;
  leave: LeavePlace;
}) {
  const { t } = useI18n();
  const { center, selection, file } = place;
  const [tabs, setTabs] = useState(() =>
    restoreTabs(parseSavedTabs(readStorage(openTabsKey(projectId))), place),
  );
  const { items, active } = tabs;
  const documents = useMemo(() => items.filter((tab) => "file" in tab), [items]);
  const roots = useMemo(() => openRoots(workspaces, documents), [workspaces, documents]);
  const documentId = center === "document" ? spotId(roots, file) : undefined;
  const following = followPlace(tabs, { center, selection, documentId });
  if (following !== tabs) setTabs(following);

  const dirty = useDirtyDocuments(projectId);
  const prune = useEffectEvent((known: ReadonlySet<string>) =>
    setTabs((current) => pruneDocumentTabs(current, known, dirty)),
  );
  useEffect(() => {
    if (loaded) prune(new Set(workspaces));
  }, [loaded, workspaces]);
  useEffect(() => {
    if (!removed) writeStorage(openTabsKey(projectId), serializeTabs({ items, active }));
  }, [projectId, removed, items, active]);

  const openIds = useMemo(() => new Set(documents.map(documentTabId)), [documents]);
  const { leave: leaveDocument, confirm: confirmLeave } = useDocumentLeave(projectId, openIds);
  const activeTab = documents.find((tab) => documentTabId(tab) === documentId);
  const activeId = center === "document" ? activeTab && documentId : following.active;

  const openDocument = useCallback(
    ({ workspace, ...file }: WorkspaceFile) => {
      const workspaceId = workspaceRoot(workspaces, workspace);
      if (!workspaceId) return false;
      setTabs((current) => openDocumentTab(current, { workspaceId, file }));
      return true;
    },
    [workspaces],
  );
  const showTab = useCallback((tab: CenterTab) => enter(tabPlace(tab)), [enter]);
  const openChange = useCallback(
    ({ workspace, ...file }: WorkspaceFile, from?: string) => {
      const workspaceId = workspaceRoot(workspaces, workspace);
      if (!workspaceId) return;
      setTabs((current) => stepToChange(current, { workspaceId, file }, dirty, from));
      const { path } = file;
      const change = {
        ...documentPlace({ key: workspace, path, diff: true }),
        fileFocus: { path, workspace, diff: true as const },
      };
      if (from === undefined) enter(change);
      else navigation.update(change);
    },
    [workspaces, dirty, enter],
  );

  const closeNow = useRef<(id: string) => void>(() => {});
  closeNow.current = (id) => {
    const { next } = closeTab(tabs, id);
    const inside = ({ center, file, selection }: Place) => {
      if (isReader(center)) return center === id;
      return center === "ticket"
        ? selection?.id === id
        : center === "document" && spotId(roots, file) === id;
    };
    if (inside(navigation.current.place)) {
      const fallback =
        layout === "mobile" && openIds.has(id)
          ? documentPlace()
          : { ...START, selection: undefined, file: undefined };
      leave(next ? tabPlace(next) : fallback, inside);
    } else if (spotId(roots, navigation.current.place.file) === id) {
      navigation.update({ file: undefined });
    }
    setTabs((current) => closeTab(current, id).tabs);
  };
  const close = useCallback(
    (id: string, name: string) => {
      if (openIds.has(id)) leaveDocument({ id, name, proceed: () => closeNow.current(id) });
      else closeNow.current(id);
    },
    [leaveDocument, openIds],
  );
  const closeOthers = (kept?: string) => {
    const keep = new Set([...dirty, ...(kept ? [kept] : [])]);
    if (activeId && !keep.has(activeId)) {
      const next = items.find((tab) => tabId(tab) === kept);
      if (next) showTab(next);
      else enter({ ...START, selection: undefined, file: undefined });
    }
    setTabs((current) => closeOtherTabs(current, keep));
    if ([...openIds].some((id) => id !== kept && dirty.has(id)))
      showToast("Tabs with unsaved changes stay open");
  };
  const lastClosed = lastClosedTab(tabs, workspaces);
  const reopen = lastClosed && {
    name:
      "ticketId" in lastClosed
        ? (tickets.get(lastClosed.ticketId)?.title ?? lastClosed.ticketId)
        : "reader" in lastClosed
          ? t(readerTitle(lastClosed.reader))
          : lastClosed.file.name,
    run: () => {
      if ("file" in lastClosed) setTabs((current) => openDocumentTab(current, lastClosed));
      showTab(lastClosed);
    },
  };

  const forgetTicket = useCallback((id: TicketId) => {
    setTabs((current) => forgetTicketTab(current, id));
    if (navigation.current.place.selection?.id === id)
      navigation.update({ center: "board", selection: undefined });
  }, []);

  return {
    items,
    documents,
    roots,
    openIds,
    dirty,
    activeTab,
    activeId,
    openDocument,
    showTab,
    openChange,
    close,
    closeOthers,
    reopen,
    forgetTicket,
    leaveDocument,
    confirmLeave,
  };
}
