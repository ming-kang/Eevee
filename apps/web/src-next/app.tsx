import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import {
  ChevronRight,
  ChevronsUpDown,
  History,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  PanelLeft,
  PanelsTopLeft,
  Settings,
  Sparkles,
} from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { useLocale } from "./i18n.ts";
import type { ProjectRoute, RouteState } from "./route.ts";
import { getRoute, navigate, useRoute } from "./router-store.ts";
import { GlobalOverlays } from "./shell-overlays/GlobalOverlays.tsx";
import { useProjects } from "./store/projects-store.ts";
import { BoardSurface } from "./surfaces/board/BoardSurface.tsx";
import { ChatPanel } from "./surfaces/chat/ChatPanel.tsx";
import { FileSurface } from "./surfaces/files/FileSurface.tsx";
import { FilesTreePanel } from "./surfaces/files/FilesTreePanel.tsx";
import { HistorySurface } from "./surfaces/history/HistorySurface.tsx";
import { SettingsSurface } from "./surfaces/settings/SettingsSurface.tsx";
import { TasksHeaderButton } from "./surfaces/tasks/TasksHeaderButton.tsx";
import { TasksSurface } from "./surfaces/tasks/TasksSurface.tsx";
import { TicketSurface } from "./surfaces/ticket/TicketSurface.tsx";
import { WorkerSessionSurface } from "./surfaces/workers/WorkerSessionSurface.tsx";
import { EmptyState, ErrorBanner, Spinner, ToastHost } from "./ui/index.ts";

const labels = {
  "zh-CN": {
    board: "黑板",
    tasks: "任务",
    history: "历史",
    settings: "设置",
    file: "文件",
    ticket: "工单",
    projects: "项目",
    sidebar: "侧栏",
    chat: "对话",
    navigation: "导航",
    empty: "暂无项目",
    select: "选择项目",
    unknown: "项目不可用",
  },
  en: {
    board: "Board",
    tasks: "Tasks",
    history: "History",
    settings: "Settings",
    file: "Files",
    ticket: "Ticket",
    projects: "Projects",
    sidebar: "Sidebar",
    chat: "Chat",
    navigation: "Navigation",
    empty: "No projects",
    select: "Select a project",
    unknown: "Project unavailable",
  },
};
const sections = [
  ["board", LayoutDashboard],
  ["tasks", ListChecks],
  ["history", History],
  ["settings", Settings],
] as const;
const mobile = window.matchMedia("(max-width: 960px)");
function subscribeWidth(fn: () => void) {
  mobile.addEventListener("change", fn);
  return () => mobile.removeEventListener("change", fn);
}

function Sidebar({
  route,
  projects,
  active,
}: {
  route: RouteState;
  projects: ProjectSummary[];
  active: boolean;
}) {
  const t = labels[useLocale()];
  const { projectId, view } = route;
  return (
    <aside className="app-sidebar" hidden={!active}>
      <div className="app-logo">
        <Sparkles size={20} aria-hidden="true" /> Eevee
      </div>
      <div className="app-project">
        <select
          aria-label={t.projects}
          value={projectId ?? ""}
          onChange={(event) => {
            const project = projects.find((item) => item.id === event.currentTarget.value);
            if (project) navigate({ projectId: project.id, view: "board" });
          }}
        >
          {!projects.some((p) => p.id === projectId) && (
            <option value={projectId ?? ""}>{t.select}</option>
          )}
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.title}
            </option>
          ))}
        </select>
        <ChevronsUpDown size={15} aria-hidden="true" />
      </div>
      <nav className="app-sections" aria-label={t.navigation}>
        {sections.map(([item, Icon]) => {
          const selected = view === item || (item === "board" && view === "ticket");
          return (
            <button
              key={item}
              type="button"
              disabled={!projectId && item !== "settings"}
              aria-current={selected ? "page" : undefined}
              onClick={() => {
                if (projectId) navigate({ projectId, view: item });
                else navigate({ view: "settings" });
              }}
            >
              <Icon size={16} aria-hidden="true" />
              {t[item]}
            </button>
          );
        })}
      </nav>
      {projectId && (
        <div className="app-tree">
          <FilesTreePanel active={active} />
        </div>
      )}
    </aside>
  );
}

function Breadcrumb({ route }: { route: RouteState }) {
  const t = labels[useLocale()];
  const { view, projectId } = route;
  if (view === "ticket") {
    const { ticketId, workerId } = route;
    return (
      <>
        <button type="button" onClick={() => navigate({ view: "board", projectId })}>
          {t.board}
        </button>
        <ChevronRight size={14} aria-hidden="true" />
        {workerId ? (
          <>
            <button
              type="button"
              onClick={() => navigate({ view: "ticket", projectId, ticketId, tab: "workers" })}
            >
              {ticketId}
            </button>
            <ChevronRight size={14} aria-hidden="true" />
            <strong>{workerId}</strong>
          </>
        ) : (
          <strong>{ticketId}</strong>
        )}
      </>
    );
  }
  return (
    <strong title={route.path}>
      {view === "file" && route.path ? route.path.split(/[\\/]/).at(-1) : t[view]}
    </strong>
  );
}

function Content({ route, active }: { route: RouteState; active: boolean }) {
  switch (route.view) {
    case "board":
      return <BoardSurface active={active} />;
    case "ticket":
      return route.workerId ? (
        <WorkerSessionSurface key={route.workerId} active={active} />
      ) : (
        <TicketSurface key={route.ticketId} active={active} />
      );
    case "history":
      return <HistorySurface active={active} />;
    case "tasks":
      return <TasksSurface active={active} />;
    case "file":
      return <FileSurface active={active} />;
    case "settings":
      return <SettingsSurface active={active} />;
    case "projects":
      return null;
  }
}

function MobileNav({ route }: { route: ProjectRoute }) {
  const t = labels[useLocale()];
  const { view, projectId, panel } = route;
  const work = view === "tasks" ? "board" : view;
  const selected = panel ?? (view === "tasks" ? "tasks" : "work");
  const tabs = [
    { id: "sidebar", label: t.sidebar, icon: PanelLeft, target: { ...route, panel: "sidebar" } },
    {
      id: "work",
      label: t[work],
      icon: PanelsTopLeft,
      target:
        view === "tasks" ? { projectId, view: "board" as const } : { ...route, panel: undefined },
    },
    {
      id: "tasks",
      label: t.tasks,
      icon: ListChecks,
      target:
        view === "tasks" ? { ...route, panel: undefined } : { projectId, view: "tasks" as const },
    },
    { id: "chat", label: t.chat, icon: MessageSquare, target: { ...route, panel: "chat" } },
  ] as const;
  return (
    <nav className="app-bottom" aria-label={t.navigation}>
      {tabs.map(({ id, label, icon: Icon, target }) => (
        <button
          key={id}
          type="button"
          aria-current={id === selected ? "page" : undefined}
          onClick={() => navigate(target)}
        >
          <Icon size={18} aria-hidden="true" />
          {label}
        </button>
      ))}
    </nav>
  );
}

function Workspace({ route, projects }: { route: RouteState; projects: ProjectSummary[] }) {
  const narrow = useSyncExternalStore(subscribeWidth, () => mobile.matches);
  const t = labels[useLocale()];
  const { projectId } = route;
  const project = projects.find((p) => p.id === projectId);
  const sidebar = !narrow || route.panel === "sidebar" || route.view === "projects";
  const chat = !narrow || route.panel === "chat";
  const center = !narrow || (!sidebar && !chat);
  return (
    <div className="app-shell">
      <Sidebar route={route} projects={projects} active={sidebar} />
      <main className="app-center" hidden={!center}>
        <header className="app-heading">
          <div className="app-crumbs">
            <Breadcrumb route={route} />
          </div>
          {projectId && project && center && <TasksHeaderButton projectId={projectId} />}
        </header>
        <div className="app-content">
          {route.view === "projects" ? (
            <EmptyState title={projects.length ? t.select : t.empty} />
          ) : projectId && !project ? (
            <EmptyState title={t.unknown} />
          ) : (
            <Content route={route} active={center} />
          )}
        </div>
      </main>
      <section className="app-chat" hidden={!chat} aria-label={t.chat}>
        {project ? <ChatPanel active={chat} /> : <EmptyState title={t.select} />}
      </section>
      {narrow && route.projectId && <MobileNav route={route} />}
      {narrow && !route.projectId && route.view === "settings" && projects[0] && (
        <MobileNav route={{ ...route, view: "settings", projectId: projects[0].id }} />
      )}
    </div>
  );
}

export function App() {
  const route = useRoute();
  const { projects, error, loading, refresh } = useProjects();
  const first: ProjectId | undefined = projects[0]?.id;
  useEffect(() => {
    if (route.view === "projects" && first && getRoute() === route)
      navigate({ projectId: first, view: "board" }, { replace: true });
  }, [route, first]);
  return (
    <>
      {error && !projects.length ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : loading && !projects.length ? (
        <div className="app-loading">
          <Spinner />
        </div>
      ) : (
        <Workspace key={route.projectId} route={route} projects={projects} />
      )}
      <GlobalOverlays />
      <ToastHost />
    </>
  );
}
