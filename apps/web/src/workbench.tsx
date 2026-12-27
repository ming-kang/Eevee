import {
  type EeveeMessageRef,
  type ProjectId,
  type ProjectState,
  type ProjectSummary,
  type QuestionId,
  type TicketId,
  type WorkspaceFile,
  workspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import { ListTree, PanelLeftOpen, PanelRightClose, Plus, Search } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { placeSubject, whereabouts } from "./address.ts";
import { useAnnotations } from "./annotations.tsx";
import { useAction } from "./api.ts";
import { attentionBadge, attentionTitle } from "./attention.ts";
import {
  activeBoardWork,
  type BoardSelection,
  defaultBoardSelection,
  isSplitBoard,
  ticketAnchor,
} from "./board.ts";
import { BoardList } from "./board-list.tsx";
import { CenterTabs } from "./center-tabs.tsx";
import { Documents } from "./documents.tsx";
import {
  type EeveeFileRef,
  eeveeFileToQuoteAnchor,
  type RouterFocus,
  routerFocusKey,
} from "./eevee-links.ts";
import { FILE_SEARCH_ID, FileExplorer } from "./file-explorer.tsx";
import { useGenuiEnabled } from "./genui/enabled.ts";
import { fillRouterDraft } from "./genui/fill-draft.ts";
import { CommandPalette, QuickOpen } from "./global-commands.tsx";
import type { Command } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { RichMarkdownProvider } from "./markdown.tsx";
import { compactRouter } from "./message-composer.tsx";
import { navigation, ReadingProvider, useReading, useVisit } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import {
  BOARD,
  centerView,
  chatPlace,
  documentPlace,
  type MobileView,
  mobileView,
  type Place,
  screenOf,
  UNPOINTED,
} from "./place.ts";
import { otherProjectsAttention, type ProjectActivity } from "./project-activity.ts";
import { cleanupProjectClientState, getProjectIcon } from "./project-client.ts";
import { ProjectStateProvider, useProjectFeed } from "./project-events.tsx";
import { ProjectList } from "./project-list.tsx";
import { ProjectSwitcher } from "./project-switcher.tsx";
import { ticketsWaitingForUser } from "./question-transcript.ts";
import type { MessageFocus } from "./quote.ts";
import type { ReadinessAttention } from "./readiness-core.ts";
import { Router } from "./router.tsx";
import { RouterConversationProvider } from "./router-conversation.tsx";
import { SelectionProvider } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import { ariaShortcut, runShortcut, shortcutHint } from "./shortcuts.ts";
import { rowOnScreen } from "./transcript-position.ts";
import { useReplyReads, useReplyWatch } from "./use-reply-watch.ts";
import { ticketCommand, workbenchCommands } from "./workbench-commands.tsx";
import { useWorkbenchFiles } from "./workbench-files.ts";
import { useWorkbenchLayout } from "./workbench-layout.ts";
import { MobileNav } from "./workbench-mobile-nav.tsx";
import { ChatButton, Dividers, useWorkbenchPanes } from "./workbench-panes.tsx";
import { WorkbenchSidebar } from "./workbench-sidebar.tsx";
import { useOpenSource } from "./workbench-sources.ts";
import { useWorkbenchTabs } from "./workbench-tabs.ts";
import { useWorkbenchTickets } from "./workbench-tickets.ts";
import { ChangesContext, findChange, listChanges } from "./workspace-changes.ts";
import { useWorkspaceGit, useWorkspacePulse } from "./workspace-git.ts";

const HistoryTree = lazyPart(() => import("./history-tree.tsx"));
const BoardDetail = lazyPart(() =>
  import("./board-detail.tsx").then((m) => ({ default: m.BoardDetail })),
);

const EMPTY_QUESTIONS: ProjectState["questions"] = [];
const EMPTY_TICKETS: ProjectState["tickets"] = [];

export type Overlay = "palette" | "quick-open" | "shortcuts";

const { update, back: goBack, pending } = navigation;
const latest = () => navigation.current.place;

export function Workbench({
  project,
  projects,
  activity,
  select,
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
  edit: (id?: ProjectId) => void;
  create: () => void;
  settings: (section?: SettingsSection, provider?: string) => void;
  attention?: ReadinessAttention;
  overlay?: Overlay;
  setOverlay: (overlay?: Overlay) => void;
  appearance: Command[];
}) {
  const { t, locale } = useI18n();
  const [tree, setTree] = useState<{ editEntryId?: number; search?: string }>();
  const openTree = useCallback(() => setTree({}), []);
  const markMessage = useCallback((editEntryId: number) => setTree({ editEntryId }), []);
  const closeTree = useCallback(() => setTree(undefined), []);
  const [routerFocus, setRouterFocus] = useState<RouterFocus>();
  const layout = useWorkbenchLayout();
  const { entry, place } = useVisit();
  const { selection, center, surface, fileFocus } = place;
  const reading = useReading({ chatClosed: layout.chatClosed });
  const { kind } = layout;
  const enter = useCallback(
    (patch: Partial<Place>) => {
      const from = latest();
      const next = { ...from, ...UNPOINTED, ...patch };
      const stays =
        !next.message &&
        JSON.stringify(next.fileFocus) === JSON.stringify(from.fileFocus) &&
        screenOf(next, kind) === screenOf(from, kind);
      const picked =
        layout.navOverlays && from.surface === "sidebar" && !next.message && !next.fileFocus;
      if (stays || picked) update(next);
      else navigation.go(patch);
    },
    [kind, layout.navOverlays],
  );
  const leave = useCallback(
    (patch: Partial<Place>, inside?: (place: Place) => boolean) =>
      navigation.leave(
        { ...UNPOINTED, ...patch },
        { inside, same: (a, b) => screenOf(a, kind) === screenOf(b, kind) },
      ),
    [kind],
  );
  const shell = useRef<HTMLElement>(null);
  const {
    style,
    drawer,
    navClosed,
    chatClosed,
    openNav,
    openChat,
    dismissNav,
    dismissChat,
    toggleNav,
    toggleChat,
  } = useWorkbenchPanes(layout, surface, enter, leave);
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
    watchTicket,
    ensureQuestion,
    unavailableQuestions,
    isTicketGone,
  } = feed;
  const {
    documents,
    roots,
    openIds,
    dirty,
    activeTab,
    activeId,
    rememberedTicket,
    openDocument,
    showDocument,
    openChange,
    closeDocument,
    closeOthers,
    reopen,
    forgetTicket,
    leaveDocument,
    confirmLeave,
  } = useWorkbenchTabs({
    project,
    place,
    layout: kind,
    loaded: state !== undefined,
    removed,
    enter,
    leave,
  });
  const questions = removed ? EMPTY_QUESTIONS : (state?.questions ?? EMPTY_QUESTIONS);
  const tickets = state?.tickets ?? EMPTY_TICKETS;
  const waitingTickets = useMemo(() => ticketsWaitingForUser(questions), [questions]);
  const activeWork = useMemo(
    () => activeBoardWork(tickets, waitingTickets),
    [tickets, waitingTickets],
  );
  const boardBox = useRef<HTMLElement>(null);
  const [boardWide, setBoardWide] = useState(false);
  useEffect(() => {
    const node = boardBox.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      const { fontSize } = getComputedStyle(document.documentElement);
      if (entry) setBoardWide(isSplitBoard(entry.contentRect.width, Number.parseFloat(fontSize)));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [shownByDefault, setShownByDefault] = useState<BoardSelection>();
  const defaultSelection =
    selection || !boardWide
      ? undefined
      : defaultBoardSelection(tickets, [rememberedTicket, shownByDefault]);
  if (defaultSelection && defaultSelection.id !== shownByDefault?.id)
    setShownByDefault(defaultSelection);
  const activeSelection = selection ?? defaultSelection;
  const detail = useMemo(
    () => activeSelection && tickets.find((ticket) => ticket.id === activeSelection.id),
    [activeSelection, tickets],
  );
  const shown = centerView(place, activeTab !== undefined || layout.mobile);
  const covered = !!drawer || (layout.mobile && surface !== "center");
  const routerSeen = !chatClosed && drawer !== "left";
  const reads = useReplyReads();
  const otherProjects = useMemo(
    () => otherProjectsAttention(activity, projects, project.id, reads),
    [activity, projects, project.id, reads],
  );
  const { unread: unreadReply, missedSince } = useReplyWatch(
    project.id,
    activity[project.id],
    routerSeen,
  );
  const openFiles = useMemo(() => {
    const list: WorkspaceFile[] = [];
    for (const item of documents) {
      if (project.workspaces.includes(item.workspaceId))
        list.push({ ...item.file, workspace: workspaceKey(item.workspaceId) });
    }
    return list;
  }, [documents, project.workspaces]);

  const back = useCallback(() => {
    if (goBack()) return;
    update({ selection: undefined, fileFocus: undefined });
  }, []);
  const closeBoardSelection = useCallback(() => {
    update({ center: "board", selection: undefined });
  }, []);

  const visitDraft = useCallback(() => {
    if (!routerSeen) openChat();
    requestAnimationFrame(() =>
      shell.current
        ?.querySelector<HTMLTextAreaElement>("#routerMessage")
        ?.focus({ preventScroll: true }),
    );
  }, [routerSeen, openChat]);
  const { quote, ask } = useAnnotations(project.id, visitDraft);
  const fillDraft = useCallback(
    (text: string, previous?: string) => {
      const fill = fillRouterDraft(project.id, text, previous);
      if ("draft" in fill) visitDraft();
      return fill;
    },
    [project.id, visitDraft],
  );
  const genui = useGenuiEnabled();
  const askHere = useCallback(() => {
    const find = (selector: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(
        (button) => !button.closest("[inert], [hidden]") && button.getClientRects().length > 0,
      );
    const visible =
      find("[data-quote-selection]") ??
      (!document.activeElement?.closest(".chat") && find("[data-ask-document]"));
    if (visible) visible.click();
    else visitDraft();
  }, [visitDraft]);

  const openRouterFocus = useCallback(
    (focus: RouterFocus) => {
      pending();
      const place = latest();
      const transcript = shell.current?.querySelector(".chat");
      if (!routerSeen || !transcript || !rowOnScreen(transcript, routerFocusKey(focus)))
        navigation.go(chatPlace(place, focus));
      setRouterFocus(focus);
    },
    [routerSeen],
  );

  const openQuestion = useCallback(
    (id: QuestionId) => openRouterFocus({ kind: "question", id }),
    [openRouterFocus],
  );

  const showBoard = useCallback(() => {
    enter(BOARD);
  }, [enter]);

  const showActiveWork = useCallback(() => {
    showBoard();
    requestAnimationFrame(() =>
      shell.current
        ?.querySelector(".board-list-section[data-active]")
        ?.scrollIntoView({ block: "start" }),
    );
  }, [showBoard]);

  const browseFiles = useCallback(() => {
    if (kind === "mobile") enter(documentPlace());
    else openNav();
    requestAnimationFrame(() => document.getElementById(FILE_SEARCH_ID)?.focus());
  }, [enter, kind, openNav]);

  const openMobileView = useCallback(
    (next: MobileView) => {
      const place = latest();
      const here = mobileView(place) === next;
      if (next === "conversation") openChat();
      else if (next === "projects") openNav();
      else if (next === "board") showBoard();
      else enter(documentPlace(here ? undefined : place.file));
    },
    [enter, openNav, openChat, showBoard],
  );

  const { applyBoardSelection, openBoardItem, openBoardRef, leaveWorker } = useWorkbenchTickets({
    projectId: project.id,
    projects,
    tickets,
    feed,
    place,
    enter,
    select,
    forgetTicket,
  });

  const focusMode = !layout.mobile && !layout.chatOverlays && layout.toggleFocus;
  const shortcuts = useMemo(
    () => ({
      sidebar: toggleNav,
      chat: toggleChat,
      files: browseFiles,
      board: showBoard,
      router: visitDraft,
      history: openTree,
      focusMode,
    }),
    [toggleNav, toggleChat, browseFiles, showBoard, visitDraft, openTree, focusMode],
  );
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      runShortcut(event, { ...shortcuts, composer: askHere, history: !removed && openTree });
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [shortcuts, askHere, removed, openTree]);

  const { openFile, openFolder, folder, resolveFile, revisitFile } = useWorkbenchFiles({
    project,
    layout,
    folderSpot: place.folder,
    roots,
    openIds,
    openDocument,
    enter,
    leave,
  });
  const arrive = useEffectEvent(() => {
    const { returning, landing, frame } = entry;
    if (surface === "chat") {
      if (!frame?.chatClosed) layout.openChat();
      if (!returning && place.message) setRouterFocus(place.message);
    }
    if (!returning && !landing) return;
    if (center === "document" && place.file) revisitFile(place.file, landing);
  });
  useLayoutEffect(() => {
    void entry;
    void surface;
    arrive();
  }, [entry, surface]);

  const pulse = useWorkspacePulse(state);
  const git = useWorkspaceGit(
    project,
    !removed && (shown === "document" || selection !== undefined || (!layout.mobile && !navClosed)),
    pulse,
  );
  const changes = useMemo(
    () => listChanges(git.byWorkspace, project.workspaces),
    [git.byWorkspace, project.workspaces],
  );
  const findProjectChange = useCallback(
    (path: string, directory?: string) => findChange(changes, project.workspaces, path, directory),
    [changes, project.workspaces],
  );
  const openMessageRef = useCallback(
    (ref: MessageFocus | EeveeMessageRef) => openRouterFocus(ref),
    [openRouterFocus],
  );
  const openQuoteAnchor = useOpenSource({
    project,
    tickets,
    ensureTicket,
    resolveFile,
    findProjectChange,
    openMessageRef,
    openTicket: applyBoardSelection,
    openFolder,
    openChange,
    openDocument,
    enter,
  });

  const commandForTicket = ticketCommand(t, waitingTickets, openBoardItem);
  const buildCommands = () =>
    workbenchCommands({
      t,
      locale,
      genui: genui !== false,
      projectId: project.id,
      projects,
      tickets,
      waitingTickets,
      commandForTicket,
      shortcuts,
      reopen,
      appearance,
      compact: () => {
        if (action.busy || removed) return;
        openChat();
        void action.run(() => compactRouter(project.id));
      },
      select,
      create,
      edit: () => edit(),
      settings,
      openOverlay: setOverlay,
    });

  const projectIcon = getProjectIcon(project.id);
  const pageName =
    placeSubject(place, tickets) ??
    { files: t("Documents"), board: t("Board"), conversation: undefined }[whereabouts(place)];
  const pageTitle = attentionTitle(attentionBadge(activity), pageName, project.title);
  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);
  const running = !layout.mobile && shown !== "board" && activeWork && (
    <button
      type="button"
      className="running-pill"
      title={[activeWork.title, activeWork.progress].filter(Boolean).join(" · ")}
      onClick={() =>
        activeWork.count > 1 ? showActiveWork() : openBoardItem(activeWork.selection)
      }
    >
      <span className="ev-dot" aria-hidden="true" />
      {t("{count} in progress", { count: activeWork.count })}
    </button>
  );
  const findInRouter = useRef<() => void>(null);
  const routerActions = useMemo(
    () => (
      <>
        <button
          type="button"
          className="icon"
          aria-label={t("Find in conversation")}
          title={shortcutHint(t("Find in conversation"), "find")}
          onClick={() => findInRouter.current?.()}
        >
          <Search />
        </button>
        {!removed && (
          <button
            type="button"
            className="icon"
            aria-haspopup="dialog"
            aria-keyshortcuts={ariaShortcut("history")}
            aria-label={t("Open history tree")}
            title={shortcutHint(t("Open history tree"), "history")}
            onClick={openTree}
          >
            <ListTree />
          </button>
        )}
        {!layout.mobile && (
          <button
            type="button"
            className="icon"
            data-pane-control="right-close"
            aria-label={t("Collapse chat")}
            title={shortcutHint(t("Collapse chat"), "chat")}
            aria-controls="workbench-chat"
            onClick={dismissChat}
          >
            <PanelRightClose />
          </button>
        )}
      </>
    ),
    [openTree, removed, t, layout.mobile, dismissChat],
  );
  const activeFile = useMemo(
    () =>
      activeTab && project.workspaces.includes(activeTab.workspaceId)
        ? { workspace: workspaceKey(activeTab.workspaceId), path: activeTab.file.path }
        : undefined,
    [activeTab, project.workspaces],
  );

  const navButton = useMemo(() => {
    if (!navClosed || layout.mobile) return;
    const notes = otherProjects?.labels.map((label) => t(label)) ?? [];
    return (
      <button
        type="button"
        className="icon"
        data-pane-control="left-open"
        aria-label={[t("Expand sidebar"), ...notes].join(" · ")}
        title={[shortcutHint(t("Expand sidebar"), "sidebar"), ...notes].join("\n")}
        aria-controls="workbench-sidebar"
        onClick={toggleNav}
      >
        <PanelLeftOpen />
        {otherProjects && (
          <span className="attention-dot" data-tone={otherProjects.tone} aria-hidden="true" />
        )}
      </button>
    );
  }, [navClosed, toggleNav, otherProjects, layout.mobile, t]);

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
      projects,
      workspaces: project.workspaces,
      tickets: ticketIndex,
      waitingTickets,
      openBoardRef,
      openMessageRef,
      openFileRef,
      resolveFile,
      genui,
      watchTicket,
      isTicketGone,
      fillDraft,
    }),
    [
      project.id,
      projects,
      project.workspaces,
      ticketIndex,
      waitingTickets,
      openBoardRef,
      openMessageRef,
      openFileRef,
      resolveFile,
      genui,
      watchTicket,
      isTicketGone,
      fillDraft,
    ],
  );

  const explorer = (
    <PanelBoundary resetKeys={[project.id]}>
      <FileExplorer
        project={project}
        active={!removed && (layout.mobile ? shown === "document" : !navClosed)}
        activeFile={activeFile}
        folder={folder}
        gitByWorkspace={git.byWorkspace}
        onRefreshGit={git.refresh}
        pulse={pulse}
        openChange={openChange}
        open={openFile}
      />
    </PanelBoundary>
  );
  const tabStrip = (!layout.mobile || (surface === "center" && shown === "document")) && (
    <CenterTabs
      project={project}
      shown={shown}
      openBoard={layout.mobile ? undefined : showBoard}
      documents={documents}
      active={activeId}
      dirty={dirty}
      browse={layout.mobile ? browseFiles : undefined}
      openDocument={showDocument}
      closeDocument={closeDocument}
      closeOthers={closeOthers}
      reopen={reopen?.run}
      inert={covered}
      start={navButton}
      actions={running}
      end={
        !layout.mobile &&
        chatClosed && (
          <ChatButton
            unread={unreadReply}
            pendingQuestions={state?.counts.pendingQuestions ?? 0}
            open={toggleChat}
          />
        )
      }
    />
  );

  return (
    <ProjectStateProvider value={state}>
      <ReadingProvider value={reading}>
        <ChangesContext value={findProjectChange}>
          <RichMarkdownProvider value={richMarkdown}>
            <RouterConversationProvider projectId={project.id} enabled={!removed}>
              <SelectionProvider enabled={routerSeen}>
                <main
                  ref={shell}
                  className="workbench"
                  data-surface={surface}
                  data-nav-closed={navClosed}
                  data-chat-closed={chatClosed}
                  data-resizing={layout.resizing}
                  style={style}
                >
                  {!(layout.mobile && routerSeen) && <h1 className="sr-only">{project.title}</h1>}
                  <WorkbenchSidebar
                    header={
                      layout.mobile ? (
                        <>
                          <h2>{t("Projects")}</h2>
                          <button
                            type="button"
                            className="icon"
                            aria-label={t("New project")}
                            title={t("New project")}
                            onClick={create}
                          >
                            <Plus />
                          </button>
                        </>
                      ) : (
                        <ProjectSwitcher
                          project={project}
                          projects={projects}
                          activity={activity}
                          others={otherProjects}
                          select={select}
                          create={create}
                          edit={() => edit()}
                        />
                      )
                    }
                    hidden={navClosed || drawer === "right"}
                    collapse={layout.mobile ? undefined : dismissNav}
                    error={
                      action.error ||
                      (removed
                        ? t("Project was removed.")
                        : !routerSeen || layout.mobile
                          ? error
                          : undefined)
                    }
                    attention={attention}
                    openSettings={() => settings(attention?.section, attention?.provider)}
                    openPalette={() => setOverlay("palette")}
                  >
                    {layout.mobile ? (
                      <ProjectList
                        projects={projects}
                        activeId={project.id}
                        activity={activity}
                        select={(id) => (id === project.id ? openChat() : select(id))}
                        edit={() => edit()}
                      />
                    ) : (
                      explorer
                    )}
                  </WorkbenchSidebar>
                  {tabStrip}
                  <section
                    ref={boardBox}
                    className="board board-split pane"
                    data-has-selection={activeSelection !== undefined || undefined}
                    hidden={shown !== "board"}
                    inert={covered}
                    aria-label={t("Board")}
                  >
                    <PanelBoundary resetKeys={[project.id]} hidden={shown !== "board"}>
                      {state && (
                        <div className="board-split-grid">
                          <div className="board-split-list">
                            <BoardList
                              projectId={project.id}
                              tickets={tickets}
                              total={state.counts.totalTickets}
                              questions={questions}
                              ticketsHistory={ticketsHistory}
                              activeTicketId={activeSelection?.id}
                              openQuestion={openQuestion}
                              askAbout={(ticket) => quote(ticket.title, ticketAnchor(ticket))}
                              visitDraft={visitDraft}
                              open={openBoardItem}
                            />
                          </div>
                          <div className="board-split-detail">
                            {activeSelection && detail ? (
                              <PanelBoundary resetKeys={[project.id, detail.id]} hidden={covered}>
                                <Suspense fallback={null}>
                                  <BoardDetail
                                    key={detail.id}
                                    projectId={project.id}
                                    ticket={detail}
                                    selection={activeSelection}
                                    opened={selection !== undefined}
                                    navigate={openBoardItem}
                                    leaveWorker={() => leaveWorker(detail.id)}
                                    questions={questions}
                                    openQuestion={openQuestion}
                                    openSource={openQuoteAnchor}
                                    continueWork={ask}
                                    openSettings={settings}
                                    inactive={covered}
                                    close={closeBoardSelection}
                                    forget={() => forgetTicket(detail.id)}
                                    quote={quote}
                                  />
                                </Suspense>
                              </PanelBoundary>
                            ) : (
                              <div className="board-detail-empty">
                                <p>{t("Select a ticket from the list.")}</p>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </PanelBoundary>
                  </section>
                  <Documents
                    project={project}
                    tabs={documents}
                    active={activeId}
                    dirty={dirty}
                    git={git}
                    pulse={pulse}
                    changes={changes}
                    openChange={openChange}
                    hidden={shown !== "document"}
                    inert={covered}
                    leave={leaveDocument}
                    close={closeDocument}
                    back={back}
                    quote={quote}
                    ask={ask}
                    fileFocus={fileFocus}
                  >
                    {layout.mobile && !activeTab && explorer}
                  </Documents>
                  <aside
                    className="chat pane"
                    id="workbench-chat"
                    aria-label={t("Router")}
                    inert={!routerSeen}
                    aria-hidden={!routerSeen || undefined}
                  >
                    <PanelBoundary resetKeys={[project.id]} hidden={chatClosed}>
                      <Router
                        project={project}
                        enabled={!removed}
                        projectIcon={projectIcon}
                        tickets={tickets}
                        running={state?.router.activity === "running"}
                        failed={state?.router.activity === "failed"}
                        questions={questions}
                        focus={routerFocus}
                        ensureQuestion={ensureQuestion}
                        unavailableQuestions={unavailableQuestions}
                        openQuestion={openQuestion}
                        quote={quote}
                        markMessage={markMessage}
                        openQuoteAnchor={openQuoteAnchor}
                        hidden={chatClosed}
                        header={routerActions}
                        mobile={layout.mobile}
                        findRef={findInRouter}
                        openModels={settings}
                        connectionError={error}
                        readiness={attention?.router}
                        missedSince={missedSince}
                      />
                    </PanelBoundary>
                  </aside>
                  {drawer && (
                    <button
                      type="button"
                      className="drawer-backdrop"
                      aria-label={t(drawer === "left" ? "Collapse sidebar" : "Dismiss chat")}
                      tabIndex={-1}
                      onClick={drawer === "left" ? dismissNav : dismissChat}
                    />
                  )}
                  {!drawer && (
                    <Dividers layout={layout} dismissNav={dismissNav} dismissChat={dismissChat} />
                  )}
                </main>
              </SelectionProvider>
              {layout.mobile && (
                <MobileNav
                  view={mobileView(place)}
                  open={openMobileView}
                  pendingQuestions={state?.counts.pendingQuestions ?? 0}
                  unread={unreadReply}
                  routerRunning={state?.router.activity === "running"}
                  runningTickets={activeWork?.count ?? 0}
                  otherProjects={otherProjects}
                />
              )}
              {confirmLeave}
              {tree && !removed && (
                <Suspense fallback={null}>
                  <HistoryTree
                    projectId={project.id}
                    editEntryId={tree.editEntryId}
                    search={tree.search}
                    close={closeTree}
                    openMessage={openMessageRef}
                    openTicket={(id: TicketId) => applyBoardSelection({ id })}
                  />
                </Suspense>
              )}
              {overlay === "palette" && (
                <CommandPalette
                  items={buildCommands()}
                  tickets={{ projectId: project.id, command: commandForTicket }}
                  searchHistory={removed ? undefined : (search) => setTree({ search })}
                  close={() => setOverlay(undefined)}
                />
              )}
              {overlay === "quick-open" && (
                <QuickOpen
                  projectId={project.id}
                  workspaces={project.workspaces}
                  openFiles={openFiles}
                  openFile={openFile}
                  openAt={(file, line) =>
                    openQuoteAnchor({
                      kind: "file",
                      path: file.path,
                      workspace: workspaceRoot(project.workspaces, file.workspace),
                      start: line,
                    })
                  }
                  resolveFile={resolveFile}
                  close={() => setOverlay(undefined)}
                />
              )}
            </RouterConversationProvider>
          </RichMarkdownProvider>
        </ChangesContext>
      </ReadingProvider>
    </ProjectStateProvider>
  );
}
