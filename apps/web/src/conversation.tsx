import {
  type ConversationViewPayload,
  type EntryRecordPayload,
  parseConversationView,
} from "@eevee/protocol";
import type { ConversationStreamEvent } from "@eevee/protocol/client";
import { ArrowDown, ArrowRight, ChevronDown, ChevronUp, List, Search, X } from "lucide-react";
import { marked, type Tokens } from "marked";
import {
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
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { splitLeadingQuote } from "./quote.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import { findMatches, type Prose, reduceTranscript } from "./transcript.ts";
import { LivePhase, RunFeedback, Thoughts, useTranscriptTps } from "./transcript-awareness.tsx";
import { AssistantFooter, WorkedGroup } from "./transcript-work.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

type Connection = (signal: AbortSignal) => AsyncIterable<ConversationStreamEvent>;
export function useConversation(connect: Connection) {
  const [view, setView] = useState<ConversationViewPayload>();
  const [failed, setFailed] = useState("");
  const error = useStream(
    connect,
    useCallback((event: ConversationStreamEvent) => {
      if (event.type === "snapshot" || event.type === "patch") {
        setView(event.view);
        setFailed("");
      } else if (event.type === "failed") {
        setFailed(event.message);
      } else if (event.reason === "terminal" || event.reason === "completed") {
        if (event.message) setFailed(event.message);
        return true;
      }
      return undefined;
    }, []),
  );
  return { view, error: failed || error };
}

type NoticeAction = { label: string; open: () => void };

function Message({
  item,
  match,
  noticeAction,
  quote,
  speed,
}: {
  item: Prose;
  match: boolean;
  noticeAction?: NoticeAction;
  quote?: (text: string) => void;
  speed?: number;
}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
  const className =
    item.kind === "user" ? "message user-message" : item.kind === "notice" ? "notice" : "message";
  return (
    <div className={className} data-transcript-key={item.key} data-match={match || undefined}>
      {item.kind === "user" ? (
        <>
          {!!item.images?.length && (
            <div className="message-images">
              {item.images.map(({ mimeType, data, index }) => {
                const image = imagePreview(mimeType, data, `Image ${index + 1}`);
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
          {item.text &&
            (() => {
              const { quote: quoted, body } = splitLeadingQuote(item.text);
              return (
                <>
                  {quoted && (
                    <blockquote className="user-reply-quote" title={quoted}>
                      <span>{quoted}</span>
                    </blockquote>
                  )}
                  <p className="whitespace-pre-wrap">{body}</p>
                </>
              );
            })()}
          {preview && <AttachmentPreview content={preview} close={() => setPreview(undefined)} />}
        </>
      ) : item.kind === "error" ? (
        <ErrorLine message={item.text} />
      ) : (
        <>
          {item.from === "router" && <span className="notice-from">Router</span>}
          {item.thinking && (
            <Thoughts
              key={item.thinkingActive ? "thinking" : "settled"}
              text={item.thinking}
              active={item.thinkingActive}
            />
          )}
          {item.text && <Markdown source={item.text} />}
        </>
      )}
      {noticeAction && (
        <button type="button" className="notice-action" onClick={noticeAction.open}>
          {noticeAction.label} <ArrowRight />
        </button>
      )}
      {item.kind === "assistant" && !item.streaming && item.text.trim() && (
        <AssistantFooter
          text={item.text}
          model={item.model}
          durationMs={item.durationMs}
          speed={speed ?? item.speed}
          quote={quote}
        />
      )}
    </div>
  );
}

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
      node.parentElement?.closest("button, .assistant-footer, .tool-status, .fence-toolbar") &&
      !node.parentElement?.closest(".worked-toggle > span:first-of-type")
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

function outlineItems(items: ReturnType<typeof reduceTranscript>) {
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

export function Transcript({
  view,
  projectId,
  loadEarlier,
  empty,
  hidden = false,
  workerNoticeAction,
  retry,
  quote,
}: {
  view?: ConversationViewPayload;
  projectId: string;
  loadEarlier: (before: number) => Promise<{ entries: EntryRecordPayload[] }>;
  empty?: ReactNode;
  hidden?: boolean;
  workerNoticeAction?: (workerId: string) => NoticeAction | undefined;
  retry?: { run: () => void; busy: boolean };
  quote?: (text: string) => void;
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
  const entries = useMemo(() => {
    const current = view?.entries ?? [];
    const seen = new Set(current.map((entry) => entry.id));
    return [...older.filter((entry) => !seen.has(entry.id)), ...current];
  }, [view, older]);
  const items = useMemo(() => reduceTranscript(entries, live), [entries, live]);
  const outline = useMemo(() => outlineItems(items), [items]);
  const matches = useMemo(
    () => (findOpen ? findMatches(items, query) : []),
    [findOpen, items, query],
  );
  const currentIndex = Math.min(index, Math.max(0, matches.length - 1));
  const match = matches[currentIndex];
  const matchKey = match?.key;
  const occurrence = match?.occurrence;

  function moveMatch(direction: number) {
    if (matches.length) setIndex((currentIndex + matches.length + direction) % matches.length);
  }

  function closeFind() {
    setFindOpen(false);
    previousFocus.current?.focus({ preventScroll: true });
  }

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
    if (!panel?.clientHeight || hidden) return;
    if (previousHeight.current) {
      panel.scrollTop = savedScroll.current + panel.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
      savedScroll.current = panel.scrollTop;
    } else follow();
  });
  useLayoutEffect(() => {
    if (matchKey === undefined || occurrence === undefined || hidden) return;
    const target = findTarget(ref.current, matchKey);
    if (!target?.clientHeight) return;
    nearEnd.current = false;
    scrollToItem(target);
    return highlightMatch(target, query, occurrence);
  }, [matchKey, occurrence, query, hidden]);

  function jumpToLatest() {
    nearEnd.current = true;
    follow();
    setShowJump(false);
  }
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
  return (
    <div className="transcript-frame" ref={frame}>
      {quote && !hidden && <SelectionQuote scope={ref} quote={quote} />}
      {findOpen && (
        <search
          className="transcript-find"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeFind();
            } else if (event.key === "Enter" && event.target === findInput.current) {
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
            {query.trim() ? `${matches.length ? currentIndex + 1 : 0} / ${matches.length}` : ""}
          </span>
          <button
            className="transcript-action"
            type="button"
            aria-label={t("Previous match")}
            disabled={!matches.length}
            onClick={() => moveMatch(-1)}
          >
            <ChevronUp />
          </button>
          <button
            className="transcript-action"
            type="button"
            aria-label={t("Next match")}
            disabled={!matches.length}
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
        onScroll={(event) => {
          const panel = event.currentTarget;
          if (!panel.clientHeight || hidden) return;
          savedScroll.current = panel.scrollTop;
          nearEnd.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 80;
          setShowJump(!nearEnd.current);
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
          {items.map((item) =>
            item.kind === "worked" ? (
              <WorkedGroup
                key={item.key}
                item={item}
                foldKey={JSON.stringify([projectId, view?.conversation.id, item.key])}
                matchKey={match?.groupKey === item.key ? match.key : undefined}
                onExpand={() => {
                  nearEnd.current = false;
                  setShowJump(true);
                }}
              />
            ) : item.kind === "date" ? (
              <div className="date-divider" key={item.key} data-transcript-key={item.key}>
                <span className="tabular-nums">{item.date}</span>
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
                match={matchKey === item.key}
                noticeAction={item.workerId ? workerNoticeAction?.(item.workerId) : undefined}
                quote={quote}
                speed={settled.get(item.key)}
              />
            ),
          )}
          {live?.busy && live.retryAt === undefined && <LivePhase live={live} speed={speed} />}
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
          aria-label={t("Jump to latest")}
          title={t("Jump to latest")}
          onClick={jumpToLatest}
        >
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
}
