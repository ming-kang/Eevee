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
import { PanelLeftOpen, PanelRightOpen } from "lucide-react";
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
import { activeBoardWork, type BoardSelection } from "./board.ts";
import { TicketStateIcon } from "./board-shared.tsx";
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
  type RouterFocus,
  resolveBoardRef,
  routerFocusKey,
} from "./eevee-links.ts";
import { useEscapeLayer } from "./escape-stack.ts";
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
  type FileSpot,
  type InspectorTab,
  type LayoutKind,
  type MobileView,
  mobileView,
  type Place,
  screenOf,
  showsDocuments,
  UNPOINTED,
} from "./place.ts";
import { otherProjectsAttention, type ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { cleanupProjectClientState, getProjectIcon } from "./project-client.ts";
import { ProjectSignalsProvider, useProjectFeed } from "./project-events.tsx";
import { ticketsWaitingForUser } from "./question-transcript.ts";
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
import { rowOnScreen } from "./transcript-position.ts";
import { useWorkbenchLayout } from "./workbench-layout.ts";
import { MobileNav } from "./workbench-mobile-nav.tsx";
import { WorkbenchSidebar } from "./workbench-sidebar.tsx";

const HistoryTree = lazyPart(() => import("./history-tree.tsx"));
const BoardDetail = lazyPart(() =>
  import("./board-detail.tsx").then((m) => ({ default: m.BoardDetail })),
);

const EMPTY_QUESTIONS: ProjectState["questions"] = [];
const EMPTY_TICKETS: ProjectState["tickets"] = [];

export type Overlay = "palette" | "quick-open" | "shortcuts";

const { update, back: goBack, pending } = navigation;
const latest = () => navigation.current.place;
const sameFile = (a: FileSpot | undefined, b: FileSpot | undefined) =>
  a?.path === b?.path && a?.workspace === b?.workspace;
const routerPlace = ({ expanded, selection }: Place): Partial<Place> => ({
  expanded: false,
  surface: "center",
  ...(expanded && selection && { selection: undefined }),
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
  const [tree, setTree] = useState<{ editEntryId?: number }>();
  const openTree = useCallback(() => setTree({}), []);
  const markMessage = useCallback((editEntryId: number) => setTree({ editEntryId }), []);
  const closeTree = useCallback(() => setTree(undefined), []);
  const [routerFocus, setRouterFocus] = useState<RouterFocus>();
  const [documents, setDocuments] = useState(() =>
    parseDocumentTabs(readStorage(documentTabsKey(project.id))),
  );
  const layout = useWorkbenchLayout();
  const { entry, place } = useVisit();
  const { selection, expanded, surface, tab, fileFocus, folder: folderSpot } = place;
  const reading = useReading({ inspectorClosed: layout.inspectorClosed });
  const kind: LayoutKind = layout.mobile ? "mobile" : layout.drawer ? "drawer" : "wide";
  const clearFileFocus = useCallback(() => update({ fileFocus: undefined }), []);
  const enter = useCallback(
    (patch: Partial<Place>) => {
      const from = latest();
      const next = { ...from, ...UNPOINTED, ...patch };
      const stays =
        !next.message &&
        JSON.stringify(next.fileFocus) === JSON.stringify(from.fileFocus) &&
        screenOf(next, kind) === screenOf(from, kind);
      if (stays) update(next);
      else navigation.go(patch);
    },
    [kind],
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
    setDocuments((current) => pruneDocumentTabs(current, workspaceIds));
  }, [loaded, project.workspaces]);
  useEffect(() => {
    if (removed) return;
    writeStorage(documentTabsKey(project.id), JSON.stringify(documents));
  }, [project.id, documents, removed]);
  const questions = removed ? EMPTY_QUESTIONS : (state?.questions ?? EMPTY_QUESTIONS);
  const tickets = state?.tickets ?? EMPTY_TICKETS;
  const waitingTickets = useMemo(() => ticketsWaitingForUser(questions), [questions]);
  const activeWork = useMemo(() => activeBoardWork(tickets), [tickets]);
  const detail = useMemo(
    () =>
      selection && (expanded || tab === "board")
        ? tickets.find((ticket) => ticket.id === selection.id)
        : undefined,
    [selection, expanded, tab, tickets],
  );
  const detailExpanded = Boolean(detail && expanded);
  const detailDocked = Boolean(detail && !expanded);
  const documentsExpanded = !layout.mobile && showsDocuments(place);
  const drawerOpen = layout.drawer && surface === "inspector" && !expanded;
  const inspectorClosed =
    !documentsExpanded && (layout.drawer ? !drawerOpen : layout.inspectorClosed);
  const routerHidden = detailExpanded || documentsExpanded;
  const otherProjects = useMemo(
    () => otherProjectsAttention(activity, projects, project.id),
    [activity, projects, project.id],
  );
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
    void inspectorClosed;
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
  }, [layout.navClosed, inspectorClosed, drawerOpen, layout.mobile]);

  const closeInspector = useCallback(() => {
    if (layout.drawer) {
      leave({ surface: "center", expanded: false }, (place) => place.surface === "inspector");
      return;
    }
    update((place) => ({
      surface: "center",
      ...(showsDocuments(place) && { expanded: false }),
    }));
    layout.closeInspector();
  }, [leave, layout.drawer, layout.closeInspector]);

  const dismissInspector = useCallback(() => {
    nextFocus.current = "right-open";
    closeInspector();
  }, [closeInspector]);

  const reopenInspector = useCallback(() => {
    if (layout.drawer) enter({ surface: "inspector" });
    else update({ surface: "inspector" });
    layout.openInspector();
  }, [enter, layout.drawer, layout.openInspector]);

  const toggleDocuments = useCallback(() => {
    if (showsDocuments(latest())) leave({ expanded: false });
    else enter({ expanded: true, surface: "inspector" });
    layout.openInspector();
  }, [enter, leave, layout.openInspector]);

  const togglePane = useCallback(
    (inspector: boolean, target?: EventTarget | null) => {
      if (layout.mobile) {
        const next = inspector ? "inspector" : "sidebar";
        if (latest().surface === next) leave({ surface: "center" });
        else enter({ surface: next });
      } else if (inspector) {
        if (inspectorClosed) {
          if (layout.drawer) nextFocus.current = "right-close";
          reopenInspector();
        } else if (
          layout.drawer ||
          documentsExpanded ||
          (target instanceof Element &&
            target.closest(".inspector, .board-detail[data-expanded='false']"))
        ) {
          dismissInspector();
        } else closeInspector();
      } else {
        if (!layout.navClosed && target instanceof Element && target.closest(".sidebar")) {
          nextFocus.current = "left-open";
        }
        layout.toggleNav();
      }
    },
    [
      layout,
      enter,
      leave,
      inspectorClosed,
      documentsExpanded,
      reopenInspector,
      closeInspector,
      dismissInspector,
    ],
  );

  const back = useCallback(() => {
    if (!goBack()) update({ selection: undefined, expanded: false, fileFocus: undefined });
  }, []);

  const showRouter = useCallback(() => {
    const place = latest();
    if (kind !== "wide" || place.expanded) enter(routerPlace(place));
  }, [enter, kind]);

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

  const openRouterFocus = useCallback(
    (focus: RouterFocus) => {
      pending();
      const place = latest();
      const visible =
        kind === "mobile"
          ? mobileView(place) === "conversation"
          : !place.expanded && (kind === "wide" || place.surface !== "inspector");
      const transcript = shell.current?.querySelector(".center");
      if (!visible || !transcript || !rowOnScreen(transcript, routerFocusKey(focus)))
        navigation.go({ ...routerPlace(place), message: focus });
      setRouterFocus(focus);
    },
    [kind],
  );

  const openQuestion = useCallback(
    (id: QuestionId) => openRouterFocus({ kind: "question", id }),
    [openRouterFocus],
  );

  const activeFile = useMemo<FileSpot | undefined>(() => {
    const active = documents.tabs.find((item) => documentTabId(item) === documents.active);
    if (!active) return;
    const workspace = project.workspaces.indexOf(active.workspaceId);
    return { path: active.file.path, workspace: workspaceHint(project.workspaces, workspace) };
  }, [documents, project.workspaces]);

  const showInspector = useCallback(
    (next: InspectorTab) => {
      const place = latest();
      const beside = !place.selection && !place.expanded;
      const switchesTab =
        beside && (kind === "wide" || (kind === "drawer" && place.surface === "inspector"));
      const patch: Partial<Place> = {
        expanded: next === "document" && showsDocuments(place),
        ...UNPOINTED,
        selection: undefined,
        tab: next,
        surface: "inspector",
        ...(next === "document" && { file: activeFile }),
      };
      if (switchesTab) update(patch);
      else enter(patch);
      if (layout.drawer && inspectorClosed) nextFocus.current = "right-close";
      layout.openInspector();
    },
    [enter, kind, activeFile, inspectorClosed, layout.drawer, layout.openInspector],
  );

  const openMobileView = useCallback(
    (next: MobileView) => {
      const place = latest();
      if (next === "conversation") showRouter();
      else if (next === "projects") enter({ surface: "sidebar" });
      else if (place.tab === next && mobileView(place) !== next) enter({ surface: "inspector" });
      else showInspector(next);
    },
    [enter, showRouter, showInspector],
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
        selection: next,
        expanded: !!next && wide,
        tab: "board",
        surface: next && wide ? "center" : "inspector",
      } as const;
      if (push) enter(changes);
      else update(changes);
      if (!next || !wide) layout.openInspector();
    },
    [tickets, enter, layout.openInspector],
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
          if (isTicketGone(next.id)) showToast("Ticket {message} no longer exists", next.id);
          else showToast("Quoted source is unavailable", next.id);
          return;
        }
        applyBoardSelection(next, expand, push);
      });
    },
    [tickets, applyBoardSelection, ensureTicket, isTicketGone],
  );

  const togglePlacement = useCallback(() => {
    if (latest().expanded) {
      leave({ expanded: false, surface: "inspector" });
      layout.openInspector();
    } else enter({ expanded: true, surface: "center" });
  }, [enter, leave, layout.openInspector]);

  const forgetTicket = useCallback(
    (id: TicketId) => {
      const here = (place: Place) => place.selection?.id === id;
      if (!here(latest())) return;
      leave({ selection: undefined, expanded: false, surface: "inspector" }, here);
    },
    [leave],
  );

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
      else showToast("Ticket {message} no longer exists", id);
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
        showToast("Worker {message} no longer exists", worker.workerId);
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
          openTree();
        }
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [togglePane, showInspector, showRouter, visitDraft, removed, openTree]);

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
      setDocuments((current) => openDocumentTab(current, { workspaceId, file: metadata }));
      return true;
    },
    [project.workspaces],
  );

  const openFile = useCallback(
    (file: WorkspaceFile) => {
      if (!openDocument(file)) return false;
      enter({
        selection: undefined,
        expanded: showsDocuments(latest()),
        tab: "document",
        surface: "inspector",
        file: spotIn(file),
      });
      layout.openInspector();
      return true;
    },
    [openDocument, enter, spotIn, layout.openInspector],
  );

  const openFolder = useCallback(
    (folder: { readonly workspace: number; readonly path: string }) => {
      setDocuments((current) => ({ ...current, active: null }));
      enter({
        selection: undefined,
        expanded: showsDocuments(latest()),
        tab: "document",
        surface: "inspector",
        file: undefined,
        folder: spotIn(folder),
      });
      layout.openInspector();
    },
    [enter, spotIn, layout.openInspector],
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

  const openingFile = useRef<{ readonly file?: FileSpot }>(undefined);
  const revisitFile = (file: FileSpot | undefined, landing = false) => {
    const pointed = landing && file && Boolean(file.start || file.heading || file.diff);
    if (!pointed && sameFile(file, activeFile)) return;
    if (!file) {
      setDocuments((current) => ({ ...current, active: null }));
      return;
    }
    openingFile.current = { file };
    const known = documents.tabs.find((item) =>
      sameFile(file, {
        path: item.file.path,
        workspace: workspaceHint(project.workspaces, project.workspaces.indexOf(item.workspaceId)),
      }),
    );
    if (known && !pointed) {
      setDocuments((current) => ({ ...current, active: documentTabId(known) }));
      return;
    }
    const current = pending();
    resolveProjectFile({ path: file.path, workspace: file.workspace }).then(
      (found) => {
        openingFile.current = undefined;
        if (!current()) return;
        if ("directory" in found) {
          setDocuments((current) => ({ ...current, active: null }));
          update({ file: undefined, folder: spotIn(found.directory) });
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
        openingFile.current = undefined;
        if (!current()) return;
        showToast("Can’t find {message}", file.path);
        leave({ file: activeFile });
      },
    );
  };
  const arrive = useEffectEvent(() => {
    const { returning, landing, frame } = entry;
    if (!returning && !landing) return;
    if (frame?.inspectorClosed) layout.closeInspector();
    else if (frame || surface === "inspector") layout.openInspector();
    if (!returning && place.message) setRouterFocus(place.message);
    if (tab === "document" && !selection) revisitFile(place.file, landing);
  });
  useLayoutEffect(() => {
    void entry;
    arrive();
  }, [entry]);
  useLayoutEffect(() => {
    if (openingFile.current) {
      if (sameFile(openingFile.current.file, activeFile)) openingFile.current = undefined;
      return;
    }
    const { tab, selection, file } = latest();
    if (tab === "document" && !selection && !sameFile(file, activeFile))
      leave({ file: activeFile });
  }, [activeFile, leave]);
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
          case "unavailable":
            if (anchor.kind === "file") showToast("Can’t find {message}", anchor.path);
            else showToast("Quoted source is unavailable", quoteAnchorText(anchor));
            return;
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
              showToast("Quoted source is unavailable", quoteAnchorText(anchor));
              return;
            }
            enter({
              fileFocus: target.focus,
              file: {
                ...spotIn(target.file),
                start: target.focus.start,
                end: target.focus.end,
                heading: target.focus.heading,
                diff: target.focus.diff,
              },
              expanded: showsDocuments(latest()),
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
      enter,
      spotIn,
      openMessageRef,
      applyBoardSelection,
      openDocument,
      openFolder,
      layout.openInspector,
    ],
  );

  const ticketCommand = ({ id, title, status }: TicketSummary): Command => ({
    id: `ticket:${id}`,
    ticketId: id,
    group: t("Tickets"),
    label: title,
    detail: id,
    icon: <TicketStateIcon status={status} waitingForUser={waitingTickets.has(id)} />,
    run: () => openBoardItem({ id }),
  });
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
    {
      id: "history-tree",
      group: t("Navigate"),
      label: t("Open history tree"),
      keys: "Alt+3",
      keywords: "history tree mark bookmark 历史树 标记",
      run: openTree,
    },
    ...ticketCommands(tickets, ticketCommand),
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

  useEscapeLayer(drawerOpen, dismissInspector);
  useEscapeLayer(documentsExpanded, toggleDocuments);
  const detailInactive = layout.mobile
    ? surface !== (detailExpanded ? "center" : "inspector")
    : detailExpanded
      ? drawerOpen
      : inspectorClosed;
  useEscapeLayer(
    (detail !== undefined && !detailInactive) ||
      !!(
        fileFocus &&
        tab === "document" &&
        !inspectorClosed &&
        (!layout.mobile || surface === "inspector")
      ),
    back,
  );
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

  const openNav = useMemo(() => {
    if (!layout.navClosed) return;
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
          layout.toggleNav();
        }}
      >
        <PanelLeftOpen />
        {otherProjects && (
          <span className="attention-dot" data-tone={otherProjects.tone} aria-hidden="true" />
        )}
      </button>
    );
  }, [layout.navClosed, layout.toggleNav, otherProjects, t]);
  const openInspector = useMemo(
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

  return (
    <ProjectSignalsProvider value={feed.subscribe}>
      <ReadingProvider value={reading}>
        <RichMarkdownProvider value={richMarkdown}>
          <main
            ref={shell}
            className="workbench"
            data-surface={surface}
            data-nav-closed={layout.navClosed}
            data-inspector-closed={inspectorClosed}
            data-resizing={layout.resizing}
            style={
              {
                "--nav-width": `${layout.nav}px`,
                "--inspector-width": `${layout.inspector}px`,
                "--drawer-width": `${layout.drawerWidth}px`,
              } as CSSProperties
            }
          >
            {(routerHidden || (layout.mobile && surface !== "center")) && (
              <h1 className="sr-only">{project.title}</h1>
            )}
            <WorkbenchSidebar
              project={project}
              projects={projects}
              activity={activity}
              select={(id) => (id === project.id ? showRouter() : select(id))}
              create={create}
              hidden={layout.navClosed || drawerOpen}
              collapse={
                layout.mobile
                  ? undefined
                  : () => {
                      nextFocus.current = "left-open";
                      layout.toggleNav();
                    }
              }
              error={
                action.error ||
                (removed
                  ? t("Project was removed.")
                  : routerHidden || layout.mobile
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
                  focus={routerFocus}
                  ensureQuestion={ensureQuestion}
                  questionStatus={questionStatus}
                  openQuestion={openQuestion}
                  quote={quote}
                  markMessage={markMessage}
                  openTree={removed ? undefined : openTree}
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
                counts={state?.counts}
                questions={questions}
                ticketsHistory={ticketsHistory}
                openQuestion={openQuestion}
                visitDraft={visitDraft}
                tab={tab}
                setTab={showInspector}
                fileFocus={fileFocus}
                folder={folder}
                clearFileFocus={clearFileFocus}
                backFromFile={fileFocus && tab === "document" ? back : undefined}
                selection={selection}
                detailDocked={detailDocked}
                openBoardItem={openBoardItem}
                openDocument={openFile}
                closed={inspectorClosed}
                closePane={layout.mobile ? undefined : dismissInspector}
                mobile={layout.mobile}
                expanded={documentsExpanded}
                toggleExpanded={layout.mobile ? undefined : toggleDocuments}
                start={documentsExpanded && openNav}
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
                    start={detailExpanded && openNav}
                    close={back}
                    forget={() => forgetTicket(selection.id)}
                    togglePlacement={togglePlacement}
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
                min={NAV_MIN}
                max={layout.navMax}
                width={layout.nav}
                preview={layout.previewNav}
                commit={layout.commitNav}
                reset={layout.resetNav}
                stop={layout.stopResize}
              />
            )}
            {!layout.mobile && !layout.drawer && !inspectorClosed && !documentsExpanded && (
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
              routerRunning={state?.router.activity === "running"}
              runningTickets={activeWork?.count ?? 0}
              otherProjects={otherProjects}
            />
          )}
          {prompt}
          {tree && !removed && (
            <Suspense fallback={null}>
              <HistoryTree
                projectId={project.id}
                editEntryId={tree.editEntryId}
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
              close={() => setOverlay(undefined)}
            />
          )}
          {overlay === "quick-open" && (
            <QuickOpen
              projectId={project.id}
              openFiles={openFiles}
              openFile={openFile}
              close={() => setOverlay(undefined)}
            />
          )}
        </RichMarkdownProvider>
      </ReadingProvider>
    </ProjectSignalsProvider>
  );
}
