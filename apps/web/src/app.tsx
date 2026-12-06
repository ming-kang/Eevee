import type { Note, ProjectState, ProjectSummary } from "@eevee/protocol";
import type { ProjectStateStreamEvent } from "@eevee/protocol/client";
import {
  BookOpen,
  ChevronDown,
  FileText,
  Inbox as InboxIcon,
  MessageSquare,
  Plus,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useAction, useQuery, useStream } from "./api.ts";
import { Inbox } from "./inbox.tsx";
import { Inspector } from "./inspector.tsx";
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
  const pending = items.filter((item) => item.status === "pending").length;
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
      <main className="workbench" data-surface={surface}>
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
                aria-current={center === "router"}
                onClick={() => {
                  setCenter("router");
                  setSurface("center");
                }}
              >
                <MessageSquare /> Router
              </button>
              <button
                className="row"
                type="button"
                aria-current={center === "inbox"}
                onClick={() => {
                  setCenter("inbox");
                  setSurface("center");
                }}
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
            <button className="row" type="button" onClick={settings}>
              <SettingsIcon /> Settings
            </button>
          </div>
        </aside>
        <div className="center pane">
          <Router
            projectId={project.id}
            notes={notes}
            running={state?.router.activity === "running"}
            hidden={center === "inbox"}
          />
          {center === "inbox" && <Inbox projectId={project.id} items={items} />}
        </div>
        <Inspector
          project={project}
          note={note && (notes.find((item) => item.id === note.id) ?? note)}
          closeNote={() => setNote(undefined)}
          tickets={state?.tickets ?? []}
          workers={state?.workers ?? []}
          tab={tab}
          setTab={setTab}
        />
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
