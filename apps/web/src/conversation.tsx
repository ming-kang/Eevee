import {
  type BackgroundTaskId,
  type ConversationViewPayload,
  type EntryRecordPayload,
  type ProjectId,
  parseConversationView,
  type QuestionId,
  type RouterQuestion,
  type TicketId,
} from "@eevee/protocol";
import type { ConversationStreamEvent } from "@eevee/protocol/client";
import { ArrowDown, ArrowRight, ChevronDown, ChevronUp, Reply, Search, X } from "lucide-react";
import {
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { SentAnnotations } from "./annotations.tsx";
import { useAction, useStream } from "./api.ts";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory } from "./navigation.ts";
import type { QuestionLoadState } from "./project-events.tsx";
import { QuestionTurn, useQuestionRows } from "./question-turn.tsx";
import {
  type MessageFocus,
  parseQuoteAnchor,
  type Quote,
  type QuoteAnchor,
  splitLeadingQuote,
} from "./quote.ts";
import { QuoteAnchorLabel, SelectionQuote } from "./selection-quote.tsx";
import { showToast } from "./toast.tsx";
import {
  formatMessageTime,
  isGroupedMessage,
  latestRouterRetryKey,
  type Prose,
  readableCount,
  reduceSettledTranscript,
  splitLiveTranscript,
  type TranscriptItem,
  userReferenceKey,
} from "./transcript.ts";
import {
  LivePhase,
  RunError,
  RunFeedback,
  Thoughts,
  TypingDots,
  useTranscriptTps,
} from "./transcript-awareness.tsx";
import { buildQuotedTargets, findMatches, type TranscriptTarget } from "./transcript-targets.ts";
import { useTranscriptViewport } from "./transcript-viewport.ts";
import {
  AssistantChatMeta,
  AssistantFooter,
  MessageActions,
  WorkedGroup,
} from "./transcript-work.tsx";
import { TurnRail } from "./turn-rail.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

type Connection = (signal: AbortSignal) => AsyncIterable<ConversationStreamEvent>;
export function useConversation(connect: Connection, enabled = true) {
  const [view, setView] = useState<ConversationViewPayload>();
  const [failed, setFailed] = useState("");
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
        setFailed("");
      } else if (event.type === "patch") {
        pendingView.current = event.view;
        if (rafId.current === undefined) {
          rafId.current = requestAnimationFrame(() => {
            rafId.current = undefined;
            const next = pendingView.current;
            pendingView.current = undefined;
            if (next) {
              setView(next);
              setFailed("");
            }
          });
        }
      } else if (event.type === "failed") {
        cancelRaf();
        if (pendingView.current) {
          setView(pendingView.current);
          pendingView.current = undefined;
        }
        setFailed(event.message);
      } else if (event.type === "reset") {
        return undefined;
      } else if (event.reason === "terminal" || event.reason === "completed") {
        cancelRaf();
        if (pendingView.current) {
          setView(pendingView.current);
          pendingView.current = undefined;
        }
        if (event.message) setFailed(event.message);
        return true;
      }
      return undefined;
    },
    [cancelRaf],
  );

  const error = useStream(connect, receive, enabled);
  return { view, error: failed || error };
}

function entryIdFromKey(key: string): number | undefined {
  const id = Number(key.split(":")[0]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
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
  quote,
  openQuoteAnchor,
  speed,
  retry,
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
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  speed?: number;
  retry?: RetryAction;
}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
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
            item.text ||
            item.annotations
              ?.flatMap((item) => [item.excerpt, item.feedback])
              .filter(Boolean)
              .join("\n") ||
            references.map(({ label }) => label).join(", ");
          return (
            <>
              {chat && (copyText.trim() || retry || time) && (
                <MessageActions text={copyText} quote={quote} retry={retry} time={time} />
              )}
              {!!item.images?.length && (
                <div className="message-images">
                  {item.images.map(({ mimeType, data, blobUrl, index }) => {
                    const source = data ?? (blobUrl ? { blobUrl } : undefined);
                    const image = source && imagePreview(mimeType, source, `Image ${index + 1}`);
                    return (
                      image && (
                        <button
                          key={index}
                          type="button"
                          aria-label={t("Preview {name}", { name: image.name })}
                          onClick={() => setPreview(image)}
                        >
                          <img src={image.src} alt="" loading="lazy" />
                        </button>
                      )
                    );
                  })}
                </div>
              )}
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
                  {split.body && <p className="whitespace-pre-wrap">{split.body}</p>}
                </>
              )}
              {preview && (
                <AttachmentPreview content={preview} close={() => setPreview(undefined)} />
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
          {item.thinking && <Thoughts text={item.thinking} active={item.thinkingActive} />}
          {item.text && (
            <Markdown
              source={item.text}
              streaming={item.streaming}
              routerEntryId={
                chat && item.kind === "assistant" && !item.streaming
                  ? entryIdFromKey(item.key)
                  : undefined
              }
            />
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
        </p>
      )}
      {item.taskId && onOpenTask && (
        <button
          type="button"
          className="notice-action"
          onClick={() => item.taskId && onOpenTask(item.taskId)}
        >
          {t("Show task")} <ArrowRight />
        </button>
      )}
      {showActions && (
        <footer className="message-meta">
          <MessageActions text={item.text} quote={quote} retry={retry} time={time} />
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

const extractLeadingQuote = (text: string) => splitLeadingQuote(text).quote;

const TranscriptRows = memo(function TranscriptRows({
  prefix,
  tail,
  renderRow,
}: {
  prefix: readonly TranscriptItem[];
  tail: readonly TranscriptItem[];
  renderRow: (item: TranscriptItem, grouped: boolean, groupedNext: boolean) => ReactNode;
}) {
  const groupedBoundary = isGroupedMessage(prefix.at(-1), tail[0]);
  const prefixRows = useMemo(
    () =>
      prefix.map((item, i) =>
        renderRow(
          item,
          isGroupedMessage(prefix[i - 1], item),
          i === prefix.length - 1 ? groupedBoundary : isGroupedMessage(item, prefix[i + 1]),
        ),
      ),
    [prefix, renderRow, groupedBoundary],
  );
  if (!tail.length) return prefixRows;
  return prefixRows.concat(
    tail.map((item, i) =>
      renderRow(
        item,
        i === 0 ? groupedBoundary : isGroupedMessage(tail[i - 1], item),
        isGroupedMessage(item, tail[i + 1]),
      ),
    ),
  );
});

type RetryAction = { run: () => void; busy: boolean };

export const Transcript = memo(function Transcript({
  view,
  projectId,
  loadEarlier,
  empty,
  hidden = false,
  mode = "log",
  findRef,
  questions,
  questionFocus,
  ensureQuestion,
  questionStatus,
  messageFocus,
  ticketId,
  onOpenTask,
  retry,
  retryTurn,
  quote,
  openQuoteAnchor,
}: {
  view?: ConversationViewPayload;
  projectId: ProjectId;
  loadEarlier: (before: number) => Promise<{ entries: EntryRecordPayload[]; more: boolean }>;
  empty?: ReactNode;
  hidden?: boolean;
  mode?: "chat" | "log";
  findRef?: Ref<() => void>;
  questions?: readonly RouterQuestion[];
  questionFocus?: { id: QuestionId };
  ensureQuestion?: (id: QuestionId, opts?: { readonly force?: boolean }) => void;
  questionStatus?: ReadonlyMap<QuestionId, QuestionLoadState>;
  messageFocus?: MessageFocus;
  ticketId?: TicketId;
  onOpenTask?: (taskId: BackgroundTaskId) => void;
  retry?: RetryAction;
  retryTurn?: RetryAction;
  quote?: Quote;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const [older, setOlder] = useState<EntryRecordPayload[]>([]);
  const [exhausted, setExhausted] = useState(false);
  const [wanted, setWanted] = useState(1);
  const loading = useRef(false);
  const frame = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const history = useAction();
  const live = useMemo(() => view && parseConversationView(view).live, [view]);
  const { speed, settled } = useTranscriptTps(view, live);
  const failure =
    live?.busy || live?.runFailure?.reason === "aborted" || live?.runFailure?.reason === "reset"
      ? undefined
      : live?.runFailure;
  const failureDetail = failure?.detail ?? live?.retryError;
  const viewEntries = view?.entries;
  const entries = useMemo(() => {
    const current = viewEntries ?? [];
    if (!older.length) return current;
    const seen = new Set(current.map((entry) => entry.id));
    return [...older.filter((entry) => !seen.has(entry.id)), ...current];
  }, [viewEntries, older]);
  const settledTranscript = useMemo(() => reduceSettledTranscript(entries), [entries]);
  const retryKey = useMemo(
    () => (retryTurn && live ? latestRouterRetryKey(settledTranscript, live) : undefined),
    [retryTurn, settledTranscript, live],
  );
  const chat = mode === "chat";
  const before = older[0]?.id ?? view?.entries[0]?.id;
  const canLoadEarlier = !!view?.before && !!before && !exhausted;
  const rawRows = useMemo(
    () => splitLiveTranscript(settledTranscript, live),
    [settledTranscript, live],
  );
  const { prefix, tail, focus, questionNeedsEarlier, background } = useQuestionRows(
    rawRows,
    questions,
    questionFocus,
    chat,
    canLoadEarlier && !history.error,
    hidden ? undefined : ensureQuestion,
  );
  const quoteHistory = tail.some((item) => item.kind === "user") ? prefix.concat(tail) : prefix;
  const quoteTargets = useMemo(
    () => (mode === "chat" ? buildQuotedTargets(quoteHistory, extractLeadingQuote) : undefined),
    [mode, quoteHistory],
  );
  const prefixMatches = useMemo(
    () => (findOpen ? findMatches(prefix, query) : []),
    [findOpen, prefix, query],
  );
  const tailMatches = useMemo(
    () => (findOpen ? findMatches(tail, query) : []),
    [findOpen, tail, query],
  );
  const matchCount = prefixMatches.length + tailMatches.length;
  const currentIndex = Math.min(index, Math.max(0, matchCount - 1));
  const match = prefixMatches[currentIndex] ?? tailMatches[currentIndex - prefixMatches.length];
  const matchKey = match?.key;

  function moveMatch(direction: number) {
    if (matchCount) setIndex((currentIndex + matchCount + direction) % matchCount);
  }

  const openFind = useCallback(() => {
    if (findInput.current) {
      findInput.current.focus();
      findInput.current.select();
      return;
    }
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFindOpen(true);
  }, []);
  useImperativeHandle(findRef, () => openFind, [openFind]);

  function closeFind() {
    setFindOpen(false);
    previousFocus.current?.focus({ preventScroll: true });
  }
  useEscapeLayer(findOpen && !hidden, closeFind);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        (!event.ctrlKey && !event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "f"
      )
        return;
      const visible = [...document.querySelectorAll<HTMLElement>(".transcript-frame")].filter(
        (element) => !element.closest("[hidden], [inert]") && element.clientHeight > 0,
      );
      const focused = visible.find((element) =>
        element.parentElement?.contains(document.activeElement),
      );
      if ((focused ?? visible[0]) !== frame.current) return;
      if (document.activeElement?.closest("dialog[open]")) return;
      event.preventDefault();
      openFind();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [openFind]);
  useLayoutEffect(() => {
    if (findOpen) {
      findInput.current?.focus();
      findInput.current?.select();
    }
  }, [findOpen]);

  const visibleItems = useMemo(() => [...prefix, ...tail], [prefix, tail]);
  const conversationId = view?.conversation.id;
  const messageFound =
    !!messageFocus &&
    messageFocus.conversationId === conversationId &&
    visibleItems.some((item) => item.key === messageFocus.key);
  const viewport = useTranscriptViewport({
    hidden,
    chat,
    items: view ? visibleItems : undefined,
    olderCount: older.length,
    focus: messageFound ? messageFocus : focus,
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
  const reader = useReadingMemory<HTMLDivElement>(chat ? "router" : `worker:${conversationId}`, {
    scroll: !chat,
  });
  const transcriptRef = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      reader(node);
    },
    [ref, reader],
  );
  const readable = readableCount(visibleItems, chat);
  function more() {
    if (!before || loading.current) return;
    loading.current = true;
    void history.run(async () => {
      try {
        const result = await loadEarlier(before);
        viewport.beforePrepend();
        if (!result.more || !result.entries.length || result.entries[0]?.id === before)
          setExhausted(true);
        if (result.entries.length && result.entries[0]?.id !== before)
          setOlder((current) => [...result.entries, ...current]);
      } finally {
        loading.current = false;
      }
    });
  }
  function showEarlier() {
    setWanted(readable + 1);
    more();
  }
  useEffect(() => {
    if (hidden || !canLoadEarlier || history.busy || history.error || readable >= wanted) return;
    more();
  });
  useEffect(() => {
    if (hidden || !view || !questionNeedsEarlier || history.busy || history.error) return;
    more();
  });
  const handled = useRef<MessageFocus | undefined>(undefined);
  useEffect(() => {
    if (hidden || !view || !messageFocus || handled.current === messageFocus || history.busy)
      return;
    if (!messageFound) {
      const entry = entryIdFromKey(messageFocus.key);
      if (
        !history.error &&
        view.before &&
        before &&
        !exhausted &&
        messageFocus.conversationId === conversationId &&
        (entry === undefined || entry < before)
      ) {
        more();
        return;
      }
      showToast("Quoted source is unavailable");
    }
    handled.current = messageFocus;
  });
  const source = useCallback(
    (key?: string): MessageFocus | undefined => {
      if (!conversationId || !key || key === "streaming") return;
      return { kind: "message", conversationId, key, ...(ticketId ? { ticketId } : {}) };
    },
    [conversationId, ticketId],
  );
  const matchGroupKey = match?.groupKey;
  const renderRow = useCallback(
    (item: TranscriptItem, grouped: boolean, groupedNext: boolean) =>
      item.kind === "question" ? (
        <QuestionTurn
          key={item.key}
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
          key={item.key}
          item={item}
          foldKey={JSON.stringify([projectId, conversationId, item.key])}
          matchKey={matchGroupKey === item.key ? matchKey : undefined}
          onExpand={handleWorkedExpand}
        />
      ) : item.kind === "date" ? (
        <div className="date-divider" key={item.key} data-transcript-key={item.key}>
          <span className="tabular-nums">
            {item.date}
            {chat && item.weekday ? ` · ${item.weekday}` : ""}
          </span>
        </div>
      ) : item.kind === "compaction" ? (
        <details
          className="compaction-row"
          key={item.key}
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
      ) : item.kind === "error" && item.text === failureDetail ? null : (
        <Message
          key={item.key}
          item={item}
          mode={mode}
          match={matchKey === item.key}
          grouped={chat && grouped}
          groupedNext={chat && groupedNext}
          flashing={flashingKey === item.key}
          quoteTarget={quoteTargets?.get(item.key)}
          onJumpQuote={quoteTargets ? jumpTo : undefined}
          onOpenTask={onOpenTask}
          quote={quote && ((text) => quote(text, source(item.key)))}
          openQuoteAnchor={openQuoteAnchor}
          speed={settled.get(item.key)}
          retry={retryKey === item.key ? retryTurn : undefined}
        />
      ),
    [
      projectId,
      conversationId,
      source,
      matchGroupKey,
      matchKey,
      jump,
      match,
      handleWorkedExpand,
      chat,
      t,
      failureDetail,
      mode,
      flashingKey,
      quoteTargets,
      jumpTo,
      onOpenTask,
      quote,
      openQuoteAnchor,
      settled,
      retryKey,
      retryTurn,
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
            return { text, source: source(row?.dataset.transcriptKey) };
          }}
        />
      )}
      {chat && !findOpen && (
        <div className="floating-date-pill" aria-hidden="true">
          {floatingDate && <span className="tabular-nums">{floatingDate}</span>}
        </div>
      )}
      {findOpen && (
        <search
          className="transcript-find"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && event.target === findInput.current) {
              event.preventDefault();
              moveMatch(event.shiftKey ? -1 : 1);
            }
          }}
        >
          <Search aria-hidden="true" />
          <input
            ref={findInput}
            type="search"
            name="conversationFind"
            aria-label={t("Find in conversation")}
            placeholder={t("Find in conversation")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
            }}
          />
          <span aria-live="polite">
            {query.trim() ? `${matchCount ? currentIndex + 1 : 0} / ${matchCount}` : ""}
          </span>
          <button
            className="transcript-action"
            type="button"
            aria-label={t("Previous match")}
            disabled={!matchCount}
            onClick={() => moveMatch(-1)}
          >
            <ChevronUp />
          </button>
          <button
            className="transcript-action"
            type="button"
            aria-label={t("Next match")}
            disabled={!matchCount}
            onClick={() => moveMatch(1)}
          >
            <ChevronDown />
          </button>
          <button
            className="transcript-action"
            type="button"
            aria-label={t("Close find")}
            onClick={closeFind}
          >
            <X />
          </button>
        </search>
      )}
      <div className="transcript scroll" ref={transcriptRef} {...viewport.events}>
        <div className="transcript-inner" ref={inner}>
          {canLoadEarlier ? (
            <button
              className="button self-center"
              type="button"
              disabled={history.busy}
              onClick={showEarlier}
            >
              <ChevronUp /> {t("Earlier messages")}
            </button>
          ) : null}
          <ErrorLine message={history.error} />
          {!entries.length &&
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
          <TranscriptRows prefix={prefix} tail={tail} renderRow={renderRow} />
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
            />
          )}
        </div>
      </div>
      {showJump && (
        <button
          className="icon jump-latest"
          type="button"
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
      <TurnRail items={visibleItems} scrollRef={ref} onJump={(key) => jumpTo({ key })} />
    </div>
  );
});
