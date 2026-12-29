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
import { ChevronRight, FolderSearch, ListChecks, Map as MapIcon, Undo2 } from "lucide-react";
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
import { ConversationDate } from "./conversation-date.tsx";
import { routerDraftKey } from "./drafts.ts";
import { type RouterFocus, resolveRouterFocus } from "./eevee-links.ts";
import type { Problem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { type ComposerContext, MessageComposer } from "./message-composer.tsx";
import { NotificationOffer } from "./notification-offer.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { questionAttention } from "./question-transcript.ts";
import { QuestionVisibility } from "./question-turn.tsx";
import { QueueTray } from "./queue-tray.tsx";
import type { DisplayAnchor, Quote } from "./quote.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { routerHeaderStatus, useStableRouterPresence } from "./router-status.ts";
import { ROUTER_OWNER, RouterTasksButton } from "./router-tasks.tsx";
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
  onStart,
}: {
  hasOpenTickets: boolean;
  onStart: (prompt: string) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="router-welcome" aria-label={t("Start a conversation")}>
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
  const input = useDraft(routerDraftKey(context.projectId));
  return (
    <MessageComposer {...context} input={input} canStop={canStop} stopping={stopping} onStop={stop}>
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

type ShownPresence = ReturnType<typeof useStableRouterPresence>;

const RouterPresence = memo(function RouterPresence({
  presence,
  paused,
  children,
}: {
  children: ReactNode;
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
        children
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
  openSummary,
  openTasks,
  searchHistory,
  openQuoteAnchor,
  hidden,
  header,
  mobile,
  onJump,
  readiness,
  openModels,
  connectionError,
  missedSince,
}: {
  project: ProjectSummary;
  enabled?: boolean;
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
  openSummary: (entryId: number) => void;
  openTasks: (taskId?: BackgroundTaskId) => void;
  searchHistory: (search: string) => void;
  openQuoteAnchor?: (anchor: DisplayAnchor) => void;
  hidden: boolean;
  header: ReactNode;
  mobile: boolean;
  onJump: (entryId: number) => void;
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
  const [readingDate, setReadingDate] = useState<string>();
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
  const { count, reminders, next } = useMemo(
    () => questionAttention(questions, visibleQuestions),
    [questions, visibleQuestions],
  );
  const waiting = t("{count} pending questions", { count });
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
        onStart={startFromWelcome}
      />
    ),
    [tickets, startFromWelcome],
  );
  return (
    <section className="pane router" hidden={hidden} aria-label={t("Router")}>
      <header className="bar router-bar">
        <div className="router-contact-info">
          {mobile ? (
            <h1 title={project.title}>
              <span className="truncate">{project.title}</span>
            </h1>
          ) : (
            <h2>{t("Router")}</h2>
          )}
          <RouterPresence presence={presence} paused={hidden || headerStatus.stopping}>
            {next ? (
              <button
                type="button"
                className="router-pending"
                aria-label={waiting}
                title={`${waiting} · ${plainText(next.items[0]?.question ?? "")}`}
                onClick={() => openQuestion(next.id)}
              >
                <span>{t("To answer")}</span> {count}
              </button>
            ) : (
              failed && (
                <button
                  type="button"
                  className="router-failure"
                  title={t("Jump to latest")}
                  onClick={showLatest}
                >
                  {t("Failed")}
                </button>
              )
            )}
          </RouterPresence>
          {resume && (
            <button
              type="button"
              className="router-resume"
              data-compact={presence.kind !== "idle" || !!next || failed || undefined}
              onClick={resume.restore}
              title={t("Back to reading")}
              aria-label={t("Back to reading")}
            >
              <Undo2 aria-hidden="true" /> <span>{t("Back to reading")}</span>
            </button>
          )}
        </div>
        {!hidden && enabled && (
          <ConversationDate projectId={projectId} date={readingDate} onJump={onJump} />
        )}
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
            onReadingDate={setReadingDate}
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
            openSummary={enabled ? openSummary : undefined}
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
      <div className="composer-dock">
        {reminders.length > 0 && (
          <nav
            className="question-reminders"
            aria-label={t("{count} pending questions", { count: reminders.length })}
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
        {!count && !queued.length && (
          <NotificationOffer working={tickets.some(({ activity }) => activity === "running")} />
        )}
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
