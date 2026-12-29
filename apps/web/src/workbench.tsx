import type {
  EeveeMessageRef,
  ProjectId,
  ProjectState,
  ProjectSummary,
  QuestionId,
  WorkspaceFile,
} from "@eevee/protocol";
import { PanelLeftOpen, PanelRightClose, Plus, Search } from "lucide-react";
import {
  Activity,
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
import { activeBoardWork, type BoardSelection, ticketAnchor } from "./board.ts";
import { BoardList } from "./board-list.tsx";
import { CenterTabs } from "./center-tabs.tsx";
import { runCompactAttempt } from "./compact-attempts.ts";
import {
  ConversationHistory,
  ConversationTasks,
  useConversationReaders,
} from "./conversation-readers.tsx";
import { isTabBound } from "./document-tabs.ts";
import { Documents } from "./documents.tsx";
import { type RouterFocus, routerFocusKey } from "./eevee-links.ts";
import { FileExplorer } from "./file-explorer.tsx";
import { useGenuiEnabled } from "./genui/enabled.ts";
import { fillRouterDraft } from "./genui/fill-draft.ts";
import { CommandPalette } from "./global-commands.tsx";
import type { Command } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { RichMarkdownProvider } from "./markdown.tsx";
import { navigation, ReadingProvider, useReading, useVisit } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import {
  chatPlace,
  documentPlace,
  type MobileView,
  mobileView,
  type Place,
  START,
  screenOf,
  surfacePane,
  UNPOINTED,
} from "./place.ts";
import { otherProjectsAttention, type ProjectActivity } from "./project-activity.ts";
import { cleanupProjectClientState } from "./project-client.ts";
import { ProjectStateProvider, useProjectFeed } from "./project-events.tsx";
import { ProjectList } from "./project-list.tsx";
import { ProjectSwitcher } from "./project-switcher.tsx";
import { ticketsWaitingForUser } from "./question-transcript.ts";
import type { MessageFocus } from "./quote.ts";
import type { ReadinessAttention } from "./readiness-core.ts";
import { Router } from "./router.tsx";
import { RouterConversationProvider } from "./router-conversation.tsx";
import { RouterTasksButton } from "./router-tasks.tsx";
import { SelectionProvider } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import { ariaShortcut, runShortcut, shortcutHint } from "./shortcuts.ts";
import { SummaryContext, useSummaryTab } from "./transcript-compaction.tsx";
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
import { listChanges } from "./workspace-changes.ts";
import { useWorkspaceGit, useWorkspacePulse } from "./workspace-git.ts";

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
  const [routerFocus, setRouterFocus] = useState<RouterFocus>();
  const { entry, place } = useVisit();
  const summary = useSummaryTab(place);
  const { selection, center, fileFocus } = place;
  const surface = summary.active ? "center" : place.surface;
  const layout = useWorkbenchLayout({ ...place, surface });
  const reading = useReading({ chatClosed: layout.chatClosed });
  const { kind, shown } = layout;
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
    closeHistory,
    dismissNav,
    dismissChat,
    toggleNav,
    toggleChat,
  } = useWorkbenchPanes(layout, enter, leave);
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
  const tickets = state?.tickets ?? EMPTY_TICKETS;
  const ticketIndex = useMemo(() => new Map(tickets.map((item) => [item.id, item])), [tickets]);
  const {
    items: tabs,
    documents,
    roots,
    openIds,
    dirty,
    activeTab,
    activeId,
    openDocument,
    showTab,
    openChange,
    close: closeTab,
    closeOthers,
    reopen,
    forgetTicket,
    leaveDocument,
    confirmLeave,
  } = useWorkbenchTabs({
    project,
    tickets: ticketIndex,
    place,
    layout: kind,
    loaded: state !== undefined,
    removed,
    enter,
    leave,
  });
  const historyActive = surface === "history" && !removed;
  const readers = useConversationReaders(enter, tabs, historyActive, layout.openChat);
  const {
    openHistory,
    openSummary,
    openRecord,
    openTasks,
    markMessage,
    searchHistory,
    currentTurn,
  } = readers;
  const questions = removed ? EMPTY_QUESTIONS : (state?.questions ?? EMPTY_QUESTIONS);
  const waitingTickets = useMemo(() => ticketsWaitingForUser(questions), [questions]);
  const activeWork = useMemo(
    () => activeBoardWork(tickets, waitingTickets),
    [tickets, waitingTickets],
  );
  const openTickets = useMemo(
    () => tabs.flatMap((tab) => ("ticketId" in tab ? [tab.ticketId] : [])),
    [tabs],
  );
  const covered = !!drawer || (layout.mobile && surface !== "center");
  const rightVisible = !chatClosed && drawer !== "left";
  const routerSeen = rightVisible && !historyActive;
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
      if (isTabBound(project.workspaces, item))
        list.push({ ...item.file, workspace: item.root.key });
    }
    return list;
  }, [documents, project.workspaces]);

  const back = useCallback(() => {
    if (goBack()) return;
    update({ selection: undefined, fileFocus: undefined });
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
    enter({ ...START, selection: undefined, worker: undefined });
  }, [enter]);

  const showActiveWork = useCallback(() => {
    showBoard();
    requestAnimationFrame(() =>
      shell.current
        ?.querySelector(".board-list-section[data-active]")
        ?.scrollIntoView({ block: "start" }),
    );
  }, [showBoard]);

  const findFile = useRef<() => void>(null);
  const browseFiles = useCallback(() => {
    if (kind === "mobile") enter(documentPlace());
    else openNav();
    requestAnimationFrame(() => findFile.current?.());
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
    openTickets,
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
      history: openHistory,
      tasks: openTasks,
      focusMode,
    }),
    [toggleNav, toggleChat, browseFiles, showBoard, visitDraft, openHistory, openTasks, focusMode],
  );
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      runShortcut(event, { ...shortcuts, composer: askHere, history: !removed && openHistory });
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [shortcuts, askHere, removed, openHistory]);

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
    if (surfacePane(surface) === "chat") {
      if (historyActive || !frame?.chatClosed) layout.openChat();
      if (!returning && place.message) setRouterFocus(place.message);
    }
    if (!returning && !landing) return;
    if (center === "document") {
      if (place.file) revisitFile(place.file, landing);
      else if (landing && !layout.mobile && surface === "center") {
        update({ ...START, file: undefined });
        browseFiles();
      }
    }
  });
  useLayoutEffect(() => {
    void entry;
    void surface;
    arrive();
  }, [entry, surface]);

  const pulse = useWorkspacePulse(state);
  const filesVisible = layout.mobile
    ? shown === "document" && !activeTab && surface === "center"
    : !navClosed;
  const git = useWorkspaceGit(
    project,
    !removed && (shown === "document" || selection !== undefined || filesVisible),
    pulse,
  );
  const changes = useMemo(
    () => listChanges(git.byWorkspace, project.workspaces),
    [git.byWorkspace, project.workspaces],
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
    openMessageRef,
    openTicket: applyBoardSelection,
    openFolder,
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
      openRecord: () => openRecord(),
      reopen,
      appearance,
      compact: () => {
        if (removed) return;
        openChat();
        void runCompactAttempt(project.id, {}, "/compact");
      },
      select,
      create,
      edit: () => edit(),
      settings,
      openOverlay: setOverlay,
    });

  const pageName =
    placeSubject(place, tickets) ??
    {
      files: t("Documents"),
      board: t("Board"),
      conversation: undefined,
      history: t("Conversation history"),
      tasks: t("Background tasks"),
    }[whereabouts(place)];
  const pageTitle = attentionTitle(attentionBadge(activity), pageName, project.title);
  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);
  const running = !layout.mobile && shown === "document" && activeWork && (
    <button
      type="button"
      className="running-work"
      title={[activeWork.title, activeWork.progress].filter(Boolean).join(" · ")}
      onClick={() =>
        activeWork.count > 1 ? showActiveWork() : openBoardItem(activeWork.selection)
      }
    >
      <span className="ev-dot" aria-hidden="true" />
      <span>{t("{count} in progress", { count: activeWork.count })}</span>
      <span aria-hidden="true">{activeWork.count}</span>
    </button>
  );
  const collapseChat = useMemo(
    () =>
      !layout.mobile && (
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
      ),
    [layout.mobile, dismissChat, t],
  );
  const routerActions = useMemo(
    () => (
      <>
        {!removed && (
          <button
            type="button"
            className="icon"
            data-pane-control="history-open"
            aria-keyshortcuts={`${ariaShortcut("find")} ${ariaShortcut("history")}`}
            aria-label={t("Find in conversation")}
            title={`${shortcutHint(t("Find in conversation"), "find")}\n${shortcutHint(t("Conversation history"), "history")}`}
            onClick={openHistory}
          >
            <Search />
          </button>
        )}
        {!historyActive && collapseChat}
      </>
    ),
    [removed, openHistory, historyActive, collapseChat, t],
  );
  const waiting = questions.find((question) => question.status === "pending");
  const jumpToDate = useCallback(
    (entryId: number) => openRouterFocus({ kind: "message", entryId }),
    [openRouterFocus],
  );
  const activeFile = useMemo(
    () =>
      activeTab && isTabBound(project.workspaces, activeTab)
        ? { workspace: activeTab.root.key, path: activeTab.file.path }
        : undefined,
    [activeTab, project.workspaces],
  );

  const navButton = useMemo(() => {
    if (!navClosed) return;
    const notes = otherProjects?.labels.map((label) => t(label)) ?? [];
    return (
      <button
        type="button"
        className="icon project-context"
        data-pane-control="left-open"
        aria-label={[
          t(layout.mobile ? "Projects" : "Expand sidebar"),
          project.title,
          ...notes,
        ].join(" · ")}
        title={[project.title, shortcutHint(t("Expand sidebar"), "sidebar"), ...notes].join("\n")}
        aria-controls="workbench-sidebar"
        onClick={toggleNav}
      >
        {!layout.mobile && <PanelLeftOpen />}
        <span>{project.title}</span>
        {otherProjects && (
          <span className="attention-dot" data-tone={otherProjects.tone} aria-hidden="true" />
        )}
      </button>
    );
  }, [navClosed, toggleNav, otherProjects, layout.mobile, project.title, t]);

  const richMarkdown = useMemo(
    () => ({
      projectId: project.id,
      projects,
      workspaces: project.workspaces,
      tickets: ticketIndex,
      waitingTickets,
      openBoardRef,
      openMessageRef,
      openFileRef: openQuoteAnchor,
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
      openQuoteAnchor,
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
        editProject={edit}
        findRef={findFile}
        active={!removed && filesVisible}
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
  const tabStrip = (
    <CenterTabs
      project={project}
      shown={shown}
      openBoard={layout.mobile && shown === "document" ? undefined : showBoard}
      tabs={tabs}
      tickets={ticketIndex}
      active={activeId}
      dirty={dirty}
      browse={layout.mobile && shown === "document" ? browseFiles : undefined}
      openTab={showTab}
      closeTab={closeTab}
      closeOthers={closeOthers}
      reopen={reopen?.run}
      inert={covered}
      start={navButton}
      actions={!summary.active && running}
      summary={summary.active ? summary.close : undefined}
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
        <RichMarkdownProvider value={richMarkdown}>
          <RouterConversationProvider
            projectId={project.id}
            enabled={!removed}
            tasksVisible={!chatClosed || shown === "tasks"}
          >
            <SelectionProvider enabled={routerSeen}>
              <SummaryContext value={summary.value}>
                <main
                  ref={shell}
                  className="workbench"
                  data-surface={surfacePane(surface)}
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
                    openPalette={layout.mobile ? () => setOverlay("palette") : undefined}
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
                  <div className="workbench-center pane">
                    {tabStrip}
                    <div className="center-pages pane">
                      <div className="pane" inert={summary.active}>
                        <section
                          className="board pane"
                          hidden={shown !== "board"}
                          inert={covered}
                          aria-label={t("Board")}
                        >
                          <PanelBoundary resetKeys={[project.id]} hidden={shown !== "board"}>
                            {state && (
                              <BoardList
                                projectId={project.id}
                                tickets={tickets}
                                total={state.counts.totalTickets}
                                questions={questions}
                                ticketsHistory={ticketsHistory}
                                openQuestion={openQuestion}
                                askAbout={(ticket) => quote(ticket.title, ticketAnchor(ticket))}
                                visitDraft={visitDraft}
                                open={openBoardItem}
                              />
                            )}
                          </PanelBoundary>
                        </section>
                        {!removed && (
                          <ConversationTasks
                            projectId={project.id}
                            readers={readers}
                            hidden={shown !== "tasks"}
                            covered={covered}
                          />
                        )}
                        {openTickets.map((id) => {
                          const ticket = ticketIndex.get(id);
                          if (!ticket) return null;
                          const selected = shown === "ticket" && selection?.id === id;
                          return (
                            <Activity key={id} mode={selected ? "visible" : "hidden"}>
                              <PanelBoundary
                                resetKeys={[project.id, id]}
                                hidden={covered || !selected}
                              >
                                <Suspense fallback={null}>
                                  <BoardDetail
                                    projectId={project.id}
                                    ticket={ticket}
                                    selection={selected ? selection : { id }}
                                    navigate={openBoardItem}
                                    leaveWorker={() => leaveWorker(id)}
                                    questions={questions}
                                    openQuestion={openQuestion}
                                    openSource={openQuoteAnchor}
                                    openSettings={settings}
                                    inactive={covered || !selected}
                                    forget={() => forgetTicket(id)}
                                    quote={quote}
                                  />
                                </Suspense>
                              </PanelBoundary>
                            </Activity>
                          );
                        })}
                        <Documents
                          project={project}
                          tabs={documents}
                          active={shown === "document" ? activeId : undefined}
                          dirty={dirty}
                          git={git}
                          pulse={pulse}
                          changes={changes}
                          openChange={openChange}
                          hidden={shown !== "document"}
                          inert={covered}
                          leave={leaveDocument}
                          close={closeTab}
                          back={back}
                          quote={quote}
                          ask={ask}
                          fileFocus={fileFocus}
                        >
                          {layout.mobile && !activeTab && explorer}
                        </Documents>
                      </div>
                      <div
                        className="summary-host pane"
                        hidden={!summary.active}
                        ref={summary.setHost}
                      />
                    </div>
                  </div>
                  <aside
                    className="chat pane"
                    id="workbench-chat"
                    aria-label={t("Router")}
                    inert={!rightVisible}
                    aria-hidden={!rightVisible || undefined}
                  >
                    <PanelBoundary resetKeys={[project.id]} hidden={!routerSeen}>
                      <Router
                        project={project}
                        enabled={!removed}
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
                        currentTurnRef={currentTurn}
                        openRecord={openRecord}
                        openSummary={openSummary}
                        openTasks={openTasks}
                        searchHistory={searchHistory}
                        openQuoteAnchor={openQuoteAnchor}
                        hidden={!routerSeen}
                        header={routerActions}
                        mobile={layout.mobile}
                        onJump={jumpToDate}
                        openModels={settings}
                        connectionError={error}
                        readiness={attention?.router}
                        missedSince={missedSince}
                      />
                    </PanelBoundary>
                    {readers.history && !removed && (
                      <ConversationHistory
                        projectId={project.id}
                        request={readers.history}
                        hidden={!historyActive || !rightVisible}
                        openMessage={openMessageRef}
                        openTicket={(id, workerId) => applyBoardSelection({ id, workerId })}
                        onClose={closeHistory}
                        quote={quote}
                        actions={
                          historyActive && (
                            <>
                              {waiting && (
                                <button
                                  type="button"
                                  className="router-pending"
                                  aria-label={t("{count} pending questions", {
                                    count: state?.counts.pendingQuestions ?? 1,
                                  })}
                                  onClick={() => openQuestion(waiting.id)}
                                >
                                  {t("To answer")} {state?.counts.pendingQuestions}
                                </button>
                              )}
                              <RouterTasksButton
                                projectId={project.id}
                                hidden={!rightVisible}
                                openTasks={openTasks}
                              />
                              {collapseChat}
                            </>
                          )
                        }
                      />
                    )}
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
              </SummaryContext>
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
            {(overlay === "palette" || overlay === "quick-open") && (
              <CommandPalette
                scope={overlay}
                changeScope={setOverlay}
                items={overlay === "palette" ? buildCommands() : []}
                tickets={{ projectId: project.id, command: commandForTicket }}
                searchHistory={removed ? undefined : searchHistory}
                files={{
                  projectId: project.id,
                  workspaces: project.workspaces,
                  openFiles,
                  openFile,
                  openAt: (file, line) =>
                    openQuoteAnchor({
                      kind: "file",
                      path: file.path,
                      workspace: file.workspace,
                      start: line,
                    }),
                  resolveFile,
                }}
                close={() => setOverlay(undefined)}
              />
            )}
          </RouterConversationProvider>
        </RichMarkdownProvider>
      </ReadingProvider>
    </ProjectStateProvider>
  );
}
