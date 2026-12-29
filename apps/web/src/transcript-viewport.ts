import type { ProjectId } from "@eevee/protocol";
import {
  Component,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isRetiredProject } from "./api.ts";
import {
  beforePrepend,
  followCooledDown,
  grewWhilePinned,
  isPinnedToBottom,
  isScrollUpKey,
} from "./conversation-scroll.ts";
import { findRanges, matchedBlock, uncoverRange } from "./find-highlight.ts";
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
import { type EdgeTurn, turnDestination } from "./turn-rail-core.ts";

const CURRENT_MATCH = "transcript-find";
const ALL_MATCHES = "transcript-find-all";
const HOLD_CONTROL_MS = 400;
const SCROLLERS = "pre, .thoughts-body, .worked-steps, .markdown-table";

function paint(name: string, ranges: Range[]) {
  if (!CSS.highlights) return undefined;
  const highlight = new Highlight(...ranges.filter((range) => !matchedBlock(range)));
  CSS.highlights.set(name, highlight);
  return () => {
    if (CSS.highlights.get(name) === highlight) CSS.highlights.delete(name);
  };
}

export function highlightMatch(
  target: HTMLElement,
  query: string,
  occurrence: number,
  panel?: HTMLElement,
) {
  const range = findRanges(target, query)[occurrence];
  if (!range) return undefined;
  const block = matchedBlock(range);
  if (block) {
    block.scrollIntoView({ block: "nearest", behavior: "instant" });
    block.setAttribute("data-match", "true");
    return () => block.removeAttribute("data-match");
  }
  range.startContainer.parentElement
    ?.closest(".tool-result")
    ?.scrollIntoView({ block: "nearest", behavior: "instant" });
  const cover = uncoverRange(range);
  const scroller = range.startContainer.parentElement?.closest<HTMLElement>(SCROLLERS);
  if (scroller) {
    const hit = range.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (hit.bottom > box.bottom || hit.top < box.top) scroller.scrollTop += hit.top - box.top - 12;
    if (hit.right > box.right || hit.left < box.left)
      scroller.scrollLeft += hit.left - box.left - 12;
  }
  if (panel)
    panel.scrollTop +=
      range.getBoundingClientRect().top -
      panel.getBoundingClientRect().top -
      panel.clientHeight / 3;
  const clear = paint(CURRENT_MATCH, [range]);
  return () => {
    clear?.();
    cover();
  };
}

type HeldControl = {
  readonly control: Element;
  readonly top: number;
  readonly view: number;
  readonly dragging?: () => boolean;
};

/** Drops the room kept below a block that shrank, except what is on screen. */
function trimHeldRoom(panel: HTMLElement, content: HTMLElement) {
  if (!content.style.minHeight) return;
  const shown = panel.scrollTop + panel.clientHeight;
  const end = content.lastElementChild?.getBoundingClientRect().bottom ?? 0;
  const natural =
    end -
    content.getBoundingClientRect().top +
    Number.parseFloat(getComputedStyle(content).paddingBottom);
  content.style.minHeight = natural < shown ? `${shown}px` : "";
}

function findTarget(panel: HTMLElement, key: string, questionIndex?: number) {
  const row = panel.querySelector<HTMLElement>(`[data-transcript-key="${CSS.escape(key)}"]`);
  return questionIndex === undefined
    ? row
    : (row?.querySelector<HTMLElement>(`[data-question-index="${questionIndex}"]`) ?? row);
}

type PageProps = {
  firstEntryId?: number;
  panel: RefObject<HTMLElement | null>;
  remember: (panel: HTMLElement) => void;
  children: ReactNode;
};

export class TranscriptPage extends Component<PageProps, unknown, () => void> {
  override getSnapshotBeforeUpdate(previous: PageProps) {
    const { firstEntryId, panel } = this.props;
    if (!firstEntryId || !previous.firstEntryId || firstEntryId >= previous.firstEntryId)
      return null;
    return panel.current?.clientHeight ? beforePrepend(panel.current) : null;
  }

  override componentDidUpdate(_props: PageProps, _state: unknown, restore?: () => void) {
    const panel = this.props.panel.current;
    if (!restore || !panel) return;
    restore();
    this.props.remember(panel);
  }

  override render() {
    return this.props.children;
  }
}

export type ReturnToReading = { restore: () => void };

export function useTranscriptViewport({
  hidden,
  onReturn,
  chat,
  items,
  latestId,
  projectId,
  storageKey,
  onEarlier,
  focus,
  match,
  query,
}: {
  hidden: boolean;
  onReturn?: (back?: ReturnToReading) => void;
  chat: boolean;
  items?: readonly TranscriptItem[];
  latestId?: number;
  projectId: ProjectId;
  storageKey?: string;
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
  const [jump, jumpTo] = useState<TranscriptTarget & { turn?: boolean }>();
  const [edgeTurn, setEdgeTurn] = useState<EdgeTurn>();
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
  const held = useRef<HeldControl>(undefined);
  const holdTimer = useRef<number>(undefined);
  const keepControlInPlace = useCallback(() => {
    const panel = ref.current;
    const hold = held.current;
    if (!panel || panel.clientHeight !== hold?.view) return false;
    if (hold.control.getClientRects().length)
      panel.scrollTop += hold.control.getBoundingClientRect().top - hold.top;
    rememberPosition(panel);
    return true;
  }, [rememberPosition]);
  function releaseControl() {
    if (held.current?.dragging?.()) {
      holdTimer.current = window.setTimeout(releaseControl, HOLD_CONTROL_MS);
      return;
    }
    held.current = undefined;
    const panel = ref.current;
    if (!panel?.clientHeight || !inner.current) return;
    trimHeldRoom(panel, inner.current);
    rememberPosition(panel);
  }
  function holdControl({ target }: SyntheticEvent, dragging?: () => boolean) {
    const panel = ref.current;
    const content = inner.current;
    if (
      !panel ||
      !content ||
      !(target instanceof Element) ||
      !target.closest(".genui, .genui-diagnostic")
    )
      return;
    const control =
      target.closest(".genui-field, .genui-svg, .genui-plot, .genui-calendar, summary") ?? target;
    held.current = {
      control,
      dragging,
      top: control.getBoundingClientRect().top,
      view: panel.clientHeight,
    };
    // A block that shrinks at the end of the conversation would otherwise pull the control down.
    content.style.minHeight = `${content.getBoundingClientRect().height}px`;
    requestAnimationFrame(keepControlInPlace);
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(releaseControl, HOLD_CONTROL_MS);
  }
  const follow = useCallback(() => {
    const panel = ref.current;
    if (!panel?.clientHeight || hidden || keepControlInPlace()) return;
    if (nearEnd.current && followCooledDown(lastScrollUpAt.current, performance.now())) {
      panel.scrollTop = panel.scrollHeight;
      savedScroll.current = panel.scrollTop;
    } else if (!nearEnd.current && panel.scrollTop === savedScroll.current && anchor.current) {
      placeAnchor(panel, anchor.current);
      savedScroll.current = panel.scrollTop;
      if (isPinnedToBottom(panel)) rememberPosition(panel);
    }
  }, [hidden, rememberPosition, keepControlInPlace]);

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
      window.clearTimeout(holdTimer.current);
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

  const returning = useRef(false);
  const clearReturn = useCallback(() => {
    if (!returning.current) return;
    returning.current = false;
    onReturn?.();
  }, [onReturn]);
  useEffect(() => clearReturn, [clearReturn]);
  const rememberOrigin = useCallback(
    (panel: HTMLElement) => {
      if (!onReturn || returning.current) return;
      const pinned = isPinnedToBottom(panel);
      const origin = pinned ? undefined : readingAnchor(panel);
      const action = document.activeElement?.closest<HTMLElement>(".tool-result");
      const top = panel.scrollTop;
      returning.current = true;
      onReturn({
        restore() {
          setEdgeTurn(undefined);
          clearReturn();
          held.current = undefined;
          if (pinned) panel.scrollTop = panel.scrollHeight;
          else if (!origin || !placeAnchor(panel, origin)) panel.scrollTop = top;
          if (action && panel.contains(action)) action.focus({ preventScroll: true });
          setFlashingKey(undefined);
          rememberPosition(panel);
        },
      });
    },
    [onReturn, clearReturn, rememberPosition],
  );

  function jumpToLatest() {
    setEdgeTurn(undefined);
    clearReturn();
    held.current = undefined;
    inner.current?.style.removeProperty("min-height");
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
      rememberOrigin(panel);
      target.scrollIntoView({ block: "nearest", behavior: "instant" });
      rememberPosition(panel);
      clear = highlightMatch(target, query, occurrence);
    });
    return () => {
      cancelAnimationFrame(frame);
      clear?.();
    };
  }, [matchKey, questionIndex, occurrence, query, hidden, rememberPosition, rememberOrigin]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: new rows and an opened match change what is on screen.
  useEffect(() => {
    if (matchKey === undefined || hidden) return;
    let clear: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      if (inner.current) clear = paint(ALL_MATCHES, findRanges(inner.current, query));
    });
    return () => {
      cancelAnimationFrame(frame);
      clear?.();
    };
  }, [matchKey, occurrence, query, hidden, items]);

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
      rememberOrigin(panel);
      const direct = jump === focus && !jump.turn;
      if (direct) target.focus({ preventScroll: true });
      let instant = direct || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (jump.turn) {
        const y =
          panel.scrollTop + target.getBoundingClientRect().top - panel.getBoundingClientRect().top;
        const dest = turnDestination(y, target.offsetHeight, panel);
        instant ||= dest.instant;
        setEdgeTurn(dest.clamped ? { key: jump.key, top: dest.top } : undefined);
        panel.scrollTo({ top: dest.top, behavior: instant ? "instant" : "smooth" });
      } else {
        setEdgeTurn(undefined);
        target.scrollIntoView({
          block: target.clientHeight > panel.clientHeight ? "start" : "center",
          behavior: instant ? "instant" : "smooth",
        });
      }
      if (instant) rememberPosition(panel);
      else nearEnd.current = false;
      setFlashingKey(jump.key);
      window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashingKey(undefined), 1500);
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, focus, loaded, hidden, rememberPosition, rememberOrigin]);

  const events: HTMLAttributes<HTMLDivElement> = {
    onWheel(event) {
      held.current = undefined;
      if (event.deltaY < 0) {
        markScrollUp();
        if (event.currentTarget.scrollTop <= 0) onEarlier?.();
      }
    },
    onTouchMove() {
      if (held.current?.dragging?.()) return;
      held.current = undefined;
      markScrollUp();
    },
    onGotPointerCapture(event) {
      const { target, pointerId } = event;
      if (target instanceof Element && target.matches(".genui-handle"))
        holdControl(event, () => target.isConnected && target.hasPointerCapture(pointerId));
    },
    onClickCapture: holdControl,
    onInputCapture: holdControl,
    onKeyDownCapture(event) {
      if (
        event.target instanceof Element &&
        event.target.closest("input, [role=tab], .genui-handle, .genui-plot, .genui-calendar")
      )
        holdControl(event);
    },
    onKeyDown(event) {
      if (isScrollUpKey(event.key)) markScrollUp();
    },
    onScroll() {
      if (hidden || scrollRaf.current !== undefined) return;
      scrollRaf.current = requestAnimationFrame(() => {
        scrollRaf.current = undefined;
        const panel = ref.current;
        if (!panel?.clientHeight || hidden) return;
        if (edgeTurn && Math.abs(panel.scrollTop - edgeTurn.top) >= 1) setEdgeTurn(undefined);
        if (!held.current && inner.current) trimHeldRoom(panel, inner.current);
        if (grewWhilePinned(panel, nearEnd.current, savedScroll.current)) {
          follow();
          return;
        }
        const approachingStart =
          panel.scrollTop < savedScroll.current &&
          panel.scrollTop < panel.clientHeight * 0.6 &&
          !followCooledDown(lastScrollUpAt.current, performance.now());
        rememberPosition(panel);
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
    rememberPosition,
    edgeTurn,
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
