import {
  type EeveeMessageRef,
  type EeveeNoteRef,
  formatEeveeRef,
  type NoteId,
  type ProjectId,
  type ProjectState,
  type ProjectSummary,
  type QuestionId,
  type ResolveProjectFileQuery,
  type WorkspaceFile,
} from "@eevee/protocol";
import { NotebookPen, PanelLeftOpen, PanelRightOpen } from "lucide-react";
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
import { activeBoardWork, type BoardSelection, resolveBoardSelection } from "./board.ts";
import {
  documentTabId,
  documentTabsKey,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
} from "./document-tabs.ts";
import {
  type BoardRef,
  type EeveeFileRef,
  eeveeFileToQuoteAnchor,
  resolveBoardRef,
} from "./eevee-links.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
} from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { Inspector } from "./inspector.tsx";
import { INSPECTOR_MIN } from "./layout.ts";
import { RichMarkdownProvider } from "./markdown.tsx";
import {
  type InspectorTab,
  type Place,
  ReadingProvider,
  useNavigation,
  useReturnFocus,
} from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { cleanupProjectClientState, getProjectIcon } from "./project-client.ts";
import { ProjectSignalsProvider, useProjectFeed } from "./project-events.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import {
  type Annotation,
  type MessageFocus,
  quoteAnchorLabel as quoteAnchorText,
} from "./quote.ts";
import type { ReadinessAttention } from "./readiness-core.ts";
import { Router } from "./router.tsx";
import { Sash } from "./sash.tsx";
import type { SettingsSection } from "./settings.tsx";
import { resolveSource, type SourceAnchor } from "./source-resolver.ts";
import { readStorage, writeStorage } from "./storage.ts";
import { showToast } from "./toast.tsx";
import type { CollectMessage } from "./transcript.ts";
import { useWorkbenchLayout } from "./workbench-layout.ts";
import { useTodayDate, WorkbenchSidebar } from "./workbench-sidebar.tsx";

const NotesView = lazy(() => import("./notes-view.tsx"));
const BoardDetail = lazy(() =>
  import("./board-detail.tsx").then((m) => ({ default: m.BoardDetail })),
);
export const CommandPalette = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.CommandPalette })),
);
const QuickOpen = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.QuickOpen })),
);

const EMPTY_QUESTIONS: ProjectState["questions"] = [];
const EMPTY_TICKETS: ProjectState["tickets"] = [];

export type Overlay = "palette" | "quick-open" | "shortcuts";

type ReadingFrame = { documentId: string | null; inspectorClosed: boolean };
const START: Place = { expanded: false, surface: "center", tab: "document" };

export function Workbench({
  project,
  projects,
  activity,
  select,
  initialSelection,
  edit,
  create,
  settings,
  attention,
  overlay,
  setOverlay,
  appearance,
}: {
  project: ProjectSummary;
  projects: ProjectSummary[];
  activity: ProjectActivity;
  select: (id: ProjectId, selection?: BoardSelection) => void;
  initialSelection?: BoardSelection;
  edit: (id?: ProjectId) => void;
  create: () => void;
  settings: (section?: SettingsSection, provider?: string) => void;
  attention?: ReadinessAttention;
  overlay?: Overlay;
  setOverlay: (overlay?: Overlay) => void;
  appearance: Command[];
}) {
  const { t } = useI18n();
  const [messageFocus, setMessageFocus] = useState<MessageFocus | EeveeMessageRef>();
  const [questionFocus, setQuestionFocus] = useState<{ id: QuestionId }>();
  const [documents, setDocuments] = useState(() =>
    parseDocumentTabs(readStorage(documentTabsKey(project.id))),
  );
  const { projectMenu, titleWidth, closeMenu } = useProjectMenu({
    project,
    projects,
    activity,
    select,
    create,
  });
  const layout = useWorkbenchLayout(titleWidth);
  const nav = useNavigation<ReadingFrame>(START, () => ({
    documentId: documents.active,
    inspectorClosed: layout.inspectorClosed,
  }));
  const { update, go, latest, pending } = nav;
  const { selection, expanded, surface, tab, fileFocus, notes: notesRequest } = nav.place;
  useReturnFocus(nav.scope);
  const openNote = useCallback((id?: NoteId) => update({ notes: { id } }), [update]);
  const openNoteRef = useCallback((ref: EeveeNoteRef) => openNote(ref.noteId), [openNote]);
  const collect = useCallback<CollectMessage>(
    (message) => update({ notes: { message } }),
    [update],
  );
  const closeNotes = useCallback(() => update({ notes: null }), [update]);
  const clearFileFocus = useCallback(() => update({ fileFocus: undefined }), [update]);
  const panel = selection?.panel;
  const shell = useRef<HTMLElement>(null);
  const nextFocus = useRef<string>(null);
  const action = useAction();
  const handleRemoved = useCallback(() => {
    cleanupProjectClientState(project.id);
  }, [project.id]);
  const feed = useProjectFeed(project.id, handleRemoved);
  const {
    state,
    removed,
    error,
    ticketsHistory,
    ensureTicket,
    ensureQuestion,
    questionStatus,
    isTicketDeleted,
  } = feed;
  const todayDate = useTodayDate();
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
        const next = inspector ? "inspector" : "sidebar";
        update((place) => ({ surface: place.surface === next ? "center" : next }));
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
    [closeMenu, layout, update],
  );

  const back = useCallback(() => {
    const previous = nav.back();
    if (!previous) {
      update({ selection: undefined, expanded: false, fileFocus: undefined });
      return;
    }
    const { frame } = previous;
    if (!frame) return;
    if (frame.inspectorClosed) layout.closeInspector();
    else layout.openInspector();
    setDocuments((current) =>
      current.tabs.some((tab) => documentTabId(tab) === frame.documentId)
        ? { ...current, active: frame.documentId }
        : current,
    );
  }, [nav.back, update, layout.closeInspector, layout.openInspector]);

  const showRouter = useCallback(() => {
    const place = latest();
    const router = { expanded: false, surface: "center", notes: null } as const;
    if (place.expanded || place.selection?.panel)
      go({ ...router, selection: undefined, fileFocus: undefined }, "reset");
    else update(router);
    if (layout.drawer && !layout.inspectorClosed) layout.closeInspector();
  }, [latest, go, update, layout.drawer, layout.inspectorClosed, layout.closeInspector]);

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
    (id: QuestionId) => {
      showRouter();
      setMessageFocus(undefined);
      setQuestionFocus({ id });
    },
    [showRouter],
  );

  const showInspector = useCallback(
    (next: InspectorTab) => {
      go(
        {
          expanded: false,
          fileFocus: undefined,
          selection: undefined,
          tab: next,
          surface: "inspector",
        },
        "reset",
      );
      if (layout.drawer && layout.inspectorClosed) nextFocus.current = "right-close";
      layout.openInspector();
    },
    [go, layout.drawer, layout.inspectorClosed, layout.openInspector],
  );

  const applyBoardSelection = useCallback(
    (next?: BoardSelection, expand?: boolean, push = true) => {
      const place = latest();
      const wide =
        expand ??
        (place.expanded &&
          !!place.selection &&
          tickets.some(({ id }) => id === place.selection?.id));
      const changes = {
        notes: null,
        fileFocus: undefined,
        selection: next,
        expanded: !!next && wide,
        tab: "board",
        surface: next && wide ? "center" : "inspector",
      } as const;
      if (push) go(changes);
      else update(changes);
      if (!next || !wide) layout.openInspector();
      else if (layout.drawer && !layout.inspectorClosed) layout.closeInspector();
    },
    [
      tickets,
      latest,
      go,
      update,
      layout.drawer,
      layout.inspectorClosed,
      layout.openInspector,
      layout.closeInspector,
    ],
  );

  const openBoardItem = useCallback(
    (next?: BoardSelection, expand?: boolean, push = true) => {
      if (!next) {
        applyBoardSelection(undefined, expand, push);
        return;
      }
      if (tickets.some((ticket) => ticket.id === next.id)) {
        applyBoardSelection(next, expand, push);
        return;
      }
      const current = pending();
      void ensureTicket(next.id).then((found) => {
        if (!current()) return;
        if (!found) {
          showToast("Quoted source is unavailable", next.id);
          return;
        }
        applyBoardSelection(next, expand, push);
      });
    },
    [tickets, applyBoardSelection, pending, ensureTicket],
  );

  const incoming = useRef<(() => boolean) | undefined>(undefined);
  useLayoutEffect(() => {
    if (initialSelection) incoming.current = pending();
    return () => {
      pending();
    };
  }, [pending, initialSelection]);
  useEffect(() => {
    if (!loaded || removed || !initialSelection || !incoming.current?.()) return;
    incoming.current = undefined;
    openBoardItem(initialSelection);
  }, [loaded, removed, initialSelection, openBoardItem]);

  const openBoardRef = useCallback(
    (ref: BoardRef) => {
      const current = pending();
      const unavailable = () => {
        if (current()) showToast("Quoted source is unavailable", formatEeveeRef(ref));
      };
      if (ref.projectId && !projects.some((p) => p.id === ref.projectId)) return unavailable();
      void resolveBoardRef(ref, project.id, api.getWorkerTicket)
        .then(async ({ projectId, selection }) => {
          if (!current()) return;
          if (projectId === project.id) return openBoardItem(selection);
          const { ticket } = await api.getTicket(projectId, selection.id);
          if (ticket.id !== selection.id) return unavailable();
          if (current()) select(projectId, selection);
        })
        .catch(unavailable);
    },
    [pending, projects, project.id, openBoardItem, select],
  );

  useEffect(() => {
    if (!loaded || removed || !selection) return;
    if (tickets.some((ticket) => ticket.id === selection.id)) return;
    if (isTicketDeleted(selection.id)) return;
    void ensureTicket(selection.id);
  }, [loaded, removed, selection, tickets, isTicketDeleted, ensureTicket]);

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
          update({ notes: { capture: true } });
        }
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [togglePane, showInspector, showRouter, visitDraft, removed, update]);

  const openDocument = useCallback(
    (file: WorkspaceFile) => {
      const { workspace, ...metadata } = file;
      const workspaceId = project.workspaces[workspace];
      if (!workspaceId) return false;
      setDocuments((current) =>
        openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
      );
      return true;
    },
    [project.workspaces],
  );

  const openFile = useCallback(
    (file: WorkspaceFile) => {
      if (openDocument(file)) showInspector("document");
    },
    [openDocument, showInspector],
  );

  const resolveProjectFile = useCallback(
    async (ref: ResolveProjectFileQuery) => (await api.resolveProjectFile(project.id, ref)).file,
    [project.id],
  );
  const openMessageRef = useCallback(
    (ref: MessageFocus | EeveeMessageRef) => {
      pending();
      showRouter();
      setQuestionFocus(undefined);
      setMessageFocus(ref);
    },
    [pending, showRouter],
  );
  const openQuoteAnchor = useCallback(
    (anchor: SourceAnchor, excerpt?: string, deliveredAt?: number) => {
      const current = pending();
      void resolveSource(anchor, {
        tickets,
        resolveTicket: ensureTicket,
        resolveWorker: (workerId) => api.getWorkerTicket(project.id, workerId),
        excerpt,
        deliveredAt,
        resolveFile: resolveProjectFile,
      }).then((target) => {
        if (!current()) return;
        switch (target.kind) {
          case "unavailable":
            showToast("Quoted source is unavailable", quoteAnchorText(anchor));
            return;
          case "note":
            update({ notes: { id: target.id, excerpt: target.excerpt } });
            return;
          case "router":
            openMessageRef(target.focus);
            return;
          case "board":
            if (target.changed) showToast("Requirements changed since this annotation.");
            applyBoardSelection(target.selection);
            return;
          case "file":
            if (!openDocument(target.file)) {
              showToast("Quoted source is unavailable", quoteAnchorText(anchor));
              return;
            }
            go({
              notes: null,
              fileFocus: target.focus,
              expanded: false,
              selection: undefined,
              tab: "document",
              surface: "inspector",
            });
            layout.openInspector();
        }
      });
    },
    [
      resolveProjectFile,
      project.id,
      tickets,
      ensureTicket,
      pending,
      update,
      go,
      openMessageRef,
      applyBoardSelection,
      openDocument,
      layout.openInspector,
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
      label: t("Quick open file or note"),
      keys: "Mod+P",
      keywords: "quick open file note go to",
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
      id: "notes",
      group: t("Navigate"),
      label: t("Notes"),
      keywords: "open today notes 今日 笔记",
      keys: "Alt+3",
      run: () => openNote(),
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

  const ticketIndex = useMemo(() => new Map(tickets.map((item) => [item.id, item])), [tickets]);
  const openFileRef = useCallback(
    (ref: EeveeFileRef) => {
      openQuoteAnchor(eeveeFileToQuoteAnchor(ref, project.workspaces));
    },
    [openQuoteAnchor, project.workspaces],
  );
  const richMarkdown = useMemo(
    () => ({
      projectId: project.id,
      workspaces: project.workspaces,
      tickets: ticketIndex,
      openBoardRef,
      openMessageRef,
      openNoteRef,
      openFileRef,
      resolveFile: resolveProjectFile,
    }),
    [
      project.id,
      project.workspaces,
      ticketIndex,
      openBoardRef,
      openMessageRef,
      openNoteRef,
      openFileRef,
      resolveProjectFile,
    ],
  );

  return (
    <ProjectSignalsProvider value={feed.subscribe}>
      <ReadingProvider value={nav.scope}>
        <RichMarkdownProvider value={richMarkdown}>
          <nav className="mobile-nav" aria-label={t("Workbench columns")}>
            {(["sidebar", "center", "inspector"] as const).map((column, index) => (
              <button
                type="button"
                className="button"
                key={column}
                aria-pressed={surface === column}
                onClick={() => (column === "center" ? showRouter() : update({ surface: column }))}
              >
                {t((["Project", "Conversation", "Inspector"] as const)[index] ?? "Conversation")}
              </button>
            ))}
            <button
              className="icon"
              type="button"
              aria-label={t("Open Notes")}
              aria-haspopup="dialog"
              disabled={removed}
              onClick={() => openNote()}
            >
              <NotebookPen />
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
            <WorkbenchSidebar
              projectMenu={projectMenu}
              hidden={layout.navClosed || drawerOpen}
              collapse={
                layout.mobile
                  ? undefined
                  : () => {
                      closeMenu();
                      nextFocus.current = "left-open";
                      layout.toggleNav();
                    }
              }
              routerCurrent={!routerHidden}
              showRouter={showRouter}
              openNotes={() => openNote()}
              removed={removed}
              error={
                action.error ||
                (removed
                  ? t("Project was removed.")
                  : detailExpanded || layout.mobile
                    ? error
                    : undefined)
              }
              editProject={() => edit()}
              attention={attention}
              openSettings={() => settings(attention?.section, attention?.provider)}
              openPalette={() => setOverlay("palette")}
            />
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
                  pendingQuestionCount={state?.counts.pendingQuestions}
                  questionsHistory={feed.questionsHistory}
                  ensureQuestion={ensureQuestion}
                  questionStatus={questionStatus}
                  messageFocus={messageFocus}
                  openQuestion={openQuestion}
                  quote={quote}
                  collect={collect}
                  openQuoteAnchor={openQuoteAnchor}
                  hidden={routerHidden}
                  start={openNav}
                  end={openInspector}
                  openModels={settings}
                  connectionError={error}
                  readiness={attention?.router}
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
                ticketsHistory={ticketsHistory}
                openQuestion={openQuestion}
                visitDraft={visitDraft}
                tab={tab}
                setTab={showInspector}
                fileFocus={fileFocus}
                clearFileFocus={clearFileFocus}
                backFromFile={!selection && nav.canGoBack ? back : undefined}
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
          {notesRequest !== undefined && !removed && (
            <Suspense fallback={null}>
              <NotesView
                projectId={project.id}
                today={todayDate}
                revision={state?.notesRevision ?? 0}
                tickets={tickets}
                request={notesRequest}
                close={closeNotes}
                openTicket={openBoardItem}
                openMessage={openMessageRef}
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
                openFiles={openFiles}
                openFile={openFile}
                openNote={openNote}
                close={() => setOverlay(undefined)}
              />
            </Suspense>
          )}
        </RichMarkdownProvider>
      </ReadingProvider>
    </ProjectSignalsProvider>
  );
}
