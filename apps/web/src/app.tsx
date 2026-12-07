import type { Note, ProjectState, ProjectSummary } from "@eevee/protocol";
import type { ProjectStateStreamEvent } from "@eevee/protocol/client";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Inbox as InboxIcon,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Plus,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery, useStream } from "./api.ts";
import { ThemeToggle } from "./appearance.tsx";
import { activeBoardWork, type BoardSelection, resolveBoardSelection } from "./board.ts";
import {
  documentTabsKey,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
} from "./document-tabs.ts";
import { Inbox } from "./inbox.tsx";
import { BoardDetail, Inspector } from "./inspector.tsx";
import { INSPECTOR_MIN } from "./layout.ts";
import { ProjectAvatar, ProjectEditor } from "./projects.tsx";
import { Router } from "./router.tsx";
import { Sash } from "./sash.tsx";
import { Settings } from "./settings.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { useWorkbenchLayout } from "./workbench-layout.ts";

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
  const [documents, setDocuments] = useState(() =>
    parseDocumentTabs(localStorage.getItem(documentTabsKey(project.id))),
  );
  const [tab, setTab] = useState<"document" | "board" | "memory">("document");
  const [selection, setSelection] = useState<BoardSelection>();
  const [expanded, setExpanded] = useState(false);
  const [titleWidth, setTitleWidth] = useState(0);
  const layout = useWorkbenchLayout(titleWidth);
  const menu = useRef<HTMLDetailsElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const shell = useRef<HTMLElement>(null);
  const nextFocus = useRef<string>(null);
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
  const loadedNotes = state?.notes;
  useEffect(() => {
    if (!loadedNotes) return;
    const noteIds = new Set(loadedNotes.map((note) => note.id));
    const workspaceIds = new Set(project.workspaces);
    setDocuments((current) => pruneDocumentTabs(current, noteIds, workspaceIds));
  }, [loadedNotes, project.workspaces]);
  useEffect(() => {
    localStorage.setItem(documentTabsKey(project.id), JSON.stringify(documents));
  }, [project.id, documents]);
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
  const drawerOpen = layout.drawer && !layout.inspectorClosed;

  useLayoutEffect(() => {
    const title = measure.current;
    if (!title || !project.title) return;
    function report() {
      if (title) setTitleWidth(title.getBoundingClientRect().width);
    }
    report();
    const observer = new ResizeObserver(report);
    observer.observe(title);
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (!cancelled) report();
    });
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [project.title]);

  useLayoutEffect(() => {
    if (!nextFocus.current) return;
    const controls = shell.current?.querySelectorAll<HTMLButtonElement>(
      `[data-pane-control="${nextFocus.current}"]`,
    );
    Array.from(controls ?? [])
      .find((control) => control.getClientRects().length > 0)
      ?.focus();
    nextFocus.current = null;
  });

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (drawerOpen && event.key === "Escape") {
        event.preventDefault();
        nextFocus.current = "right-open";
        layout.closeInspector();
        return;
      }
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        (event.key.toLowerCase() !== "b" && event.code !== "KeyB")
      )
        return;
      event.preventDefault();
      if (layout.mobile) {
        setSurface((current) => {
          const target = event.altKey ? "inspector" : "sidebar";
          return current === target ? "center" : target;
        });
      } else if (event.altKey) {
        if (layout.inspectorClosed) {
          if (layout.drawer) nextFocus.current = "right-close";
          layout.openInspector();
        } else {
          if (
            layout.drawer ||
            (event.target instanceof Element &&
              event.target.closest(".inspector, .board-detail[data-expanded='false']"))
          ) {
            nextFocus.current = "right-open";
          }
          layout.closeInspector();
        }
      } else {
        if (
          !layout.navClosed &&
          event.target instanceof Element &&
          event.target.closest(".sidebar")
        ) {
          nextFocus.current = "left-open";
        }
        if (menu.current) menu.current.open = false;
        layout.toggleNav();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [drawerOpen, layout]);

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
    if (!expand) {
      if (layout.drawer && layout.inspectorClosed) nextFocus.current = "right-close";
      layout.openInspector();
    } else if (drawerOpen) {
      layout.closeInspector();
    }
  }

  function openNote(next: Note) {
    setDocuments((current) => openDocumentTab(current, { kind: "note", noteId: next.id }));
    setTab("document");
    setSurface("inspector");
    if (layout.drawer && layout.inspectorClosed) nextFocus.current = "right-close";
    layout.openInspector();
  }

  function dismissInspector() {
    nextFocus.current = "right-open";
    layout.closeInspector();
  }

  const openNav = layout.navClosed && (
    <button
      type="button"
      className="icon"
      data-pane-control="left-open"
      aria-label="Expand sidebar"
      title="Expand sidebar"
      aria-controls="workbench-sidebar"
      onClick={() => {
        nextFocus.current = "left-close";
        layout.toggleNav();
      }}
    >
      <PanelLeftOpen />
    </button>
  );
  const openInspector = layout.inspectorClosed && (
    <button
      type="button"
      className="icon"
      data-pane-control="right-open"
      aria-label="Open inspector"
      title="Open inspector"
      aria-controls="workbench-inspector"
      onClick={() => {
        nextFocus.current = "right-close";
        layout.openInspector();
      }}
    >
      <PanelRightOpen />
    </button>
  );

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
      <main
        ref={shell}
        className="workbench"
        data-surface={surface}
        data-nav-closed={layout.navClosed}
        data-inspector-closed={layout.inspectorClosed}
        data-resizing={layout.resizing}
        style={
          {
            "--nav-width": `${layout.nav}px`,
            "--inspector-width": `${layout.inspector}px`,
            "--drawer-width": `${layout.drawerWidth}px`,
          } as CSSProperties
        }
      >
        <aside
          id="workbench-sidebar"
          className="sidebar pane"
          aria-label="Project navigation"
          aria-hidden={layout.navClosed || drawerOpen || undefined}
          inert={layout.navClosed || drawerOpen}
        >
          <header className="bar sidebar-header">
            <details className="project-menu" ref={menu}>
              <summary>
                <ProjectAvatar icon={localStorage.getItem(iconKey(project.id)) ?? undefined} />
                <span className="truncate" title={project.title}>
                  {project.title}
                </span>
                <span ref={measure} className="project-name-measure" aria-hidden="true">
                  {project.title}
                </span>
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
            {!layout.mobile && (
              <button
                type="button"
                className="icon"
                data-pane-control="left-close"
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
                aria-controls="workbench-sidebar"
                onClick={() => {
                  if (menu.current) menu.current.open = false;
                  nextFocus.current = "left-open";
                  layout.toggleNav();
                }}
              >
                <PanelLeftClose />
              </button>
            )}
          </header>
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
                  aria-current={tab === "document" && documents.active === `note:${item.id}`}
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
        <div className="center pane" inert={drawerOpen || detailExpanded}>
          <Router
            project={project}
            projectIcon={localStorage.getItem(iconKey(project.id)) ?? undefined}
            notes={notes}
            tickets={tickets}
            workers={workers}
            openBoardItem={(next) => openBoardItem(next, expanded)}
            running={state?.router.activity === "running"}
            hidden={center === "inbox" || detailExpanded}
            start={openNav}
            end={openInspector}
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
          {center === "inbox" && !detailExpanded && (
            <Inbox projectId={project.id} items={items} start={openNav} end={openInspector} />
          )}
        </div>
        <Inspector
          project={project}
          notes={notes}
          documents={documents}
          setDocuments={setDocuments}
          tickets={tickets}
          workers={workers}
          tab={tab}
          setTab={setTab}
          selection={selection}
          detailDocked={detailDocked}
          openBoardItem={(next) => openBoardItem(next, detailExpanded)}
          closed={layout.inspectorClosed}
          closePane={layout.mobile ? undefined : dismissInspector}
        />
        {selection && detail && (
          <BoardDetail
            key={selection.id}
            projectId={project.id}
            {...detail}
            expanded={detailExpanded}
            inactive={detailExpanded ? drawerOpen : layout.inspectorClosed}
            start={detailExpanded && openNav}
            close={() => (detailExpanded ? navigate("router") : setSelection(undefined))}
            togglePlacement={() => openBoardItem(selection, !detailExpanded)}
          />
        )}
        {drawerOpen && (
          <button
            type="button"
            className="drawer-backdrop"
            aria-label="Dismiss inspector"
            tabIndex={-1}
            onClick={dismissInspector}
          />
        )}
        {!layout.mobile && !layout.navClosed && !drawerOpen && (
          <Sash
            side="left"
            label="Resize sidebar"
            controls="workbench-sidebar"
            min={layout.navMin}
            max={layout.navMax}
            width={layout.nav}
            preview={layout.previewNav}
            commit={layout.commitNav}
            reset={layout.resetNav}
            stop={layout.stopResize}
          />
        )}
        {!layout.mobile && !layout.drawer && !layout.inspectorClosed && (
          <Sash
            side="right"
            label="Resize inspector"
            controls="workbench-inspector"
            min={INSPECTOR_MIN}
            max={layout.inspectorMax}
            width={layout.inspector}
            preview={layout.previewInspector}
            commit={layout.commitInspector}
            reset={layout.resetInspector}
            stop={layout.stopResize}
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
