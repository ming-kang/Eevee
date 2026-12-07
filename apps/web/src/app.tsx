import type { Note, ProjectState, ProjectSummary } from "@eevee/protocol";
import type { ProjectStateStreamEvent } from "@eevee/protocol/client";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Inbox as InboxIcon,
  MessageSquare,
  Plus,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useAction, useQuery, useStream } from "./api.ts";
import { ThemeToggle } from "./appearance.tsx";
import { activeBoardWork, type BoardSelection, resolveBoardSelection } from "./board.ts";
import { Inbox } from "./inbox.tsx";
import { BoardDetail, Inspector } from "./inspector.tsx";
import { ProjectAvatar, ProjectEditor } from "./projects.tsx";
import { Router } from "./router.tsx";
import { Settings } from "./settings.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const projectKey = "eevee:selected-project";
const iconKey = (id: string) => `eevee:project-icon:${id}`;

function Workbench({
  project,
  projects,
  select,
  edit,
  create,
  settings,
}: {
  project: ProjectSummary;
  projects: ProjectSummary[];
  select: (id: string) => void;
  edit: () => void;
  create: () => void;
  settings: () => void;
}) {
  const [state, setState] = useState<ProjectState>();
  const [removed, setRemoved] = useState(false);
  const [center, setCenter] = useState<"router" | "inbox">("router");
  const [surface, setSurface] = useState<"sidebar" | "center" | "inspector">("center");
  const [note, setNote] = useState<Note>();
  const [tab, setTab] = useState<"document" | "board" | "memory">("document");
  const [selection, setSelection] = useState<BoardSelection>();
  const [expanded, setExpanded] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const action = useAction();
  const connect = useCallback(
    (signal: AbortSignal) => api.streamProjectState(project.id, { signal }),
    [project.id],
  );
  const error = useStream(
    connect,
    useCallback((event: ProjectStateStreamEvent) => {
      if (event.type === "state") setState(event.state);
      if (event.type === "removed") {
        setRemoved(true);
        return true;
      }
      return undefined;
    }, []),
  );
  const notes = state?.notes ?? [];
  const items = state?.inbox ?? [];
  const tickets = state?.tickets ?? [];
  const workers = state?.workers ?? [];
  const pending = items.filter((item) => item.status === "pending").length;
  const activeWork = activeBoardWork(tickets, workers);
  const detail =
    selection && (expanded || tab === "board")
      ? resolveBoardSelection(selection, tickets, workers)
      : undefined;
  const detailExpanded = Boolean(detail && expanded);
  const detailDocked = Boolean(detail && !expanded);

  function navigate(next: "router" | "inbox") {
    if (expanded) {
      setExpanded(false);
      setSelection(undefined);
    }
    setCenter(next);
    setSurface("center");
  }

  function openBoardItem(next: BoardSelection, expand: boolean) {
    setSelection(next);
    setExpanded(expand);
    setTab("board");
    setSurface(expand ? "center" : "inspector");
  }

  function openNote(next: Note) {
    setNote(next);
    setTab("document");
    setSurface("inspector");
  }
  return (
    <>
      <nav className="mobile-nav" aria-label="Workbench columns">
        {(["sidebar", "center", "inspector"] as const).map((column, index) => (
          <button
            type="button"
            className="button"
            key={column}
            aria-pressed={surface === column}
            onClick={() => setSurface(column)}
          >
            {["Project", "Conversation", "Inspector"][index]}
          </button>
        ))}
      </nav>
      <main className="workbench" data-surface={surface} data-detail-expanded={detailExpanded}>
        <aside className="sidebar pane" aria-label="Project navigation">
          <details className="project-menu" ref={menu}>
            <summary>
              <ProjectAvatar icon={localStorage.getItem(iconKey(project.id)) ?? undefined} />
              <span className="truncate">{project.title}</span>
              <ChevronDown />
            </summary>
            <div className="project-popover">
              {projects.map((item) => (
                <button
                  className="row"
                  type="button"
                  key={item.id}
                  aria-current={project.id === item.id}
                  onClick={() => {
                    if (menu.current) menu.current.open = false;
                    select(item.id);
                  }}
                >
                  <ProjectAvatar icon={localStorage.getItem(iconKey(item.id)) ?? undefined} />
                  <span className="truncate">{item.title}</span>
                </button>
              ))}
              <button
                className="row"
                type="button"
                onClick={() => {
                  if (menu.current) menu.current.open = false;
                  create();
                }}
              >
                <Plus /> New project
              </button>
            </div>
          </details>
          <div className="sidebar-content scroll">
            <nav className="side-nav" aria-label="Conversation">
              <button
                className="row"
                type="button"
                aria-current={!detailExpanded && center === "router"}
                onClick={() => navigate("router")}
              >
                <MessageSquare /> Router
              </button>
              <button
                className="row"
                type="button"
                aria-current={!detailExpanded && center === "inbox"}
                onClick={() => navigate("inbox")}
              >
                <InboxIcon /> Inbox{pending > 0 && <span className="badge">{pending}</span>}
              </button>
            </nav>
            <div className="notes-heading">
              <h2>
                <BookOpen /> Notes
              </h2>
              <button
                className="icon"
                type="button"
                aria-label="New note"
                disabled={action.busy || removed}
                onClick={() =>
                  void action.run(async () =>
                    openNote((await api.createNote(project.id, { title: "Untitled" })).note),
                  )
                }
              >
                <Plus />
              </button>
            </div>
            <div className="note-list">
              {notes.map((item) => (
                <button
                  className="row"
                  type="button"
                  key={item.id}
                  aria-current={tab === "document" && note?.id === item.id}
                  onClick={() => openNote(item)}
                >
                  <FileText />
                  <span className="truncate">{item.title}</span>
                </button>
              ))}
            </div>
            <ErrorLine
              message={action.error || error || (removed ? "Project was removed." : undefined)}
            />
          </div>
          <div className="sidebar-footer">
            <button className="row" type="button" onClick={edit}>
              <SlidersHorizontal /> Project settings
            </button>
            <div className="flex items-center gap-1">
              <button className="row" type="button" onClick={settings}>
                <SettingsIcon /> Settings
              </button>
              <ThemeToggle />
            </div>
          </div>
        </aside>
        <div className="center pane">
          <Router
            projectId={project.id}
            notes={notes}
            running={state?.router.activity === "running"}
            hidden={center === "inbox" || detailExpanded}
            activity={
              activeWork && (
                <button
                  type="button"
                  className="running-strip"
                  data-status="running"
                  onClick={() => openBoardItem(activeWork.selection, false)}
                >
                  <span className="ev-dot" aria-hidden="true" />
                  <span className="running-count">{activeWork.count} running</span>
                  <span className="truncate running-ticket">{activeWork.title}</span>
                  {activeWork.progress && (
                    <span className="truncate running-progress">{activeWork.progress}</span>
                  )}
                  <ChevronRight aria-hidden="true" />
                </button>
              )
            }
          />
          {center === "inbox" && !detailExpanded && <Inbox projectId={project.id} items={items} />}
        </div>
        <Inspector
          project={project}
          note={note && (notes.find((item) => item.id === note.id) ?? note)}
          closeNote={() => setNote(undefined)}
          tickets={tickets}
          workers={workers}
          tab={tab}
          setTab={setTab}
          selection={selection}
          detailDocked={detailDocked}
          openBoardItem={(next) => openBoardItem(next, detailExpanded)}
        />
        {selection && detail && (
          <BoardDetail
            key={selection.id}
            projectId={project.id}
            {...detail}
            expanded={detailExpanded}
            close={() => (detailExpanded ? navigate("router") : setSelection(undefined))}
            togglePlacement={() => openBoardItem(selection, !detailExpanded)}
          />
        )}
      </main>
    </>
  );
}

export function App() {
  const loaded = useQuery(api.listProjects);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selected, setSelected] = useState(() => localStorage.getItem(projectKey));
  const [dialog, setDialog] = useState<"new" | "project" | "settings">();
  useEffect(() => {
    if (loaded.data) setProjects(loaded.data.projects);
  }, [loaded.data]);
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  function select(id: string) {
    localStorage.setItem(projectKey, id);
    setSelected(id);
  }
  return (
    <>
      {project ? (
        <Workbench
          key={project.id}
          project={project}
          projects={projects}
          select={select}
          edit={() => setDialog("project")}
          create={() => setDialog("new")}
          settings={() => setDialog("settings")}
        />
      ) : (
        <main className="welcome">
          <ProjectAvatar logo />
          <h1>Eevee</h1>
          <ErrorLine message={loaded.error} />
          {loaded.data ? (
            <button type="button" className="primary" onClick={() => setDialog("new")}>
              <Plus /> New project
            </button>
          ) : (
            !loaded.error && <Empty>Connecting…</Empty>
          )}
          <button type="button" className="button" onClick={() => setDialog("settings")}>
            <SettingsIcon /> Settings
          </button>
        </main>
      )}
      {(dialog === "new" || dialog === "project") && (
        <ProjectEditor
          project={dialog === "project" ? project : undefined}
          icon={
            dialog === "project" && project
              ? (localStorage.getItem(iconKey(project.id)) ?? undefined)
              : undefined
          }
          close={() => setDialog(undefined)}
          saved={(saved, icon) => {
            localStorage.setItem(iconKey(saved.id), icon);
            setProjects((current) =>
              current.some((item) => item.id === saved.id)
                ? current.map((item) => (item.id === saved.id ? saved : item))
                : [...current, saved],
            );
            select(saved.id);
            setDialog(undefined);
          }}
        />
      )}
      {dialog === "settings" && (
        <Settings projectId={project?.id} close={() => setDialog(undefined)} />
      )}
    </>
  );
}
