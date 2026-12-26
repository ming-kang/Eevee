import {
  agentStateOf,
  type BackgroundTaskId,
  type InputMode,
  inboxStateOf,
  isClosedTicket,
  liveStateOf,
  type ProjectSummary,
  plainText,
  type QuestionId,
  type QueuedConversationInput,
  type RestoreRouterInputsResponse,
  type RouterQuestion,
  replaceableMessage,
  selectQueuedInputs,
  type TicketSummary as Ticket,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import {
  ChevronRight,
  FolderSearch,
  ListChecks,
  Map as MapIcon,
  MessageSquareText,
  Square,
} from "lucide-react";
import {
  type ComponentProps,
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
import {
  draftMessage,
  editSentDraft,
  leaveDraft,
  type QueuedContent,
  restoreInputs,
  routerDraftKey,
} from "./drafts.ts";
import { type RouterFocus, resolveRouterFocus } from "./eevee-links.ts";
import { type Problem, toActionProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { type ComposerContext, MessageComposer } from "./message-composer.tsx";
import { NotificationOffer } from "./notification-offer.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ProjectAvatar } from "./project-avatar.tsx";
import { questionReminders } from "./question-transcript.ts";
import { QuestionVisibility } from "./question-turn.tsx";
import { QueueTray } from "./queue-tray.tsx";
import type { Quote, QuoteAnchor } from "./quote.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { ROUTER_OWNER, RouterTaskStrip } from "./router-tasks.tsx";
import { shortcutHint } from "./shortcuts.ts";
import { showToast } from "./toast.ts";
import { useStableLivePhase } from "./transcript-awareness.tsx";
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
  queueBusy,
  withdraw,
  resend,
  stop,
  stopping,
  replaceable,
  ...context
}: ComposerContext & {
  queued: readonly QueuedConversationInput[];
  queueBusy: boolean;
  withdraw: ComponentProps<typeof QueueTray>["withdraw"];
  resend: ComponentProps<typeof QueueTray>["resend"];
  stop?: () => void;
  stopping: boolean;
  replaceable?: number;
}) {
  const { t } = useI18n();
  const input = useDraft(routerDraftKey(context.projectId));
  const { paused, replaces, withdrawn } = input.draft;
  const replacing =
    replaces !== undefined &&
    (input.busy || input.error?.offline || !context.entries || replaces === replaceable);

  function cancelEdit() {
    input.store.swap((current) => leaveDraft(current, !withdrawn && replaces === undefined));
    if (withdrawn) void resend(draftMessage(withdrawn.content), withdrawn.mode);
    context.textarea.current?.focus();
  }

  return (
    <MessageComposer
      {...context}
      input={input}
      replacing={replacing}
      disabled={stopping || queueBusy}
      actions={
        <>
          {paused && (
            <button
              type="button"
              className="button cancel-edit"
              disabled={input.busy || queueBusy}
              onClick={cancelEdit}
            >
              {t("Cancel edit")}
            </button>
          )}
          {stop && (
            <button
              type="button"
              className="icon stop-router"
              aria-label={t("Stop Router")}
              title={shortcutHint(t("Stop Router"), "stop")}
              disabled={stopping || input.busy}
              onClick={stop}
            >
              <Square />
            </button>
          )}
        </>
      }
    >
      <QueueTray
        queued={queued}
        input={input}
        locked={input.busy || queueBusy}
        textarea={context.textarea}
        withdraw={withdraw}
        resend={resend}
      />
    </MessageComposer>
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
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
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
  const textarea = useRef<HTMLTextAreaElement>(null);
  const latestRef = useRef<() => void>(null);
  const showLatest = useCallback(() => latestRef.current?.(), []);
  const live = liveStateOf(view);
  const agent = agentStateOf(view);
  const inbox = inboxStateOf(view);
  const queuedInputs = useMemo(() => selectQueuedInputs(inbox), [inbox]);
  const queued = useMemo(() => pendingUserInputs(queuedInputs), [queuedInputs]);
  const stablePhase = useStableLivePhase(live);
  const liveBusy = live?.run !== undefined;
  const compacting = (live?.compactions?.length ?? 0) > 0;
  const presence = liveBusy && live?.generation?.retry === undefined ? t(stablePhase) : undefined;
  const restore = useCallback(
    (request: () => Promise<RestoreRouterInputsResponse>) => {
      const store = getDraftStore(draftKey);
      if (store.snapshot().busy) return;
      void run(async () => {
        const { restored } = await request();
        if (restored.length) {
          store.swap((current) => restoreInputs(current, restored));
          textarea.current?.focus();
        }
      });
    },
    [run, draftKey],
  );
  const [queueBusy, setQueueBusy] = useState(false);
  const withdrawQueued = useCallback(
    async (id: number) => {
      if (getDraftStore(draftKey).snapshot().busy) return undefined;
      setQueueBusy(true);
      try {
        const { restored } = await api.withdrawRouterInput(projectId, id);
        return restored[0];
      } catch (withdrawError) {
        showToast("Action failed: {message}", toActionProblem(withdrawError));
        return undefined;
      } finally {
        setQueueBusy(false);
      }
    },
    [draftKey, projectId],
  );
  const resendQueued = useCallback(
    async (content: QueuedContent, mode: InputMode) => {
      try {
        await api.sendRouterMessage(projectId, {
          text: content.text,
          attachments: [...(content.attachments ?? [])],
          mode,
          requestId: crypto.randomUUID(),
        });
      } catch (resendError) {
        getDraftStore(draftKey).swap((current) => restoreInputs(current, [content]));
        showToast("Action failed: {message}", toActionProblem(resendError));
      }
    },
    [draftKey, projectId],
  );
  const stopRouter = useCallback(
    () => restore(() => api.stopRouter(projectId)),
    [restore, projectId],
  );
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (hidden || !enabled || !isStopShortcut(event) || document.querySelector("dialog[open]")) {
        return;
      }
      if (event.target instanceof Element && event.target.closest(".board-detail")) return;
      if (!running && !liveBusy) return;
      event.preventDefault();
      stopRouter();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [hidden, enabled, running, liveBusy, stopRouter]);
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
  const replaceable = useMemo(
    () =>
      enabled && !running && !liveBusy && !compacting && !queued.length
        ? replaceableMessage(view?.entries ?? [])
        : undefined,
    [enabled, running, liveBusy, compacting, queued.length, view?.entries],
  );
  const editMessage = useCallback(
    (entryId: number) => {
      const store = getDraftStore(draftKey);
      const { draft, busy: sending } = store.snapshot();
      if (draft.paused && draft.replaces !== entryId)
        showToast("Finish or cancel the current edit first.");
      if (draft.paused || sending) {
        textarea.current?.focus();
        return;
      }
      void run(async () => {
        const sent = await api.getRouterMessage(projectId, entryId);
        store.swap((current) => editSentDraft(current, sent, entryId));
        textarea.current?.focus();
      });
    },
    [draftKey, projectId, run],
  );
  const [taskFocus, setTaskFocus] = useState<{ taskId: BackgroundTaskId; at: number }>();
  const openRouterTask = useCallback(
    (taskId: BackgroundTaskId) => setTaskFocus({ taskId, at: Date.now() }),
    [],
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
          {mobile ? (
            <h1 className="truncate">{project.title}</h1>
          ) : (
            <h2>
              <MessageSquareText aria-hidden="true" />
              {t("Router")}
            </h2>
          )}
          {presence && (
            <span className="router-presence" role="status">
              <span className="ev-dot" aria-hidden="true" />
              <span className="truncate">{presence}</span>
            </span>
          )}
        </div>
        <div className="header-actions">{header}</div>
      </header>
      <ErrorLine message={actionError || error || connectionError} />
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
            quote={quote}
            markMessage={enabled ? markMessage : undefined}
            openQuoteAnchor={openQuoteAnchor}
            retry={enabled && failed ? retryAction : undefined}
            retryTurn={enabled && !failed && !running && !queued.length ? retryAction : undefined}
            continueTurn={busy ? undefined : continueTurn}
            editable={replaceable}
            editMessage={editMessage}
            questions={questions}
            ensureQuestion={ensureQuestion}
            unavailableQuestions={unavailableQuestions}
            messageFocus={messageFocus}
            onOpenTask={openRouterTask}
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
        <RouterTaskStrip key={projectId} projectId={projectId} focus={taskFocus} />
        <RouterComposer
          projectId={projectId}
          tickets={tickets}
          queued={queued}
          queueBusy={queueBusy}
          withdraw={withdrawQueued}
          resend={resendQueued}
          hidden={hidden}
          textarea={textarea}
          agent={agent}
          entries={view?.entries}
          liveBusy={liveBusy}
          compacting={compacting}
          stopping={busy}
          readiness={readiness}
          openModels={openModels}
          openQuoteAnchor={openQuoteAnchor}
          showLatest={showLatest}
          stop={running ? stopRouter : undefined}
          replaceable={replaceable}
        />
      </div>
    </section>
  );
});
