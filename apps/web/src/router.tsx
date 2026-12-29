import {
  agentStateOf,
  type BackgroundTaskId,
  inboxStateOf,
  isClosedTicket,
  liveStateOf,
  type ProjectSummary,
  plainText,
  type QuestionId,
  type QueuedConversationInput,
  type RouterQuestion,
  selectQueuedInputs,
  type TicketSummary as Ticket,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import {
  ChevronRight,
  FolderSearch,
  ListChecks,
  Map as MapIcon,
  Square,
  Undo2,
  X,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction } from "./api.ts";
import { isStopShortcut } from "./composer-gates.ts";
import { pendingUserInputs } from "./composer-queue.ts";
import { Transcript } from "./conversation.tsx";
import { hasDraft, leaveDraft, routerDraftKey } from "./drafts.ts";
import { type RouterFocus, resolveRouterFocus } from "./eevee-links.ts";
import type { Problem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { type ComposerContext, MessageComposer } from "./message-composer.tsx";
import { NotificationOffer } from "./notification-offer.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ProjectAvatar } from "./project-avatar.tsx";
import { questionReminders } from "./question-transcript.ts";
import { QuestionVisibility } from "./question-turn.tsx";
import { QueueTray } from "./queue-tray.tsx";
import type { DisplayAnchor, Quote } from "./quote.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { routerHeaderStatus, useStableRouterPresence } from "./router-status.ts";
import { ROUTER_OWNER, RouterTasksButton } from "./router-tasks.tsx";
import { ariaShortcut, shortcutHint } from "./shortcuts.ts";
import { RouterRetry } from "./transcript-awareness.tsx";
import type { ReturnToReading } from "./transcript-viewport.ts";
import { ErrorLine } from "./ui.tsx";
import { getDraftStore, useDraft } from "./use-draft.ts";

const starters = [
  {
    label: "Explore the workspace",
    prompt: "Give me a quick tour of this workspace.",
    icon: FolderSearch,
  },
  {
    label: "Review open tickets",
    icon: ListChecks,
    prompt: "Summarize the open tickets and suggest what to tackle next.",
  },
  {
    label: "Plan next steps",
    icon: MapIcon,
    prompt: "Help me make a short plan for the next steps in this project.",
  },
] as const;

function WelcomeEmptySurface({
  hasOpenTickets,
  icon,
  onStart,
}: {
  hasOpenTickets: boolean;
  icon?: string;
  onStart: (prompt: string) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="router-welcome" aria-label={t("Start a conversation")}>
      <ProjectAvatar icon={icon} />
      <div className="router-starters">
        {starters
          .filter(({ label }) => label !== "Review open tickets" || hasOpenTickets)
          .map(({ label, prompt, icon: Icon }) => (
            <button key={label} type="button" onClick={() => onStart(t(prompt))}>
              <Icon aria-hidden="true" />
              {t(label)}
            </button>
          ))}
      </div>
    </section>
  );
}

const RouterComposer = memo(function RouterComposer({
  queued,
  run,
  stop,
  stopping,
  canStop,
  ...context
}: ComposerContext & {
  queued: readonly QueuedConversationInput[];
  run: ReturnType<typeof useAction>["run"];
  stop: () => void;
  canStop: boolean;
  stopping: boolean;
}) {
  const { t } = useI18n();
  const input = useDraft(routerDraftKey(context.projectId));
  const { paused } = input.draft;

  function cancelEdit() {
    input.store.swap(leaveDraft);
    context.textarea.current?.focus();
  }

  return (
    <MessageComposer
      {...context}
      input={input}
      canStop={canStop}
      stopping={stopping}
      onStop={stop}
      actions={
        paused ? (
          <button
            type="button"
            className="button cancel-edit"
            aria-label={t("Cancel edit")}
            disabled={input.busy}
            onClick={cancelEdit}
          >
            <X aria-hidden="true" />
            <span>{t("Cancel edit")}</span>
          </button>
        ) : undefined
      }
    >
      <QueueTray
        queued={queued}
        input={input}
        locked={input.busy || stopping}
        textarea={context.textarea}
        projectId={context.projectId}
        hidden={context.hidden}
        run={run}
      />
    </MessageComposer>
  );
});

const HeaderStopButton = memo(function HeaderStopButton({
  projectId,
  canStop,
  stopping,
  onStop,
  textarea,
}: {
  projectId: ProjectSummary["id"];
  canStop: boolean;
  stopping: boolean;
  onStop: () => void;
  textarea: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useI18n();
  const { draft, busy } = useDraft(routerDraftKey(projectId));
  if (!canStop || !hasDraft(draft)) return null;
  return (
    <button
      type="button"
      className="router-stop-draft"
      data-slot="header-stop"
      aria-label={t("Stop Router")}
      aria-keyshortcuts={ariaShortcut("stop")}
      title={shortcutHint(t("Stop Router"), "stop")}
      disabled={stopping || busy}
      onClick={(event) => {
        if (event.detail === 0) textarea.current?.focus({ preventScroll: true });
        onStop();
      }}
    >
      <Square aria-hidden="true" fill="currentColor" stroke="none" />
      <span>{t("Stop")}</span>
    </button>
  );
});

type ShownPresence = ReturnType<typeof useStableRouterPresence>;

const RouterPresence = memo(function RouterPresence({
  title,
  presence,
  paused,
}: {
  title: string;
  presence: ShownPresence;
  paused: boolean;
}) {
  const { t } = useI18n();
  const { kind, label, detail, retry } = presence;
  const fullText = label
    ? [t(label), detail ? t(detail) : undefined].filter(Boolean).join(" · ")
    : undefined;
  return (
    <div className="router-presence-slot">
      {retry ? (
        <RouterRetry at={retry.at} attempt={retry.attempt} error={retry.error} />
      ) : label && fullText ? (
        <span
          className="router-presence"
          role="status"
          aria-atomic="true"
          aria-label={fullText}
          data-kind={kind}
          data-tone={kind === "background-compacting" ? "background" : undefined}
          data-paused={paused || undefined}
          title={fullText}
        >
          <span className="ev-dot" aria-hidden="true" />
          <span className="router-presence-label truncate">{t(label)}</span>
          {detail && <span className="router-presence-detail">· {t(detail)}</span>}
        </span>
      ) : (
        <span className="router-project-name truncate" aria-hidden="true" title={title}>
          {title}
        </span>
      )}
    </div>
  );
});

function TurnAnnouncement({ busy, failed }: { busy: boolean; failed: boolean }) {
  const { t } = useI18n();
  const [turn, setTurn] = useState({ busy, finished: false });
  if (turn.busy !== busy) setTurn({ busy, finished: turn.busy && !failed });
  return (
    <span className="sr-only" role="status">
      {turn.finished && t("The Router replied")}
    </span>
  );
}

export const Router = memo(function Router({
  project,
  enabled = true,
  projectIcon,
  tickets,
  running,
  failed,
  questions,
  focus,
  ensureQuestion,
  unavailableQuestions,
  openQuestion,
  quote,
  markMessage,
  currentTurnRef,
  openRecord,
  openTasks,
  searchHistory,
  openQuoteAnchor,
  hidden,
  header,
  mobile,
  findRef,
  readiness,
  openModels,
  connectionError,
  missedSince,
}: {
  project: ProjectSummary;
  enabled?: boolean;
  projectIcon?: string;
  tickets: Ticket[];
  running: boolean;
  failed: boolean;
  questions: readonly RouterQuestion[];
  focus?: RouterFocus;
  ensureQuestion?: (id: QuestionId) => void;
  unavailableQuestions?: ReadonlySet<QuestionId>;
  openQuestion: (id: QuestionId) => void;
  quote: Quote;
  markMessage: (entryId: number) => void;
  currentTurnRef: RefObject<string | undefined>;
  openRecord: (entryId: number, toolCallId?: string) => void;
  openTasks: (taskId?: BackgroundTaskId) => void;
  searchHistory: (search: string) => void;
  openQuoteAnchor?: (anchor: DisplayAnchor) => void;
  hidden: boolean;
  header: ReactNode;
  mobile: boolean;
  findRef: RefObject<(() => void) | null>;
  readiness?: ReadinessNotice;
  openModels: ComposerContext["openModels"];
  connectionError?: Problem;
  missedSince?: number;
}) {
  const { t } = useI18n();
  const projectId = project.id;
  const draftKey = routerDraftKey(projectId);
  const { view, error } = useRouterConversation();
  const messageFocus = useMemo(
    () => resolveRouterFocus(focus, view?.conversation.id),
    [focus, view?.conversation.id],
  );
  const { run, busy, error: actionError } = useAction();
  const stopAction = useAction();
  const stopping = stopAction.busy;
  const stoppingRef = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [resume, setResume] = useState<ReturnToReading>();
  const latestRef = useRef<() => void>(null);
  const showLatest = useCallback(() => latestRef.current?.(), []);
  const live = liveStateOf(view);
  const agent = agentStateOf(view);
  const inbox = inboxStateOf(view);
  const queuedInputs = useMemo(() => selectQueuedInputs(inbox), [inbox]);
  const queued = useMemo(() => pendingUserInputs(queuedInputs), [queuedInputs]);
  const liveBusy = live?.run !== undefined;
  const headerStatus = routerHeaderStatus({ live, running, stopping });
  const presence = useStableRouterPresence(headerStatus);
  const stopRouter = useCallback(() => {
    if (stoppingRef.current || getDraftStore(draftKey).snapshot().busy) return;
    stoppingRef.current = true;
    void stopAction.run(async () => {
      try {
        await api.stopRouter(projectId);
      } finally {
        stoppingRef.current = false;
      }
    });
  }, [draftKey, projectId, stopAction.run]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (hidden || !enabled || !isStopShortcut(event) || document.querySelector("dialog[open]")) {
        return;
      }
      if (event.target instanceof Element && event.target.closest(".board-detail")) return;
      if (!headerStatus.stoppable) return;
      event.preventDefault();
      stopRouter();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [hidden, enabled, headerStatus.stoppable, stopRouter]);
  const retryAction = useMemo(
    () => ({
      busy: busy || running || liveBusy,
      run: () => {
        if (busy || running || liveBusy) return;
        void run(async () => {
          await api.retryRouter(projectId);
        });
      },
    }),
    [busy, running, liveBusy, run, projectId],
  );
  const continueTurn = useCallback(
    () =>
      void run(async () => {
        await api.sendRouterMessage(projectId, {
          text: t("Continue where you left off."),
          requestId: crypto.randomUUID(),
        });
      }),
    [run, projectId, t],
  );
  const [visibleQuestions, setVisibleQuestions] = useState<ReadonlySet<QuestionId>>(
    () => new Set(),
  );
  const markVisible = useCallback((id: QuestionId, visible: boolean) => {
    setVisibleQuestions((previous) => {
      if (visible === previous.has(id)) return previous;
      const next = new Set(previous);
      if (visible) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const reminders = questionReminders(questions, visibleQuestions);
  const count = reminders.length;
  const readEntries = useCallback(
    (options: ListEntriesOptions) => api.listAgentEntries(projectId, { kind: "router" }, options),
    [projectId],
  );
  const startFromWelcome = useCallback(
    (prompt: string) => {
      getDraftStore(draftKey).change((current) => ({
        ...current,
        text: current.text ? `${current.text}\n\n${prompt}` : prompt,
      }));
      textarea.current?.focus();
    },
    [draftKey],
  );
  const emptySurface = useMemo(
    () => (
      <WelcomeEmptySurface
        hasOpenTickets={tickets.some((ticket) => !isClosedTicket(ticket))}
        icon={projectIcon}
        onStart={startFromWelcome}
      />
    ),
    [tickets, projectIcon, startFromWelcome],
  );
  return (
    <section className="pane router" hidden={hidden} aria-label={t("Router")}>
      <header className="bar router-bar">
        <div className="router-contact-info">
          <ProjectAvatar icon={projectIcon} />
          {mobile ? (
            <h1 className="sr-only">{project.title}</h1>
          ) : (
            <h2 className="sr-only">{project.title}</h2>
          )}
          <RouterPresence
            title={project.title}
            presence={presence}
            paused={hidden || headerStatus.stopping}
          />
          <HeaderStopButton
            projectId={projectId}
            canStop={headerStatus.stoppable}
            stopping={headerStatus.stopping}
            onStop={stopRouter}
            textarea={textarea}
          />
          {resume && (
            <button
              type="button"
              className="router-resume"
              data-compact={Boolean(presence.label) || presence.retry !== undefined || undefined}
              onClick={resume.restore}
              title={t("Back to reading")}
              aria-label={t("Back to reading")}
            >
              <Undo2 aria-hidden="true" /> <span>{t("Back to reading")}</span>
            </button>
          )}
        </div>
        <div className="header-actions">
          <RouterTasksButton
            key={projectId}
            projectId={projectId}
            openTasks={openTasks}
            hidden={hidden}
          />
          {header}
        </div>
      </header>
      <ErrorLine message={actionError || stopAction.error || error || connectionError} />
      <QuestionVisibility value={markVisible}>
        <PanelBoundary resetKeys={[projectId, view?.conversation.id]}>
          <Transcript
            key={view?.conversation.id}
            projectId={projectId}
            view={view}
            hidden={hidden}
            mode="chat"
            findRef={findRef}
            latestRef={latestRef}
            onReturn={setResume}
            quote={quote}
            markMessage={enabled ? markMessage : undefined}
            openQuoteAnchor={openQuoteAnchor}
            retry={enabled && failed ? retryAction : undefined}
            continueTurn={enabled && !busy && !running && !liveBusy ? continueTurn : undefined}
            questions={questions}
            ensureQuestion={ensureQuestion}
            unavailableQuestions={unavailableQuestions}
            messageFocus={messageFocus}
            currentTurnRef={currentTurnRef}
            openRecord={enabled ? openRecord : undefined}
            searchHistory={enabled ? searchHistory : undefined}
            onOpenTask={openTasks}
            taskOwner={ROUTER_OWNER}
            empty={emptySurface}
            readEntries={readEntries}
            openSettings={openModels}
            missedSince={missedSince}
          />
        </PanelBoundary>
      </QuestionVisibility>
      <div className="composer-dock" data-has-messages={!!view?.entries.length || !!queued.length}>
        {count > 0 && (
          <nav
            className="question-reminders"
            aria-label={t("{count} pending questions", { count })}
          >
            {reminders.map((item) => (
              <button type="button" key={item.id} onClick={() => openQuestion(item.id)}>
                <span className="attention-dot" aria-hidden="true" />
                <span className="truncate">{plainText(item.items[0]?.question ?? "")}</span>
                <ChevronRight />
              </button>
            ))}
          </nav>
        )}
        <TurnAnnouncement busy={liveBusy} failed={!!live?.runFailure} />
        <NotificationOffer working={tickets.some(({ activity }) => activity === "running")} />
        <RouterComposer
          projectId={projectId}
          tickets={tickets}
          queued={queued}
          run={run}
          hidden={hidden}
          textarea={textarea}
          agent={agent}
          entries={view?.entries}
          liveBusy={liveBusy}
          compactionActive={(live?.compactions?.length ?? 0) > 0}
          canStop={headerStatus.stoppable}
          stopping={stopping}
          readiness={readiness}
          openModels={openModels}
          openQuoteAnchor={openQuoteAnchor}
          showLatest={showLatest}
          stop={stopRouter}
        />
      </div>
    </section>
  );
});
