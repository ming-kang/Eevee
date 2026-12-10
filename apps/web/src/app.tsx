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
  Trees,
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
import {
  api,
  invalidateWorkspaceFiles,
  isRetiredProject,
  retireProject,
  useAction,
  useQuery,
  useStream,
} from "./api.ts";
import { THEME_PRESET_LABELS, ThemeToggle } from "./appearance.tsx";
import {
  attentionBadge,
  attentionEvents,
  attentionTitle,
  notificationsEnabled,
  notifyAttention,
} from "./attention.ts";
import { activeBoardWork, type BoardSelection, resolveBoardSelection } from "./board.ts";
import {
  documentTabsKey,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
} from "./document-tabs.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { clearProjectTreeExpansion } from "./file-tree.ts";
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
} from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { Inspector } from "./inspector.tsx";
import { INSPECTOR_MIN } from "./layout.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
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
import { readStorage, removeStorage, writeStorage } from "./storage.ts";
import { THEME_PRESETS, useTheme } from "./theme.ts";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { clearProjectDrafts } from "./use-draft.ts";
import { useWorkbenchLayout } from "./workbench-layout.ts";
import { clearProjectWorkedFolds } from "./worked-folds.ts";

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
const MemoryPanel = lazy(() =>
  import("./memory-modal.tsx").then((m) => ({ default: m.MemoryPanel })),
);
const ProjectEditor = lazy(() =>
  import("./projects.tsx").then((m) => ({ default: m.ProjectEditor })),
);
const Settings = lazy(() => import("./settings.tsx").then((m) => ({ default: m.Settings })));

const projectKey = "eevee:selected-project";
const iconKey = (id: string) => `eevee:project-icon:${id}`;
const iconCache = new Map<string, string | undefined>();
function getProjectIcon(id: string): string | undefined {
  if (iconCache.has(id)) return iconCache.get(id);
  const value = readStorage(iconKey(id)) ?? undefined;
  iconCache.set(id, value);
  return value;
}
function setProjectIcon(id: string, icon: string) {
  writeStorage(iconKey(id), icon);
  iconCache.set(id, icon);
}
function clearProjectIcon(id: string) {
  removeStorage(iconKey(id));
  iconCache.delete(id);
}
function cleanupProjectClientState(id: string) {
  retireProject(id);
  invalidateWorkspaceFiles(id);
  clearProjectIcon(id);
  clearProjectDrafts(id);
  clearProjectTreeExpansion(id);
  clearProjectWorkedFolds(id);
  removeStorage(documentTabsKey(id));
}

const EMPTY_NOTES: Note[] = [];
const EMPTY_INBOX: ProjectState["inbox"] = [];
const EMPTY_TICKETS: ProjectState["tickets"] = [];
const EMPTY_WORKERS: ProjectState["workers"] = [];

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
  report?: ReadinessReport;
  overlay?: Overlay;
  setOverlay: (overlay?: Overlay) => void;
  appearance: Command[];
}) {
  const { t } = useI18n();
  const [state, setState] = useState<ProjectState>();
  const [removed, setRemoved] = useState(false);
  const [center, setCenter] = useState<"router" | "inbox" | "memory">("router");
  const [menuOpen, setMenuOpen] = useState(false);
  const [quoteRequest, setQuoteRequest] = useState<{ text: string }>();
  const [surface, setSurface] = useState<"sidebar" | "center" | "inspector">("center");
  const [documents, setDocuments] = useState(() =>
    parseDocumentTabs(readStorage(documentTabsKey(project.id))),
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
    useCallback(
      (event: ProjectStateStreamEvent) => {
        if (event.type === "state") setState(event.state);
        if (event.type === "removed") {
          cleanupProjectClientState(project.id);
          setRemoved(true);
          setCenter((current) => (current === "memory" ? "router" : current));
          return true;
        }
        return undefined;
      },
      [project.id],
    ),
  );
  const notes = state?.notes ?? EMPTY_NOTES;
  const loadedNotes = state?.notes;
  useEffect(() => {
    if (!loadedNotes) return;
    const noteIds = new Set(loadedNotes.map((note) => note.id));
    const workspaceIds = new Set(project.workspaces);
    setDocuments((current) => pruneDocumentTabs(current, noteIds, workspaceIds));
  }, [loadedNotes, project.workspaces]);
  useEffect(() => {
    if (removed) return;
    writeStorage(documentTabsKey(project.id), JSON.stringify(documents));
  }, [project.id, documents, removed]);
  const items = state?.inbox ?? EMPTY_INBOX;
  const tickets = state?.tickets ?? EMPTY_TICKETS;
  const workers = state?.workers ?? EMPTY_WORKERS;
  const pending = useMemo(
    () => items.reduce((count, item) => count + (item.status === "pending" ? 1 : 0), 0),
    [items],
  );
  const activeWork = useMemo(() => activeBoardWork(tickets, workers), [tickets, workers]);
  const detail = useMemo(
    () =>
      selection && (expanded || tab === "board")
        ? resolveBoardSelection(selection, tickets, workers)
        : undefined,
    [selection, expanded, tab, tickets, workers],
  );
  const detailExpanded = Boolean(detail && expanded);
  const detailDocked = Boolean(detail && !expanded);
  const drawerOpen = layout.drawer && !layout.inspectorClosed;
  const openFiles = useMemo(() => {
    const list: WorkspaceFile[] = [];
    for (const item of documents.tabs) {
      if (item.kind !== "file") continue;
      const workspace = project.workspaces.indexOf(item.workspaceId);
      if (workspace >= 0) list.push({ ...item.file, workspace });
    }
    return list;
  }, [documents.tabs, project.workspaces]);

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

  const navigate = useCallback((next: "router" | "inbox" | "memory") => {
    setExpanded((wasExpanded) => {
      if (wasExpanded) setSelection(undefined);
      return false;
    });
    setCenter(next);
    setSurface("center");
  }, []);

  const openInbox = useCallback(() => navigate("inbox"), [navigate]);
  const openMemory = useCallback(() => navigate("memory"), [navigate]);
  const closeMenu = useCallback(() => {
    if (menu.current) menu.current.open = false;
  }, []);
  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) {
        menu.current.open = false;
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [menuOpen]);

  const quote = useCallback(
    (text: string) => {
      if (drawerOpen) layout.closeInspector();
      navigate("router");
      setQuoteRequest({ text });
    },
    [drawerOpen, layout.closeInspector, navigate],
  );

  const openBoardItem = useCallback(
    (next: BoardSelection, expand: boolean) => {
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
    },
    [
      drawerOpen,
      layout.drawer,
      layout.inspectorClosed,
      layout.openInspector,
      layout.closeInspector,
    ],
  );

  const routerOpenBoardItem = useCallback(
    (next: BoardSelection) => openBoardItem(next, expanded),
    [openBoardItem, expanded],
  );
  const inspectorOpenBoardItem = useCallback(
    (next: BoardSelection) => openBoardItem(next, detailExpanded),
    [openBoardItem, detailExpanded],
  );

  const showInspector = useCallback(
    (next: typeof tab) => {
      setExpanded(false);
      setSelection(undefined);
      setTab(next);
      setSurface("inspector");
      if (layout.drawer && layout.inspectorClosed) nextFocus.current = "right-close";
      layout.openInspector();
    },
    [layout.drawer, layout.inspectorClosed, layout.openInspector],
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
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.shiftKey && (key === "b" || event.code === "KeyB")) {
        event.preventDefault();
        togglePane(event.altKey, event.target);
      } else if (mod && !event.altKey && event.shiftKey && (key === "e" || event.code === "KeyE")) {
        event.preventDefault();
        showInspector("document");
      } else if (mod && !event.altKey && event.shiftKey && (key === "b" || event.code === "KeyB")) {
        event.preventDefault();
        showInspector("board");
      } else if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "i" || event.code === "KeyI")
      ) {
        event.preventDefault();
        if (drawerOpen) layout.closeInspector();
        navigate("router");
        requestAnimationFrame(() => {
          shell.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
        });
      } else if (event.altKey && !mod && !event.shiftKey) {
        if (event.code === "Digit1") {
          event.preventDefault();
          navigate("router");
        } else if (event.code === "Digit2") {
          event.preventDefault();
          navigate("inbox");
        } else if (event.code === "Digit3" && !removed) {
          event.preventDefault();
          navigate("memory");
        }
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [togglePane, showInspector, drawerOpen, layout.closeInspector, navigate, removed]);

  const openNote = useCallback(
    (next: Note) => {
      setDocuments((current) => openDocumentTab(current, { kind: "note", noteId: next.id }));
      showInspector("document");
    },
    [showInspector],
  );

  const openFile = useCallback(
    (file: WorkspaceFile) => {
      const { workspace, ...metadata } = file;
      const workspaceId = project.workspaces[workspace];
      if (!workspaceId) return;
      setDocuments((current) =>
        openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
      );
      showInspector("document");
    },
    [project.workspaces, showInspector],
  );

  const openQuoteAnchor = useCallback(
    (anchor: QuoteAnchor) => {
      if (anchor.kind === "note") {
        const note = notes.find((item) => item.id === anchor.id || item.id === `note-${anchor.id}`);
        if (note) openNote(note);
        else showToast("Quoted source is unavailable", quoteAnchorText(anchor));
        return;
      }
      if (anchor.revision) return;
      const target = anchor.path.replaceAll("\\", "/");
      void api.listProjectFiles(project.id, { q: target, limit: 50 }).then(
        ({ files }) => {
          const file = files.find((item) => item.label === target || item.path === target);
          if (file) openFile(file);
          else showToast("Quoted source is unavailable", target);
        },
        (error: unknown) => {
          if (error instanceof Error && error.name === "AbortError") return;
          showToast(
            "Quoted source is unavailable",
            error instanceof Error ? error.message : String(error),
          );
        },
      );
    },
    [notes, openNote, openFile, project.id],
  );

  const newNote = useCallback(() => {
    if (removed) return;
    setDocuments((current) => {
      const existing = current.tabs.find((item) => item.kind === "draft-note");
      if (existing) return openDocumentTab(current, existing);
      const draftId =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      return openDocumentTab(current, { kind: "draft-note", draftId });
    });
    showInspector("document");
  }, [removed, showInspector]);

  const buildCommands = (): Command[] => [
    ...projects.map((item) => ({
      id: `project:${item.id}`,
      group: t("Projects"),
      label: item.title,
      keywords: "switch project 项目",
      icon: <ProjectAvatar icon={getProjectIcon(item.id)} />,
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
        ["Router", "Alt+1", () => navigate("router")],
        ["Inbox", "Alt+2", () => navigate("inbox")],
        ["Documents", "Mod+Shift+E", () => showInspector("document")],
        ["Board", "Mod+Shift+B", () => showInspector("board")],
      ] as const
    ).map(([key, keys, run]) => ({
      id: key,
      group: t("Navigate"),
      label: t(key),
      keys,
      keywords: key,
      run,
    })),
    ...(!removed
      ? [
          {
            id: "open-memory",
            group: t("Navigate"),
            label: t("Open Memory"),
            keys: "Alt+3",
            keywords: "memory forest 记忆森林",
            icon: <Trees />,
            run: openMemory,
          },
        ]
      : []),
    compactConversationCommand(t, () => {
      if (action.busy || removed) return;
      navigate("router");
      void action.run(async () => {
        await api.compactRouter(project.id);
      });
    }),
    {
      id: "note",
      group: t("Create"),
      label: t("New note"),
      keywords: "New Note 新建笔记",
      run: newNote,
    },
    {
      id: "ticket",
      group: t("Create"),
      label: t("New ticket"),
      keywords: "New Ticket 新建任务",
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
      keys: "Mod+Shift+,",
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

  const dismissInspector = useCallback(() => {
    nextFocus.current = "right-open";
    layout.closeInspector();
  }, [layout.closeInspector]);
  const closeBoardDetail = useCallback(() => {
    if (detailExpanded) navigate("router");
    else setSelection(undefined);
  }, [detailExpanded, navigate]);
  useEscapeLayer(menuOpen, closeMenu);
  useEscapeLayer(drawerOpen, dismissInspector);
  const detailInactive = detailExpanded ? drawerOpen : layout.inspectorClosed;
  useEscapeLayer(detail !== undefined && !detailInactive, closeBoardDetail);
  const attention = useMemo(() => readinessAttention(report, projects), [report, projects]);
  const routerReadiness = useMemo(
    () =>
      attention && {
        summary: attention.summary,
        blocksRouter: attention.blocksRouter,
        section: attention.target.kind === "settings" ? attention.target.section : undefined,
      },
    [attention],
  );
  const projectIcon = getProjectIcon(project.id);
  const activityPill = useMemo(
    () =>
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
      ),
    [activeWork, openBoardItem, t],
  );

  const openNav = useMemo(
    () =>
      layout.navClosed ? (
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
      ) : undefined,
    [layout.navClosed, layout.toggleNav, t],
  );
  const openInspector = useMemo(
    () =>
      layout.inspectorClosed ? (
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
      ) : undefined,
    [layout.inspectorClosed, layout.openInspector, t],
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
            <details
              className="project-menu"
              ref={menu}
              onToggle={(event) => setMenuOpen(event.currentTarget.open)}
            >
              <summary>
                <ProjectAvatar icon={projectIcon} />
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
                    <ProjectAvatar icon={getProjectIcon(item.id)} />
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
              <button
                className="row"
                type="button"
                aria-current={!detailExpanded && center === "memory"}
                disabled={removed}
                onClick={openMemory}
              >
                <Trees /> {t("Memory")}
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
              message={
                action.error ||
                (removed
                  ? t("Project was removed.")
                  : detailExpanded || layout.mobile
                    ? error
                    : undefined)
              }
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
          <PanelBoundary
            resetKeys={[project.id, center]}
            hidden={center !== "router" || detailExpanded}
          >
            <Router
              project={project}
              enabled={!removed}
              projectIcon={projectIcon}
              notes={notes}
              tickets={tickets}
              workers={workers}
              openBoardItem={routerOpenBoardItem}
              running={state?.router.activity === "running"}
              failed={state?.router.activity === "failed"}
              pendingInbox={pending}
              questionItem={items.find(
                (item) => item.status === "pending" && item.kind === "question",
              )}
              openInbox={openInbox}
              quote={quote}
              quoteRequest={quoteRequest}
              openQuoteAnchor={openQuoteAnchor}
              hidden={center !== "router" || detailExpanded}
              start={openNav}
              end={openInspector}
              openModels={settings}
              openMemory={openMemory}
              connectionError={error}
              readiness={routerReadiness}
              activity={activityPill}
            />
          </PanelBoundary>
          {center === "inbox" && !detailExpanded && (
            <PanelBoundary resetKeys={[project.id]}>
              <Suspense fallback={null}>
                <Inbox
                  projectId={project.id}
                  items={items}
                  connectionError={error}
                  start={openNav}
                  end={openInspector}
                />
              </Suspense>
            </PanelBoundary>
          )}
          {center === "memory" && !detailExpanded && !removed && (
            <PanelBoundary resetKeys={[project.id]}>
              <Suspense fallback={null}>
                <MemoryPanel
                  projectId={project.id}
                  connectionError={error}
                  start={openNav}
                  end={openInspector}
                />
              </Suspense>
            </PanelBoundary>
          )}
        </div>
        <PanelBoundary resetKeys={[project.id, tab, documents.active]}>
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
            openBoardItem={inspectorOpenBoardItem}
            closed={layout.inspectorClosed}
            closePane={layout.mobile ? undefined : dismissInspector}
            onNewNote={removed ? undefined : newNote}
            quote={quote}
          />
        </PanelBoundary>
        {selection && detail && (
          <PanelBoundary
            resetKeys={[project.id, selection.id, detailExpanded]}
            hidden={detailInactive}
          >
            <Suspense fallback={null}>
              <BoardDetail
                key={selection.id}
                projectId={project.id}
                {...detail}
                expanded={detailExpanded}
                inactive={detailInactive}
                start={detailExpanded && openNav}
                close={closeBoardDetail}
                togglePlacement={() => openBoardItem(selection, !detailExpanded)}
                quote={quote}
              />
            </Suspense>
          </PanelBoundary>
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
            openFiles={openFiles}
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
  const previousProjectList = useRef<readonly ProjectSummary[]>([]);
  const [activity, setActivity] = useState<ProjectActivity>({});
  useStream(
    connectProjectSummaries,
    useCallback((event: ProjectSummariesStreamEvent) => {
      if (event.type === "removed") {
        cleanupProjectClientState(event.projectId);
        setProjects((current) => current.filter(({ id }) => id !== event.projectId));
      }
      setActivity((current) => updateProjectActivity(current, event));
      return undefined;
    }, []),
  );
  const [selected, setSelected] = useState(() => readStorage(projectKey));
  const previousActivity = useRef<ProjectActivity>({});
  useEffect(() => {
    document.title = attentionTitle(attentionBadge(activity));
    const events = attentionEvents(previousActivity.current, activity);
    previousActivity.current = activity;
    if (!events.length || !notificationsEnabled() || document.visibilityState !== "hidden") return;
    for (const event of events) {
      const projectName = projects.find(({ id }) => id === event.projectId)?.title ?? "Eevee";
      if (event.kind === "inbox")
        notifyAttention(
          "Eevee",
          t("{count} new Inbox items in {project}", {
            count: event.count,
            project: projectName,
          }),
          `inbox:${event.projectId}`,
        );
      else if (event.kind === "worker-failed")
        notifyAttention(
          "Eevee",
          t("Worker failed in {project}", { project: projectName }),
          `worker-failed:${event.projectId}`,
        );
      else
        notifyAttention(
          "Eevee",
          t("Worker finished in {project}", { project: projectName }),
          `worker-finished:${event.projectId}`,
        );
    }
  }, [activity, projects, t]);
  const [dialog, setDialog] = useState<AppDialog>();
  const [overlay, setOverlay] = useState<Overlay>();
  useEffect(() => {
    if (dialog?.kind === "settings") {
      return () => {
        refreshReadiness();
      };
    }
  }, [dialog?.kind]);
  useEffect(() => {
    if (!loaded.data) return;
    const next = loaded.data.projects;
    const ids = new Set(next.map(({ id }) => id));
    for (const { id } of previousProjectList.current) {
      if (!ids.has(id)) retireProject(id);
    }
    previousProjectList.current = next;
    setProjects(next.filter(({ id }) => !isRetiredProject(id)));
  }, [loaded.data]);
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  const editingProject =
    dialog?.kind === "project" ? projects.find(({ id }) => id === dialog.id) : undefined;
  const closeDialog = useCallback(() => setDialog(undefined), []);
  const openSettings = useCallback(
    (tab: SettingsSection = "general") => setDialog({ kind: "settings", tab }),
    [],
  );
  const newProject = useCallback(() => setDialog({ kind: "new" }), []);
  const activeProjectId = project?.id;
  const editProject = useCallback(
    (id = activeProjectId) => {
      if (id) setDialog({ kind: "project", id });
    },
    [activeProjectId],
  );
  const appearance = useMemo<Command[]>(() => {
    if (overlay !== "palette") return [];
    const nextLocale = locale === "en" ? "zh-CN" : "en";
    return [
      ...THEME_PRESETS.map(({ id }) => ({
        id,
        group: t("Appearance"),
        label: t("Switch theme: {theme}", { theme: t(THEME_PRESET_LABELS[id]) }),
        keywords: `Theme ${id} ${THEME_PRESET_LABELS[id]}`,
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
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "," || event.code === "Comma")
      ) {
        event.preventDefault();
        setDialog((current) =>
          current?.kind === "settings" ? undefined : { kind: "settings", tab: "general" },
        );
      } else if (
        mod &&
        !event.altKey &&
        event.shiftKey &&
        (key === "," || key === "<" || event.code === "Comma") &&
        activeProjectId
      ) {
        event.preventDefault();
        setDialog((current) =>
          current?.kind === "project" && current.id === activeProjectId
            ? undefined
            : { kind: "project", id: activeProjectId },
        );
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
  }, [activeProjectId]);
  const select = useCallback((id: string) => {
    writeStorage(projectKey, id);
    setSelected(id);
  }, []);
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
            icon={editingProject ? getProjectIcon(editingProject.id) : undefined}
            close={closeDialog}
            deleted={(id) => {
              const index = projects.findIndex((item) => item.id === id);
              const adjacent = projects[index + 1] ?? projects[index - 1];
              setProjects((current) => current.filter((item) => item.id !== id));
              cleanupProjectClientState(id);
              if (project?.id === id) {
                if (adjacent) select(adjacent.id);
                else {
                  removeStorage(projectKey);
                  setSelected(null);
                }
              }
              closeDialog();
              setProjectsRevision((current) => current + 1);
              refreshReadiness();
            }}
            saved={(saved, icon) => {
              invalidateWorkspaceFiles(saved.id);
              setProjectIcon(saved.id, icon);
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
        <PanelBoundary resetKeys={[project?.id, dialog.tab]}>
          <Suspense fallback={null}>
            <Settings
              key={dialog.tab}
              initialTab={dialog.tab}
              projects={projects}
              activeProjectId={project?.id}
              close={closeDialog}
            />
          </Suspense>
        </PanelBoundary>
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
