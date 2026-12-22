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
import { ListTree, PanelLeftOpen, PanelRightOpen, Plus, Search } from "lucide-react";
import {
  type CSSProperties,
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
import { useEscapeLayer } from "./escape-stack.ts";
import { FILE_SEARCH_ID, FileExplorer } from "./file-explorer.tsx";
import { CommandPalette, QuickOpen } from "./global-commands.tsx";
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
  shortcutHint,
  ticketCommands,
} from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { Inspector } from "./inspector.tsx";
import { INSPECTOR_MIN, NAV_MIN } from "./layout.ts";
import { lazyPart } from "./lazy-part.ts";
import { RichMarkdownProvider } from "./markdown.tsx";
import { compactRouter } from "./message-composer.tsx";
import { navigation, ReadingProvider, useReading, useVisit } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import {
  type CenterView,
  dockedTicket,
  type FileSpot,
  type MobileView,
  mobileView,
  type Place,
  routerPlace,
  screenOf,
  UNPOINTED,
} from "./place.ts";
import { otherProjectsAttention, type ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { cleanupProjectClientState, getProjectIcon } from "./project-client.ts";
import { ProjectSignalsProvider, useProjectFeed } from "./project-events.tsx";
import { ProjectList } from "./project-list.tsx";
import { ProjectSwitcher } from "./project-switcher.tsx";
import { ticketsWaitingForUser } from "./question-transcript.ts";
import {
  type Annotation,
  type MessageFocus,
  quoteAnchorLabel as quoteAnchorText,
} from "./quote.ts";
import type { ReadinessAttention } from "./readiness-core.ts";
import { Router } from "./router.tsx";
import { RouterConversationProvider } from "./router-conversation.tsx";
import { Sash } from "./sash.tsx";
import type { SettingsSection } from "./settings.tsx";
import { resolveSource, type SourceAnchor } from "./source-resolver.ts";
import { readStorage, writeStorage } from "./storage.ts";
import { showError, showToast } from "./toast.tsx";
import { rowOnScreen } from "./transcript-position.ts";
import { useReplyReads, useReplyWatch } from "./use-reply-watch.ts";
import { useWorkbenchLayout } from "./workbench-layout.ts";
import { MobileNav } from "./workbench-mobile-nav.tsx";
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
const documentPlace = ({ center }: Place, file?: FileSpot): Partial<Place> => ({
  center: "document",
  surface: "center",
  file,
  ...(center === "ticket" && { selection: undefined }),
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
  const reading = useReading({ inspectorClosed: layout.inspectorClosed });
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
        kind === "compact" && from.surface === "sidebar" && !next.message && !next.fileFocus;
      if (stays || picked) update(next);
      else navigation.go(patch);
    },
    [kind],
  );
  const enteredCompact = useEffectEvent(() => {
    if (kind === "compact" && latest().surface === "sidebar") update({ surface: "center" });
  });
  useLayoutEffect(() => {
    void kind;
    enteredCompact();
  }, [kind]);
  const leave = useCallback(
    (patch: Partial<Place>, inside?: (place: Place) => boolean) =>
      navigation.leave(
        { ...UNPOINTED, ...patch },
        { inside, same: (a, b) => screenOf(a, kind) === screenOf(b, kind) },
      ),
    [kind],
  );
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
  const detailExpanded = Boolean(detail && center === "ticket");
  const detailDocked = Boolean(detail && center !== "ticket");
  const activeId = center === "document" ? spotId(project.workspaces, place.file) : undefined;
  const activeTab = tabs.documents.find((tab) => documentTabId(tab) === activeId);
  const shown: CenterView = detailExpanded
    ? "ticket"
    : center === "document" && (activeTab || layout.mobile)
      ? "document"
      : "router";
  const split = layout.split && shown !== "router";
  const beneath = useRef<Exclude<CenterView, "ticket">>("router");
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
  const drawer =
    kind === "compact" && surface === "sidebar"
      ? "left"
      : layout.boardOverlays && surface === "inspector"
        ? "right"
        : undefined;
  const covered = drawer !== undefined;
  const navClosed = kind === "compact" ? drawer !== "left" : layout.navClosed;
  const inspectorClosed = layout.boardOverlays ? drawer !== "right" : layout.inspectorClosed;
  const routerHidden = shown !== "router" && !split;
  const routerSeen = !routerHidden && !covered && (!layout.mobile || surface === "center");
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

  useLayoutEffect(() => {
    void navClosed;
    void inspectorClosed;
    void kind;
    if (!nextFocus.current) return;
    const controls = shell.current?.querySelectorAll<HTMLButtonElement>(
      `[data-pane-control="${nextFocus.current}"]`,
    );
    Array.from(controls ?? [])
      .find((control) => control.getClientRects().length > 0)
      ?.focus();
    nextFocus.current = null;
  }, [navClosed, inspectorClosed, kind]);

  const openNav = useCallback(() => {
    if (kind === "compact") enter({ surface: "sidebar" });
    else layout.openNav();
  }, [enter, kind, layout.openNav]);

  const closeNav = useCallback(() => {
    if (kind === "compact") leave({ surface: "center" }, (place) => place.surface === "sidebar");
    else layout.closeNav();
  }, [leave, kind, layout.closeNav]);

  const dismissNav = useCallback(() => {
    nextFocus.current = "left-open";
    closeNav();
  }, [closeNav]);

  const closeInspector = useCallback(() => {
    if (layout.boardOverlays) {
      leave({ surface: "center" }, (place) => place.surface === "inspector");
      return;
    }
    update({ surface: "center" });
    layout.closeInspector();
  }, [leave, layout.boardOverlays, layout.closeInspector]);

  const dismissInspector = useCallback(() => {
    nextFocus.current = "right-open";
    closeInspector();
  }, [closeInspector]);

  const reopenInspector = useCallback(() => {
    if (layout.boardOverlays) enter({ surface: "inspector" });
    else update({ surface: "inspector" });
    layout.openInspector();
  }, [enter, layout.boardOverlays, layout.openInspector]);

  const togglePane = useCallback(
    (inspector: boolean, target?: EventTarget | null) => {
      if (layout.mobile) {
        const next = inspector ? "inspector" : "sidebar";
        if (latest().surface === next) leave({ surface: "center" });
        else enter({ surface: next });
      } else if (inspector) {
        if (inspectorClosed) {
          if (layout.boardOverlays) nextFocus.current = "right-close";
          reopenInspector();
        } else if (
          layout.boardOverlays ||
          (target instanceof Element &&
            target.closest(".inspector, .board-detail[data-expanded='false']"))
        ) {
          dismissInspector();
        } else closeInspector();
      } else if (navClosed) {
        if (kind === "compact") nextFocus.current = "left-close";
        openNav();
      } else if (kind === "compact" || (target instanceof Element && target.closest(".sidebar"))) {
        dismissNav();
      } else closeNav();
    },
    [
      kind,
      layout.mobile,
      layout.boardOverlays,
      enter,
      leave,
      inspectorClosed,
      reopenInspector,
      closeInspector,
      dismissInspector,
      navClosed,
      openNav,
      closeNav,
      dismissNav,
    ],
  );

  const back = useCallback(() => {
    if (goBack()) return;
    update(({ center }) => ({
      selection: undefined,
      fileFocus: undefined,
      center: center === "ticket" ? beneath.current : center,
    }));
  }, []);

  const showRouter = useCallback(() => enter(routerPlace(latest())), [enter]);

  const visitDraft = useCallback(() => {
    if (!routerSeen) showRouter();
    requestAnimationFrame(() =>
      shell.current?.querySelector<HTMLTextAreaElement>("#routerMessage")?.focus(),
    );
  }, [routerSeen, showRouter]);
  const { quote, add, prompt } = useAnnotations(project.id, visitDraft);
  const addDraft = useCallback(
    (item: Annotation) => {
      const added = add(item) !== undefined;
      showToast(added ? "Added to draft" : "Draft busy. Try again in a moment.");
      return added;
    },
    [add],
  );
  const askHere = useCallback(() => {
    const asks = shell.current?.querySelectorAll<HTMLElement>("[data-ask-document]") ?? [];
    const visible = Array.from(asks).find((button) => button.getClientRects().length > 0);
    if (visible && !split) visible.click();
    else visitDraft();
  }, [split, visitDraft]);
  const continueWork = useCallback(
    (item: Annotation) => {
      if (add(item)) visitDraft();
      else showError("Draft busy. Try again in a moment.");
    },
    [add, visitDraft],
  );

  const openRouterFocus = useCallback(
    (focus: RouterFocus) => {
      pending();
      const place = latest();
      const transcript = shell.current?.querySelector(".center");
      if (!routerSeen || !transcript || !rowOnScreen(transcript, routerFocusKey(focus)))
        navigation.go({ ...routerPlace(place), message: focus });
      setRouterFocus(focus);
    },
    [routerSeen],
  );

  const openQuestion = useCallback(
    (id: QuestionId) => openRouterFocus({ kind: "question", id }),
    [openRouterFocus],
  );

  const showBoard = useCallback(() => {
    const place = latest();
    const patch: Partial<Place> = {
      ...UNPOINTED,
      surface: "inspector",
      ...(dockedTicket(place) && { selection: undefined }),
      ...(kind === "mobile" && { selection: undefined, center: beneath.current }),
    };
    if (kind === "wide" && !dockedTicket(place)) update({ surface: "inspector" });
    else enter(patch);
    if (layout.boardOverlays && inspectorClosed) nextFocus.current = "right-close";
    layout.openInspector();
  }, [enter, kind, inspectorClosed, layout.boardOverlays, layout.openInspector]);

  const showActiveWork = useCallback(() => {
    showBoard();
    requestAnimationFrame(() =>
      shell.current
        ?.querySelector(".board-list-section[data-active]")
        ?.scrollIntoView({ block: "start" }),
    );
  }, [showBoard]);

  const browseFiles = useCallback(() => {
    if (kind === "mobile") enter(documentPlace(latest()));
    else {
      if (latest().surface === "inspector" && kind === "drawer") enter({ surface: "center" });
      openNav();
    }
    requestAnimationFrame(() => document.getElementById(FILE_SEARCH_ID)?.focus());
  }, [enter, kind, openNav]);

  const openMobileView = useCallback(
    (next: MobileView) => {
      const place = latest();
      const here = mobileView(place) === next;
      if (next === "conversation") showRouter();
      else if (next === "projects") enter({ surface: "sidebar" });
      else if (next === "board") {
        if (here) showBoard();
        else enter({ surface: "inspector" });
      } else enter(documentPlace(place, here ? undefined : place.file));
    },
    [enter, showRouter, showBoard],
  );

  const applyBoardSelection = useCallback(
    (selection: BoardSelection, expand?: boolean, push = true) => {
      const { center } = latest();
      const wide = kind !== "mobile" && (expand ?? center === "ticket");
      const changes: Partial<Place> = wide
        ? { selection, center: "ticket", surface: "center" }
        : {
            selection,
            center: center === "ticket" ? beneath.current : center,
            surface: "inspector",
          };
      if (push) enter(changes);
      else update(changes);
      if (!wide) layout.openInspector();
    },
    [kind, enter, layout.openInspector],
  );

  const openBoardItem = useCallback(
    (next: BoardSelection, expand?: boolean, push = true) => {
      if (tickets.some((ticket) => ticket.id === next.id)) {
        applyBoardSelection(next, expand, push);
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
        applyBoardSelection(next, expand, push);
      });
    },
    [tickets, applyBoardSelection, ensureTicket, isTicketGone],
  );

  const togglePlacement = useCallback(() => {
    if (latest().center === "ticket") {
      leave({ center: beneath.current, surface: "inspector" });
      setTabs((current) => ({ ...current, ticket: undefined }));
      layout.openInspector();
    } else enter({ center: "ticket", surface: "center" });
  }, [enter, leave, layout.openInspector]);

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
      const { center } = latest();
      if (!here(latest())) return;
      if (center === "ticket") leave({ center: beneath.current, selection: undefined }, here);
      else leave({ selection: undefined, surface: "inspector" }, here);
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
        if (active) update({ worker: undefined, selection });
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
        browseFiles();
      } else if (mod && !event.altKey && event.shiftKey && (key === "b" || event.code === "KeyB")) {
        event.preventDefault();
        showBoard();
      } else if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "i" || event.code === "KeyI")
      ) {
        event.preventDefault();
        askHere();
      } else if (mod && !event.altKey && !event.shiftKey && key === "." && !layout.mobile) {
        event.preventDefault();
        layout.toggleFocus();
      } else if (event.altKey && !mod && !event.shiftKey) {
        if (event.code === "Digit1") {
          event.preventDefault();
          showRouter();
        } else if (event.code === "Digit2") {
          event.preventDefault();
          showBoard();
        } else if (event.code === "Digit3" && !removed) {
          event.preventDefault();
          openTree();
        }
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [
    togglePane,
    browseFiles,
    showBoard,
    showRouter,
    askHere,
    removed,
    openTree,
    layout.mobile,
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
      enter(documentPlace(latest(), spotIn(file)));
    },
    [openDocument, enter, spotIn],
  );

  const showDocument = useCallback(
    (tab: DocumentTab) => enter(documentPlace(latest(), tabSpot(project.workspaces, tab))),
    [enter, project.workspaces],
  );

  const openFolder = useCallback(
    (target: { readonly workspace: number; readonly path: string }) => {
      const folder = spotIn(target);
      if (kind === "mobile") enter({ ...documentPlace(latest()), folder });
      else if (kind === "compact") enter({ surface: "sidebar", folder });
      else {
        update({ folder });
        layout.openNav();
      }
    },
    [enter, kind, spotIn, layout.openNav],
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
    ...(kind !== "mobile" && { center: "router" }),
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
            ...(kind === "compact" && { surface: "sidebar" }),
          });
          if (kind !== "compact") layout.openNav();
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
    if (!returning && !landing) return;
    if (frame?.inspectorClosed) layout.closeInspector();
    else if (frame || surface === "inspector") layout.openInspector();
    if (!returning && place.message) setRouterFocus(place.message);
    if (center === "document" && place.file) revisitFile(place.file, landing);
  });
  useLayoutEffect(() => {
    void entry;
    arrive();
  }, [entry]);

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
        ...documentPlace(latest(), { ...spotIn(file), diff: true }),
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
    if (activeId && !keep.has(activeId)) showRouter();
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
          ? { ...documentPlace(latest(), tabSpot(project.workspaces, next)) }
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
              ...documentPlace(latest(), {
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
      label: t("Quick open file"),
      keys: "Mod+P",
      keywords: "quick open file go to",
      run: () => setOverlay("quick-open"),
    },
    ...(
      [
        ["Router", "Alt+1", showRouter],
        ["Files", "Mod+Shift+E", browseFiles],
        ["Board", "Mod+Shift+B", showBoard],
      ] as const
    ).map(([key, keys, run]) => ({
      id: key,
      group: t("Navigate"),
      label: t(key),
      keys,
      keywords: key,
      run,
    })),
    {
      id: "history-tree",
      group: t("Navigate"),
      label: t("Open history tree"),
      keys: "Alt+3",
      keywords: "history tree mark bookmark 历史树 标记",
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
      showRouter();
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
    ...(layout.mobile
      ? []
      : [
          {
            id: "focus-mode",
            group: t("Layout"),
            label: t("Focus mode"),
            keys: "Mod+.",
            keywords: "focus zen distraction free 专注 收起",
            run: layout.toggleFocus,
          },
        ]),
    ...(layout.canSplit && shown !== "router"
      ? [
          {
            id: "split",
            group: t("Layout"),
            label: t("Show Router alongside"),
            keywords: "split Router side by side 并排 分栏",
            run: layout.toggleSplit,
          },
        ]
      : []),
    ...appearance.map((command) => ({ ...command, searchOnly: true })),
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

  useEscapeLayer(covered, drawer === "left" ? dismissNav : dismissInspector);
  const detailInactive = layout.mobile
    ? surface !== (detailExpanded ? "center" : "inspector")
    : detailExpanded
      ? covered
      : inspectorClosed;
  useEscapeLayer(detailDocked && !detailInactive, back);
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
  const findInRouter = useRef<() => void>(null);
  const routerActions = useMemo(
    () => (
      <>
        {activeWork && (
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
        )}
        <button
          type="button"
          className="icon"
          aria-label={t("Find in conversation")}
          title={shortcutHint(t("Find in conversation"), "Mod+F")}
          onClick={() => findInRouter.current?.()}
        >
          <Search />
        </button>
        {!removed && (
          <button
            type="button"
            className="icon"
            aria-haspopup="dialog"
            aria-keyshortcuts="Alt+3"
            aria-label={t("Open history tree")}
            title={shortcutHint(t("Open history tree"), "Alt+3")}
            onClick={openTree}
          >
            <ListTree />
          </button>
        )}
      </>
    ),
    [activeWork, openBoardItem, showActiveWork, openTree, removed, t],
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
      open: () => openBoardItem(tabbedTicket, true),
      close: closeTicketTab,
    };
  }, [tabbedTicket, tickets, waitingTickets, openBoardItem, closeTicketTab]);
  const activeFile = useMemo(() => {
    const workspace = activeTab ? project.workspaces.indexOf(activeTab.workspaceId) : -1;
    return activeTab && workspace >= 0 ? { workspace, path: activeTab.file.path } : undefined;
  }, [activeTab, project.workspaces]);

  const navButton = useMemo(() => {
    if (!navClosed) return;
    const notes = otherProjects?.labels.map((label) => t(label)) ?? [];
    return (
      <button
        type="button"
        className="icon"
        data-pane-control="left-open"
        aria-label={[t("Expand sidebar"), ...notes].join(" · ")}
        title={[shortcutHint(t("Expand sidebar"), "Mod+B"), ...notes].join("\n")}
        aria-controls="workbench-sidebar"
        onClick={() => {
          nextFocus.current = "left-close";
          openNav();
        }}
      >
        <PanelLeftOpen />
        {otherProjects && (
          <span className="attention-dot" data-tone={otherProjects.tone} aria-hidden="true" />
        )}
      </button>
    );
  }, [navClosed, openNav, otherProjects, t]);
  const inspectorButton = useMemo(
    () =>
      inspectorClosed ? (
        <button
          type="button"
          className="icon"
          data-pane-control="right-open"
          aria-label={t("Open inspector")}
          title={shortcutHint(t("Open inspector"), "Mod+Alt+B")}
          aria-controls="workbench-inspector"
          onClick={() => {
            nextFocus.current = "right-close";
            reopenInspector();
          }}
        >
          <PanelRightOpen />
        </button>
      ) : undefined,
    [inspectorClosed, reopenInspector, t],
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
      shown={shown}
      split={split}
      toggleSplit={layout.canSplit && shown !== "router" ? layout.toggleSplit : undefined}
      documents={tabs.documents}
      active={activeTab && activeId}
      dirty={dirty}
      ticket={layout.mobile ? undefined : ticketTab}
      pendingQuestions={state?.counts.pendingQuestions ?? 0}
      unreadReply={unreadReply}
      openRouter={layout.mobile ? undefined : showRouter}
      browse={layout.mobile ? browseFiles : undefined}
      openDocument={showDocument}
      closeDocument={requestClose}
      closeOthers={closeOthers}
      reopen={lastClosed && reopenTab}
      inert={covered}
      start={navButton}
      actions={!layout.mobile && !routerHidden && routerActions}
      end={inspectorButton}
    />
  );

  return (
    <ProjectSignalsProvider value={feed.subscribe}>
      <ReadingProvider value={reading}>
        <ChangesContext value={findProjectChange}>
          <RichMarkdownProvider value={richMarkdown}>
            <RouterConversationProvider projectId={project.id} enabled={!removed}>
              <main
                ref={shell}
                className="workbench"
                data-surface={surface}
                data-shown={shown}
                data-split={split}
                data-nav-closed={navClosed}
                data-inspector-closed={inspectorClosed}
                data-resizing={layout.resizing}
                style={
                  {
                    "--nav-width": `${layout.nav}px`,
                    "--inspector-width": `${layout.inspector}px`,
                    "--nav-drawer-width": `${layout.navDrawerWidth}px`,
                    "--board-drawer-width": `${layout.boardDrawerWidth}px`,
                  } as CSSProperties
                }
              >
                {!(layout.mobile && surface === "center" && shown === "router") && (
                  <h1 className="sr-only">{project.title}</h1>
                )}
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
                      : routerHidden || layout.mobile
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
                      select={(id) => (id === project.id ? showRouter() : select(id))}
                      edit={() => edit()}
                    />
                  ) : (
                    explorer
                  )}
                </WorkbenchSidebar>
                {tabStrip}
                <div className="center pane" hidden={routerHidden} inert={covered}>
                  <PanelBoundary resetKeys={[project.id]} hidden={routerHidden}>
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
                      hidden={routerHidden}
                      header={layout.mobile ? routerActions : undefined}
                      findRef={findInRouter}
                      openModels={settings}
                      connectionError={error}
                      readiness={attention?.router}
                      missedSince={missedSince}
                    />
                  </PanelBoundary>
                </div>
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
                  browse={browseFiles}
                  back={back}
                  quote={quote}
                  addDraft={addDraft}
                  fileFocus={fileFocus}
                >
                  {layout.mobile && !activeTab && explorer}
                </Documents>
                <PanelBoundary resetKeys={[project.id]}>
                  <Inspector
                    projectId={project.id}
                    tickets={tickets}
                    counts={state?.counts}
                    questions={questions}
                    ticketsHistory={ticketsHistory}
                    openQuestion={openQuestion}
                    askAbout={(ticket) => quote(ticket.title, ticketAnchor(ticket))}
                    visitDraft={visitDraft}
                    selection={selection}
                    covered={detailDocked}
                    openBoardItem={openBoardItem}
                    closed={inspectorClosed}
                    close={layout.mobile ? undefined : dismissInspector}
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
                        ticket={detail}
                        expanded={detailExpanded}
                        selection={selection}
                        navigate={openBoardItem}
                        questions={questions}
                        openQuestion={openQuestion}
                        openSource={openQuoteAnchor}
                        continueWork={continueWork}
                        openSettings={settings}
                        inactive={detailInactive}
                        close={back}
                        forget={() => forgetTicket(selection.id)}
                        neighbors={neighbors}
                        togglePlacement={togglePlacement}
                        quote={quote}
                      />
                    </Suspense>
                  </PanelBoundary>
                )}
                {drawer && (
                  <button
                    type="button"
                    className="drawer-backdrop"
                    aria-label={t(drawer === "left" ? "Collapse sidebar" : "Dismiss inspector")}
                    tabIndex={-1}
                    onClick={drawer === "left" ? dismissNav : dismissInspector}
                  />
                )}
                {!layout.mobile && !navClosed && !drawer && (
                  <Sash
                    side="left"
                    label={t("Resize sidebar")}
                    controls="workbench-sidebar"
                    min={NAV_MIN}
                    max={layout.navMax}
                    width={layout.nav}
                    preview={layout.previewNav}
                    commit={layout.commitNav}
                    reset={layout.resetNav}
                    stop={layout.stopResize}
                  />
                )}
                {kind === "wide" && !inspectorClosed && (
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
              {prompt}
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
