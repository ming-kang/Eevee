import {
  type EeveeMessageRef,
  formatEeveeRef,
  type ProjectId,
  type ProjectState,
  type ProjectSummary,
  type QuestionId,
  type ResolveProjectFileQuery,
  resolveWorkspaceIndex,
  type TicketId,
  type TicketSummary,
  type WorkspaceFile,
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
import { whereabouts, workspaceHint } from "./address.ts";
import { useAnnotations } from "./annotations.tsx";
import { api, useAction } from "./api.ts";
import { attentionBadge, attentionTitle } from "./attention.ts";
import { activeBoardWork, type BoardSelection, idlePhase, ticketAnchor } from "./board.ts";
import { BoardList } from "./board-list.tsx";
import { boardTicketGroups } from "./board-list-core.ts";
import { loadBoardOrder } from "./board-order.ts";
import { TicketStateIcon } from "./board-shared.tsx";
import { CenterTabs, type TicketTab } from "./center-tabs.tsx";
import { copyConversation } from "./copy-conversation.ts";
import { useDirtyDocuments, useDocumentLeave } from "./document-leave.tsx";
import {
  closeDocumentTab,
  closeOtherTabs,
  type DocumentTab,
  documentTabId,
  openDocumentTab,
  openTabsKey,
  parseOpenTabs,
  pruneDocumentTabs,
  rememberClosed,
  serializeOpenTabs,
  spotId,
  tabSpot,
} from "./document-tabs.ts";
import { Documents } from "./documents.tsx";
import {
  type BoardRef,
  type EeveeFileRef,
  eeveeFileToQuoteAnchor,
  type RouterFocus,
  resolveBoardRef,
  routerFocusKey,
} from "./eevee-links.ts";
import { FILE_SEARCH_ID, FileExplorer } from "./file-explorer.tsx";
import { CommandPalette, QuickOpen } from "./global-commands.tsx";
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
  ticketCommands,
} from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { RichMarkdownProvider } from "./markdown.tsx";
import { compactRouter } from "./message-composer.tsx";
import { navigation, ReadingProvider, useReading, useVisit } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import {
  type CenterView,
  chatPlace,
  type FileSpot,
  type MobileView,
  mobileView,
  type Place,
  START,
  screenOf,
  ticketPlace,
  UNPOINTED,
} from "./place.ts";
import { otherProjectsAttention, type ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { cleanupProjectClientState, getProjectIcon } from "./project-client.ts";
import { ProjectSignalsProvider, useProjectFeed } from "./project-events.tsx";
import { ProjectList } from "./project-list.tsx";
import { ProjectSwitcher } from "./project-switcher.tsx";
import { ticketsWaitingForUser } from "./question-transcript.ts";
import { type MessageFocus, quoteAnchorLabel as quoteAnchorText } from "./quote.ts";
import type { ReadinessAttention } from "./readiness-core.ts";
import { Router } from "./router.tsx";
import { RouterConversationProvider } from "./router-conversation.tsx";
import { SelectionProvider } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import { ariaShortcut, runShortcut, shortcutHint } from "./shortcuts.ts";
import { resolveSource, type SourceAnchor } from "./source-resolver.ts";
import { readStorage, writeStorage } from "./storage.ts";
import { showError, showToast } from "./toast.ts";
import { rowOnScreen } from "./transcript-position.ts";
import { useReplyReads, useReplyWatch } from "./use-reply-watch.ts";
import { useWorkbenchLayout } from "./workbench-layout.ts";
import { MobileNav } from "./workbench-mobile-nav.tsx";
import { ChatButton, Dividers, useWorkbenchPanes } from "./workbench-panes.tsx";
import { WorkbenchSidebar } from "./workbench-sidebar.tsx";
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
const documentPlace = (file?: FileSpot): Place => ({
  center: "document",
  surface: "center",
  file,
  selection: undefined,
});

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
  const { t } = useI18n();
  const [tree, setTree] = useState<{ editEntryId?: number; search?: string }>();
  const openTree = useCallback(() => setTree({}), []);
  const markMessage = useCallback((editEntryId: number) => setTree({ editEntryId }), []);
  const closeTree = useCallback(() => setTree(undefined), []);
  const [routerFocus, setRouterFocus] = useState<RouterFocus>();
  const [tabs, setTabs] = useState(() => parseOpenTabs(readStorage(openTabsKey(project.id))));
  const layout = useWorkbenchLayout();
  const { entry, place } = useVisit();
  const { selection, center, surface, fileFocus, folder: folderSpot } = place;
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
    ensureQuestion,
    questionStatus,
    isTicketGone,
  } = feed;
  const loaded = state !== undefined;
  useEffect(() => {
    if (!loaded) return;
    const workspaceIds = new Set(project.workspaces);
    setTabs((current) => pruneDocumentTabs(current, workspaceIds));
  }, [loaded, project.workspaces]);
  useEffect(() => {
    if (removed) return;
    writeStorage(openTabsKey(project.id), serializeOpenTabs(tabs));
  }, [project.id, tabs, removed]);
  const questions = removed ? EMPTY_QUESTIONS : (state?.questions ?? EMPTY_QUESTIONS);
  const tickets = state?.tickets ?? EMPTY_TICKETS;
  const waitingTickets = useMemo(() => ticketsWaitingForUser(questions), [questions]);
  const activeWork = useMemo(
    () => activeBoardWork(tickets, waitingTickets),
    [tickets, waitingTickets],
  );
  const detail = useMemo(
    () => selection && tickets.find((ticket) => ticket.id === selection.id),
    [selection, tickets],
  );
  const selectedId = selection?.id;
  const neighbors = useMemo(() => {
    if (!selectedId) return {};
    const { attention, active, drafts, aside, recent, earlier } = boardTicketGroups(
      tickets,
      questions,
      loadBoardOrder(project.id),
    );
    const row = [attention, active, drafts, aside, recent, earlier].flat();
    const index = row.findIndex(({ id }) => id === selectedId);
    return index < 0 ? {} : { previous: row[index - 1], next: row[index + 1] };
  }, [selectedId, tickets, questions, project.id]);
  const activeId = center === "document" ? spotId(project.workspaces, place.file) : undefined;
  const activeTab = tabs.documents.find((tab) => documentTabId(tab) === activeId);
  const shown: CenterView =
    center === "ticket" && selection
      ? "ticket"
      : center === "document" && (activeTab || layout.mobile)
        ? "document"
        : "board";
  const beneath = useRef<Exclude<CenterView, "ticket">>("board");
  useEffect(() => {
    if (center !== "ticket") beneath.current = center;
    setTabs((current) => {
      const next = {
        ...current,
        shown: center,
        file: activeId ?? current.file,
        ticket: center === "ticket" ? selection : current.ticket,
      };
      return next.shown === current.shown &&
        next.file === current.file &&
        next.ticket === current.ticket
        ? current
        : next;
    });
  }, [center, activeId, selection]);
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
    for (const item of tabs.documents) {
      const workspace = project.workspaces.indexOf(item.workspaceId);
      if (workspace >= 0) list.push({ ...item.file, workspace });
    }
    return list;
  }, [tabs.documents, project.workspaces]);

  const back = useCallback(() => {
    if (goBack()) return;
    update(({ center }) => ({
      selection: undefined,
      fileFocus: undefined,
      center: center === "ticket" ? beneath.current : center,
    }));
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
    enter({ ...START, selection: undefined });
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
      else if (next === "board") {
        if (!here && place.center === "ticket") enter({ surface: "center" });
        else showBoard();
      } else enter(documentPlace(here ? undefined : place.file));
    },
    [enter, openNav, openChat, showBoard],
  );

  const applyBoardSelection = useCallback(
    (selection: BoardSelection, push = true) => {
      if (push) enter(ticketPlace(selection));
      else update({ ...UNPOINTED, ...ticketPlace(selection) });
    },
    [enter],
  );

  const openBoardItem = useCallback(
    (next: BoardSelection, push = true) => {
      if (tickets.some((ticket) => ticket.id === next.id)) {
        applyBoardSelection(next, push);
        return;
      }
      const current = pending();
      void ensureTicket(next.id).then((found) => {
        if (!current()) return;
        if (!found) {
          if (isTicketGone(next.id)) showError("Ticket {message} no longer exists", next.id);
          else showError("Quoted source is unavailable", next.id);
          return;
        }
        applyBoardSelection(next, push);
      });
    },
    [tickets, applyBoardSelection, ensureTicket, isTicketGone],
  );

  const closeTicketTab = useCallback(() => {
    if (latest().center === "ticket")
      leave(
        { center: beneath.current, selection: undefined, surface: "center" },
        (place) => place.center === "ticket",
      );
    setTabs((current) => ({ ...current, ticket: undefined }));
  }, [leave]);

  const forgetTicket = useCallback(
    (id: TicketId) => {
      setTabs((current) =>
        current.ticket?.id === id ? { ...current, ticket: undefined } : current,
      );
      const here = (place: Place) => place.selection?.id === id;
      if (here(latest()))
        leave({ center: beneath.current, selection: undefined, surface: "center" }, here);
    },
    [leave],
  );

  const openBoardRef = useCallback(
    (ref: BoardRef) => {
      const current = pending();
      const unavailable = () => {
        if (current()) showError("Quoted source is unavailable", formatEeveeRef(ref));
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
    [projects, project.id, openBoardItem, select],
  );

  const seenTicket = useRef<TicketId>(undefined);
  useEffect(() => {
    if (!loaded || removed || !selection) return;
    const { id } = selection;
    if (tickets.some((ticket) => ticket.id === id)) {
      seenTicket.current = id;
      return;
    }
    let active = true;
    void ensureTicket(id).then((found) => {
      if (!active || found || !isTicketGone(id)) return;
      if (seenTicket.current === id) showToast("Ticket deleted");
      else showError("Ticket {message} no longer exists", id);
      forgetTicket(id);
    });
    return () => {
      active = false;
    };
  }, [loaded, removed, selection, tickets, isTicketGone, ensureTicket, forgetTicket]);

  const { worker } = place;
  useEffect(() => {
    if (!worker) return;
    let active = true;
    resolveBoardRef({ kind: "worker", ...worker }, project.id, api.getWorkerTicket).then(
      ({ selection }) => {
        if (active) update({ worker: undefined, ...ticketPlace(selection) });
      },
      () => {
        if (!active) return;
        showError("Worker {message} no longer exists", worker.workerId);
        update({ worker: undefined });
      },
    );
    return () => {
      active = false;
    };
  }, [worker, project.id]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      runShortcut(event, {
        sidebar: toggleNav,
        chat: toggleChat,
        files: browseFiles,
        board: showBoard,
        composer: askHere,
        focusMode: !layout.mobile && !layout.chatOverlays && layout.toggleFocus,
        router: visitDraft,
        history: !removed && openTree,
      });
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [
    toggleNav,
    toggleChat,
    browseFiles,
    showBoard,
    visitDraft,
    askHere,
    removed,
    openTree,
    layout.mobile,
    layout.chatOverlays,
    layout.toggleFocus,
  ]);

  const spotIn = useCallback(
    ({ workspace, path }: { readonly workspace: number; readonly path: string }): FileSpot => ({
      path,
      workspace: workspaceHint(project.workspaces, workspace),
    }),
    [project.workspaces],
  );
  const openDocument = useCallback(
    (file: WorkspaceFile) => {
      const { workspace, ...metadata } = file;
      const workspaceId = project.workspaces[workspace];
      if (!workspaceId) return false;
      setTabs((current) => openDocumentTab(current, { workspaceId, file: metadata }));
      return true;
    },
    [project.workspaces],
  );

  const openFile = useCallback(
    (file: WorkspaceFile) => {
      if (!openDocument(file)) return;
      enter(documentPlace(spotIn(file)));
    },
    [openDocument, enter, spotIn],
  );

  const showDocument = useCallback(
    (tab: DocumentTab) => enter(documentPlace(tabSpot(project.workspaces, tab))),
    [enter, project.workspaces],
  );

  const openFolder = useCallback(
    (target: { readonly workspace: number; readonly path: string }) => {
      const folder = spotIn(target);
      if (kind === "mobile") enter({ ...documentPlace(), folder });
      else if (layout.navOverlays) enter({ surface: "sidebar", folder });
      else {
        update({ folder });
        layout.openNav();
      }
    },
    [enter, kind, spotIn, layout.navOverlays, layout.openNav],
  );
  const folder = useMemo(() => {
    const workspace =
      folderSpot && resolveWorkspaceIndex(project.workspaces, folderSpot.workspace ?? "0");
    return workspace === undefined ? undefined : { workspace, path: folderSpot?.path ?? "" };
  }, [folderSpot, project.workspaces]);

  const resolveProjectFile = useCallback(
    (ref: ResolveProjectFileQuery) => api.resolveProjectFile(project.id, ref),
    [project.id],
  );

  const withoutFile = (): Partial<Place> => ({
    file: undefined,
    ...(kind !== "mobile" && { center: "board" }),
  });
  const revisitFile = (file: FileSpot, landing = false) => {
    const pointed = landing && Boolean(file.start || file.heading || file.diff);
    const id = spotId(project.workspaces, file);
    if (!pointed && tabs.documents.some((item) => documentTabId(item) === id)) return;
    const current = pending();
    resolveProjectFile({ path: file.path, workspace: file.workspace }).then(
      (found) => {
        if (!current()) return;
        if ("directory" in found) {
          update({
            ...withoutFile(),
            folder: spotIn(found.directory),
            ...(layout.navOverlays && { surface: "sidebar" }),
          });
          if (kind === "wide") layout.openNav();
          return;
        }
        const { path, workspace } = found.file;
        const { start, end, heading, diff } = file;
        openDocument(found.file);
        update({
          file: { ...file, ...spotIn(found.file) },
          ...(pointed && { fileFocus: { path, workspace, start, end, heading, diff } }),
        });
      },
      () => {
        if (!current()) return;
        showError("Can’t find {message}", file.path);
        leave(withoutFile());
      },
    );
  };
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
  const dirty = useDirtyDocuments(project.id);
  const openIds = useMemo(() => new Set(tabs.documents.map(documentTabId)), [tabs.documents]);
  const { leave: leaveDocument, confirm: confirmLeave } = useDocumentLeave(project.id, openIds);
  const walkedTab = useRef<string>(undefined);
  const openChange = useCallback(
    (file: WorkspaceFile, from?: string) => {
      const workspaceId = project.workspaces[file.workspace];
      if (workspaceId === undefined || !openDocument(file)) return;
      const id = documentTabId({ workspaceId, file });
      const opened = !openIds.has(id);
      const passed = from !== undefined && from === walkedTab.current && !dirty.has(from);
      if (passed && from !== id) setTabs((current) => closeDocumentTab(current, from).tabs);
      if (opened || passed) walkedTab.current = opened ? id : undefined;
      const { path, workspace } = file;
      const place = {
        ...documentPlace({ ...spotIn(file), diff: true }),
        fileFocus: { path, workspace, diff: true as const },
      };
      if (from === undefined) enter(place);
      else update(place);
    },
    [openDocument, project.workspaces, openIds, dirty, enter, spotIn],
  );
  const [closedTabs, setClosedTabs] = useState<readonly DocumentTab[]>([]);
  const rememberTabs = (closing: readonly DocumentTab[]) =>
    setClosedTabs((current) => rememberClosed(current, closing));
  const lastClosed = closedTabs.find(
    (tab) => !openIds.has(documentTabId(tab)) && project.workspaces.includes(tab.workspaceId),
  );
  const reopenTab = () => {
    if (!lastClosed) return;
    setTabs((current) => openDocumentTab(current, lastClosed));
    showDocument(lastClosed);
  };
  const closeOthers = (kept?: string) => {
    const keep = new Set([...dirty, ...(kept ? [kept] : [])]);
    const closing = tabs.documents.filter((tab) => !keep.has(documentTabId(tab)));
    const unsaved = tabs.documents.some(
      (tab) => documentTabId(tab) !== kept && dirty.has(documentTabId(tab)),
    );
    rememberTabs(closing);
    if (activeId && !keep.has(activeId)) {
      const next = tabs.documents.find((tab) => documentTabId(tab) === kept);
      if (next) showDocument(next);
      else showBoard();
    }
    setTabs((current) => closeOtherTabs(current, keep));
    if (unsaved) showToast("Tabs with unsaved changes stay open");
  };
  const closeDocumentNow = useRef<(id: string) => void>(() => {});
  closeDocumentNow.current = (id: string) => {
    rememberTabs(tabs.documents.filter((tab) => documentTabId(tab) === id));
    const { tabs: rest, next } = closeDocumentTab(tabs, id);
    const here = ({ center, file }: Place) =>
      center === "document" && spotId(project.workspaces, file) === id;
    if (here(latest()))
      leave(
        next
          ? documentPlace(tabSpot(project.workspaces, next))
          : { ...withoutFile(), surface: "center" },
        here,
      );
    setTabs(rest);
  };
  const requestClose = useCallback(
    (id: string, name: string) =>
      leaveDocument({ id, name, proceed: () => closeDocumentNow.current(id) }),
    [leaveDocument],
  );
  const openMessageRef = useCallback(
    (ref: MessageFocus | EeveeMessageRef) => openRouterFocus(ref),
    [openRouterFocus],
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
          case "unavailable": {
            const gone =
              anchor.kind === "file" && anchor.diff
                ? findProjectChange(anchor.path, anchor.workspace)
                : undefined;
            if (gone) openChange(gone.file);
            else if (anchor.kind === "file") showError("Can’t find {message}", anchor.path);
            else showError("Quoted source is unavailable", quoteAnchorText(anchor));
            return;
          }
          case "router":
            openMessageRef(target.focus);
            return;
          case "board":
            if (target.changed) showToast("Requirements changed since this annotation.");
            applyBoardSelection(target.selection);
            return;
          case "directory":
            openFolder(target);
            return;
          case "file":
            if (!openDocument(target.file)) {
              showError("Quoted source is unavailable", quoteAnchorText(anchor));
              return;
            }
            enter({
              ...documentPlace({
                ...spotIn(target.file),
                start: target.focus.start,
                end: target.focus.end,
                heading: target.focus.heading,
                diff: target.focus.diff,
              }),
              fileFocus: target.focus,
            });
        }
      });
    },
    [
      resolveProjectFile,
      project.id,
      tickets,
      ensureTicket,
      enter,
      spotIn,
      openMessageRef,
      applyBoardSelection,
      openDocument,
      openFolder,
      openChange,
      findProjectChange,
    ],
  );

  const ticketCommand = (ticket: TicketSummary): Command => {
    const { id, title, status } = ticket;
    return {
      id: `ticket:${id}`,
      ticketId: id,
      group: t("Tickets"),
      label: title,
      detail: id,
      icon: (
        <TicketStateIcon
          status={status}
          waitingForUser={waitingTickets.has(id)}
          phase={idlePhase(ticket)}
          spoken
        />
      ),
      run: () => openBoardItem({ id }),
    };
  };
  const buildCommands = (): Command[] => [
    {
      id: "quick-open",
      group: t("Navigate"),
      label: t("Quick open"),
      shortcut: "quickOpen",
      keywords: "quick open file go to",
      run: () => setOverlay("quick-open"),
    },
    ...(
      [
        ["Router", "router", visitDraft],
        ["Files", "files", browseFiles],
        ["Board", "board", showBoard],
      ] as const
    ).map(([key, shortcut, run]) => ({
      id: key,
      group: t("Navigate"),
      label: t(key),
      shortcut,
      keywords: key,
      run,
    })),
    {
      id: "history-tree",
      group: t("Navigate"),
      label: t("History tree"),
      shortcut: "history",
      keywords: "open history tree mark bookmark 历史树 标记",
      run: openTree,
    },
    ...(lastClosed
      ? [
          {
            id: "reopen-tab",
            group: t("Navigate"),
            label: t("Reopen closed tab"),
            detail: lastClosed.file.name,
            keywords: "reopen closed tab document 恢复 标签",
            run: reopenTab,
          },
        ]
      : []),
    ...ticketCommands(tickets, waitingTickets, ticketCommand),
    ...projects
      .filter(({ id }) => id !== project.id)
      .map((item) => ({
        id: `project:${item.id}`,
        group: t("Projects"),
        label: item.title,
        keywords: "switch project 项目",
        icon: <ProjectAvatar icon={getProjectIcon(item.id)} />,
        run: () => select(item.id),
      })),
    compactConversationCommand(t, () => {
      if (action.busy || removed) return;
      openChat();
      void action.run(() => compactRouter(project.id));
    }),
    {
      id: "copy-conversation",
      group: t("Router"),
      label: t("Copy conversation as Markdown"),
      keywords: "copy conversation export markdown 复制 对话 导出",
      run: () => void copyConversation((options) => api.listRouterEntries(project.id, options), t),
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
      shortcut: "sidebar",
      keywords: "Toggle sidebar",
      run: toggleNav,
    },
    {
      id: "chat",
      group: t("Layout"),
      label: t("Toggle chat"),
      shortcut: "chat",
      keywords: "Toggle chat Router",
      run: toggleChat,
    },
    ...(layout.mobile || layout.chatOverlays
      ? []
      : [
          {
            id: "focus-mode",
            group: t("Layout"),
            label: t("Focus mode"),
            shortcut: "focusMode" as const,
            keywords: "focus zen distraction free 专注 收起",
            run: layout.toggleFocus,
          },
        ]),
    ...appearance.map((command) => ({ ...command, searchOnly: true })),
    ...settingsCommands(t, settings),
    {
      id: "project-settings",
      group: t("Settings"),
      label: t("Project settings"),
      shortcut: "projectSettings",
      keywords: "Open Project Settings",
      run: () => edit(),
    },
    {
      id: "shortcuts",
      group: t("Settings"),
      label: t("Keyboard shortcuts"),
      shortcut: "shortcuts",
      keywords: "Keyboard shortcuts",
      run: () => setOverlay("shortcuts"),
    },
  ];

  const projectIcon = getProjectIcon(project.id);
  const pageName = (() => {
    switch (whereabouts(place)) {
      case "ticket":
        return tickets.find(({ id }) => id === selection?.id)?.title ?? selection?.id;
      case "files":
        return place.file?.path.split("/").at(-1) ?? t("Documents");
      case "board":
        return t("Board");
      default:
        return undefined;
    }
  })();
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
  const { ticket: tabbedTicket } = tabs;
  const ticketTab = useMemo<TicketTab | undefined>(() => {
    if (!tabbedTicket) return;
    const summary = tickets.find(({ id }) => id === tabbedTicket.id);
    return {
      title: summary?.title ?? tabbedTicket.id,
      icon: summary && (
        <TicketStateIcon
          status={summary.status}
          waitingForUser={waitingTickets.has(summary.id)}
          phase={idlePhase(summary)}
          spoken
        />
      ),
      open: () => openBoardItem(tabbedTicket),
      close: closeTicketTab,
    };
  }, [tabbedTicket, tickets, waitingTickets, openBoardItem, closeTicketTab]);
  const activeFile = useMemo(() => {
    const workspace = activeTab ? project.workspaces.indexOf(activeTab.workspaceId) : -1;
    return activeTab && workspace >= 0 ? { workspace, path: activeTab.file.path } : undefined;
  }, [activeTab, project.workspaces]);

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
      resolveFile: resolveProjectFile,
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
      resolveProjectFile,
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
      documents={tabs.documents}
      active={activeTab && activeId}
      dirty={dirty}
      ticket={layout.mobile ? undefined : ticketTab}
      browse={layout.mobile ? browseFiles : undefined}
      openDocument={showDocument}
      closeDocument={requestClose}
      closeOthers={closeOthers}
      reopen={lastClosed && reopenTab}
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
    <ProjectSignalsProvider value={feed.subscribe}>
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
                  <Documents
                    project={project}
                    tabs={tabs.documents}
                    active={activeTab && activeId}
                    dirty={dirty}
                    git={git}
                    pulse={pulse}
                    changes={changes}
                    openChange={openChange}
                    hidden={shown !== "document"}
                    inert={covered}
                    leave={leaveDocument}
                    close={requestClose}
                    back={back}
                    quote={quote}
                    ask={ask}
                    fileFocus={fileFocus}
                  >
                    {layout.mobile && !activeTab && explorer}
                  </Documents>
                  {shown === "ticket" && selection && detail && (
                    <PanelBoundary resetKeys={[project.id, selection.id]} hidden={covered}>
                      <Suspense fallback={null}>
                        <BoardDetail
                          key={selection.id}
                          projectId={project.id}
                          ticket={detail}
                          selection={selection}
                          navigate={openBoardItem}
                          questions={questions}
                          openQuestion={openQuestion}
                          openSource={openQuoteAnchor}
                          continueWork={ask}
                          openSettings={settings}
                          inactive={covered}
                          close={back}
                          forget={() => forgetTicket(selection.id)}
                          neighbors={neighbors}
                          quote={quote}
                        />
                      </Suspense>
                    </PanelBoundary>
                  )}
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
                        questionStatus={questionStatus}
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
                  tickets={{ projectId: project.id, command: ticketCommand }}
                  searchHistory={removed ? undefined : (search) => setTree({ search })}
                  close={() => setOverlay(undefined)}
                />
              )}
              {overlay === "quick-open" && (
                <QuickOpen
                  projectId={project.id}
                  openFiles={openFiles}
                  openFile={openFile}
                  openAt={(file, line) =>
                    openQuoteAnchor({
                      kind: "file",
                      path: file.path,
                      workspace: project.workspaces[file.workspace],
                      start: line,
                    })
                  }
                  resolveFile={resolveProjectFile}
                  close={() => setOverlay(undefined)}
                />
              )}
            </RouterConversationProvider>
          </RichMarkdownProvider>
        </ChangesContext>
      </ReadingProvider>
    </ProjectSignalsProvider>
  );
}
