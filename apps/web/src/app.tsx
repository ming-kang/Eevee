import type { ProjectSummary } from "@eevee/protocol";
import { memo, useEffect, useLayoutEffect, useState } from "react";
import { errorDetail } from "./lib/errors.ts";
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
import { TicketSurface } from "./surfaces/ticket/TicketSurface.tsx";
import { WorkerSessionSurface } from "./surfaces/workers/WorkerSessionSurface.tsx";
import { pushToast, Spinner, ToastHost } from "./ui/index.ts";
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
      return route.workerId ? (
        <WorkerSessionSurface key={route.workerId} active={active} />
      ) : (
        <TicketSurface key={route.ticketId} active={active} />
      );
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
  const failure = error ?? streamError;
  const description = failure !== undefined ? errorDetail(failure) : undefined;
  const failureLabel = error !== undefined ? t.loadFailed : t.streamError;
  const valid = !!current;
  useEffect(() => {
    if (valid && skipped)
      pushToast({
        title: t.unreadable,
        detail: skipped,
        tone: "error",
        action: { label: t.retry, run: refresh },
      });
  }, [valid, skipped, t, refresh]);
  useEffect(() => {
    if (valid && description)
      pushToast({
        title: failureLabel,
        detail: description,
        tone: "error",
        action: { label: t.retry, run: refresh },
      });
  }, [valid, description, failureLabel, t.retry, refresh]);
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
