import type { ProjectState, ProjectSummary, ReadinessReport, WorkspaceFile } from "@eevee/protocol";
import {
  CalendarDays,
  Command as CommandIcon,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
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
import { useAnnotations } from "./annotations.tsx";
import { api, useAction } from "./api.ts";
import { ThemeToggle } from "./appearance.tsx";
import { activeBoardWork, type BoardSelection, resolveBoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import {
  documentTabId,
  documentTabsKey,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
} from "./document-tabs.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
  shortcutLabel,
} from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { Inspector } from "./inspector.tsx";
import { INSPECTOR_MIN } from "./layout.ts";
import { TicketNavigation } from "./markdown.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { cleanupProjectClientState, getProjectIcon } from "./project-client.ts";
import { ProjectSignalsProvider, useProjectFeed } from "./project-events.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import {
  type Annotation,
  type MessageFocus,
  type QuoteAnchor,
  quoteAnchorLabel as quoteAnchorText,
} from "./quote.ts";
import { type ReadinessAttention, readinessAttention } from "./readiness-core.ts";
import { type ReadingPosition, readingPosition } from "./reading-history.ts";
import { Router } from "./router.tsx";
import { Sash } from "./sash.tsx";
import type { SettingsSection } from "./settings.tsx";
import { readStorage, writeStorage } from "./storage.ts";
import { showToast } from "./toast.tsx";
import { localTodayDate } from "./today-tree.ts";
import type { TodayRequest } from "./today-view.tsx";
import { ErrorLine } from "./ui.tsx";
import { useWorkbenchLayout } from "./workbench-layout.ts";

const TodayView = lazy(() => import("./today-view.tsx"));
const BoardDetail = lazy(() =>
  import("./board-detail.tsx").then((m) => ({ default: m.BoardDetail })),
);
export const CommandPalette = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.CommandPalette })),
);
const QuickOpen = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.QuickOpen })),
);

const EMPTY_TODAY: ProjectState["today"] = [];
const EMPTY_QUESTIONS: ProjectState["questions"] = [];
const EMPTY_TICKETS: ProjectState["tickets"] = [];

export type Overlay = "palette" | "quick-open" | "shortcuts";

export function Workbench({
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
  const [messageFocus, setMessageFocus] = useState<MessageFocus>();
  const [questionFocus, setQuestionFocus] = useState<{ id: string }>();
  const [fileFocus, setFileFocus] = useState<FileFocus>();
  const trail = useRef<ReadingPosition[]>([]);
  const [surface, setSurface] = useState<"sidebar" | "center" | "inspector">("center");
  const [documents, setDocuments] = useState(() =>
    parseDocumentTabs(readStorage(documentTabsKey(project.id))),
  );
  const [tab, setTab] = useState<"document" | "board">("document");
  const [todayRequest, setTodayRequest] = useState<TodayRequest | null>();
  const openToday = useCallback((date?: string) => setTodayRequest({ date }), []);
  const closeToday = useCallback(() => setTodayRequest(null), []);
  const [selection, setSelection] = useState<BoardSelection>();
  const [expanded, setExpanded] = useState(false);
  const panel = selection?.panel;
  const { projectMenu, titleWidth, closeMenu } = useProjectMenu({
    project,
    projects,
    activity,
    select,
    create,
  });
  const layout = useWorkbenchLayout(titleWidth);
  const shell = useRef<HTMLElement>(null);
  const nextFocus = useRef<string>(null);
  const action = useAction();
  const handleRemoved = useCallback(() => {
    cleanupProjectClientState(project.id);
  }, [project.id]);
  const feed = useProjectFeed(project.id, handleRemoved);
  const { state, removed, error } = feed;
  const today = state?.today ?? EMPTY_TODAY;
  const todayDate = useTodayDate();
  const openTodos = today.find((page) => page.date === todayDate)?.openTodos ?? 0;
  const loaded = state !== undefined;
  useEffect(() => {
    if (!loaded) return;
    const workspaceIds = new Set(project.workspaces);
    setDocuments((current) => pruneDocumentTabs(current, workspaceIds));
  }, [loaded, project.workspaces]);
  useEffect(() => {
    if (removed) return;
    writeStorage(documentTabsKey(project.id), JSON.stringify(documents));
  }, [project.id, documents, removed]);
  const questions = removed ? EMPTY_QUESTIONS : (state?.questions ?? EMPTY_QUESTIONS);
  const tickets = state?.tickets ?? EMPTY_TICKETS;
  const activeWork = useMemo(() => activeBoardWork(tickets), [tickets]);
  const detail = useMemo(
    () =>
      selection && (expanded || tab === "board")
        ? resolveBoardSelection(selection, tickets)
        : undefined,
    [selection, expanded, tab, tickets],
  );
  const detailExpanded = Boolean(detail && expanded);
  const detailDocked = Boolean(detail && !expanded);
  const drawerOpen = layout.drawer && !layout.inspectorClosed;
  const paired = !!(
    panel &&
    detail &&
    !layout.drawer &&
    !layout.mobile &&
    (expanded || !layout.inspectorClosed)
  );
  const routerHidden = detailExpanded || paired;
  const openFiles = useMemo(() => {
    const list: WorkspaceFile[] = [];
    for (const item of documents.tabs) {
      const workspace = project.workspaces.indexOf(item.workspaceId);
      if (workspace >= 0) list.push({ ...item.file, workspace });
    }
    return list;
  }, [documents.tabs, project.workspaces]);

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
        closeMenu();
        layout.toggleNav();
      }
    },
    [closeMenu, layout],
  );

  const remember = useCallback(() => {
    trail.current.push(
      readingPosition({
        selection,
        expanded,
        surface,
        tab,
        fileFocus,
        documentId: documents.active,
        inspectorClosed: layout.inspectorClosed,
        today: todayRequest,
      }),
    );
  }, [
    selection,
    expanded,
    surface,
    tab,
    fileFocus,
    documents.active,
    layout.inspectorClosed,
    todayRequest,
  ]);

  const back = useCallback(() => {
    const previous = trail.current.pop();
    if (!previous) {
      setSelection(undefined);
      setExpanded(false);
      setFileFocus(undefined);
      return;
    }
    const { place } = previous;
    setSelection(place.selection);
    setExpanded(place.expanded);
    setTab(place.tab);
    setSurface(place.surface);
    setFileFocus(place.fileFocus);
    setTodayRequest(place.today);
    if (place.inspectorClosed) layout.closeInspector();
    else layout.openInspector();
    setDocuments((current) =>
      current.tabs.some((tab) => documentTabId(tab) === place.documentId)
        ? { ...current, active: place.documentId }
        : current,
    );
    previous.restore();
  }, [layout.closeInspector, layout.openInspector]);

  const showRouter = useCallback(() => {
    if (expanded || panel) {
      setSelection(undefined);
      setFileFocus(undefined);
      trail.current = [];
    }
    if (drawerOpen) layout.closeInspector();
    setExpanded(false);
    setSurface("center");
    setTodayRequest(null);
  }, [expanded, panel, drawerOpen, layout.closeInspector]);

  const visitDraft = useCallback(() => {
    showRouter();
    requestAnimationFrame(() =>
      shell.current?.querySelector<HTMLTextAreaElement>("#routerMessage")?.focus(),
    );
  }, [showRouter]);
  const { quote, add, prompt } = useAnnotations(project.id, visitDraft);
  const continueWork = useCallback(
    (item: Annotation) => {
      if (add(item)) visitDraft();
      else showToast("Draft busy. Try again in a moment.");
    },
    [add, visitDraft],
  );

  const openQuestion = useCallback(
    (id: string) => {
      showRouter();
      setMessageFocus(undefined);
      setQuestionFocus({ id });
    },
    [showRouter],
  );

  const showInspector = useCallback(
    (next: typeof tab) => {
      trail.current = [];
      setExpanded(false);
      setFileFocus(undefined);
      setSelection(undefined);
      setTab(next);
      setSurface("inspector");
      if (layout.drawer && layout.inspectorClosed) nextFocus.current = "right-close";
      layout.openInspector();
    },
    [layout.drawer, layout.inspectorClosed, layout.openInspector],
  );

  const openBoardItem = useCallback(
    (next?: BoardSelection, expand = detailExpanded, push = true) => {
      if (next && !tickets.some((ticket) => ticket.id === next.id)) {
        showToast("Quoted source is unavailable", next.id);
        return;
      }
      if (push) remember();
      setTodayRequest(null);
      setFileFocus(undefined);
      setSelection(next);
      setExpanded(!!next && expand);
      setTab("board");
      setSurface(next && expand ? "center" : "inspector");
      if (!next || !expand) layout.openInspector();
      else if (drawerOpen) layout.closeInspector();
    },
    [tickets, remember, detailExpanded, drawerOpen, layout.openInspector, layout.closeInspector],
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
        visitDraft();
      } else if (event.altKey && !mod && !event.shiftKey) {
        if (event.code === "Digit1") {
          event.preventDefault();
          showRouter();
        } else if (event.code === "Digit3" && !removed) {
          event.preventDefault();
          setTodayRequest({ date: localTodayDate(), capture: true });
        }
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [togglePane, showInspector, showRouter, visitDraft, removed]);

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
    (anchor: QuoteAnchor, excerpt?: string, deliveredAt?: number) => {
      function unavailable() {
        showToast("Quoted source is unavailable", quoteAnchorText(anchor));
      }
      switch (anchor.kind) {
        case "note":
          return unavailable();
        case "today":
          setTodayRequest({ date: anchor.date, nodeId: anchor.nodeId, excerpt });
          return;
        case "ticket": {
          const ticket = tickets.find((ticket) => ticket.id === anchor.ticketId);
          if (!ticket) return unavailable();
          if (ticket.specVersion !== anchor.specVersion)
            showToast("Requirements changed since this annotation.");
          openBoardItem({
            kind: "ticket",
            id: ticket.id,
            section: "requirements",
            todoId: anchor.todoId,
          });
          return;
        }
        case "delivery":
          openBoardItem({
            kind: "ticket",
            id: anchor.ticketId,
            delivery: { revision: anchor.revision, artifactId: anchor.artifactId },
          });
          return;
        case "report":
          openBoardItem({ kind: "ticket", id: anchor.ticketId, resultFocus: { run: anchor.run } });
          return;
        case "message": {
          if (anchor.ticketId) {
            openBoardItem({
              kind: "ticket",
              id: anchor.ticketId,
              panel: { kind: "run", conversationId: anchor.conversationId },
              messageFocus: anchor,
            });
          } else {
            showRouter();
            setQuestionFocus(undefined);
            setMessageFocus({ ...anchor });
          }
          return;
        }
        case "file": {
          const target = anchor.path.replaceAll("\\", "/");
          const position = readingPosition({
            selection,
            expanded,
            surface,
            tab,
            fileFocus,
            documentId: documents.active,
            inspectorClosed: layout.inspectorClosed,
            today: todayRequest,
          });
          void api
            .listProjectFiles(project.id, { q: target.split("/").at(-1), limit: 100 })
            .then(({ files }) => {
              const matches = files.filter((file) => file.label === target || file.path === target);
              const file = matches.length === 1 ? matches[0] : undefined;
              if (!file || !shell.current) return unavailable();
              const workspaceId = project.workspaces[file.workspace];
              if (!workspaceId) return unavailable();
              trail.current.push(position);
              const { workspace, ...metadata } = file;
              setDocuments((current) =>
                openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
              );
              setFileFocus({ ...anchor, path: file.path, workspace, excerpt, deliveredAt });
              setExpanded(false);
              setSelection(undefined);
              setTab("document");
              setSurface("inspector");
              layout.openInspector();
            }, unavailable);
          return;
        }
      }
    },
    [
      project.id,
      project.workspaces,
      tickets,
      openBoardItem,
      showRouter,
      selection,
      expanded,
      surface,
      tab,
      fileFocus,
      documents.active,
      layout.inspectorClosed,
      layout.openInspector,
      todayRequest,
    ],
  );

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
      label: t("Quick open file or Today page"),
      keys: "Mod+P",
      keywords: "quick open file today go to",
      run: () => setOverlay("quick-open"),
    },
    ...(
      [
        ["Router", "Alt+1", showRouter],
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
    compactConversationCommand(t, () => {
      if (action.busy || removed) return;
      showRouter();
      void action.run(async () => {
        await api.compactRouter(project.id);
      });
    }),
    {
      id: "today",
      group: t("Navigate"),
      label: t("Today"),
      keywords: "open today notes 今日 笔记",
      keys: "Alt+3",
      run: () => openToday(),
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
  useEscapeLayer(drawerOpen, dismissInspector);
  const detailInactive = layout.mobile
    ? surface !== (detailExpanded ? "center" : "inspector")
    : detailExpanded
      ? drawerOpen
      : layout.inspectorClosed;
  useEscapeLayer(
    (detail !== undefined && !detailInactive) ||
      !!(
        fileFocus &&
        tab === "document" &&
        !layout.inspectorClosed &&
        (!layout.mobile || surface === "inspector")
      ),
    back,
  );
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
  const routerActivity = useMemo(
    () => (
      <>
        {activeWork && (
          <button
            type="button"
            className="running-pill"
            title={[activeWork.title, activeWork.progress].filter(Boolean).join(" · ")}
            onClick={() => openBoardItem(activeWork.selection, false)}
          >
            <span className="ev-dot" aria-hidden="true" />
            {t("{count} in progress", { count: activeWork.count })}
          </button>
        )}
      </>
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
    <ProjectSignalsProvider value={feed.subscribe}>
      <TicketNavigation value={openBoardItem}>
        <nav className="mobile-nav" aria-label={t("Workbench columns")}>
          {(["sidebar", "center", "inspector"] as const).map((column, index) => (
            <button
              type="button"
              className="button"
              key={column}
              aria-pressed={surface === column}
              onClick={() => (column === "center" ? showRouter() : setSurface(column))}
            >
              {t((["Project", "Conversation", "Inspector"] as const)[index] ?? "Conversation")}
            </button>
          ))}
          <button
            className="icon"
            type="button"
            aria-label={t("Open Today")}
            aria-haspopup="dialog"
            disabled={removed}
            onClick={() => openToday()}
          >
            <CalendarDays />
          </button>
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
              {projectMenu}
              {!layout.mobile && (
                <button
                  type="button"
                  className="icon"
                  data-pane-control="left-close"
                  aria-label={t("Collapse sidebar")}
                  title={t("Collapse sidebar")}
                  aria-controls="workbench-sidebar"
                  onClick={() => {
                    closeMenu();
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
                  aria-current={!routerHidden}
                  onClick={showRouter}
                >
                  <MessageSquare /> {t("Router")}
                </button>
                <button
                  className="row"
                  type="button"
                  aria-haspopup="dialog"
                  aria-keyshortcuts="Alt+3"
                  title={`${t("Open Today")} · ${shortcutLabel("Alt+3")}`}
                  disabled={removed}
                  onClick={() => openToday()}
                >
                  <CalendarDays /> {t("Today")}
                  {openTodos > 0 && <span className="badge">{openTodos}</span>}
                </button>
              </nav>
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
          <div className="center pane" inert={drawerOpen || routerHidden}>
            <PanelBoundary resetKeys={[project.id]} hidden={routerHidden}>
              <Router
                project={project}
                enabled={!removed}
                projectIcon={projectIcon}
                tickets={tickets}
                running={state?.router.activity === "running"}
                failed={state?.router.activity === "failed"}
                questions={questions}
                questionFocus={questionFocus}
                messageFocus={messageFocus}
                openQuestion={openQuestion}
                quote={quote}
                openQuoteAnchor={openQuoteAnchor}
                hidden={routerHidden}
                start={openNav}
                end={openInspector}
                openModels={settings}
                connectionError={error}
                readiness={routerReadiness}
                activity={routerActivity}
              />
            </PanelBoundary>
          </div>
          <PanelBoundary resetKeys={[project.id, tab, documents.active]}>
            <Inspector
              project={project}
              documents={documents}
              setDocuments={setDocuments}
              tickets={tickets}
              questions={questions}
              openQuestion={openQuestion}
              tab={tab}
              setTab={showInspector}
              fileFocus={fileFocus}
              backFromFile={!selection && trail.current.length ? back : undefined}
              selection={selection}
              detailDocked={detailDocked}
              openBoardItem={openBoardItem}
              closed={layout.inspectorClosed || paired}
              closePane={layout.mobile ? undefined : dismissInspector}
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
                  ticket={detail.ticket}
                  expanded={detailExpanded}
                  selection={selection}
                  navigate={openBoardItem}
                  questions={questions}
                  openQuestion={openQuestion}
                  openSource={openQuoteAnchor}
                  continueWork={continueWork}
                  paired={paired}
                  inactive={detailInactive}
                  start={detailExpanded && openNav}
                  close={back}
                  togglePlacement={() => openBoardItem(selection, !detailExpanded, false)}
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
          {!layout.mobile && !layout.drawer && !layout.inspectorClosed && !paired && (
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
        {prompt}
        {todayRequest !== undefined && !removed && (
          <Suspense fallback={null}>
            <TodayView
              projectId={project.id}
              today={todayDate}
              pages={today}
              tickets={tickets}
              request={todayRequest}
              close={closeToday}
              openTicket={openBoardItem}
              quote={quote}
            />
          </Suspense>
        )}
        {overlay === "palette" && (
          <Suspense fallback={null}>
            <CommandPalette items={buildCommands()} close={() => setOverlay(undefined)} />
          </Suspense>
        )}
        {overlay === "quick-open" && (
          <Suspense fallback={null}>
            <QuickOpen
              projectId={project.id}
              today={today}
              openFiles={openFiles}
              openFile={openFile}
              openToday={openToday}
              close={() => setOverlay(undefined)}
            />
          </Suspense>
        )}
      </TicketNavigation>
    </ProjectSignalsProvider>
  );
}

function useTodayDate() {
  const [date, setDate] = useState(localTodayDate);
  useEffect(() => {
    const update = () => setDate(localTodayDate());
    const next = new Date(`${date}T00:00`);
    next.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(update, next.getTime() - Date.now());
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [date]);
  return date;
}

export function SettingsButton({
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
