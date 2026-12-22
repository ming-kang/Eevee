import type { ProjectId } from "@eevee/protocol";
import {
  type HTMLAttributes,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isRetiredProject } from "./api.ts";
import { followCooledDown, isPinnedToBottom, isScrollUpKey } from "./conversation-scroll.ts";
import type { TranscriptItem } from "./transcript.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import {
  placeAnchor,
  type ReadingAnchor,
  readingAnchor,
  savePosition,
  type TranscriptFocus,
} from "./transcript-position.ts";
import type { FindMatch, TranscriptTarget } from "./transcript-targets.ts";

function highlightMatch(target: HTMLElement, query: string, occurrence: number) {
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(
        "button, .question-reply > summary, .question-head, .message-origin, .assistant-footer, .tool-status, .fence-toolbar, .row-time",
      ) && !node.parentElement?.closest(".tool-heading")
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

function findTarget(panel: HTMLElement, key: string, questionIndex?: number) {
  const row = panel.querySelector<HTMLElement>(`[data-transcript-key="${CSS.escape(key)}"]`);
  return questionIndex === undefined
    ? row
    : (row?.querySelector<HTMLElement>(`[data-question-index="${questionIndex}"]`) ?? row);
}

export function useTranscriptViewport({
  hidden,
  chat,
  items,
  latestId,
  projectId,
  storageKey,
  holdPosition,
  onEarlier,
  focus,
  match,
  query,
}: {
  hidden: boolean;
  chat: boolean;
  items?: readonly TranscriptItem[];
  latestId?: number;
  projectId: ProjectId;
  storageKey?: string;
  holdPosition: () => void;
  onEarlier?: () => void;
  focus?: TranscriptFocus;
  match?: FindMatch;
  query: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const lastScrollUpAt = useRef(-Infinity);
  const markScrollUp = () => {
    lastScrollUpAt.current = performance.now();
  };
  const savedScroll = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [floatingDate, setFloatingDate] = useState<string>();
  const [flashingKey, setFlashingKey] = useState<string>();
  const flashTimer = useRef<number>(undefined);
  const scrollIdleTimer = useRef<number>(undefined);
  const scrollRaf = useRef<number | undefined>(undefined);
  const newest = useRef(latestId);
  const [jump, jumpTo] = useState<TranscriptTarget>();
  const anchor = useRef<ReadingAnchor>(undefined);
  const dirty = useRef(false);
  const persistTimer = useRef<number>(undefined);
  const persist = useCallback(() => {
    window.clearTimeout(persistTimer.current);
    if (!dirty.current || !storageKey || isRetiredProject(projectId)) return;
    savePosition(storageKey, anchor.current);
    dirty.current = false;
  }, [storageKey, projectId]);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", persist);
    return () => {
      window.removeEventListener("pagehide", persist);
      persist();
    };
  }, [persist]);
  const rememberPosition = useCallback(
    (panel: HTMLElement) => {
      savedScroll.current = panel.scrollTop;
      const pinned = isPinnedToBottom(panel);
      const previous = anchor.current;
      const next = pinned ? undefined : readingAnchor(panel);
      if (previous?.key !== next?.key || previous?.offset !== next?.offset) {
        anchor.current = next;
        dirty.current = true;
        window.clearTimeout(persistTimer.current);
        persistTimer.current = window.setTimeout(persist, 180);
      }
      nearEnd.current = pinned;
      setShowJump(!pinned);
      if (pinned) setUnreadCount(0);
    },
    [persist],
  );
  const follow = useCallback(() => {
    const panel = ref.current;
    if (!panel?.clientHeight || hidden) return;
    if (nearEnd.current && followCooledDown(lastScrollUpAt.current, performance.now())) {
      panel.scrollTop = panel.scrollHeight;
      savedScroll.current = panel.scrollTop;
    } else if (!nearEnd.current && panel.scrollTop === savedScroll.current && anchor.current) {
      placeAnchor(panel, anchor.current);
      savedScroll.current = panel.scrollTop;
      if (isPinnedToBottom(panel)) rememberPosition(panel);
    }
  }, [hidden, rememberPosition]);

  useLayoutEffect(() => {
    const panel = ref.current;
    const content = inner.current;
    if (!panel || !content || hidden) return;
    if (nearEnd.current) panel.scrollTop = panel.scrollHeight;
    else if (!anchor.current || !placeAnchor(panel, anchor.current))
      panel.scrollTop = savedScroll.current;
    savedScroll.current = panel.scrollTop;
    const observer = new ResizeObserver(follow);
    observer.observe(panel);
    observer.observe(content);
    return () => observer.disconnect();
  }, [follow, hidden]);
  useEffect(
    () => () => {
      window.clearTimeout(flashTimer.current);
      window.clearTimeout(scrollIdleTimer.current);
      if (scrollRaf.current !== undefined) cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  const loaded = items !== undefined;
  useEffect(() => {
    if (!chat || !items || !latestId) return;
    const previous = newest.current;
    newest.current = latestId;
    if (!previous || latestId <= previous || nearEnd.current) return;
    const added = items.filter(
      (item) =>
        item.kind === "assistant" && !item.streaming && (entryIdFromKey(item.key) ?? 0) > previous,
    ).length;
    if (added) setUnreadCount((count) => count + added);
  }, [items, latestId, chat]);

  const handleWorkedExpand = useCallback(() => {
    nearEnd.current = false;
    setShowJump(true);
  }, []);

  function jumpToLatest() {
    nearEnd.current = true;
    lastScrollUpAt.current = -Infinity;
    follow();
    if (ref.current) rememberPosition(ref.current);
    setShowJump(false);
    setUnreadCount(0);
  }

  const { key: matchKey, questionIndex, occurrence } = match ?? {};
  useLayoutEffect(() => {
    if (matchKey === undefined || occurrence === undefined || hidden) return;
    let clear: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      const panel = ref.current;
      if (!panel) return;
      const target = findTarget(panel, matchKey, questionIndex);
      if (!target?.clientHeight) return;
      target.scrollIntoView({ block: "nearest", behavior: "instant" });
      rememberPosition(panel);
      clear = highlightMatch(target, query, occurrence);
    });
    return () => {
      cancelAnimationFrame(frame);
      clear?.();
    };
  }, [matchKey, questionIndex, occurrence, query, hidden, rememberPosition]);

  const placed = useRef<TranscriptFocus>(undefined);
  useLayoutEffect(() => {
    if (!focus || hidden || placed.current === focus) return;
    placed.current = focus;
    if (focus.offset === undefined) {
      jumpTo(focus);
      return;
    }
    const panel = ref.current;
    if (panel && placeAnchor(panel, { key: focus.key, offset: focus.offset }))
      rememberPosition(panel);
  }, [focus, rememberPosition, hidden]);
  useLayoutEffect(() => {
    if (!jump || hidden || !loaded) return;
    const frame = requestAnimationFrame(() => {
      jumpTo(undefined);
      const panel = ref.current;
      if (!panel) return;
      const target = findTarget(panel, jump.key, jump.questionIndex);
      if (!target) return;
      const direct = jump === focus;
      if (direct) target.focus({ preventScroll: true });
      const instant = direct || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!instant) nearEnd.current = false;
      target.scrollIntoView({
        block: target.clientHeight > panel.clientHeight ? "start" : "center",
        behavior: instant ? "instant" : "smooth",
      });
      if (instant) rememberPosition(panel);
      setFlashingKey(jump.key);
      window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashingKey(undefined), 1500);
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, focus, loaded, hidden, rememberPosition]);

  const events: HTMLAttributes<HTMLDivElement> = {
    onWheel(event) {
      if (event.deltaY < 0) {
        markScrollUp();
        if (event.currentTarget.scrollTop <= 0) onEarlier?.();
      }
    },
    onTouchMove: markScrollUp,
    onKeyDown(event) {
      if (isScrollUpKey(event.key)) markScrollUp();
    },
    onScroll() {
      if (hidden || scrollRaf.current !== undefined) return;
      scrollRaf.current = requestAnimationFrame(() => {
        scrollRaf.current = undefined;
        const panel = ref.current;
        if (!panel?.clientHeight || hidden) return;
        const approachingStart =
          panel.scrollTop < savedScroll.current &&
          panel.scrollTop < panel.clientHeight * 0.6 &&
          !followCooledDown(lastScrollUpAt.current, performance.now());
        rememberPosition(panel);
        if (!nearEnd.current) holdPosition();
        if (approachingStart) onEarlier?.();
        if (chat) {
          const top = panel.getBoundingClientRect().top;
          const dividers = panel.querySelectorAll<HTMLElement>(".date-divider, .history-gap");
          let activeDate: string | undefined;
          for (const divider of dividers) {
            const rect = divider.getBoundingClientRect();
            if (rect.bottom < top + 4) {
              activeDate = divider.classList.contains("history-gap")
                ? undefined
                : divider.textContent?.trim() || undefined;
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
    },
  };

  return {
    ref,
    inner,
    events,
    floatingDate,
    showJump,
    unreadCount,
    jumpToLatest,
    handleWorkedExpand,
    flashingKey,
    jump,
    jumpTo,
  };
}
