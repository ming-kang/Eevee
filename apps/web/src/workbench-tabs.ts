import {
  deepEqualJson,
  type ProjectSummary,
  type TicketId,
  type WorkspaceFile,
  workspaceRoot,
} from "@eevee/protocol";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { pinSpot, spotRoot } from "./address.ts";
import { useDirtyDocuments, useDocumentLeave } from "./document-leave.tsx";
import {
  closeDocumentTab,
  closeOtherTabs,
  type DocumentTab,
  documentTabId,
  fileSpot,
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
  type TabPlace,
  tabSpot,
} from "./document-tabs.ts";
import type { LayoutKind } from "./layout.ts";
import { navigation } from "./navigation.ts";
import {
  BOARD,
  documentPlace,
  type EnterPlace,
  type FileSpot,
  type LeavePlace,
  type Place,
  withoutFile,
} from "./place.ts";
import { readStorage, writeStorage } from "./storage.ts";
import { showToast } from "./toast.ts";

export function useWorkbenchTabs({
  project: { id: projectId, workspaces },
  place,
  layout,
  loaded,
  removed,
  enter,
  leave,
}: {
  project: ProjectSummary;
  place: Place;
  layout: LayoutKind;
  loaded: boolean;
  removed: boolean;
  enter: EnterPlace;
  leave: LeavePlace;
}) {
  const { center, selection, file, folder } = place;
  const [tabs, setTabs] = useState(() =>
    restoreTabs(parseSavedTabs(readStorage(openTabsKey(projectId))), { center, selection }),
  );
  const { documents, ticket: rememberedTicket, lastDocumentId } = tabs;
  const roots = useMemo(() => openRoots(workspaces, documents), [workspaces, documents]);
  const placeId = center === "document" ? spotId(roots, file) : undefined;
  const here: TabPlace = { center, selection, documentId: placeId };
  if (followPlace(tabs, here) !== tabs) setTabs((current) => followPlace(current, here));

  const dirty = useDirtyDocuments(projectId);
  const prune = useEffectEvent((known: ReadonlySet<string>) =>
    setTabs((current) => pruneDocumentTabs(current, known, dirty)),
  );
  useEffect(() => {
    if (loaded) prune(new Set(workspaces));
  }, [loaded, workspaces]);
  useEffect(() => {
    if (removed) return;
    writeStorage(
      openTabsKey(projectId),
      serializeTabs(
        { documents, ticket: rememberedTicket, lastDocumentId },
        { center, documentId: placeId },
      ),
    );
  }, [projectId, removed, documents, rememberedTicket, lastDocumentId, center, placeId]);

  const openIds = useMemo(() => new Set(documents.map(documentTabId)), [documents]);
  const { leave: leaveDocument, confirm: confirmLeave } = useDocumentLeave(projectId, openIds);
  const activeTab = documents.find((tab) => documentTabId(tab) === placeId);

  const pin = useEffectEvent(() => {
    const pinned = (spot: FileSpot | undefined) => {
      if (!spot) return;
      const root = spotRoot(roots, spot);
      return root === undefined ? spot : { ...spot, ...pinSpot(roots, root) };
    };
    const next = { file: activeTab ? pinned(file) : file, folder: pinned(folder) };
    if (!deepEqualJson(next, { file, folder })) navigation.update(next);
  });
  useLayoutEffect(() => {
    void [roots, activeTab, file, folder];
    pin();
  }, [roots, activeTab, file, folder]);

  const openDocument = useCallback(
    ({ workspace, ...file }: WorkspaceFile) => {
      const workspaceId = workspaceRoot(workspaces, workspace);
      if (!workspaceId) return false;
      setTabs((current) => openDocumentTab(current, { workspaceId, file }));
      return true;
    },
    [workspaces],
  );
  const showDocument = useCallback(
    (tab: DocumentTab) => enter(documentPlace(tabSpot(roots, tab))),
    [enter, roots],
  );
  const openChange = useCallback(
    ({ workspace, ...file }: WorkspaceFile, from?: string) => {
      const workspaceId = workspaceRoot(workspaces, workspace);
      if (!workspaceId) return;
      setTabs((current) => stepToChange(current, { workspaceId, file }, dirty, from));
      const { path } = file;
      const change = {
        ...documentPlace({ ...fileSpot(roots, { workspace, path }), diff: true }),
        fileFocus: { path, workspace, diff: true as const },
      };
      if (from === undefined) enter(change);
      else navigation.update(change);
    },
    [workspaces, roots, dirty, enter],
  );

  const closeDocumentNow = useRef<(id: string) => void>(() => {});
  closeDocumentNow.current = (id) => {
    const { next } = closeDocumentTab(tabs, id);
    const inside = ({ center, file }: Place) => center === "document" && spotId(roots, file) === id;
    if (inside(navigation.current.place))
      leave(
        next ? documentPlace(tabSpot(roots, next)) : { ...withoutFile(layout), surface: "center" },
        inside,
      );
    setTabs((current) => closeDocumentTab(current, id).tabs);
  };
  const closeDocument = useCallback(
    (id: string, name: string) =>
      leaveDocument({ id, name, proceed: () => closeDocumentNow.current(id) }),
    [leaveDocument],
  );
  const closeOthers = (kept?: string) => {
    const keep = new Set([...dirty, ...(kept ? [kept] : [])]);
    if (placeId && !keep.has(placeId)) {
      const next = documents.find((tab) => documentTabId(tab) === kept);
      if (next) showDocument(next);
      else enter(BOARD);
    }
    setTabs((current) => closeOtherTabs(current, keep));
    if ([...openIds].some((id) => id !== kept && dirty.has(id)))
      showToast("Tabs with unsaved changes stay open");
  };
  const lastClosed = lastClosedTab(tabs, workspaces);
  const reopen = lastClosed && {
    name: lastClosed.file.name,
    run: () => {
      setTabs((current) => openDocumentTab(current, lastClosed));
      showDocument(lastClosed);
    },
  };

  const forgetTicket = useCallback((id: TicketId) => {
    setTabs((current) => forgetTicketTab(current, id));
    if (navigation.current.place.selection?.id === id)
      navigation.update({ center: "board", selection: undefined });
  }, []);

  return {
    documents,
    roots,
    openIds,
    dirty,
    activeTab,
    activeId: activeTab && placeId,
    rememberedTicket,
    openDocument,
    showDocument,
    openChange,
    closeDocument,
    closeOthers,
    reopen,
    forgetTicket,
    leaveDocument,
    confirmLeave,
  };
}
