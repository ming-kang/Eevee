import {
  type BackgroundTaskId,
  type ConversationViewPayload,
  isClosedTicket,
  type ProjectId,
  type ProjectSummary,
  parseConversationView,
  type QuestionId,
  type QueuedConversationInput,
  type RestoreRouterInputsResponse,
  type RouterQuestion,
  type TicketSummary as Ticket,
} from "@eevee/protocol";
import {
  ArrowUpRight,
  ChevronRight,
  Clock,
  FolderSearch,
  ListChecks,
  Map as MapIcon,
  MessageSquareText,
  Pencil,
  Search,
  Square,
  X,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { isStopShortcut } from "./composer-gates.ts";
import { pendingUserInputs, queuedRowText } from "./composer-queue.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import {
  editQueuedDraft,
  emptyDraft,
  leaveDraft,
  restoreInputs,
  routerDraftKey,
} from "./drafts.ts";
import { shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { plainText } from "./markdown-text.ts";
import { loadAvailableModels, MessageComposer } from "./message-composer.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ProjectAvatar } from "./project-avatar.tsx";
import type { ProjectHistoryLoader, QuestionLoadState } from "./project-events.tsx";
import type { MessageFocus, Quote, QuoteAnchor } from "./quote.ts";
import { RouterTaskStrip } from "./router-tasks.tsx";
import { showToast } from "./toast.tsx";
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
      <h2>{t("What would you like to work on?")}</h2>
      <div className="router-starters">
        {starters
          .filter(({ label }) => label !== "Review open tickets" || hasOpenTickets)
          .map(({ label, prompt, icon: Icon }) => (
            <button key={label} type="button" title={t(prompt)} onClick={() => onStart(t(prompt))}>
              <Icon aria-hidden="true" />
              {t(label)}
              <ArrowUpRight aria-hidden="true" />
            </button>
          ))}
      </div>
    </section>
  );
}

const RouterModelSetup = memo(function RouterModelSetup({
  readiness,
  openModels,
}: {
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
}) {
  const { t } = useI18n();
  const { data } = useQuery(loadAvailableModels, 0, true, {
    cacheKey: "models:available",
    staleTimeMs: 30_000,
  });
  if (!data || data.models.length) return null;
  return (
    <button
      type="button"
      className="composer-hint"
      title={readiness && t(readiness.summary)}
      onClick={() => openModels(readiness?.section ?? "providers")}
    >
      <span className="attention-dot" aria-hidden="true" />
      {t("Set up model")}
    </button>
  );
});

const RouterComposer = memo(function RouterComposer({
  projectId,
  tickets,
  queued,
  queueBusy,
  onWithdrawQueued,
  view,
  hidden,
  textarea,
  stop,
  stopping,
  readiness,
  openModels,
  openQuoteAnchor,
}: {
  projectId: ProjectId;
  tickets: Ticket[];
  queued: readonly QueuedConversationInput[];
  queueBusy: boolean;
  onWithdrawQueued: (id: number) => Promise<RestoreRouterInputsResponse["restored"] | undefined>;
  view?: ConversationViewPayload;
  hidden: boolean;
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  stop?: () => void;
  stopping: boolean;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const input = useDraft(routerDraftKey(projectId));
  const { store, busy } = input;
  const [queueOpen, setQueueOpen] = useState(true);
  const editing = !!input.draft.paused;
  const detached = input.draft.detached ?? [];
  const queueLabel = [
    queued.length ? t("{count} queued messages", { count: queued.length }) : "",
    detached.length ? t("{count} unsent", { count: detached.length }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  async function editQueued(id: number) {
    if (busy || queueBusy || editing) return;
    const restored = await onWithdrawQueued(id);
    if (!restored?.length) return;
    store.swap((draft) => editQueuedDraft(draft, restoreInputs(emptyDraft(), restored)));
    textarea.current?.focus();
  }
  function cancelEdit() {
    store.swap((draft) => leaveDraft(draft, true));
    textarea.current?.focus();
  }
  function editDetached(index: number) {
    store.swap((draft) => editQueuedDraft(draft, index));
    textarea.current?.focus();
  }
  return (
    <MessageComposer
      projectId={projectId}
      input={input}
      textarea={textarea}
      view={view}
      tickets={tickets}
      hidden={hidden}
      disabled={stopping || queueBusy}
      blockReason={readiness?.blocksRouter ? readiness.summary : undefined}
      openQuoteAnchor={openQuoteAnchor}
      target={{
        name: "router",
        group: "Router composer",
        label: "Message Router",
        placeholder: "Message Router…",
        sendLabel: "Send message",
        send: (message) => api.sendRouterMessage(projectId, message),
        compact: (request) => api.compactRouter(projectId, request),
      }}
      actions={
        <>
          <RouterModelSetup readiness={readiness} openModels={openModels} />
          {stop && (
            <button
              type="button"
              className="icon stop-router"
              aria-label={t("Stop Router")}
              title={t("Stop")}
              disabled={stopping || busy}
              onClick={stop}
            >
              <Square />
            </button>
          )}
        </>
      }
    >
      {(queued.length > 0 || detached.length > 0 || editing) && (
        <section className="composer-queue queue-tray" aria-label={t("Pending messages")}>
          {queueLabel && (
            <button
              type="button"
              className="queue-tray-toggle"
              aria-expanded={queueOpen}
              onClick={() => setQueueOpen((open) => !open)}
            >
              <ChevronRight className={queueOpen ? "rotate-90" : undefined} aria-hidden="true" />
              <Clock aria-hidden="true" />
              <span>{queueLabel}</span>
            </button>
          )}
          {queueOpen && queueLabel && (
            <ul>
              {queued.map((input) => {
                const label = queuedRowText(input, t("Attachment"));
                return (
                  <li key={input.id}>
                    <span className="queue-tray-text" title={label}>
                      {label}
                    </span>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Edit queued message")}
                      title={t("Edit queued message")}
                      disabled={busy || queueBusy || editing}
                      onClick={() => void editQueued(input.id)}
                    >
                      <Pencil />
                    </button>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Remove queued message")}
                      title={t("Remove queued message")}
                      disabled={busy || queueBusy}
                      onClick={() => void onWithdrawQueued(input.id)}
                    >
                      <X />
                    </button>
                  </li>
                );
              })}
              {detached.map((row, index) => {
                const label = row.text || row.annotations?.[0]?.excerpt || t("Attachment");
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: detached rows are plain drafts without ids.
                  <li key={`detached:${index}`}>
                    <span className="text-subtle">{t("Draft")}</span>
                    <span className="queue-tray-text" title={label}>
                      {label}
                    </span>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Edit draft")}
                      title={t("Edit draft")}
                      disabled={busy || queueBusy || editing}
                      onClick={() => editDetached(index)}
                    >
                      <Pencil />
                    </button>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Dismiss")}
                      title={t("Dismiss")}
                      disabled={busy || queueBusy}
                      onClick={() =>
                        store.change((draft) => ({
                          ...draft,
                          detached: detached.filter((_, i) => i !== index),
                        }))
                      }
                    >
                      <X />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {editing && (
            <div className="queue-editing">
              <span>{t("Editing withdrawn message")}</span>
              <button type="button" className="button" disabled={busy} onClick={cancelEdit}>
                {t("Cancel edit")}
              </button>
            </div>
          )}
        </section>
      )}
    </MessageComposer>
  );
});

type RouterReadiness = {
  summary: LocaleKey;
  blocksRouter: boolean;
  section?: "models" | "providers";
};

export const Router = memo(function Router({
  project,
  enabled = true,
  projectIcon,
  tickets,
  running,
  failed,
  questions,
  questionFocus,
  pendingQuestionCount,
  questionsHistory,
  ensureQuestion,
  questionStatus,
  openQuestion,
  messageFocus,
  quote,
  openQuoteAnchor,
  hidden,
  activity,
  readiness,
  openModels,
  connectionError,
  start,
  end,
}: {
  project: ProjectSummary;
  enabled?: boolean;
  projectIcon?: string;
  tickets: Ticket[];
  running: boolean;
  failed: boolean;
  questions: readonly RouterQuestion[];
  questionFocus?: { id: QuestionId };
  pendingQuestionCount?: number;
  questionsHistory?: ProjectHistoryLoader;
  ensureQuestion?: (id: QuestionId, opts?: { readonly force?: boolean }) => void;
  questionStatus?: ReadonlyMap<QuestionId, QuestionLoadState>;
  openQuestion: (id: QuestionId) => void;
  messageFocus?: MessageFocus;
  quote: Quote;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  hidden: boolean;
  activity?: ReactNode;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  connectionError?: string;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const projectId = project.id;
  const draftKey = routerDraftKey(projectId);
  const connect = useCallback(
    (signal: AbortSignal) => api.streamRouter(projectId, { signal }),
    [projectId],
  );
  const { view, error } = useConversation(connect, enabled);
  const { run, busy, error: actionError } = useAction();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const find = useRef<() => void>(null);
  const parsed = parseConversationView(view);
  const queued = useMemo(() => pendingUserInputs(parsed.queuedInputs), [parsed.queuedInputs]);
  const stablePhase = useStableLivePhase(parsed.live);
  const presence =
    parsed.live.busy && parsed.live.retryAt === undefined ? t(stablePhase) : undefined;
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
  const withdrawQueuedInput = useCallback(
    async (id: number) => {
      if (getDraftStore(draftKey).snapshot().busy) return undefined;
      setQueueBusy(true);
      try {
        const { restored } = await api.withdrawRouterInput(projectId, id);
        return restored;
      } catch (withdrawError) {
        showToast(
          "Action failed: {message}",
          withdrawError instanceof Error ? withdrawError.message : String(withdrawError),
        );
        return undefined;
      } finally {
        setQueueBusy(false);
      }
    },
    [draftKey, projectId],
  );
  const stopRouter = useCallback(
    () => restore(() => api.stopRouter(projectId)),
    [restore, projectId],
  );
  const liveBusy = parsed.live.busy;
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
      busy: busy || running || parsed.live.busy,
      run: () => {
        if (busy || running || parsed.live.busy) return;
        void run(async () => {
          await api.retryRouter(projectId);
        });
      },
    }),
    [busy, running, parsed.live.busy, run, projectId],
  );
  const [taskFocus, setTaskFocus] = useState<{ taskId: BackgroundTaskId; at: number }>();
  const openRouterTask = useCallback(
    (taskId: BackgroundTaskId) => setTaskFocus({ taskId, at: Date.now() }),
    [],
  );
  const pending = questions.filter((item) => item.status === "pending");
  const count = pendingQuestionCount ?? pending.length;
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listRouterEntries(projectId, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse(), more: !!result.nextCursor };
    },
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
        <div className="header-lead">
          {start}
          <div className="router-contact">
            <MessageSquareText aria-hidden="true" />
            <div className="router-contact-info">
              <h1>
                <span className="router-label">{t("Conversation")}</span>
                <span className="router-project truncate" title={project.title}>
                  {project.title}
                </span>
              </h1>
              {presence && (
                <span className="router-presence" role="status">
                  <span className="ev-dot" aria-hidden="true" />
                  {presence}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="header-actions">
          {activity}
          <button
            type="button"
            className="icon"
            aria-label={t("Find in conversation")}
            title={`${t("Find in conversation")} (${shortcutLabel("Mod+F")})`}
            onClick={() => find.current?.()}
          >
            <Search />
          </button>
          {end}
        </div>
      </header>
      <ErrorLine message={actionError || error || connectionError} />
      <PanelBoundary resetKeys={[projectId, view?.conversation.id]}>
        <Transcript
          key={view?.conversation.id}
          projectId={projectId}
          view={view}
          hidden={hidden}
          mode="chat"
          findRef={find}
          quote={quote}
          openQuoteAnchor={openQuoteAnchor}
          retry={enabled && failed ? retryAction : undefined}
          retryTurn={enabled && !failed && !running && !queued.length ? retryAction : undefined}
          questions={questions}
          questionFocus={questionFocus}
          ensureQuestion={ensureQuestion}
          questionStatus={questionStatus}
          messageFocus={messageFocus}
          onOpenTask={openRouterTask}
          empty={emptySurface}
          loadEarlier={loadEarlier}
        />
      </PanelBoundary>
      <div className="composer-dock" data-has-messages={!!view?.entries.length || !!queued.length}>
        {count > 0 && (
          <nav
            className="question-reminders"
            aria-label={t("{count} pending questions", { count })}
          >
            <span className="inline-flex items-center gap-2 shrink-0">
              <span className="attention-dot" />
              {count === 1 ? t("1 pending question") : t("{count} pending questions", { count })}
            </span>
            <div className="min-w-0 flex-1 overflow-auto">
              {questionsHistory?.hasMore && count > pending.length && (
                <button
                  type="button"
                  title={questionsHistory.error}
                  disabled={questionsHistory.loading}
                  onClick={() => void questionsHistory.loadMore()}
                >
                  {questionsHistory.loading
                    ? t("Loading…")
                    : questionsHistory.error
                      ? t("Retry")
                      : t("Load earlier questions")}
                </button>
              )}
              {pending.map((item) => (
                <button type="button" key={item.id} onClick={() => openQuestion(item.id)}>
                  <span className="truncate">{plainText(item.items[0]?.question ?? "")}</span>
                  <ChevronRight />
                </button>
              ))}
            </div>
          </nav>
        )}
        <RouterTaskStrip key={projectId} projectId={projectId} focus={taskFocus} />
        <RouterComposer
          projectId={projectId}
          tickets={tickets}
          queued={queued}
          queueBusy={queueBusy}
          onWithdrawQueued={withdrawQueuedInput}
          hidden={hidden}
          textarea={textarea}
          view={view}
          stopping={busy}
          readiness={readiness}
          openModels={openModels}
          openQuoteAnchor={openQuoteAnchor}
          stop={running ? stopRouter : undefined}
        />
      </div>
    </section>
  );
});
