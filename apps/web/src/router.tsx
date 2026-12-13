import {
  type ConversationViewPayload,
  type InboxItem,
  type ProjectSummary,
  parseConversationView,
  type QueuedConversationInput,
  type RestoreRouterInputsResponse,
  type TicketSummary as Ticket,
} from "@eevee/protocol";
import { ArrowRight, ArrowUp, ChevronRight, Clock, Pencil, Square, X } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import { type BoardSelection, ticketNoticeSelection } from "./board.ts";
import { isStopShortcut } from "./composer-gates.ts";
import {
  joinedRestoredText,
  pendingUserInputs,
  queuedRowText,
  restoreQueuedText,
} from "./composer-queue.ts";
import { type TicketNoticeResolver, Transcript, useConversation } from "./conversation.tsx";
import { type Draft, draftMessage, hasDraft, routerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { InboxQuestionDock } from "./inbox.tsx";
import { loadAvailableModels, MessageComposer } from "./message-composer.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ProjectAvatar } from "./project-avatar.tsx";
import type { QuoteAnchor } from "./quote.ts";
import { RouterTaskStrip } from "./router-tasks.tsx";
import { showToast } from "./toast.tsx";
import { useStableLivePhase } from "./transcript-awareness.tsx";
import { ErrorLine } from "./ui.tsx";
import { getDraftStore, useDraft } from "./use-draft.ts";

const starters = [
  { label: "Explore the workspace", prompt: "Give me a quick tour of this workspace." },
  {
    label: "Review open tickets",
    prompt: "Summarize the open tickets and suggest what to tackle next.",
  },
  {
    label: "Plan next steps",
    prompt: "Help me make a short plan for the next steps in this project.",
  },
] as const;

function WelcomeEmptySurface({
  title,
  icon,
  onStart,
}: {
  title: string;
  icon?: string;
  onStart: (prompt: string) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="router-welcome" aria-label={t("Start a conversation")}>
      <ProjectAvatar icon={icon} />
      <h2>{title}</h2>
      <div>
        {starters.map(({ label, prompt }) => (
          <button key={label} type="button" className="button" onClick={() => onStart(t(prompt))}>
            {t(label)}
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
  quoteRequest,
  textarea,
  stop,
  stopping,
  readiness,
  openModels,
  openQuoteAnchor,
}: {
  projectId: string;
  tickets: Ticket[];
  queued: readonly QueuedConversationInput[];
  queueBusy: boolean;
  onWithdrawQueued: (id: number) => Promise<RestoreRouterInputsResponse["restored"] | undefined>;
  view?: ConversationViewPayload;
  hidden: boolean;
  quoteRequest?: { text: string };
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
  const picker = useAction();
  const handledQuote = useRef(quoteRequest);
  useLayoutEffect(() => {
    if (!quoteRequest || hidden || busy || handledQuote.current === quoteRequest) return;
    handledQuote.current = quoteRequest;
    const excerpt = quoteRequest.text.trim();
    if (!excerpt) return;
    store.change((current) => ({
      ...current,
      quote: { text: excerpt },
    }));
    textarea.current?.focus();
  }, [quoteRequest, store, busy, hidden, textarea]);
  const [queueOpen, setQueueOpen] = useState(true);
  const [editing, setEditing] = useState(false);
  const [detached, setDetached] = useState<Draft[]>([]);
  const stash = useRef<Draft | undefined>(undefined);
  function restoreStash() {
    const saved = stash.current;
    stash.current = undefined;
    setEditing(false);
    if (saved) store.change(() => saved);
  }

  async function editQueued(id: number) {
    if (busy || queueBusy || stash.current) return;
    const restored = await onWithdrawQueued(id);
    if (!restored?.length) return;
    stash.current = store.snapshot().draft;
    setEditing(true);
    store.change((current) => ({ ...current, text: joinedRestoredText(restored) }));
    textarea.current?.focus();
  }

  async function discardQueued(id: number) {
    if (busy || queueBusy) return;
    await onWithdrawQueued(id);
  }

  function cancelEdit() {
    const current = store.snapshot().draft;
    if (hasDraft(current)) setDetached((rows) => [...rows, current]);
    restoreStash();
    textarea.current?.focus();
  }

  function editDetached(index: number) {
    if (busy || stash.current) return;
    const row = detached[index];
    if (!row) return;
    stash.current = store.snapshot().draft;
    setEditing(true);
    setDetached((rows) => rows.filter((_, i) => i !== index));
    store.change(() => row);
    textarea.current?.focus();
  }

  function sendDetached(index: number) {
    const row = detached[index];
    if (!row || busy || queueBusy) return;
    void picker.run(async () => {
      await api.sendRouterMessage(projectId, draftMessage(row));
      setDetached((rows) => rows.filter((_, i) => i !== index));
    });
  }

  return (
    <MessageComposer
      projectId={projectId}
      input={input}
      textarea={textarea}
      view={view}
      tickets={tickets}
      hidden={hidden}
      disabled={stopping || picker.busy}
      blockReason={readiness?.blocksRouter ? readiness.summary : undefined}
      openQuoteAnchor={openQuoteAnchor}
      onSent={editing ? restoreStash : undefined}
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
      <ErrorLine message={picker.error} />
      {(queued.length > 0 || detached.length > 0 || editing) && (
        <section className="composer-queue queue-tray" aria-label={t("Pending messages")}>
          <button
            type="button"
            className="queue-tray-toggle"
            aria-expanded={queueOpen}
            onClick={() => setQueueOpen((open) => !open)}
          >
            <ChevronRight className={queueOpen ? "rotate-90" : undefined} aria-hidden="true" />
            <Clock aria-hidden="true" />
            <span>{t("{count} queued messages", { count: queued.length + detached.length })}</span>
          </button>
          {queueOpen && (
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
                      onClick={() => void discardQueued(input.id)}
                    >
                      <X />
                    </button>
                  </li>
                );
              })}
              {detached.map((row, index) => {
                const label = queuedRowText(row, t("Attachment"));
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: detached rows are plain drafts without ids.
                  <li key={`detached:${index}`}>
                    <span className="queue-tray-text" title={label}>
                      {label}
                    </span>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Send message")}
                      title={t("Send message")}
                      disabled={busy || queueBusy}
                      onClick={() => sendDetached(index)}
                    >
                      <ArrowUp />
                    </button>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Edit queued message")}
                      title={t("Edit queued message")}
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
                      onClick={() => setDetached((rows) => rows.filter((_, i) => i !== index))}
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
              <span>{t("Editing queued message")}</span>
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
  openBoardItem,
  running,
  failed,
  pendingInbox,
  questionItem,
  openInbox,
  quote,
  quoteRequest,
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
  openBoardItem: (selection: BoardSelection) => void;
  running: boolean;
  failed: boolean;
  pendingInbox: number;
  questionItem?: InboxItem;
  openInbox: () => void;
  quote: (text: string) => void;
  quoteRequest?: { text: string };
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
          store.change((current) => ({
            ...current,
            text: restoreQueuedText(current.text, restored),
          }));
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
  const [taskFocus, setTaskFocus] = useState<{ taskId: string; at: number }>();
  const openRouterTask = useCallback(
    (taskId: string) => setTaskFocus({ taskId, at: Date.now() }),
    [],
  );
  const workerNotice = useMemo<TicketNoticeResolver>(
    () => ({
      labelFor: (ticketId: string) =>
        ticketNoticeSelection(ticketId, tickets) ? t("Open ticket") : undefined,
      open: (ticketId: string) => {
        const selection = ticketNoticeSelection(ticketId, tickets);
        if (selection) openBoardItem(selection);
      },
    }),
    [tickets, t, openBoardItem],
  );
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listRouterEntries(projectId, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse() };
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
      <WelcomeEmptySurface title={project.title} icon={projectIcon} onStart={startFromWelcome} />
    ),
    [project.title, projectIcon, startFromWelcome],
  );
  return (
    <section className="pane router" hidden={hidden} aria-label={t("Router")}>
      <header className="bar router-bar">
        <div className="header-lead">
          {start}
          <div className="router-contact">
            <ProjectAvatar icon={projectIcon} />
            <div className="router-contact-info">
              <h1 className="truncate">{project.title}</h1>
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
          {end}
        </div>
      </header>
      <ErrorLine message={actionError || error || connectionError} />
      {pendingInbox > 0 && !questionItem && (
        <button className="pending-inbox" type="button" onClick={openInbox}>
          <span className="attention-dot" aria-hidden="true" />
          <span className="truncate">{t("{count} pending in Inbox", { count: pendingInbox })}</span>
          <ArrowRight className="pinned-bar-arrow" />
        </button>
      )}
      <PanelBoundary resetKeys={[projectId, view?.conversation.id]}>
        <Transcript
          key={view?.conversation.id}
          projectId={projectId}
          view={view}
          hidden={hidden}
          mode="chat"
          quote={quote}
          openQuoteAnchor={openQuoteAnchor}
          retry={enabled && failed ? retryAction : undefined}
          retryTurn={enabled && !failed && !running && !queued.length ? retryAction : undefined}
          workerNotice={workerNotice}
          onOpenTask={openRouterTask}
          empty={emptySurface}
          loadEarlier={loadEarlier}
        />
      </PanelBoundary>
      <div className="composer-dock" data-has-messages={!!view?.entries.length || !!queued.length}>
        <RouterTaskStrip key={projectId} projectId={projectId} focus={taskFocus} />
        {questionItem && (
          <InboxQuestionDock
            projectId={projectId}
            item={questionItem}
            moreCount={Math.max(0, pendingInbox - 1)}
            openInbox={openInbox}
          />
        )}
        <RouterComposer
          projectId={projectId}
          tickets={tickets}
          queued={queued}
          queueBusy={queueBusy}
          onWithdrawQueued={withdrawQueuedInput}
          hidden={hidden}
          quoteRequest={quoteRequest}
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
