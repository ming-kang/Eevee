import type { ProjectSummary, TicketId, WorkspaceFile } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  const { center, selection, file } = place;
  const placeId = center === "document" ? spotId(workspaces, file) : undefined;
  const here: TabPlace = { center, selection, documentId: placeId };
  const [tabs, setTabs] = useState(() =>
    restoreTabs(parseSavedTabs(readStorage(openTabsKey(projectId))), here),
  );
  if (followPlace(tabs, here) !== tabs) setTabs((current) => followPlace(current, here));
  const { documents, ticket, beneathTicket, lastDocumentId } = tabs;

  useEffect(() => {
    if (!loaded) return;
    const known = new Set(workspaces);
    setTabs((current) => pruneDocumentTabs(current, known));
  }, [loaded, workspaces]);
  useEffect(() => {
    if (removed) return;
    writeStorage(
      openTabsKey(projectId),
      serializeTabs({ documents, ticket, lastDocumentId }, { center, documentId: placeId }),
    );
  }, [projectId, removed, documents, ticket, lastDocumentId, center, placeId]);

  const openIds = useMemo(() => new Set(documents.map(documentTabId)), [documents]);
  const dirty = useDirtyDocuments(projectId);
  const { leave: leaveDocument, confirm: confirmLeave } = useDocumentLeave(projectId, openIds);
  const activeTab = documents.find((tab) => documentTabId(tab) === placeId);

  const openDocument = useCallback(
    ({ workspace, ...file }: WorkspaceFile) => {
      const workspaceId = workspaces[workspace];
      if (!workspaceId) return false;
      setTabs((current) => openDocumentTab(current, { workspaceId, file }));
      return true;
    },
    [workspaces],
  );
  const showDocument = useCallback(
    (tab: DocumentTab) => enter(documentPlace(tabSpot(workspaces, tab))),
    [enter, workspaces],
  );
  const openChange = useCallback(
    ({ workspace, ...file }: WorkspaceFile, from?: string) => {
      const workspaceId = workspaces[workspace];
      if (!workspaceId) return;
      setTabs((current) => stepToChange(current, { workspaceId, file }, dirty, from));
      const { path } = file;
      const change = {
        ...documentPlace({ ...fileSpot(workspaces, { workspace, path }), diff: true }),
        fileFocus: { path, workspace, diff: true as const },
      };
      if (from === undefined) enter(change);
      else navigation.update(change);
    },
    [workspaces, dirty, enter],
  );

  const closeDocumentNow = useRef<(id: string) => void>(() => {});
  closeDocumentNow.current = (id) => {
    const { next } = closeDocumentTab(tabs, id);
    const inside = ({ center, file }: Place) =>
      center === "document" && spotId(workspaces, file) === id;
    if (inside(navigation.current.place))
      leave(
        next
          ? documentPlace(tabSpot(workspaces, next))
          : { ...withoutFile(layout), surface: "center" },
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

  const leaveTicket = useCallback(
    (inside: (place: Place) => boolean) => {
      if (inside(navigation.current.place))
        leave({ center: beneathTicket, selection: undefined, surface: "center" }, inside);
    },
    [leave, beneathTicket],
  );
  const closeTicket = useCallback(() => {
    leaveTicket(({ center }) => center === "ticket");
    setTabs((current) => forgetTicketTab(current));
  }, [leaveTicket]);
  const forgetTicket = useCallback(
    (id: TicketId) => {
      leaveTicket(({ selection }) => selection?.id === id);
      setTabs((current) => forgetTicketTab(current, id));
    },
    [leaveTicket],
  );

  return {
    documents,
    openIds,
    dirty,
    activeTab,
    activeId: activeTab && placeId,
    ticket,
    beneathTicket,
    openDocument,
    showDocument,
    openChange,
    closeDocument,
    closeOthers,
    reopen,
    closeTicket,
    forgetTicket,
    leaveDocument,
    confirmLeave,
  };
}
