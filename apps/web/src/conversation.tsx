import {
  type BackgroundTaskId,
  type ConversationViewPayload,
  type ProjectId,
  parseConversationView,
  type QuestionId,
  type RouterQuestion,
  type TicketId,
} from "@eevee/protocol";
import type { ConversationStreamEvent } from "@eevee/protocol/client";
import {
  ArrowDown,
  ArrowRight,
  ChevronsUpDown,
  ChevronUp,
  KanbanSquare,
  LoaderCircle,
  Reply,
  X,
} from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { ticketAddress } from "./address.ts";
import { SentAnnotations } from "./annotations.tsx";
import { useStream } from "./api.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { MessageImages } from "./message-images.tsx";
import { userReferenceKey } from "./message-references.ts";
import { useReadingMemory } from "./navigation.ts";
import { PlaceLink } from "./place-link.tsx";
import type { QuestionLoadState } from "./project-events.tsx";
import { QuestionTurn, useQuestionRows } from "./question-turn.tsx";
import {
  type MessageFocus,
  parseQuoteAnchor,
  type Quote,
  type QuoteAnchor,
  splitLeadingQuote,
} from "./quote.ts";
import { firstMissedKey } from "./reply-reads.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { createRowKeys } from "./row-keys.ts";
import { QuoteAnchorLabel, SelectionQuote } from "./selection-quote.tsx";
import { TaskNotice } from "./task-notice.tsx";
import { showError } from "./toast.tsx";
import {
  formatMessageTime,
  isGroupedMessage,
  latestRouterRetryKey,
  messageSpeaker,
  type Prose,
  type ReplacedTurn,
  readableCount,
  splitLiveTranscript,
  type TicketSource,
  type TranscriptItem,
} from "./transcript.ts";
import {
  LivePhase,
  RunError,
  RunFeedback,
  Thoughts,
  TypingDots,
  useTranscriptTps,
} from "./transcript-awareness.tsx";
import { useTranscriptFind } from "./transcript-find.tsx";
import { entryIdFromKey, type ReadEntries, reduceWindows } from "./transcript-history.ts";
import {
  positionKey,
  questionIdFromKey,
  readPosition,
  savePosition,
  type TranscriptFocus,
} from "./transcript-position.ts";
import { buildQuotedTargets, focusRowKey, type TranscriptTarget } from "./transcript-targets.ts";
import { useTranscriptViewport } from "./transcript-viewport.ts";
import {
  AssistantChatMeta,
  AssistantFooter,
  MessageActions,
  WorkedGroup,
} from "./transcript-work.tsx";
import { TurnRail } from "./turn-rail.tsx";
import { Empty } from "./ui.tsx";
import { useEarlierMessages, useTranscriptHistory } from "./use-transcript-history.ts";

type Connection = (signal: AbortSignal) => AsyncIterable<ConversationStreamEvent>;
export function useConversation(connect: Connection, enabled = true) {
  const [view, setView] = useState<ConversationViewPayload>();
  const [failed, setFailed] = useState<Problem>();
  const pendingView = useRef<ConversationViewPayload | undefined>(undefined);
  const rafId = useRef<number | undefined>(undefined);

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
        cancelRaf();
        pendingView.current = undefined;
        setView(event.view);
        setFailed(undefined);
      } else if (event.type === "patch") {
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
        return undefined;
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

  const error = useStream(connect, receive, enabled);
  return { view, error: failed || error };
}

const conversationProblem = (detail: string): Problem => ({
  text: "This conversation stopped updating. Reload the page to continue.",
  detail,
});

const SHOWN_SOURCES = 2;

function MessageOrigin({ sources }: { sources: readonly TicketSource[] }) {
  const { t } = useI18n();
  const rich = useRichMarkdown();
  if (!rich) return null;
  const titled = sources.map(({ ticketId, title }) => ({
    ticketId,
    title: rich.tickets.get(ticketId)?.title ?? title ?? ticketId,
  }));
  const rest = titled.slice(SHOWN_SOURCES);
  return (
    <div className="message-origin">
      <KanbanSquare aria-hidden="true" />
      <span>{t("From ticket")}</span>
      {titled.slice(0, SHOWN_SOURCES).map(({ ticketId, title }) => (
        <PlaceLink
          key={ticketId}
          href={ticketAddress(rich.projectId, { id: ticketId })}
          title={title}
          open={() => rich.openBoardRef({ kind: "ticket", ticketId, selection: { id: ticketId } })}
        >
          {title}
        </PlaceLink>
      ))}
      {rest.length > 0 && (
        <span title={rest.map(({ title }) => title).join("\n")}>+{rest.length}</span>
      )}
    </div>
  );
}

const FOLDED_LINES = 8;
const FOLDED_CHARACTERS = 480;

function SentText({ text, reveal }: { text: string; reveal: boolean }) {
  const { t } = useI18n();
  const [chosen, choose] = useState(false);
  const long = text.length > FOLDED_CHARACTERS || text.split("\n").length > FOLDED_LINES + 1;
  if (reveal && long && !chosen) choose(true);
  const open = !long || chosen || reveal;
  return (
    <>
      <p className="sent-text" data-folded={!open || undefined}>
        {text}
      </p>
      {long && (
        <button
          type="button"
          className="sent-text-toggle"
          aria-expanded={open}
          onClick={() => choose(!open)}
        >
          {t(open ? "Collapse" : "Show the whole message")}
        </button>
      )}
    </>
  );
}

const Message = memo(function Message({
  item,
  mode,
  match,
  grouped,
  groupedNext,
  flashing,
  quoteTarget,
  onJumpQuote,
  onOpenTask,
  quote: onQuote,
  markMessage,
  source,
  openQuoteAnchor,
  speed,
  edit,
  retry,
  continueReply,
}: {
  item: Prose;
  mode: "chat" | "log";
  match: boolean;
  grouped?: boolean;
  groupedNext?: boolean;
  flashing?: boolean;
  quoteTarget?: TranscriptTarget;
  onJumpQuote?: (target: TranscriptTarget) => void;
  onOpenTask?: (taskId: BackgroundTaskId) => void;
  quote?: Quote;
  markMessage?: (entryId: number) => void;
  source: (key: string) => MessageFocus | undefined;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  speed?: number;
  edit?: () => void;
  retry?: RetryAction;
  continueReply?: () => void;
}) {
  const { t } = useI18n();
  const { markEntryId } = item;
  const mark = markMessage && markEntryId ? () => markMessage(markEntryId) : undefined;
  const quote = onQuote && ((text: string) => onQuote(text, source(item.key)));
  const chat = mode === "chat";
  const time = chat ? formatMessageTime(item.at) : "";
  const sender = item.from && (
    <span className="notice-from">{item.from === "router" ? "Router" : item.from}</span>
  );
  const className =
    item.kind === "user" ? "message user-message" : item.kind === "notice" ? "notice" : "message";
  const assistant = item.kind === "assistant" && !item.streaming;
  const hasReply = assistant && !!item.text.trim();
  const showActions = chat && (hasReply || (assistant && !!retry));
  const showMeta = hasReply && !item.interim;
  const speaker = chat ? messageSpeaker(item) : undefined;
  return (
    <div
      className={className}
      data-transcript-key={item.key}
      tabIndex={-1}
      data-match={match || undefined}
      data-grouped={grouped || undefined}
      data-grouped-next={groupedNext || undefined}
      data-flash={flashing || undefined}
    >
      {speaker && <h2 className="sr-only" aria-label={t(speaker)} />}
      {time && item.kind !== "user" && !showActions && (
        <span className="row-time tabular-nums" aria-hidden="true">
          {time}
        </span>
      )}
      {item.kind === "user" ? (
        (() => {
          const split = item.text ? splitLeadingQuote(item.text) : { body: "" };
          const anchored = split.quote ? parseQuoteAnchor(split.quote) : undefined;
          const references = item.references ?? [];
          const copyText =
            split.body ||
            item.annotations
              ?.flatMap((annotation) => [annotation.excerpt, annotation.feedback])
              .filter(Boolean)
              .join("\n") ||
            references.map(({ label }) => label).join(", ");
          return (
            <>
              {chat && (copyText.trim() || mark || edit || retry || time) && (
                <MessageActions
                  text={copyText}
                  quote={quote}
                  mark={mark}
                  edit={edit}
                  retry={retry}
                  time={time}
                  own
                />
              )}
              {item.images && <MessageImages images={item.images} />}
              {item.annotations && (
                <SentAnnotations items={item.annotations} open={openQuoteAnchor} />
              )}
              {(item.text || references.length > 0) && (
                <>
                  {split.quote &&
                    (anchored?.anchor ? (
                      <blockquote
                        className="user-reply-quote"
                        data-anchored="true"
                        title={anchored.excerpt || undefined}
                      >
                        <QuoteAnchorLabel anchor={anchored.anchor} open={openQuoteAnchor} />
                        {anchored.excerpt && <span>{anchored.excerpt}</span>}
                      </blockquote>
                    ) : chat && quoteTarget && onJumpQuote ? (
                      <button
                        type="button"
                        className="user-reply-quote"
                        data-jumpable="true"
                        title={t("Jump to quoted message")}
                        onClick={() => onJumpQuote(quoteTarget)}
                      >
                        <Reply aria-hidden="true" />
                        <span>{split.quote}</span>
                      </button>
                    ) : (
                      <blockquote className="user-reply-quote" title={split.quote}>
                        <span>{split.quote}</span>
                      </blockquote>
                    ))}
                  {split.body && <SentText text={split.body} reveal={match || !!flashing} />}
                </>
              )}
            </>
          );
        })()
      ) : item.kind === "error" ? (
        <RunError detail={item.text} />
      ) : (
        <>
          {sender && item.kind === "notice" && chat ? (
            <header className="notice-header">{sender}</header>
          ) : (
            sender
          )}
          {item.kind === "assistant" && item.sources && <MessageOrigin sources={item.sources} />}
          {item.thinking && <Thoughts text={item.thinking} active={item.thinkingActive} />}
          {item.task ? (
            <TaskNotice task={item.task} />
          ) : (
            item.text && (
              <Markdown
                source={item.text}
                streaming={item.streaming}
                routerEntryId={
                  chat && item.kind === "assistant" && !item.streaming
                    ? entryIdFromKey(item.key)
                    : undefined
                }
              />
            )
          )}
        </>
      )}
      {!!item.references?.length && (
        <ul className="message-references">
          {item.references.map((reference) => (
            <li key={userReferenceKey(reference)} title={reference.detail}>
              <span>{t(reference.kind === "file" ? "File" : "Ticket")}</span> {reference.label}
            </li>
          ))}
        </ul>
      )}
      {item.completion && (
        <p className="message-completion" data-completion={item.completion}>
          {t(
            item.completion === "length"
              ? "Response truncated (reached output length limit)"
              : item.completion === "aborted"
                ? "Stopped"
                : "Model returned an empty response.",
          )}
          {item.completion === "length" && continueReply && (
            <button type="button" className="button" onClick={continueReply}>
              {t("Continue writing")}
            </button>
          )}
        </p>
      )}
      {item.task && onOpenTask && (
        <button
          type="button"
          className="notice-action"
          onClick={() => item.task && onOpenTask(item.task.taskId)}
        >
          {t("Show task")} <ArrowRight />
        </button>
      )}
      {showActions && (
        <footer className="message-meta">
          <MessageActions text={item.text} quote={quote} mark={mark} retry={retry} time={time} />
          {showMeta && (
            <AssistantChatMeta
              model={item.model}
              durationMs={item.durationMs}
              speed={speed ?? item.speed}
              tokens={item.tokens}
            />
          )}
        </footer>
      )}
      {!chat && showMeta && (
        <AssistantFooter
          text={item.text}
          model={item.model}
          durationMs={item.durationMs}
          speed={speed ?? item.speed}
          tokens={item.tokens}
          quote={quote}
        />
      )}
    </div>
  );
});

function ReplacedRow({ item }: { item: ReplacedTurn }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="replaced-turn"
      data-transcript-key={item.key}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {t("Edited")} · {t("Show the earlier version")}
      </summary>
      {open &&
        item.items.map((row) =>
          row.kind === "user" ? (
            <div key={row.key} className="message user-message">
              {row.images && <MessageImages images={row.images} />}
              {row.annotations && <SentAnnotations items={row.annotations} />}
              {row.text && <SentText text={row.text} reveal={false} />}
              {row.references?.map((reference) => (
                <span key={userReferenceKey(reference)} title={reference.detail}>
                  {reference.label}
                </span>
              ))}
            </div>
          ) : (
            row.kind === "assistant" && row.text && <Markdown key={row.key} source={row.text} />
          ),
        )}
    </details>
  );
}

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
  renderRow: (item: TranscriptItem, grouped: boolean, groupedNext: boolean) => ReactNode;
}) {
  const groupedBoundary = isGroupedMessage(prefix.at(-1), tail[0]);
  const [readKeys] = useState(createRowKeys);
  const rowKey = readKeys(prefix, tail);
  const settled = prefix.at(-1);
  const settledKey = settled && rowKey(settled.key);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the newest settled row can take over a streaming key.
  const prefixRows = useMemo(
    () =>
      prefix.map((item, i) => (
        <Fragment key={rowKey(item.key)}>
          {unreadKey === item.key && <UnreadDivider />}
          {renderRow(
            item,
            isGroupedMessage(prefix[i - 1], item),
            i === prefix.length - 1 ? groupedBoundary : isGroupedMessage(item, prefix[i + 1]),
          )}
        </Fragment>
      )),
    [prefix, renderRow, groupedBoundary, settledKey, unreadKey],
  );
  if (!tail.length) return prefixRows;
  return prefixRows.concat(
    tail.map((item, i) => (
      <Fragment key={rowKey(item.key)}>
        {unreadKey === item.key && <UnreadDivider />}
        {renderRow(
          item,
          i === 0 ? groupedBoundary : isGroupedMessage(tail[i - 1], item),
          isGroupedMessage(item, tail[i + 1]),
        )}
      </Fragment>
    )),
  );
});

type RetryAction = { run: () => void; busy: boolean };

export const Transcript = memo(function Transcript({
  view,
  projectId,
  readEntries,
  remember = true,
  empty,
  hidden = false,
  mode = "log",
  findRef,
  latestRef,
  questions,
  ensureQuestion,
  questionStatus,
  messageFocus,
  ticketId,
  onOpenTask,
  retry,
  retryTurn,
  continueTurn,
  editable,
  editMessage,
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
  mode?: "chat" | "log";
  findRef?: Ref<() => void>;
  latestRef?: Ref<() => void>;
  questions?: readonly RouterQuestion[];
  ensureQuestion?: (id: QuestionId, opts?: { readonly force?: boolean }) => void;
  questionStatus?: ReadonlyMap<QuestionId, QuestionLoadState>;
  messageFocus?: MessageFocus;
  ticketId?: TicketId;
  onOpenTask?: (taskId: BackgroundTaskId) => void;
  retry?: RetryAction;
  retryTurn?: RetryAction;
  continueTurn?: () => void;
  editable?: number;
  editMessage?: (entryId: number) => void;
  quote?: Quote;
  markMessage?: (entryId: number) => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  openSettings?: (section: "providers" | "models", provider?: string) => void;
  missedSince?: number;
}) {
  const { t, locale } = useI18n();
  const conversationId = view?.conversation.id;
  const storageKey =
    remember && conversationId ? positionKey(projectId, conversationId) : undefined;
  const [bookmark] = useState(() => (storageKey ? readPosition(storageKey) : undefined));
  const destination = useMemo<TranscriptFocus | undefined>(() => {
    if (!conversationId) return;
    if (messageFocus) return messageFocus;
    if (bookmark) return { ...bookmark, conversationId };
    return;
  }, [conversationId, messageFocus, bookmark]);
  const [dismissed, dismiss] = useState<TranscriptFocus>();
  const target = destination === dismissed ? undefined : destination;
  const selected =
    target && target.conversationId === conversationId && !ticketId
      ? questionIdFromKey(target.key)
      : undefined;
  const history = useTranscriptHistory(projectId, view, readEntries, hidden, target);
  const { live, agent } = useMemo(
    () => (view ? parseConversationView(view) : { live: undefined, agent: undefined }),
    [view],
  );
  const provider = agent?.model?.provider;
  const openFailureSettings = useMemo(
    () =>
      openSettings &&
      ((section: "providers" | "models") =>
        openSettings(section, section === "providers" ? provider : undefined)),
    [openSettings, provider],
  );
  const { speed, settled } = useTranscriptTps(view, live);
  const failure =
    live?.busy || live?.runFailure?.reason === "aborted" || live?.runFailure?.reason === "reset"
      ? undefined
      : live?.runFailure;
  const failureDetail = failure?.detail ?? live?.retryError;
  const { windows, canLoadEarlier, request, failure: loadError, load } = history;
  const { past, current } = useMemo(() => reduceWindows(windows), [windows]);
  const retryKey = useMemo(
    () => (retryTurn && live ? latestRouterRetryKey(current, live) : undefined),
    [retryTurn, current, live],
  );
  const chat = mode === "chat";
  const rows = useMemo(() => splitLiveTranscript(current, live), [current, live]);
  const settledRows = useMemo(
    () => (past.length ? past.concat(rows.prefix) : rows.prefix),
    [past, rows.prefix],
  );
  const { prefix, tail, background } = useQuestionRows({
    rows: { prefix: settledRows, tail: rows.tail },
    questions,
    selected,
    reveal: target?.conversationId === conversationId ? target?.key : undefined,
    chat,
    canLoadEarlier,
    locating: !history.resolved,
    ensureQuestion: hidden ? undefined : ensureQuestion,
  });
  const navigationRows = useMemo(
    () => (tail.some((item) => item.kind === "user") ? prefix.concat(tail) : prefix),
    [prefix, tail],
  );
  const quoteTargets = useMemo(
    () => (mode === "chat" ? buildQuotedTargets(navigationRows, extractLeadingQuote) : undefined),
    [mode, navigationRows],
  );
  const { frame, bar, query, match } = useTranscriptFind(
    findRef,
    hidden,
    canLoadEarlier || !!past.length,
    prefix,
    tail,
  );
  const matchKey = match?.key;
  const visibleItems = useMemo(() => (tail.length ? [...prefix, ...tail] : prefix), [prefix, tail]);
  const unreadKey = useMemo(
    () => firstMissedKey(visibleItems, missedSince),
    [visibleItems, missedSince],
  );
  const rowKey =
    target && target.conversationId === conversationId
      ? focusRowKey(visibleItems, target.key)
      : undefined;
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
    if (!found && selected && !questionStatus?.get(selected)?.error) return;
    if (!found) {
      if (target.offset === undefined) showError("Quoted source is unavailable");
      else if (storageKey) savePosition(storageKey);
    }
    handled.current = target;
  });
  const readable = readableCount(visibleItems, chat);
  const showEarlier = useEarlierMessages(history, hidden, readable, !!target);
  const viewport = useTranscriptViewport({
    hidden,
    chat,
    items: view ? visibleItems : undefined,
    latestId: view?.entries.at(-1)?.id,
    projectId,
    focus: found,
    storageKey,
    holdPosition: history.holdPosition,
    onEarlier: canLoadEarlier && !request && !loadError ? showEarlier : undefined,
    match,
    query,
  });
  const {
    ref,
    inner,
    flashingKey,
    handleWorkedExpand,
    showJump,
    unreadCount,
    floatingDate,
    jumpToLatest,
    jumpTo,
    jump,
  } = viewport;
  useImperativeHandle(latestRef, () => jumpToLatest);
  const reader = useReadingMemory<HTMLDivElement>(
    chat ? "router" : `worker:${conversationId}`,
    chat ? "transcript" : "none",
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
  const jumpTurn = useCallback((key: string) => jumpTo({ key }), [jumpTo]);
  const matchGroupKey = match?.groupKey;
  const renderRow = useCallback(
    (item: TranscriptItem, grouped: boolean, groupedNext: boolean) =>
      item.kind === "gap" ? (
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
      ) : item.kind === "question" ? (
        <QuestionTurn
          row={item}
          projectId={projectId}
          reveal={jump?.key === item.key ? jump : undefined}
          match={matchKey === item.key ? match : undefined}
          flashing={flashingKey === item.key}
          loadState={questionStatus?.get(item.item.id)}
          onRetry={ensureQuestion ? () => ensureQuestion(item.item.id, { force: true }) : undefined}
        />
      ) : item.kind === "worked" ? (
        <WorkedGroup
          item={item}
          flashing={flashingKey === item.key}
          foldKey={JSON.stringify([projectId, conversationId, item.key])}
          matchKey={matchGroupKey === item.key ? matchKey : undefined}
          onExpand={handleWorkedExpand}
        />
      ) : item.kind === "date" ? (
        <div className="date-divider" data-transcript-key={item.key}>
          <span className="tabular-nums">
            {item.date}
            {chat && item.weekday
              ? ` · ${new Date(`${item.date}T00:00`).toLocaleDateString(locale, { weekday: "short" })}`
              : ""}
          </span>
        </div>
      ) : item.kind === "compaction" ? (
        <details
          className="compaction-row"
          data-transcript-key={item.key}
          open={matchKey === item.key || undefined}
        >
          <summary>
            {t("Context compacted")}
            {item.delta !== undefined && item.delta > 0 && (
              <span className="tabular-nums">
                {" "}
                · {t("{count} tokens saved", { count: item.delta })}
              </span>
            )}
          </summary>
          {item.text && <Markdown source={item.text} />}
        </details>
      ) : item.kind === "replaced" ? (
        <ReplacedRow item={item} />
      ) : item.kind === "error" && item.text === failureDetail ? null : (
        <Message
          item={item}
          mode={mode}
          match={matchKey === item.key}
          grouped={chat && grouped}
          groupedNext={chat && groupedNext}
          flashing={flashingKey === item.key}
          quoteTarget={quoteTargets?.get(item.key)}
          onJumpQuote={quoteTargets ? jumpTo : undefined}
          onOpenTask={onOpenTask}
          quote={quote}
          markMessage={chat && !ticketId ? markMessage : undefined}
          source={source}
          openQuoteAnchor={openQuoteAnchor}
          speed={settled.get(item.key)}
          edit={
            editMessage && editable !== undefined && item.key === `${editable}:0`
              ? () => editMessage(editable)
              : undefined
          }
          retry={retryKey === item.key ? retryTurn : undefined}
          continueReply={retryKey === item.key ? continueTurn : undefined}
        />
      ),
    [
      projectId,
      conversationId,
      source,
      request,
      loadError,
      load,
      matchGroupKey,
      matchKey,
      jump,
      match,
      handleWorkedExpand,
      chat,
      t,
      locale,
      failureDetail,
      mode,
      flashingKey,
      quoteTargets,
      jumpTo,
      onOpenTask,
      quote,
      markMessage,
      ticketId,
      openQuoteAnchor,
      settled,
      retryKey,
      retryTurn,
      continueTurn,
      editable,
      editMessage,
      questionStatus,
      ensureQuestion,
    ],
  );
  const showTypingDots =
    chat &&
    !background &&
    Boolean(
      live?.busy &&
        live.retryAt === undefined &&
        !live.partialText &&
        !live.partialThinking &&
        !live.activeTools.length &&
        !live.partialToolCalls.length,
    );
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
            return { text, source: source(work?.dataset.readingKey ?? row?.dataset.transcriptKey) };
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
            aria-label={t(loadError ? "Dismiss" : "Cancel")}
            onClick={() => {
              if (storageKey && target?.offset !== undefined) savePosition(storageKey);
              dismiss(target);
            }}
          >
            <X />
          </button>
        </div>
      ) : (
        chat &&
        !bar && (
          <div className="floating-date-pill" aria-hidden="true">
            {floatingDate && <span className="tabular-nums">{floatingDate}</span>}
          </div>
        )
      )}
      {bar}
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
          {!windows.length &&
            !prefix.length &&
            !tail.length &&
            !live?.busy &&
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
          <TranscriptRows prefix={prefix} tail={tail} unreadKey={unreadKey} renderRow={renderRow} />
          {showTypingDots && live ? (
            <TypingDots live={live} />
          ) : (
            !chat &&
            live?.busy &&
            live.retryAt === undefined && <LivePhase live={live} speed={speed} />
          )}
          {(failure || live?.retryAt !== undefined || retry) && (
            <RunFeedback
              reason={failure?.reason}
              detail={failureDetail}
              retryAt={live?.retryAt}
              attempt={live?.attempt}
              retry={retry}
              openSettings={openFailureSettings}
            />
          )}
        </div>
      </div>
      {showJump && (
        <button
          className="icon jump-latest"
          type="button"
          data-busy={live?.busy || undefined}
          aria-label={
            unreadCount > 0
              ? `${t("Jump to latest")} (${t("{count} unread", { count: unreadCount })})`
              : t("Jump to latest")
          }
          title={t("Jump to latest")}
          onClick={jumpToLatest}
        >
          {unreadCount > 0 && <span className="jump-badge tabular-nums">{unreadCount}</span>}
          <ArrowDown />
        </button>
      )}
      <TurnRail items={navigationRows} scrollRef={ref} onJump={jumpTurn} />
    </div>
  );
});
