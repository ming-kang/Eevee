import {
  type AgentRef,
  agentStateOf,
  asConversationView,
  type BackgroundTaskId,
  ConversationTranscript,
  type ConversationViewPayload,
  liveStateOf,
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  type TicketId,
} from "@eevee/protocol";
import type { ConversationStreamEvent } from "@eevee/protocol/client";
import { ChevronsUpDown, ChevronUp, LoaderCircle, X } from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useStream } from "./api.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { selectionText } from "./genui/selection.ts";
import { useReadReply } from "./genui/use-read-reply.ts";
import { useI18n } from "./i18n.tsx";
import { displayedFailure, groupModelErrorItems } from "./model-error-groups.ts";
import { useReadingMemory, useVisit } from "./navigation.ts";
import { QuestionTurn, useQuestionRows } from "./question-turn.tsx";
import { type DisplayAnchor, type MessageFocus, type Quote, splitLeadingQuote } from "./quote.ts";
import { firstMissedKey } from "./reply-reads.ts";
import { createRowKeys } from "./row-keys.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import { ShellHandoffContext } from "./shell-handoff.ts";
import { showError } from "./toast.ts";
import type { OpenRecord } from "./tool-step-action.ts";
import {
  firstReadableKey,
  isGroupedMessage,
  latestRouterContinueKey,
  type Prose,
  splitLiveTranscript,
  stoppedBetweenReplies,
  type TranscriptItem,
} from "./transcript.ts";
import { LivePhase, RunFeedback, useTranscriptTps } from "./transcript-awareness.tsx";
import { useSummaryReader } from "./transcript-compaction.tsx";
import { useTranscriptFind } from "./transcript-find.tsx";
import type { ReadEntries } from "./transcript-history.ts";
import { Message, type RetryAction } from "./transcript-message.tsx";
import {
  positionKey,
  questionIdFromKey,
  readPosition,
  savePosition,
  type TranscriptFocus,
} from "./transcript-position.ts";
import { buildQuotedTargets, focusRow, replyThoughtKey } from "./transcript-targets.ts";
import {
  type ReturnToReading,
  TranscriptPage,
  useTranscriptViewport,
} from "./transcript-viewport.ts";
import { WorkedGroup } from "./transcript-work.tsx";
import { TurnRail } from "./turn-rail.tsx";
import { Empty } from "./ui.tsx";
import { useEarlierMessages, useTranscriptHistory } from "./use-transcript-history.ts";
import { workerFocus } from "./worker-exchange.ts";

type Connection = (signal: AbortSignal, from?: number) => AsyncIterable<ConversationStreamEvent>;
export function useConversation(connect: Connection, enabled = true) {
  const [view, setView] = useState<ConversationViewPayload>();
  const [failed, setFailed] = useState<Problem>();
  const pendingView = useRef<ConversationViewPayload | undefined>(undefined);
  const rafId = useRef<number | undefined>(undefined);
  const attached = useRef(false);
  const holder = useRef<{ connect: Connection; transcript: ConversationTranscript }>(undefined);
  if (!holder.current || holder.current.connect !== connect) {
    holder.current = {
      connect,
      transcript: new ConversationTranscript(async () => ({ items: [] })),
    };
  }

  const cancelRaf = useCallback(() => {
    if (rafId.current !== undefined) {
      cancelAnimationFrame(rafId.current);
      rafId.current = undefined;
    }
  }, []);

  useEffect(() => cancelRaf, [cancelRaf]);

  const receive = useCallback(
    (event: ConversationStreamEvent) => {
      if (event.type === "snapshot") {
        attached.current = true;
        cancelRaf();
        pendingView.current = undefined;
        holder.current?.transcript.merge(asConversationView(event.view));
        setView(event.view);
        setFailed(undefined);
      } else if (event.type === "patch") {
        holder.current?.transcript.merge(asConversationView(event.view));
        pendingView.current = event.view;
        if (rafId.current === undefined) {
          rafId.current = requestAnimationFrame(() => {
            rafId.current = undefined;
            const next = pendingView.current;
            pendingView.current = undefined;
            if (next) {
              setView(next);
              setFailed(undefined);
            }
          });
        }
      } else if (event.type === "failed") {
        cancelRaf();
        if (pendingView.current) {
          setView(pendingView.current);
          pendingView.current = undefined;
        }
        setFailed(conversationProblem(event.message));
      } else if (event.type === "reset") {
        if (attached.current) return undefined;
        setFailed({ text: "A message in this conversation is too large to show here." });
        return true;
      } else if (event.reason === "terminal" || event.reason === "completed") {
        cancelRaf();
        if (pendingView.current) {
          setView(pendingView.current);
          pendingView.current = undefined;
        }
        if (event.message) setFailed(conversationProblem(event.message));
        return true;
      }
      return undefined;
    },
    [cancelRaf],
  );

  const streamConnect = useCallback(
    (signal: AbortSignal) => {
      attached.current = false;
      return connect(signal, holder.current?.transcript.resume?.from);
    },
    [connect],
  );
  const error = useStream(streamConnect, receive, enabled);
  return { view, error: failed || error };
}

const conversationProblem = (detail: string): Problem => ({
  text: "This conversation stopped updating. Reload the page to continue.",
  detail,
});

function HistoryButton({
  gap = false,
  pending,
  disabled,
  error,
  onClick,
}: {
  gap?: boolean;
  pending: boolean;
  disabled: boolean;
  error?: Problem;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      className="history-button"
      type="button"
      disabled={disabled}
      aria-busy={pending || undefined}
      title={error && problemText(error, t)}
      data-error={!!error || undefined}
      onClick={onClick}
    >
      {pending ? (
        <LoaderCircle className="animate-spin" />
      ) : gap ? (
        <ChevronsUpDown />
      ) : (
        <ChevronUp />
      )}
      {pending
        ? t("Loading…")
        : error
          ? t("Couldn’t load messages. Retry")
          : t(gap ? "Load messages in between" : "Earlier messages")}
    </button>
  );
}

const extractLeadingQuote = (text: string) => splitLeadingQuote(text).quote;

function UnreadDivider() {
  const { t } = useI18n();
  return <div className="unread-divider">{t("New messages")}</div>;
}

const TranscriptRows = memo(function TranscriptRows({
  prefix,
  tail,
  unreadKey,
  renderRow,
}: {
  prefix: readonly TranscriptItem[];
  tail: readonly TranscriptItem[];
  unreadKey?: string;
  renderRow: (
    item: TranscriptItem,
    grouped: boolean,
    groupedNext: boolean,
    identity: string,
  ) => ReactNode;
}) {
  const groupedBoundary = isGroupedMessage(prefix.at(-1), tail[0]);
  const [readKeys] = useState(createRowKeys);
  const rowKey = readKeys(prefix, tail);
  const settled = prefix.at(-1);
  const settledKey = settled && rowKey(settled);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the newest settled row can take over a streaming key.
  const prefixRows = useMemo(
    () =>
      prefix.map((item, i) => {
        const identity = rowKey(item);
        return (
          <Fragment key={identity}>
            {unreadKey === item.key && <UnreadDivider />}
            {renderRow(
              item,
              isGroupedMessage(prefix[i - 1], item),
              i === prefix.length - 1 ? groupedBoundary : isGroupedMessage(item, prefix[i + 1]),
              identity,
            )}
          </Fragment>
        );
      }),
    [prefix, renderRow, groupedBoundary, settledKey, unreadKey],
  );
  if (!tail.length) return prefixRows;
  return prefixRows.concat(
    tail.map((item, i) => {
      const identity = rowKey(item);
      return (
        <Fragment key={identity}>
          {unreadKey === item.key && <UnreadDivider />}
          {renderRow(
            item,
            i === 0 ? groupedBoundary : isGroupedMessage(tail[i - 1], item),
            isGroupedMessage(item, tail[i + 1]),
            identity,
          )}
        </Fragment>
      );
    }),
  );
});

function useTranscriptReader(
  chat: boolean,
  conversationId: number | undefined,
  besideCenter: string | undefined,
  searching: boolean,
) {
  const { entry, place } = useVisit();
  const visible = place.surface === "center" ? besideCenter : undefined;
  const [previous, setPrevious] = useState({ entry, visible, restore: true });
  if (entry !== previous.entry || visible !== previous.visible) {
    setPrevious({ entry, visible, restore: !visible || previous.visible !== visible });
  }
  return useReadingMemory<HTMLDivElement>(
    chat ? "router" : `worker:${conversationId}`,
    chat ? "transcript" : "none",
    { restoreScroll: !chat || (!searching && previous.restore) },
  );
}

export const Transcript = memo(function Transcript({
  view,
  projectId,
  readEntries,
  remember = true,
  empty,
  hidden = false,
  mode,
  findRef,
  latestRef,
  currentTurnRef,
  openRecord,
  openSummary,
  searchHistory,
  onReadingDate,
  onReturn,
  questions,
  ensureQuestion,
  unavailableQuestions,
  messageFocus,
  ticketId,
  taskOwner,
  onOpenTask,
  retry,
  continueTurn,
  quote,
  markMessage,
  openQuoteAnchor,
  openSettings,
  missedSince,
}: {
  view?: ConversationViewPayload;
  projectId: ProjectId;
  readEntries: ReadEntries;
  remember?: boolean;
  empty?: ReactNode;
  hidden?: boolean;
  mode: "chat" | "worker";
  findRef?: Ref<() => void>;
  latestRef?: Ref<() => void>;
  currentTurnRef?: RefObject<string | undefined>;
  openRecord?: OpenRecord;
  openSummary?: (entryId: number) => void;
  searchHistory?: (search: string) => void;
  onReadingDate?: (date?: string) => void;
  onReturn?: (back?: ReturnToReading) => void;
  questions?: readonly RouterQuestion[];
  ensureQuestion?: (id: QuestionId) => void;
  unavailableQuestions?: ReadonlySet<QuestionId>;
  messageFocus?: MessageFocus;
  ticketId?: TicketId;
  taskOwner: AgentRef;
  onOpenTask: (taskId: BackgroundTaskId) => void;
  retry?: RetryAction;
  continueTurn?: () => void;
  quote?: Quote;
  markMessage?: (entryId: number) => void;
  openQuoteAnchor?: (anchor: DisplayAnchor) => void;
  openSettings?: (section: "providers" | "models", provider?: string) => void;
  missedSince?: number;
}) {
  const { t, locale } = useI18n();
  const conversationId = view?.conversation.id;
  const storageKey =
    remember && conversationId ? positionKey(projectId, conversationId) : undefined;
  const bookmark = useMemo(() => (storageKey ? readPosition(storageKey) : undefined), [storageKey]);
  const destination = useMemo<TranscriptFocus | undefined>(() => {
    if (!conversationId) return;
    if (messageFocus) return messageFocus;
    if (bookmark) return { ...bookmark, conversationId };
    return;
  }, [conversationId, messageFocus, bookmark]);
  const [navigation, navigate] = useState({ destination, target: destination });
  if (navigation.destination !== destination) navigate({ destination, target: destination });
  const { target } = navigation;
  const jumpTurn = useCallback(
    (key: string) => {
      if (conversationId) navigate({ destination, target: { key, conversationId, turn: true } });
    },
    [conversationId, destination],
  );
  const jumpResult = useCallback(
    (key: string) => {
      if (conversationId) navigate({ destination, target: { key, conversationId } });
    },
    [conversationId, destination],
  );
  const selected =
    target && target.conversationId === conversationId && !ticketId
      ? questionIdFromKey(target.key)
      : undefined;
  const history = useTranscriptHistory(projectId, view, readEntries, hidden, target);
  const live = liveStateOf(view);
  const agent = agentStateOf(view);
  const provider = agent.model?.provider;
  const openFailureSettings = useMemo(
    () =>
      openSettings &&
      ((section: "providers" | "models") =>
        openSettings(section, section === "providers" ? provider : undefined)),
    [openSettings, provider],
  );
  const { speed, settled } = useTranscriptTps(view, live);
  const failure = displayedFailure(live);
  const retryAt = live?.generation?.retry?.at;
  const busy = live?.run !== undefined;
  const failureDetail = failure?.detail ?? live?.generation?.retry?.error;
  const {
    past,
    current,
    hasEntries,
    latestEntryId,
    canLoadEarlier,
    request,
    failure: loadError,
    load,
  } = history;
  const continueKey = useMemo(
    () => (continueTurn ? latestRouterContinueKey(current, live) : undefined),
    [continueTurn, current, live],
  );
  const chat = mode === "chat";
  const rows = useMemo(() => splitLiveTranscript(current, live), [current, live]);
  const settledRows = useMemo(
    () => (past.length ? past.concat(rows.prefix) : rows.prefix),
    [past, rows.prefix],
  );
  const grouped = useMemo(
    () => groupModelErrorItems(settledRows, rows.tail, live),
    [settledRows, rows.tail, live],
  );
  const { prefix, tail } = useQuestionRows({
    rows: grouped,
    questions,
    selected,
    reveal: target?.conversationId === conversationId ? target?.key : undefined,
    chat,
    busy,
    locating: !history.resolved,
    ensureQuestion: hidden ? undefined : ensureQuestion,
  });
  const navigationRows = useMemo(
    () => (tail.some((item) => item.kind === "user") ? prefix.concat(tail) : prefix),
    [prefix, tail],
  );
  const readReply = useReadReply(chat);
  const quoteTargets = useMemo(
    () => (chat ? buildQuotedTargets(navigationRows, extractLeadingQuote, readReply) : undefined),
    [chat, navigationRows, readReply],
  );
  const find = useTranscriptFind(
    findRef,
    hidden,
    canLoadEarlier || !!past.length,
    readReply,
    prefix,
    tail,
    chat,
    searchHistory,
  );
  const { frame, query, match } = find;
  const matchKey = match?.key;
  const visibleItems = useMemo(() => (tail.length ? [...prefix, ...tail] : prefix), [prefix, tail]);
  const unreadKey = useMemo(
    () => firstMissedKey(visibleItems, missedSince),
    [visibleItems, missedSince],
  );
  const locate = chat ? focusRow : workerFocus;
  const destinationRow =
    target && target.conversationId === conversationId
      ? locate(visibleItems, target.key)
      : undefined;
  const stepKey = target?.offset === undefined ? destinationRow?.stepKey : undefined;
  const rowKey = stepKey ?? destinationRow?.key;
  const found = useMemo(
    () =>
      !rowKey || !target ? undefined : rowKey === target.key ? target : { ...target, key: rowKey },
    [target, rowKey],
  );
  const handled = useRef<TranscriptFocus>(undefined);
  useEffect(() => {
    if (hidden || !target || handled.current === target || request || loadError) return;
    if (!found && history.reveal) {
      history.reveal();
      return;
    }
    if (!found && selected && !unavailableQuestions?.has(selected)) return;
    if (!found) {
      if (target.offset === undefined) showError("Quoted source is unavailable");
      else if (storageKey) savePosition(storageKey);
    }
    handled.current = target;
  });
  const showEarlier = useEarlierMessages(
    history,
    hidden,
    firstReadableKey(visibleItems, chat),
    !!target,
  );
  const viewport = useTranscriptViewport({
    hidden,
    onReadingDate,
    onReturn,
    chat,
    items: view ? visibleItems : undefined,
    dateRows: { prefix, tail },
    projectId,
    focus: found,
    storageKey,
    onEarlier: canLoadEarlier && !request && !loadError ? showEarlier : undefined,
    match,
    query,
    dismissSupplement: find.dismissSupplement,
  });
  const {
    ref,
    inner,
    flashingKey,
    handleWorkedExpand,
    jumpToLatest: scrollToLatest,
    jumpTo,
    jump,
  } = viewport;
  function jumpToLatest() {
    if (target) navigate({ destination, target: undefined });
    scrollToLatest();
  }
  useImperativeHandle(latestRef, () => jumpToLatest);
  const reader = useTranscriptReader(
    chat,
    conversationId,
    chat && !hidden ? storageKey : undefined,
    !!match,
  );
  const transcriptRef = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      reader(node);
    },
    [ref, reader],
  );
  const source = useCallback(
    (key?: string): MessageFocus | undefined => {
      if (!conversationId || !key || key === "streaming") return;
      return { kind: "message", conversationId, key, ...(ticketId ? { ticketId } : {}) };
    },
    [conversationId, ticketId],
  );
  const {
    show,
    activeKey,
    reader: summaryReader,
    findBar,
  } = useSummaryReader({
    projectId,
    items: visibleItems,
    find,
    chat,
    hidden,
    quote,
    source,
  });
  const renderMessage = useCallback(
    ({ key, ...prose }: Prose, grouped: boolean, groupedNext: boolean) => (
      <Message
        {...prose}
        messageKey={key}
        mode={mode}
        match={matchKey === key && !prose.taskResults}
        matchThought={matchKey === replyThoughtKey(key)}
        taskMatchKey={match?.groupKey === key ? matchKey : undefined}
        taskReveal={stepKey && destinationRow?.key === key ? found : undefined}
        grouped={chat && grouped}
        groupedNext={chat && groupedNext}
        flashing={flashingKey === key}
        quoteTarget={quoteTargets?.get(key)}
        onJumpQuote={quoteTargets ? jumpTo : undefined}
        onOpenTask={onOpenTask}
        quote={quote}
        markMessage={chat && !ticketId ? markMessage : undefined}
        source={source}
        openQuoteAnchor={openQuoteAnchor}
        observedSpeed={settled.get(key)}
        continueReply={continueKey === key ? continueTurn : undefined}
      />
    ),
    [
      mode,
      chat,
      matchKey,
      match?.groupKey,
      stepKey,
      destinationRow?.key,
      found,
      flashingKey,
      quoteTargets,
      jumpTo,
      onOpenTask,
      quote,
      markMessage,
      ticketId,
      source,
      openQuoteAnchor,
      settled,
      continueKey,
      continueTurn,
    ],
  );
  const shellHandoff = useCallback(
    async (taskId: BackgroundTaskId) => {
      const { task } = await api.handoffTask(projectId, taskOwner, taskId);
      onOpenTask(task.id);
    },
    [projectId, taskOwner, onOpenTask],
  );
  const renderRow = useCallback(
    (item: TranscriptItem, grouped: boolean, groupedNext: boolean, identity: string) => {
      switch (item.kind) {
        case "gap":
          return (
            <div className="history-gap">
              <HistoryButton
                gap
                pending={request?.kind === "gap" && request.key === item.key}
                error={
                  loadError?.request.kind === "gap" && loadError.request.key === item.key
                    ? loadError.problem
                    : undefined
                }
                disabled={!!request}
                onClick={() => load(item)}
              />
            </div>
          );
        case "question":
          return (
            <QuestionTurn
              row={item}
              projectId={projectId}
              reveal={jump?.key === item.key ? jump : undefined}
              match={matchKey === item.key ? match : undefined}
              flashing={flashingKey === item.key}
            />
          );
        case "worked":
          return (
            <WorkedGroup
              item={item}
              reveal={stepKey && destinationRow?.key === item.key ? found : undefined}
              flashing={
                flashingKey === item.key ||
                (!!stepKey && flashingKey === stepKey && destinationRow?.key === item.key)
              }
              foldKey={JSON.stringify([projectId, conversationId, identity])}
              matchKey={match?.groupKey === item.key ? matchKey : undefined}
              openRecord={openRecord}
              jumpResult={jumpResult}
              onOpenTask={onOpenTask}
              onExpand={handleWorkedExpand}
            />
          );
        case "date":
          return (
            <div className="date-divider" data-transcript-key={item.key}>
              <span className="tabular-nums">
                {item.date}
                {chat && item.weekday
                  ? ` · ${new Date(`${item.date}T00:00`).toLocaleDateString(locale, { weekday: "short" })}`
                  : ""}
              </span>
            </div>
          );
        case "genui-check":
          return (
            <details className="genui-check-row" data-transcript-key={item.key}>
              <summary>
                {t("Told the Router about {count} blocks with problems", { count: item.blocks })}
              </summary>
              <p className="mt-2 whitespace-pre-wrap">{item.text}</p>
            </details>
          );
        case "compaction":
          return (
            <button
              type="button"
              className="summary-divider"
              data-transcript-key={item.key}
              data-find-skip
              aria-pressed={chat ? undefined : activeKey === item.key}
              disabled={chat && !openSummary}
              onClick={(event) =>
                chat ? openSummary?.(item.entryId) : show(item, event.currentTarget)
              }
            >
              <span>{t("Conversation summary")}</span>
            </button>
          );
      }
      return renderMessage(item, grouped, groupedNext);
    },
    [
      request,
      loadError,
      load,
      projectId,
      show,
      openSummary,
      activeKey,
      jump,
      matchKey,
      match,
      flashingKey,
      conversationId,
      handleWorkedExpand,
      stepKey,
      destinationRow?.key,
      found,
      openRecord,
      jumpResult,
      onOpenTask,
      chat,
      locale,
      t,
      renderMessage,
    ],
  );
  const stopped = stoppedBetweenReplies(visibleItems, live);
  return (
    <div className="transcript-frame" data-mode={mode} ref={frame}>
      {quote && !hidden && (
        <SelectionQuote
          scope={ref}
          quote={quote}
          format={(range, text) => {
            const node = range.startContainer;
            const element = node instanceof Element ? node : node.parentElement;
            const row =
              element?.closest<HTMLElement>(".worked") ??
              element?.closest<HTMLElement>("[data-transcript-key]");
            const work = element?.closest<HTMLElement>("[data-reading-key]");
            return {
              text: selectionText(range, text),
              source: source(work?.dataset.readingKey ?? row?.dataset.transcriptKey),
            };
          }}
        />
      )}
      {request?.kind === "reveal" || loadError?.request.kind === "reveal" ? (
        <div className="history-progress" role="status">
          {loadError ? (
            <button
              type="button"
              title={problemText(loadError.problem, t)}
              onClick={() => load(loadError.request)}
            >
              {t("Couldn’t load the message.")} <strong>{t("Retry")}</strong>
            </button>
          ) : (
            <>
              <LoaderCircle className="animate-spin" /> {t("Locating message…")}
            </>
          )}
          <button
            type="button"
            className="transcript-action"
            aria-label={t(loadError ? "Close" : "Cancel")}
            onClick={() => {
              if (storageKey && target?.offset !== undefined) savePosition(storageKey);
              navigate({ destination, target: undefined });
            }}
          >
            <X />
          </button>
        </div>
      ) : null}
      {findBar}
      {summaryReader}
      <div className="transcript scroll" ref={transcriptRef} {...viewport.events}>
        <div className="transcript-inner" ref={inner}>
          {canLoadEarlier && (
            <HistoryButton
              pending={request?.kind === "earlier"}
              disabled={!!request}
              error={loadError?.request.kind === "earlier" ? loadError.problem : undefined}
              onClick={showEarlier}
            />
          )}
          {!hasEntries &&
            !prefix.length &&
            !tail.length &&
            !busy &&
            (view && empty !== undefined && typeof empty !== "string" ? (
              empty
            ) : view ? (
              <Empty>{empty ?? t("No messages yet.")}</Empty>
            ) : (
              <div className="transcript-skeleton" role="status" aria-label={t("Connecting…")}>
                <span />
                <span />
                <span />
              </div>
            ))}
          <TranscriptPage
            firstEntryId={history.firstEntryId}
            panel={ref}
            remember={viewport.rememberPosition}
          >
            <ShellHandoffContext.Provider value={shellHandoff}>
              <TranscriptRows
                prefix={prefix}
                tail={tail}
                unreadKey={unreadKey}
                renderRow={renderRow}
              />
            </ShellHandoffContext.Provider>
          </TranscriptPage>
          {!chat && busy && retryAt === undefined && <LivePhase live={live} speed={speed} />}
          {stopped && (
            <p className="message-completion" role="status">
              {t("Stopped")}
            </p>
          )}
          {(failure || (!chat && retryAt !== undefined)) && (
            <RunFeedback
              reason={failure?.reason}
              detail={failureDetail}
              attempts={grouped.attempts}
              retryAt={retryAt}
              attempt={live?.generation?.attempt}
              retry={failure ? retry : undefined}
              openSettings={openFailureSettings}
            />
          )}
        </div>
      </div>
      <TurnRail
        router={
          chat && !hidden && conversationId
            ? { projectId, conversationId, latestEntryId }
            : undefined
        }
        items={navigationRows}
        read={readReply}
        scrollRef={ref}
        onJump={jumpTurn}
        edgeTurn={viewport.edgeTurn}
        currentTurnRef={currentTurnRef}
      />
    </div>
  );
});
