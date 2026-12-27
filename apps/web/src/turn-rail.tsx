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
  railEdgeFades,
  revealScrollTop,
  sameTickItems,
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
  onHover: (index: number, target: HTMLElement) => void;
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
      {items.map((item, index) => (
        <button
          key={item.key}
          type="button"
          tabIndex={-1}
          aria-label={item.question}
          onMouseEnter={(event) => onHover(index, event.currentTarget)}
          onFocus={(event) => onHover(index, event.currentTarget)}
          onBlur={onHoverEnd}
          onClick={() => onJump(item.key)}
        >
          <span />
        </button>
      ))}
    </nav>
  );
});

export const TurnRail = memo(function TurnRail({
  items,
  read,
  scrollRef,
  onJump,
  currentTurnRef,
}: {
  items: readonly TranscriptItem[];
  read: ReadReply;
  scrollRef: RefObject<HTMLElement | null>;
  onJump: (key: string) => void;
  currentTurnRef?: RefObject<string | undefined>;
}) {
  const turns = useMemo(() => turnPreviews(items, read), [items, read]);
  const tickItems = useStableTickItems(turns);
  const [active, setActive] = useState(-1);
  const [hover, setHover] = useState<{ index: number; top: number }>();
  const railRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const [positions] = useState(() => new TurnPositionIndex());

  const measure = useEffectEvent(() => {
    const panel = scrollRef.current;
    if (!panel) return;
    const next = positions.active(panel);
    if (currentTurnRef) currentTurnRef.current = positions.keyAt(next);
    setActive((previous) => (previous === next ? previous : next));
  });

  useEffect(() => {
    const panel = scrollRef.current;
    if (!panel) return;
    let frame = 0;
    let observedChild: Element | null = null;
    const observer = new ResizeObserver(schedule);
    const mutations = new MutationObserver(() => {
      positions.markRowsChanged();
      schedule();
    });
    const syncContent = () => {
      const child = panel.firstElementChild;
      if (child === observedChild) return;
      if (observedChild) observer.unobserve(observedChild);
      if (child) observer.observe(child);
      mutations.disconnect();
      if (child) mutations.observe(child, { childList: true });
      observedChild = child;
    };
    function run() {
      frame = 0;
      syncContent();
      measure();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(run);
    }
    observer.observe(panel);
    syncContent();
    panel.addEventListener("scroll", schedule, { passive: true });
    panel.addEventListener("toggle", schedule, true);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      panel.removeEventListener("scroll", schedule);
      panel.removeEventListener("toggle", schedule, true);
      observer.disconnect();
      mutations.disconnect();
    };
  }, [positions, scrollRef]);

  useEffect(() => {
    positions.setKeys(tickItems.map((turn) => turn.key));
    measure();
  }, [positions, tickItems]);

  const visible = turns.length >= MIN_TURNS;
  const focus = hover?.index ?? active;
  const appliedRef = useRef<
    { active: number; focus: number; items: readonly TickItem[] } | undefined
  >(undefined);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) {
      appliedRef.current = undefined;
      return;
    }
    const previous = appliedRef.current;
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
    if (!previous || previous.items !== tickItems || nav.children.length !== tickItems.length) {
      for (let index = 0; index < tickItems.length; index++) apply(index);
    } else {
      for (const index of tickIndicesToUpdate(previous, { active, focus }, tickItems.length)) {
        apply(index);
      }
    }
    appliedRef.current = { active, focus, items: tickItems };
  }, [active, focus, tickItems]);

  useEffect(() => {
    const nav = visible ? navRef.current : null;
    const tick = active >= 0 ? nav?.children[active] : undefined;
    if (!nav || !(tick instanceof HTMLElement)) return;
    nav.scrollTop = revealScrollTop(
      nav.scrollTop,
      nav.clientHeight,
      tick.offsetTop - nav.offsetTop,
      tick.offsetHeight,
    );
  }, [active, visible]);

  const fadeRef = useRef<{ top: number; bottom: number }>({ top: 0, bottom: 0 });

  useLayoutEffect(() => {
    const nav = visible ? navRef.current : null;
    if (!nav) return;
    const syncFades = () => {
      const next = railEdgeFades(nav.scrollTop, nav.clientHeight, nav.scrollHeight);
      const prev = fadeRef.current;
      if (prev.top !== next.top) nav.style.setProperty("--rail-fade-top", `${next.top}px`);
      if (prev.bottom !== next.bottom)
        nav.style.setProperty("--rail-fade-bottom", `${next.bottom}px`);
      fadeRef.current = next;
    };
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncFades();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(nav);
    const mutations = new MutationObserver(schedule);
    mutations.observe(nav, { childList: true });
    nav.addEventListener("scroll", schedule, { passive: true });
    syncFades();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      mutations.disconnect();
      nav.removeEventListener("scroll", schedule);
    };
  }, [visible]);

  const show = useCallback((index: number, target: HTMLElement) => {
    const rail = railRef.current?.getBoundingClientRect();
    const tick = target.getBoundingClientRect();
    setHover({ index, top: tick.top + tick.height / 2 - (rail?.top ?? 0) });
  }, []);
  const hide = useCallback(() => setHover(undefined), []);

  if (!visible) return null;
  const preview = hover ? turns[hover.index] : undefined;
  return (
    <div className="turn-rail" ref={railRef}>
      <TurnTicks
        items={tickItems}
        navRef={navRef}
        onJump={onJump}
        onHover={show}
        onHoverEnd={hide}
      />
      {preview && hover && (
        <div className="turn-rail-preview" style={{ top: hover.top }} aria-hidden="true">
          <strong>{preview.question}</strong>
          {preview.answer && <span>{preview.answer}</span>}
        </div>
      )}
    </div>
  );
});
