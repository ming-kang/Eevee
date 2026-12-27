import {
  type KeyboardEvent,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReadReply } from "./genui/readable.ts";
import { useI18n } from "./i18n.tsx";
import { nextSelectIndex } from "./select-core.ts";
import type { TranscriptItem } from "./transcript.ts";
import {
  type EdgeTurn,
  prependedTicks,
  railEdgeFades,
  revealScrollTop,
  sameTickItems,
  type TickFocus,
  TurnPositionIndex,
  tickIndicesToUpdate,
  tickStateAt,
  turnPreviews,
} from "./turn-rail-core.ts";

const MIN_TURNS = 4;
type TickItem = { key: string; question: string };

function useStableTickItems(turns: readonly TickItem[]) {
  const [items, setItems] = useState(turns);
  if (items !== turns && !sameTickItems(items, turns)) {
    setItems(turns);
    return turns;
  }
  return items;
}

const TurnTicks = memo(function TurnTicks({
  items,
  navRef,
  onJump,
  onHover,
  onHoverEnd,
}: {
  items: readonly TickItem[];
  navRef: RefObject<HTMLElement | null>;
  onJump: (key: string) => void;
  onHover: (key: string) => void;
  onHoverEnd: () => void;
}) {
  const { t } = useI18n();
  function keyDown(event: KeyboardEvent<HTMLElement>) {
    const ticks = Array.from(event.currentTarget.children) as HTMLElement[];
    const next = nextSelectIndex(
      event.key,
      ticks.indexOf(event.target as HTMLElement),
      ticks.length,
    );
    if (next === undefined) return;
    event.preventDefault();
    ticks[next]?.focus();
  }
  return (
    <nav
      ref={navRef}
      aria-label={t("Conversation turns")}
      onMouseLeave={onHoverEnd}
      onKeyDown={keyDown}
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          tabIndex={-1}
          aria-label={item.question}
          onMouseEnter={() => onHover(item.key)}
          onFocus={() => onHover(item.key)}
          onBlur={onHoverEnd}
          onClick={() => onJump(item.key)}
        >
          <span />
        </button>
      ))}
    </nav>
  );
});

type TickLayout = TickFocus & { items: readonly TickItem[]; height: number };

function updateTicks(nav: HTMLElement, previous: TickLayout | undefined, next: TickLayout) {
  const { active, focus, items, height } = next;
  const changed = previous?.items !== items;
  if (changed || previous.active !== active || previous.height !== height) {
    const tick = nav.children[active];
    if (tick instanceof HTMLElement && height) {
      const added = previous && changed ? prependedTicks(previous.items, items) : 0;
      nav.scrollTop = revealScrollTop(
        nav.scrollTop + added * tick.offsetHeight,
        height,
        tick.offsetTop - nav.offsetTop,
        tick.offsetHeight,
      );
    }
  }
  if (!changed && previous.active === active && previous.focus === focus) return;
  const apply = (index: number) => {
    const element = nav.children[index];
    if (!(element instanceof HTMLElement)) return;
    const state = tickStateAt(index, active, focus);
    const distance = String(state.distance);
    if (element.dataset.distance !== distance) element.dataset.distance = distance;
    if (state.current) {
      if (element.getAttribute("aria-current") !== "true") {
        element.setAttribute("aria-current", "true");
      }
    } else if (element.hasAttribute("aria-current")) {
      element.removeAttribute("aria-current");
    }
    if (element.tabIndex !== state.tabIndex) element.tabIndex = state.tabIndex;
  };
  if (changed) {
    for (let index = 0; index < items.length; index++) apply(index);
  } else {
    for (const index of tickIndicesToUpdate(previous, next, items.length)) apply(index);
  }
}

export const TurnRail = memo(function TurnRail({
  items,
  read,
  scrollRef,
  onJump,
  edgeTurn,
  currentTurnRef,
}: {
  items: readonly TranscriptItem[];
  read: ReadReply;
  scrollRef: RefObject<HTMLElement | null>;
  onJump: (key: string) => void;
  edgeTurn?: EdgeTurn;
  currentTurnRef?: RefObject<string | undefined>;
}) {
  const turns = useMemo(() => turnPreviews(items, read), [items, read]);
  const tickItems = useStableTickItems(turns);
  const visible = tickItems.length >= MIN_TURNS;
  const [hover, setHover] = useState<string>();
  const hide = useCallback(() => setHover(undefined), []);
  const pointed = useMemo(
    () => (hover ? tickItems.findIndex((tick) => tick.key === hover) : -1),
    [tickItems, hover],
  );
  const previewRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const [positions] = useState(() => new TurnPositionIndex());
  const applied = useRef<TickLayout>(undefined);
  const fades = useRef<{ top: number; bottom: number }>(undefined);

  const syncRail = useEffectEvent(() => {
    const nav = navRef.current;
    if (!nav) return;
    const next = railEdgeFades(nav.scrollTop, nav.clientHeight, nav.scrollHeight);
    if (fades.current?.top !== next.top) nav.style.setProperty("--rail-fade-top", `${next.top}px`);
    if (fades.current?.bottom !== next.bottom)
      nav.style.setProperty("--rail-fade-bottom", `${next.bottom}px`);
    fades.current = next;
    const preview = previewRef.current;
    if (!preview) return;
    const tick = nav.children[pointed];
    if (!(tick instanceof HTMLElement)) return;
    const top = tick.offsetTop - nav.scrollTop + tick.offsetHeight / 2;
    if (top < 0 || top > nav.clientHeight) hide();
    else preview.style.top = `${top}px`;
  });

  const measure = useEffectEvent(() => {
    const panel = scrollRef.current;
    if (!panel) return;
    const active = positions.active(panel, edgeTurn);
    if (currentTurnRef) currentTurnRef.current = positions.keyAt(active);
    const nav = navRef.current;
    if (!nav) {
      applied.current = undefined;
      fades.current = undefined;
      return;
    }
    const focus = pointed < 0 ? active : pointed;
    const next = { active, focus, items: tickItems, height: nav.clientHeight };
    updateTicks(nav, applied.current, next);
    applied.current = next;
    syncRail();
  });

  useLayoutEffect(() => {
    positions.setKeys(tickItems.map((turn) => turn.key));
  }, [positions, tickItems]);
  useLayoutEffect(() => {
    void tickItems;
    void pointed;
    void edgeTurn;
    measure();
  }, [tickItems, pointed, edgeTurn]);

  useEffect(() => {
    const panel = scrollRef.current;
    if (!panel) return;
    const update = () => measure();
    const observer = new ResizeObserver(update);
    const mutations = new MutationObserver(() => positions.markRowsChanged());
    observer.observe(panel);
    const content = panel.firstElementChild;
    if (content) {
      observer.observe(content);
      mutations.observe(content, { childList: true });
    }
    panel.addEventListener("scroll", update, { passive: true });
    panel.addEventListener("toggle", update, true);
    const nav = visible ? navRef.current : null;
    const onScroll = () => syncRail();
    if (nav) {
      observer.observe(nav);
      nav.addEventListener("scroll", onScroll, { passive: true });
    }
    measure();
    return () => {
      panel.removeEventListener("scroll", update);
      panel.removeEventListener("toggle", update, true);
      nav?.removeEventListener("scroll", onScroll);
      observer.disconnect();
      mutations.disconnect();
    };
  }, [positions, scrollRef, visible]);

  if (!visible) return null;
  const preview = turns[pointed];
  return (
    <div className="turn-rail">
      <TurnTicks
        items={tickItems}
        navRef={navRef}
        onJump={onJump}
        onHover={setHover}
        onHoverEnd={hide}
      />
      {preview && (
        <div className="turn-rail-preview" ref={previewRef} aria-hidden="true">
          <strong>{preview.question}</strong>
          {preview.answer && <span>{preview.answer}</span>}
        </div>
      )}
    </div>
  );
});
