import type { ProjectSummary } from "@eevee/protocol";
import { memo, useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  dismissNoticeIncident,
  initialNoticeIncident,
  LIST_TOAST_KEY,
  projectSyncNotices,
  STREAM_TOAST_KEY,
  syncNoticeIncident,
  UNREADABLE_TOAST_KEY,
} from "./lib/project-sync-notice.ts";
import { useAction } from "./lib/workbench-actions.ts";
import type { ProjectRoute } from "./route.ts";
import { getRoute, navigate, useRoute } from "./router-store.ts";
import { GlobalOverlays } from "./shell-overlays/GlobalOverlays.tsx";
import { onProjectRemoved } from "./store/project-removal.ts";
import { useProjects } from "./store/projects-store.ts";
import { BoardSurface } from "./surfaces/board/BoardSurface.tsx";
import { ChatPanel } from "./surfaces/chat/ChatPanel.tsx";
import { FileSurface } from "./surfaces/files/FileSurface.tsx";
import { FilesTreePanel } from "./surfaces/files/FilesTreePanel.tsx";
import { HistorySurface } from "./surfaces/history/HistorySurface.tsx";
import { SettingsSurface } from "./surfaces/settings/SettingsSurface.tsx";
import { TasksSurface } from "./surfaces/tasks/TasksSurface.tsx";
import { TicketRouteSurface } from "./surfaces/ticket/TicketRouteSurface.tsx";
import { dismissToast, pushToast, Spinner, ToastHost } from "./ui/index.ts";
import { Boundary } from "./workbench/Boundary.tsx";
import { useLabels } from "./workbench/labels.ts";
import { NewProject } from "./workbench/NewProject.tsx";
import { Divider, MobileNav, usePanes } from "./workbench/Panes.tsx";
import { lastProject, removeProjectState, selectProject } from "./workbench/projects.ts";
import { SidebarHeader, Tools } from "./workbench/Sidebar.tsx";
import { TabBar } from "./workbench/TabBar.tsx";
import { historyFor, tabId } from "./workbench/tabs.ts";
import { Welcome } from "./workbench/Welcome.tsx";

const Content = memo(function Content({ route, active }: { route: ProjectRoute; active: boolean }) {
  switch (route.view) {
    case "board":
      return <BoardSurface active={active} />;
    case "ticket":
      return <TicketRouteSurface key={route.ticketId} active={active} />;
    case "tasks":
      return <TasksSurface active={active} />;
    case "history":
      return <HistorySurface active={active} />;
    case "settings":
      return <SettingsSurface active={active} />;
    case "file":
      return <FileSurface active={active} />;
  }
});

const Conversation = memo(ChatPanel);
const Tree = memo(FilesTreePanel);
const Workspace = memo(function Workspace({
  route,
  project,
}: {
  route: ProjectRoute;
  project: ProjectSummary;
}) {
  const t = useLabels();
  const panes = usePanes(route);
  const { compact, visible } = panes;
  useLayoutEffect(() => {
    selectProject(project.id);
  }, [project.id]);
  return (
    <div
      className="app-shell"
      style={panes.style}
      data-compact={compact}
      data-dragging={!!panes.dragging}
    >
      <aside className="app-sidebar" id="sidebar" aria-label={t.sidebar} hidden={!visible.sidebar}>
        <SidebarHeader project={project} compact={compact} chatVisible={visible.chat} />
        <div className="app-tree">
          <Boundary title={t.failed}>
            <Tree active={visible.sidebar} />
          </Boundary>
        </div>
        <Tools projectId={project.id} />
      </aside>
      <Divider side="sidebar" panes={panes} />
      <main className="app-center" hidden={!visible.center}>
        <TabBar route={route} title={project.title} compact={compact} visible={visible} />
        <div className="app-content">
          <Boundary title={t.failed} key={tabId(route)}>
            <Content route={route} active={visible.center} />
          </Boundary>
        </div>
      </main>
      <Divider side="chat" panes={panes} />
      <section className="app-chat" id="chat" aria-label={t.chat} hidden={!visible.chat}>
        <Boundary title={t.failed}>
          <Conversation active={visible.chat} />
        </Boundary>
      </section>
      {compact && <MobileNav route={route} selected={panes.selected} />}
    </div>
  );
});

function useNoticeIncident(present: boolean, delayMs: number) {
  const [incident, setIncident] = useState(initialNoticeIncident);
  useEffect(() => {
    if (!present) {
      setIncident((s) => syncNoticeIncident(s, false));
      return;
    }
    setIncident((s) => syncNoticeIncident(s, true, delayMs === 0));
    if (delayMs === 0) return;
    const timer = setTimeout(() => setIncident((s) => syncNoticeIncident(s, true, true)), delayMs);
    return () => clearTimeout(timer);
  }, [present, delayMs]);
  const dismiss = useCallback(() => setIncident((s) => dismissNoticeIncident(s)), []);
  return { incident, dismiss };
}

export function App() {
  const route = useRoute();
  const t = useLabels();
  const [creating, setCreating] = useState(false);
  const { projects, error, streamError, unreadable, loading, refresh } = useProjects();
  const current = projects.find((item) => item.id === route.projectId);
  const first = route.view === "projects" && !creating ? lastProject(projects) : undefined;
  const globalSettings = route.view === "settings" && !route.projectId;
  useAction("new-project", () => setCreating(true));
  useLayoutEffect(() => onProjectRemoved(removeProjectState), []);
  useLayoutEffect(() => {
    if (first && getRoute() === route) navigate(historyFor(first.id).latest(), { replace: true });
  }, [first, route]);
  const skipped = unreadable.join(", ");
  const valid = !!current;
  const inlineListError = !globalSettings && !valid && !(loading || first);
  const streamPresent = streamError !== undefined;
  const { incident: streamIncident, dismiss: dismissStream } = useNoticeIncident(
    streamPresent,
    3000,
  );
  const notices = projectSyncNotices({
    listError: error,
    streamError,
    streamPersistent: streamIncident.persistent,
    inlineListError,
    t,
  });
  const listPresent = notices.list !== null;
  const { incident: listIncident, dismiss: dismissList } = useNoticeIncident(listPresent, 0);
  const showList = listPresent && listIncident.present && !listIncident.dismissed;
  const showStream =
    streamPresent &&
    streamIncident.present &&
    streamIncident.persistent &&
    !streamIncident.dismissed;
  const listTitle = notices.list?.title ?? "";
  const listDetail = notices.list?.detail ?? "";
  const streamTitle = notices.stream?.title ?? "";
  const streamDetail = notices.stream?.detail ?? "";
  useEffect(() => {
    if (valid && skipped) {
      pushToast({
        key: UNREADABLE_TOAST_KEY,
        title: t.unreadable,
        detail: skipped,
        tone: "error",
        action: { label: t.retry, run: refresh },
      });
    } else {
      dismissToast(UNREADABLE_TOAST_KEY);
    }
  }, [valid, skipped, t.unreadable, t.retry, refresh]);
  useEffect(() => {
    if (!showList) {
      dismissToast(LIST_TOAST_KEY);
      return;
    }
    pushToast({
      key: LIST_TOAST_KEY,
      tone: "error",
      durationMs: 0,
      title: listTitle,
      detail: listDetail,
      onDismiss: dismissList,
      action: { label: t.retry, run: refresh },
    });
  }, [showList, listTitle, listDetail, dismissList, refresh, t.retry]);
  useEffect(() => {
    if (!showStream) {
      dismissToast(STREAM_TOAST_KEY);
      return;
    }
    pushToast({
      key: STREAM_TOAST_KEY,
      tone: "error",
      durationMs: 0,
      title: streamTitle,
      detail: streamDetail,
      onDismiss: dismissStream,
      action: { label: t.refreshList, run: refresh },
    });
  }, [showStream, streamTitle, streamDetail, dismissStream, refresh, t.refreshList]);
  return (
    <>
      {route.projectId && current ? (
        <Workspace key={route.projectId} route={route} project={current} />
      ) : !globalSettings && (loading || first) ? (
        <div className="app-loading">
          <Spinner />
        </div>
      ) : (
        <Welcome settings={globalSettings} missing={route.projectId} />
      )}
      <GlobalOverlays />
      {creating && <NewProject close={() => setCreating(false)} />}
      <ToastHost />
    </>
  );
}
