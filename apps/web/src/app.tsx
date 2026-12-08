import type {
  Note,
  ProjectState,
  ProjectSummary,
  ReadinessReport,
  WorkspaceFile,
} from "@eevee/protocol";
import type { ProjectStateStreamEvent, ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import {
  BookOpen,
  ChevronDown,
  Command as CommandIcon,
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
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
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
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
} from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { Inspector } from "./inspector.tsx";
import { INSPECTOR_MIN } from "./layout.ts";
import {
  hasOtherPendingInbox,
  type ProjectActivity,
  updateProjectActivity,
} from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { type QuoteAnchor, quoteAnchorLabel as quoteAnchorText } from "./quote.ts";
import { refreshReadiness, useReadiness } from "./readiness.tsx";
import { type ReadinessAttention, readinessAttention } from "./readiness-core.ts";
import { Router } from "./router.tsx";
import { Sash } from "./sash.tsx";
import type { SettingsSection } from "./settings.tsx";
import { THEME_PRESETS, useTheme } from "./theme.ts";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { useWorkbenchLayout } from "./workbench-layout.ts";

const BoardDetail = lazy(() =>
  import("./board-detail.tsx").then((m) => ({ default: m.BoardDetail })),
);
const CommandPalette = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.CommandPalette })),
);
const QuickOpen = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.QuickOpen })),
);
const ShortcutsDialog = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.ShortcutsDialog })),
);
const Inbox = lazy(() => import("./inbox.tsx").then((m) => ({ default: m.Inbox })));
const ProjectEditor = lazy(() =>
  import("./projects.tsx").then((m) => ({ default: m.ProjectEditor })),
);
const Settings = lazy(() => import("./settings.tsx").then((m) => ({ default: m.Settings })));

const projectKey = "eevee:selected-project";
const iconKey = (id: string) => `eevee:project-icon:${id}`;
type Overlay = "palette" | "quick-open" | "shortcuts";
type AppDialog =
  | { kind: "new" }
  | { kind: "project"; id: string }
  | { kind: "settings"; tab: SettingsSection };

function Workbench({
  project,
  projects,
  activity,
  select,
  edit,
  create,
  settings,
  settingsOpen,
  report,
  overlay,
  setOverlay,
  appearance,
}: {
  project: ProjectSummary;
  projects: ProjectSummary[];
  activity: ProjectActivity;
  select: (id: string) => void;
  edit: (id?: string) => void;
  create: () => void;
  settings: (section?: SettingsSection) => void;
  settingsOpen: boolean;
  report?: ReadinessReport;
  overlay?: Overlay;
  setOverlay: (overlay?: Overlay) => void;
  appearance: Command[];
}) {
  const { t } = useI18n();
  const [state, setState] = useState<ProjectState>();
  const [removed, setRemoved] = useState(false);
  const [center, setCenter] = useState<"router" | "inbox">("router");
  const [quoteRequest, setQuoteRequest] = useState<{ text: string }>();
  const [surface, setSurface] = useState<"sidebar" | "center" | "inspector">("center");
  const [documents, setDocuments] = useState(() =>
    parseDocumentTabs(localStorage.getItem(documentTabsKey(project.id))),
  );
  const [tab, setTab] = useState<"document" | "board">("document");
  const [creatingTicket, setCreatingTicket] = useState(false);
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
    void layout.navClosed;
    void layout.inspectorClosed;
    void drawerOpen;
    void layout.mobile;
    if (!nextFocus.current) return;
    const controls = shell.current?.querySelectorAll<HTMLButtonElement>(
      `[data-pane-control="${nextFocus.current}"]`,
    );
    Array.from(controls ?? [])
      .find((control) => control.getClientRects().length > 0)
      ?.focus();
    nextFocus.current = null;
  }, [layout.navClosed, layout.inspectorClosed, drawerOpen, layout.mobile]);

  const togglePane = useCallback(
    (inspector: boolean, target?: EventTarget | null) => {
      if (layout.mobile) {
        setSurface((current) => {
          const next = inspector ? "inspector" : "sidebar";
          return current === next ? "center" : next;
        });
      } else if (inspector) {
        if (layout.inspectorClosed) {
          if (layout.drawer) nextFocus.current = "right-close";
          layout.openInspector();
        } else {
          if (
            layout.drawer ||
            (target instanceof Element &&
              target.closest(".inspector, .board-detail[data-expanded='false']"))
          ) {
            nextFocus.current = "right-open";
          }
          layout.closeInspector();
        }
      } else {
        if (!layout.navClosed && target instanceof Element && target.closest(".sidebar")) {
          nextFocus.current = "left-open";
        }
        if (menu.current) menu.current.open = false;
        layout.toggleNav();
      }
    },
    [layout],
  );

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        document.querySelector("dialog[open]")
      )
        return;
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
      togglePane(event.altKey, event.target);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [drawerOpen, layout, togglePane]);

  function navigate(next: "router" | "inbox") {
    if (expanded) {
      setExpanded(false);
      setSelection(undefined);
    }
    setCenter(next);
    setSurface("center");
  }

  function quote(text: string) {
    if (drawerOpen) layout.closeInspector();
    navigate("router");
    setQuoteRequest({ text });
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
    showInspector("document");
  }

  function openFile(file: WorkspaceFile) {
    const { workspace, ...metadata } = file;
    const workspaceId = project.workspaces[workspace];
    if (!workspaceId) return;
    setDocuments((current) =>
      openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
    );
    showInspector("document");
  }

  function openQuoteAnchor(anchor: QuoteAnchor) {
    if (anchor.kind === "note") {
      const note = notes.find((item) => item.id === anchor.id || item.id === `note-${anchor.id}`);
      if (note) openNote(note);
      else showToast("Quoted source is unavailable", quoteAnchorText(anchor));
      return;
    }
    const target = anchor.path.replaceAll("\\", "/");
    void api.listProjectFiles(project.id, { q: target, limit: 50 }).then(
      ({ files }) => {
        const file = files.find((item) => item.label === target || item.path === target);
        if (file) openFile(file);
        else showToast("Quoted source is unavailable", target);
      },
      (error: unknown) =>
        showToast(
          "Quoted source is unavailable",
          error instanceof Error ? error.message : String(error),
        ),
    );
  }

  function showInspector(next: typeof tab) {
    if (expanded) setExpanded(false);
    setSelection(undefined);
    setTab(next);
    setSurface("inspector");
    if (layout.drawer && layout.inspectorClosed) nextFocus.current = "right-close";
    layout.openInspector();
  }

  function newNote() {
    if (action.busy || removed) return;
    void action.run(async () => {
      openNote((await api.createNote(project.id, { title: t("Untitled") })).note);
      showToast("Note created");
    });
  }

  const buildCommands = (): Command[] => [
    ...projects.map((item) => ({
      id: `project:${item.id}`,
      group: t("Projects"),
      label: item.title,
      keywords: "switch project 项目",
      icon: <ProjectAvatar icon={localStorage.getItem(iconKey(item.id)) ?? undefined} />,
      run: () => select(item.id),
    })),
    {
      id: "quick-open",
      group: t("Navigate"),
      label: t("Quick open file or note"),
      keys: "Mod+P",
      keywords: "quick open file note go to",
      run: () => setOverlay("quick-open"),
    },
    ...(
      [
        ["Router", () => navigate("router")],
        ["Inbox", () => navigate("inbox")],
        ["Documents", () => showInspector("document")],
        ["Board", () => showInspector("board")],
      ] as const
    ).map(([key, run]) => ({ id: key, group: t("Navigate"), label: t(key), keywords: key, run })),
    compactConversationCommand(t, () => {
      if (action.busy || removed) return;
      navigate("router");
      void action.run(async () => {
        await api.compactRouter(project.id);
      });
    }),
    { id: "note", group: t("Create"), label: t("New note"), keywords: "New Note", run: newNote },
    {
      id: "ticket",
      group: t("Create"),
      label: t("New ticket"),
      keywords: "New Ticket",
      run: () => {
        showInspector("board");
        setCreatingTicket(true);
      },
    },
    {
      id: "project",
      group: t("Create"),
      label: t("New project"),
      keywords: "New Project",
      run: create,
    },
    {
      id: "sidebar",
      group: t("Layout"),
      label: t("Toggle sidebar"),
      keys: "Mod+B",
      keywords: "Toggle sidebar",
      run: () => togglePane(false),
    },
    {
      id: "inspector",
      group: t("Layout"),
      label: t("Toggle inspector"),
      keys: "Mod+Alt+B",
      keywords: "Toggle inspector",
      run: () => togglePane(true),
    },
    ...appearance,
    ...settingsCommands(t, settings),
    {
      id: "project-settings",
      group: t("Settings"),
      label: t("Open project settings"),
      keywords: "Open Project Settings",
      run: () => edit(),
    },
    {
      id: "shortcuts",
      group: t("Settings"),
      label: t("Keyboard shortcuts"),
      keys: "?",
      keywords: "Keyboard shortcuts",
      run: () => setOverlay("shortcuts"),
    },
  ];

  function dismissInspector() {
    nextFocus.current = "right-open";
    layout.closeInspector();
  }
  const attention = readinessAttention(report, projects);

  const openNav = layout.navClosed && (
    <button
      type="button"
      className="icon"
      data-pane-control="left-open"
      aria-label={t("Expand sidebar")}
      title={t("Expand sidebar")}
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
      aria-label={t("Open inspector")}
      title={t("Open inspector")}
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
      <nav className="mobile-nav" aria-label={t("Workbench columns")}>
        {(["sidebar", "center", "inspector"] as const).map((column, index) => (
          <button
            type="button"
            className="button"
            key={column}
            aria-pressed={surface === column}
            onClick={() => setSurface(column)}
          >
            {t((["Project", "Conversation", "Inspector"] as const)[index] ?? "Conversation")}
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
          aria-label={t("Project navigation")}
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
                <span className="relative size-1.5 shrink-0">
                  {hasOtherPendingInbox(activity, projects, project.id) && (
                    <span
                      className="attention-dot absolute inset-0"
                      role="img"
                      aria-label={t("Pending Inbox in another project")}
                      title={t("Pending Inbox in another project")}
                    />
                  )}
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
                    <ProjectBadges summary={activity[item.id]} />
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
                  <Plus /> {t("New project")}
                </button>
              </div>
            </details>
            {!layout.mobile && (
              <button
                type="button"
                className="icon"
                data-pane-control="left-close"
                aria-label={t("Collapse sidebar")}
                title={t("Collapse sidebar")}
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
            <nav className="side-nav" aria-label={t("Conversation")}>
              <button
                className="row"
                type="button"
                aria-current={!detailExpanded && center === "router"}
                onClick={() => navigate("router")}
              >
                <MessageSquare /> {t("Router")}
              </button>
              <button
                className="row"
                type="button"
                aria-current={!detailExpanded && center === "inbox"}
                onClick={() => navigate("inbox")}
              >
                <InboxIcon /> {t("Inbox")}
                {pending > 0 && <span className="badge">{pending}</span>}
              </button>
            </nav>
            <div className="notes-heading">
              <h2>
                <BookOpen /> {t("Notes")}
              </h2>
              <button
                className="icon"
                type="button"
                aria-label={t("New note")}
                disabled={action.busy || removed}
                onClick={newNote}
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
              message={action.error || error || (removed ? t("Project was removed.") : undefined)}
            />
          </div>
          <div className="sidebar-footer">
            <button className="row" type="button" onClick={() => edit()}>
              <SlidersHorizontal /> {t("Project settings")}
            </button>
            <div className="flex items-center gap-1">
              <SettingsButton attention={attention} open={() => settings("general")} />
              <button
                type="button"
                className="icon"
                aria-label={t("Open command palette")}
                title={t("Open command palette")}
                onClick={() => setOverlay("palette")}
              >
                <CommandIcon />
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
            failed={state?.router.activity === "failed"}
            pendingInbox={pending}
            openInbox={() => navigate("inbox")}
            quote={quote}
            quoteRequest={quoteRequest}
            openQuoteAnchor={openQuoteAnchor}
            hidden={center === "inbox" || detailExpanded}
            start={openNav}
            end={openInspector}
            openModels={settings}
            settingsOpen={settingsOpen}
            readiness={
              attention && {
                summary: attention.summary,
                blocksRouter: attention.blocksRouter,
                section:
                  attention.target.kind === "settings" ? attention.target.section : undefined,
              }
            }
            activity={
              activeWork && (
                <button
                  type="button"
                  className="running-pill"
                  title={[activeWork.title, activeWork.progress].filter(Boolean).join(" · ")}
                  onClick={() => openBoardItem(activeWork.selection, false)}
                >
                  <span className="ev-dot" aria-hidden="true" />
                  {t("{count} running", { count: activeWork.count })}
                </button>
              )
            }
          />
          {center === "inbox" && !detailExpanded && (
            <Suspense fallback={null}>
              <Inbox projectId={project.id} items={items} start={openNav} end={openInspector} />
            </Suspense>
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
          creatingTicket={creatingTicket}
          setCreatingTicket={setCreatingTicket}
          selection={selection}
          detailDocked={detailDocked}
          openBoardItem={(next) => openBoardItem(next, detailExpanded)}
          closed={layout.inspectorClosed}
          closePane={layout.mobile ? undefined : dismissInspector}
          quote={quote}
        />
        {selection && detail && (
          <Suspense fallback={null}>
            <BoardDetail
              key={selection.id}
              projectId={project.id}
              {...detail}
              expanded={detailExpanded}
              inactive={detailExpanded ? drawerOpen : layout.inspectorClosed}
              start={detailExpanded && openNav}
              close={() => (detailExpanded ? navigate("router") : setSelection(undefined))}
              togglePlacement={() => openBoardItem(selection, !detailExpanded)}
              quote={quote}
            />
          </Suspense>
        )}
        {drawerOpen && (
          <button
            type="button"
            className="drawer-backdrop"
            aria-label={t("Dismiss inspector")}
            tabIndex={-1}
            onClick={dismissInspector}
          />
        )}
        {!layout.mobile && !layout.navClosed && !drawerOpen && (
          <Sash
            side="left"
            label={t("Resize sidebar")}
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
            label={t("Resize inspector")}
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
      {overlay === "palette" && (
        <Suspense fallback={null}>
          <CommandPalette items={buildCommands()} close={() => setOverlay(undefined)} />
        </Suspense>
      )}
      {overlay === "quick-open" && (
        <Suspense fallback={null}>
          <QuickOpen
            projectId={project.id}
            notes={notes}
            openFile={openFile}
            openNote={openNote}
            close={() => setOverlay(undefined)}
          />
        </Suspense>
      )}
    </>
  );
}

function ProjectBadges({ summary }: { summary: ProjectActivity[string] | undefined }) {
  const { t } = useI18n();
  if (!summary) return null;
  const { runningWorkerCount, pendingInboxCount } = summary;
  if (!runningWorkerCount && !pendingInboxCount) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2 text-xs tabular-nums">
      {runningWorkerCount > 0 && (
        <span
          className="flex items-center gap-1 text-muted"
          title={t("{count} Workers running", { count: runningWorkerCount })}
        >
          <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
          {runningWorkerCount}
        </span>
      )}
      {pendingInboxCount > 0 && (
        <span
          className="rounded bg-[var(--ev-warning-soft)] px-1.5 text-[var(--ev-warning-fg)]"
          title={t("{count} pending Inbox items", { count: pendingInboxCount })}
        >
          {pendingInboxCount}
        </span>
      )}
    </span>
  );
}

const connectProjectSummaries = (signal: AbortSignal) => api.streamProjectSummaries({ signal });

export function App() {
  const { t, locale, setLocale } = useI18n();
  const { setPreference, setPreset } = useTheme();
  const report = useReadiness();
  const [projectsRevision, setProjectsRevision] = useState(0);
  const loaded = useQuery(api.listProjects, projectsRevision);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activity, setActivity] = useState<ProjectActivity>({});
  useStream(
    connectProjectSummaries,
    useCallback((event: ProjectSummariesStreamEvent) => {
      setActivity((current) => updateProjectActivity(current, event));
      return undefined;
    }, []),
  );
  const [selected, setSelected] = useState(() => localStorage.getItem(projectKey));
  const [dialog, setDialog] = useState<AppDialog>();
  const [overlay, setOverlay] = useState<Overlay>();
  useEffect(() => {
    if (dialog?.kind === "settings") return refreshReadiness;
  }, [dialog?.kind]);
  useEffect(() => {
    if (loaded.data) setProjects(loaded.data.projects);
  }, [loaded.data]);
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  const editingProject =
    dialog?.kind === "project" ? projects.find(({ id }) => id === dialog.id) : undefined;
  const closeDialog = () => setDialog(undefined);
  const openSettings = (tab: SettingsSection = "general") => setDialog({ kind: "settings", tab });
  const newProject = () => setDialog({ kind: "new" });
  const editProject = (id = project?.id) => {
    if (id) setDialog({ kind: "project", id });
  };
  const appearance = useMemo<Command[]>(() => {
    if (overlay !== "palette") return [];
    const nextLocale = locale === "en" ? "zh-CN" : "en";
    return [
      ...THEME_PRESETS.map(({ id }) => ({
        id,
        group: t("Appearance"),
        label: t("Switch theme: {theme}", { theme: id[0]?.toUpperCase() + id.slice(1) }),
        keywords: `Theme ${id}`,
        run: () => setPreset(id),
      })),
      {
        id: "scheme-light",
        group: t("Appearance"),
        label: t("Switch to light mode"),
        keywords: "theme light color scheme",
        run: () => setPreference("light"),
      },
      {
        id: "scheme-dark",
        group: t("Appearance"),
        label: t("Switch to dark mode"),
        keywords: "theme dark color scheme",
        run: () => setPreference("dark"),
      },
      {
        id: "scheme-system",
        group: t("Appearance"),
        label: t("Use system theme"),
        keywords: "theme system auto color scheme",
        run: () => setPreference("system"),
      },
      {
        id: "locale",
        group: t("Appearance"),
        label: t("Switch to {language}", { language: nextLocale === "en" ? "English" : "中文" }),
        keywords: "Language 语言 中文 English",
        run: () => setLocale(nextLocale),
      },
    ];
  }, [overlay, locale, t, setPreset, setPreference, setLocale]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        setOverlay((current) => (current === "palette" ? undefined : "palette"));
      } else if (mod && !event.altKey && event.shiftKey && (key === "p" || event.code === "KeyP")) {
        event.preventDefault();
        setOverlay((current) => (current === "palette" ? undefined : "palette"));
      } else if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "p" || event.code === "KeyP")
      ) {
        event.preventDefault();
        setOverlay((current) => (current === "quick-open" ? undefined : "quick-open"));
      } else if (
        event.key === "?" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !(
          event.target instanceof HTMLElement &&
          (event.target.isContentEditable || event.target.closest("input, textarea, select"))
        )
      ) {
        event.preventDefault();
        setOverlay("shortcuts");
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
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
          activity={activity}
          select={select}
          edit={editProject}
          create={newProject}
          settings={openSettings}
          settingsOpen={dialog?.kind === "settings"}
          report={report}
          overlay={overlay}
          setOverlay={setOverlay}
          appearance={appearance}
        />
      ) : (
        <main className="welcome">
          <ProjectAvatar logo />
          <h1>Eevee</h1>
          <ErrorLine message={loaded.error} />
          {loaded.data || projectsRevision > 0 ? (
            <button type="button" className="primary" onClick={newProject}>
              <Plus /> {t("New project")}
            </button>
          ) : (
            !loaded.error && <Empty>{t("Connecting…")}</Empty>
          )}
          <SettingsButton
            className="button"
            attention={readinessAttention(report, projects)}
            open={() => openSettings("general")}
          />
        </main>
      )}
      {(dialog?.kind === "new" || dialog?.kind === "project") && (
        <Suspense fallback={null}>
          <ProjectEditor
            key={`project-editor:${editingProject?.id ?? "new"}`}
            project={editingProject}
            icon={
              editingProject
                ? (localStorage.getItem(iconKey(editingProject.id)) ?? undefined)
                : undefined
            }
            close={closeDialog}
            deleted={(id) => {
              const index = projects.findIndex((item) => item.id === id);
              const adjacent = projects[index + 1] ?? projects[index - 1];
              setProjects((current) => current.filter((item) => item.id !== id));
              localStorage.removeItem(iconKey(id));
              if (project?.id === id) {
                if (adjacent) select(adjacent.id);
                else {
                  localStorage.removeItem(projectKey);
                  setSelected(null);
                }
              }
              closeDialog();
              setProjectsRevision((current) => current + 1);
              refreshReadiness();
            }}
            saved={(saved, icon) => {
              localStorage.setItem(iconKey(saved.id), icon);
              setProjects((current) =>
                current.some((item) => item.id === saved.id)
                  ? current.map((item) => (item.id === saved.id ? saved : item))
                  : [...current, saved],
              );
              select(saved.id);
              closeDialog();
              refreshReadiness();
              showToast("Project saved");
            }}
          />
        </Suspense>
      )}
      {dialog?.kind === "settings" && (
        <Suspense fallback={null}>
          <Settings
            key={dialog.tab}
            initialTab={dialog.tab}
            projects={projects}
            activeProjectId={project?.id}
            close={closeDialog}
          />
        </Suspense>
      )}
      {!project && overlay === "palette" && (
        <Suspense fallback={null}>
          <CommandPalette
            close={() => setOverlay(undefined)}
            items={[
              {
                id: "project",
                group: t("Create"),
                label: t("New project"),
                keywords: "New project",
                run: newProject,
              },
              ...appearance,
              ...settingsCommands(t, openSettings),
              {
                id: "shortcuts",
                group: t("Settings"),
                label: t("Keyboard shortcuts"),
                keys: "?",
                keywords: "Keyboard shortcuts",
                run: () => setOverlay("shortcuts"),
              },
            ]}
          />
        </Suspense>
      )}
      {overlay === "shortcuts" && (
        <Suspense fallback={null}>
          <ShortcutsDialog close={() => setOverlay(undefined)} />
        </Suspense>
      )}
    </>
  );
}

function SettingsButton({
  attention,
  open,
  className = "row",
}: {
  attention?: ReadinessAttention;
  open: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  const summary =
    attention &&
    (attention.extra
      ? t("{summary} (+{count} more)", { summary: t(attention.summary), count: attention.extra })
      : t(attention.summary));
  return (
    <button
      className={className}
      type="button"
      title={summary}
      aria-description={summary}
      onClick={open}
    >
      <SettingsIcon /> {t("Settings")}
      {attention && <span className="attention-dot" aria-hidden="true" />}
    </button>
  );
}
