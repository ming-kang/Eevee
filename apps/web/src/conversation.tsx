import {
  type ConversationViewPayload,
  type EntryRecordPayload,
  parseConversationView,
} from "@eevee/protocol";
import type { ConversationStreamEvent } from "@eevee/protocol/client";
import {
  ArrowDown,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Clock,
  List,
  Pencil,
  Reply,
  Search,
  X,
} from "lucide-react";
import { marked, type Tokens } from "marked";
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
import { useAction, useStream } from "./api.ts";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { parseQuoteAnchor, type QuoteAnchor, splitLeadingQuote } from "./quote.ts";
import { QuoteAnchorLabel, SelectionQuote } from "./selection-quote.tsx";
import {
  buildQuotedTargets,
  findMatches,
  formatMessageTime,
  isGroupedMessage,
  latestRouterRetryKey,
  type Prose,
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
import {
  AssistantChatMeta,
  AssistantFooter,
  MessageActions,
  WorkedGroup,
} from "./transcript-work.tsx";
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

export type WorkerNoticeResolver = {
  labelFor: (workerId: string) => string | undefined;
  open: (workerId: string) => void;
};

const Message = memo(function Message({
  item,
  mode,
  match,
  grouped,
  groupedNext,
  flashing,
  quoteTarget,
  onJumpQuote,
  noticeLabel,
  onOpenNotice,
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
  quoteTarget?: string;
  onJumpQuote?: (key: string) => void;
  noticeLabel?: string;
  onOpenNotice?: (workerId: string) => void;
  quote?: (text: string) => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  speed?: number;
  retry?: RetryAction;
}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
  const [noticeOpen, setNoticeOpen] = useState(false);
  const chat = mode === "chat";
  const time = chat ? formatMessageTime(item.at) : "";
  const className =
    item.kind === "user" ? "message user-message" : item.kind === "notice" ? "notice" : "message";
  const workerNotice = chat && item.kind === "notice" && Boolean(item.workerId);
  const stripTime =
    Boolean(time) &&
    chat &&
    (item.kind === "user" ||
      (item.kind === "assistant" && !item.streaming && (Boolean(item.text.trim()) || retry)));
  const hasNoticeAction = Boolean(noticeLabel && item.workerId && onOpenNotice);
  const openNotice =
    hasNoticeAction && item.workerId && onOpenNotice
      ? () => onOpenNotice(item.workerId as string)
      : undefined;
  return (
    <div
      className={className}
      data-transcript-key={item.key}
      data-match={match || undefined}
      data-grouped={grouped || undefined}
      data-grouped-next={groupedNext || undefined}
      data-flash={flashing || undefined}
      data-worker-notice={workerNotice || undefined}
    >
      {time && !workerNotice && !stripTime && (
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
            split.body || item.text || references.map(({ label }) => label).join(", ");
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
                  {!!references.length && (
                    <ul className="message-references">
                      {references.map((reference) => (
                        <li key={userReferenceKey(reference)} title={reference.detail}>
                          <span>{t(reference.kind === "file" ? "File" : "Ticket")}</span>{" "}
                          {reference.label}
                        </li>
                      ))}
                    </ul>
                  )}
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
          {chat && item.kind === "assistant" && !item.streaming && (item.text.trim() || retry) && (
            <MessageActions text={item.text} quote={quote} retry={retry} time={time} />
          )}
          {item.kind === "notice" && chat && item.workerId ? (
            (() => {
              const longNotice = (item.text?.length ?? 0) > 320;
              return (
                <>
                  <header className="notice-header">
                    <span className="notice-kicker">
                      <span className="notice-dot" aria-hidden="true" />
                      {t("Worker update")}
                    </span>
                    <span className="notice-header-end">
                      {openNotice && noticeLabel && (
                        <button type="button" className="notice-header-action" onClick={openNotice}>
                          {noticeLabel} <ArrowRight />
                        </button>
                      )}
                      {longNotice && (
                        <button
                          type="button"
                          className="footer-icon-action notice-collapse"
                          aria-expanded={noticeOpen}
                          aria-label={t(noticeOpen ? "Collapse" : "Expand")}
                          onClick={() => setNoticeOpen(!noticeOpen)}
                        >
                          <ChevronDown />
                        </button>
                      )}
                      {time && (
                        <span className="row-time tabular-nums" aria-hidden="true">
                          {time}
                        </span>
                      )}
                    </span>
                  </header>
                  <div className="notice-content">
                    <div
                      className="notice-rail"
                      role="presentation"
                      aria-hidden="true"
                      data-collapsible={longNotice || undefined}
                      onClick={longNotice ? () => setNoticeOpen(!noticeOpen) : undefined}
                    >
                      <div className="notice-rail-line" />
                    </div>
                    <div
                      className="notice-body"
                      data-collapsed={(longNotice && !noticeOpen) || undefined}
                    >
                      {item.thinking && (
                        <Thoughts text={item.thinking} active={item.thinkingActive} />
                      )}
                      {item.text && <Markdown source={item.text} streaming={item.streaming} />}
                    </div>
                  </div>
                </>
              );
            })()
          ) : (
            <>
              {item.from === "router" &&
                (item.kind === "notice" && chat ? (
                  <header className="notice-header">
                    <span className="notice-from">Router</span>
                  </header>
                ) : (
                  <span className="notice-from">Router</span>
                ))}
              {item.thinking && <Thoughts text={item.thinking} active={item.thinkingActive} />}
              {item.text && <Markdown source={item.text} streaming={item.streaming} />}
            </>
          )}
        </>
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
      {openNotice && noticeLabel && !(chat && item.kind === "notice" && item.workerId) && (
        <button type="button" className="notice-action" onClick={openNotice}>
          {noticeLabel} <ArrowRight />
        </button>
      )}
      {item.kind === "assistant" &&
        !item.streaming &&
        item.text.trim() &&
        (chat ? (
          <AssistantChatMeta
            model={item.model}
            durationMs={item.durationMs}
            speed={speed ?? item.speed}
          />
        ) : (
          <AssistantFooter
            text={item.text}
            model={item.model}
            durationMs={item.durationMs}
            speed={speed ?? item.speed}
            quote={quote}
          />
        ))}
    </div>
  );
});

function scrollToItem(target: HTMLElement, smooth = false) {
  target.scrollIntoView({
    block: "nearest",
    behavior:
      smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "smooth"
        : "instant",
  });
}

function highlightMatch(target: HTMLElement, query: string, occurrence: number) {
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(
        "button, .assistant-footer, .tool-status, .fence-toolbar, .row-time",
      ) && !node.parentElement?.closest(".worked-toggle > span:first-of-type")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const needle = query.trim().toLowerCase();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").toLowerCase();
    for (
      let start = text.indexOf(needle);
      start !== -1;
      start = text.indexOf(needle, start + needle.length)
    ) {
      if (occurrence-- !== 0) continue;
      const range = new Range();
      range.setStart(node, start);
      range.setEnd(node, Math.min(node.textContent?.length ?? start, start + needle.length));
      const pre = node.parentElement?.closest("pre");
      if (pre) {
        const hit = range.getBoundingClientRect();
        const box = pre.getBoundingClientRect();
        if (hit.bottom > box.bottom || hit.top < box.top) pre.scrollTop += hit.top - box.top - 12;
        if (hit.right > box.right || hit.left < box.left)
          pre.scrollLeft += hit.left - box.left - 12;
      }
      if (CSS.highlights) {
        const highlight = new Highlight(range);
        CSS.highlights.set("transcript-find", highlight);
        return () => {
          if (CSS.highlights.get("transcript-find") === highlight)
            CSS.highlights.delete("transcript-find");
        };
      }
      return;
    }
  }
}

function findTarget(panel: HTMLElement | null, key: string) {
  return panel?.querySelector<HTMLElement>(`[data-transcript-key="${CSS.escape(key)}"]`);
}

function outlineItems(items: readonly TranscriptItem[]) {
  return items.flatMap((item) => {
    if (item.kind === "user" && item.text.trim())
      return [{ key: item.key, text: item.text.trim().split("\n")[0] ?? "", heading: -1 }];
    if (item.kind !== "assistant" || item.streaming) return [];
    return marked
      .lexer(item.text)
      .filter((token): token is Tokens.Heading => token.type === "heading")
      .map((token, heading) => ({
        key: item.key,
        text: token.text,
        heading,
      }));
  });
}

const extractLeadingQuote = (text: string) => splitLeadingQuote(text).quote;

const SettledRows = memo(function SettledRows({ rows }: { rows: readonly ReactNode[] }) {
  return rows;
});

type RetryAction = { run: () => void; busy: boolean };

export const Transcript = memo(function Transcript({
  view,
  projectId,
  loadEarlier,
  empty,
  hidden = false,
  mode = "log",
  queued,
  onWithdrawQueued,
  withdrawing = false,
  workerNotice,
  retry,
  retryTurn,
  quote,
  openQuoteAnchor,
}: {
  view?: ConversationViewPayload;
  projectId: string;
  loadEarlier: (before: number) => Promise<{ entries: EntryRecordPayload[] }>;
  empty?: ReactNode;
  hidden?: boolean;
  mode?: "chat" | "log";
  queued?: readonly { id: number; text: string }[];
  onWithdrawQueued?: (id: number) => void;
  withdrawing?: boolean;
  workerNotice?: WorkerNoticeResolver;
  retry?: RetryAction;
  retryTurn?: RetryAction;
  quote?: (text: string) => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const [older, setOlder] = useState<EntryRecordPayload[]>([]);
  const [exhausted, setExhausted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const savedScroll = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [floatingDate, setFloatingDate] = useState<string>();
  const [flashingKey, setFlashingKey] = useState<string>();
  const flashTimer = useRef<number>(undefined);
  const scrollIdleTimer = useRef<number>(undefined);
  const scrollRaf = useRef<number | undefined>(undefined);
  const seenIncoming = useRef<Set<string> | undefined>(undefined);
  const previousHeight = useRef<number>(0);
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
  const { prefix, tail } = useMemo(
    () => splitLiveTranscript(settledTranscript, live),
    [settledTranscript, live],
  );
  const outline = useMemo(() => outlineItems(settledTranscript.finalItems), [settledTranscript]);
  const quoteTargets = useMemo(
    () =>
      mode === "chat"
        ? buildQuotedTargets(settledTranscript.finalItems, extractLeadingQuote)
        : undefined,
    [mode, settledTranscript],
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
  const occurrence = match?.occurrence;

  function moveMatch(direction: number) {
    if (matchCount) setIndex((currentIndex + matchCount + direction) % matchCount);
  }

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
      if (findInput.current) {
        findInput.current.focus();
        findInput.current.select();
      } else {
        previousFocus.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setFindOpen(true);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  useLayoutEffect(() => {
    if (findOpen) {
      findInput.current?.focus();
      findInput.current?.select();
    }
  }, [findOpen]);

  const follow = useCallback(() => {
    const panel = ref.current;
    if (!panel?.clientHeight || hidden) return;
    if (nearEnd.current) {
      panel.scrollTop = panel.scrollHeight;
      savedScroll.current = panel.scrollTop;
    }
  }, [hidden]);

  useLayoutEffect(() => {
    const panel = ref.current;
    const content = inner.current;
    if (!panel || !content || hidden) return;
    panel.scrollTop = nearEnd.current ? panel.scrollHeight : savedScroll.current;
    const observer = new ResizeObserver(follow);
    observer.observe(panel);
    observer.observe(content);
    return () => observer.disconnect();
  }, [follow, hidden]);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!older.length || !panel?.clientHeight || hidden || !previousHeight.current) return;
    panel.scrollTop = savedScroll.current + panel.scrollHeight - previousHeight.current;
    previousHeight.current = 0;
    savedScroll.current = panel.scrollTop;
  }, [older, hidden]);
  useLayoutEffect(() => {
    if (matchKey === undefined || occurrence === undefined || hidden) return;
    const target = findTarget(ref.current, matchKey);
    if (!target?.clientHeight) return;
    nearEnd.current = false;
    scrollToItem(target);
    return highlightMatch(target, query, occurrence);
  }, [matchKey, occurrence, query, hidden]);

  useEffect(
    () => () => {
      window.clearTimeout(flashTimer.current);
      window.clearTimeout(scrollIdleTimer.current);
      if (scrollRaf.current !== undefined) cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  const loaded = view !== undefined;
  useEffect(() => {
    if (mode !== "chat" || !loaded) return;
    const settledItems = settledTranscript.finalItems;
    if (!seenIncoming.current) {
      const initial = new Set<string>();
      for (const item of settledItems) {
        if ((item.kind === "assistant" && !item.streaming) || item.kind === "notice") {
          initial.add(item.key);
        }
      }
      seenIncoming.current = initial;
      return;
    }
    let added = 0;
    for (const item of settledItems) {
      if ((item.kind === "assistant" && !item.streaming) || item.kind === "notice") {
        if (!seenIncoming.current.has(item.key)) {
          seenIncoming.current.add(item.key);
          added++;
        }
      }
    }
    if (added > 0 && !nearEnd.current) {
      setUnreadCount((current) => current + added);
    }
  }, [settledTranscript, mode, loaded]);

  const handleWorkedExpand = useCallback(() => {
    nearEnd.current = false;
    setShowJump(true);
  }, []);

  function jumpToLatest() {
    nearEnd.current = true;
    follow();
    setShowJump(false);
    setUnreadCount(0);
  }
  const jumpToMessage = useCallback((key: string) => {
    const target = findTarget(ref.current, key);
    if (!target) return;
    nearEnd.current = false;
    setShowJump(true);
    target.scrollIntoView({
      block: "center",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
    setFlashingKey(key);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlashingKey(undefined), 1500);
  }, []);
  function jumpToOutline(key: string, heading: number) {
    const target = findTarget(ref.current, key);
    const element =
      heading < 0
        ? target
        : target?.querySelectorAll<HTMLElement>(".markdown > :is(h1, h2, h3, h4, h5, h6)")[heading];
    if (!element) return;
    nearEnd.current = false;
    scrollToItem(element, true);
  }
  const before = older[0]?.id ?? view?.entries[0]?.id;
  const chat = mode === "chat";
  const conversationId = view?.conversation.id;
  const matchGroupKey = match?.groupKey;
  const groupedBoundary = isGroupedMessage(prefix.at(-1), tail[0]);
  const renderRow = useCallback(
    (item: TranscriptItem, grouped: boolean, groupedNext: boolean) =>
      item.kind === "worked" ? (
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
          onJumpQuote={quoteTargets ? jumpToMessage : undefined}
          noticeLabel={item.workerId ? workerNotice?.labelFor(item.workerId) : undefined}
          onOpenNotice={workerNotice?.open}
          quote={quote}
          openQuoteAnchor={openQuoteAnchor}
          speed={settled.get(item.key)}
          retry={retryKey === item.key ? retryTurn : undefined}
        />
      ),
    [
      projectId,
      conversationId,
      matchGroupKey,
      matchKey,
      handleWorkedExpand,
      chat,
      t,
      failureDetail,
      mode,
      flashingKey,
      quoteTargets,
      jumpToMessage,
      workerNotice,
      quote,
      openQuoteAnchor,
      settled,
      retryKey,
      retryTurn,
    ],
  );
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
  const showTypingDots =
    chat &&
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
      {quote && !hidden && <SelectionQuote scope={ref} quote={quote} />}
      {chat && (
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
      <div
        className="transcript scroll"
        ref={ref}
        onScroll={() => {
          if (hidden || scrollRaf.current !== undefined) return;
          scrollRaf.current = requestAnimationFrame(() => {
            scrollRaf.current = undefined;
            const panel = ref.current;
            if (!panel?.clientHeight || hidden) return;
            savedScroll.current = panel.scrollTop;
            const atEnd = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 80;
            nearEnd.current = atEnd;
            setShowJump((previous) => (previous === !atEnd ? previous : !atEnd));
            if (atEnd) setUnreadCount((previous) => (previous === 0 ? previous : 0));
            if (chat) {
              const top = panel.getBoundingClientRect().top;
              const dividers = panel.querySelectorAll<HTMLElement>(".date-divider");
              let activeDate: string | undefined;
              for (const divider of dividers) {
                const rect = divider.getBoundingClientRect();
                if (rect.bottom < top + 4) {
                  activeDate = divider.textContent?.trim() || undefined;
                } else {
                  break;
                }
              }
              setFloatingDate((previous) => (previous === activeDate ? previous : activeDate));
              window.clearTimeout(scrollIdleTimer.current);
              if (activeDate) {
                scrollIdleTimer.current = window.setTimeout(() => setFloatingDate(undefined), 1000);
              }
            }
          });
        }}
      >
        <div className="transcript-inner" ref={inner}>
          {view?.before && before && !exhausted ? (
            <button
              className="button self-center"
              type="button"
              disabled={history.busy}
              onClick={() =>
                void history.run(async () => {
                  const result = await loadEarlier(before);
                  previousHeight.current = ref.current?.scrollHeight ?? 0;
                  if (!result.entries.length) setExhausted(true);
                  setOlder((current) => [...result.entries, ...current]);
                })
              }
            >
              <ChevronUp /> {t("Earlier messages")}
            </button>
          ) : null}
          <ErrorLine message={history.error} />
          {!entries.length &&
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
          <SettledRows rows={prefixRows} />
          {tail.map((item, i) =>
            renderRow(
              item,
              i === 0 ? groupedBoundary : isGroupedMessage(tail[i - 1], item),
              isGroupedMessage(item, tail[i + 1]),
            ),
          )}
          {chat &&
            queued?.map(({ id, text }) => (
              <div
                className="message user-message pending-message"
                key={`queued:${id}`}
                data-pending="true"
              >
                <p className="whitespace-pre-wrap">{text || t("Attachment")}</p>
                <div className="pending-meta">
                  <span className="pending-status">
                    <Clock aria-hidden="true" />
                    {t("Pending")}
                  </span>
                  {onWithdrawQueued && (
                    <button
                      type="button"
                      className="pending-edit"
                      title={t("Withdraw and edit")}
                      aria-label={t("Withdraw and edit")}
                      disabled={withdrawing}
                      onClick={() => onWithdrawQueued(id)}
                    >
                      <Pencil />
                    </button>
                  )}
                </div>
              </div>
            ))}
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
      {outline.length > 1 && (
        <details className="conversation-outline">
          <summary aria-label={t("Conversation outline")} title={t("Conversation outline")}>
            <List />
          </summary>
          <nav aria-label={t("Conversation outline")}>
            <span>{t("Outline")}</span>
            {outline.map(({ key, text, heading }) => (
              <button
                key={`${key}:${heading}`}
                type="button"
                data-heading={heading >= 0 || undefined}
                title={text}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  jumpToOutline(key, heading);
                }}
              >
                {text}
              </button>
            ))}
          </nav>
        </details>
      )}
    </div>
  );
});
