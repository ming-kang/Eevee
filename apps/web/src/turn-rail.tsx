import {
  type KeyboardEvent,
  memo,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReadReply } from "./genui/readable.ts";
import { useI18n } from "./i18n.tsx";
import { nextSelectIndex } from "./select-core.ts";
import type { TranscriptItem } from "./transcript.ts";
import { activeTurnIndex, revealScrollTop, turnPreviews } from "./turn-rail-core.ts";

const READING_ANCHOR = 0.3;
const END_SLACK_PX = 8;
const MIN_TURNS = 4;

export const TurnRail = memo(function TurnRail({
  items,
  read,
  scrollRef,
  onJump,
}: {
  items: readonly TranscriptItem[];
  read: ReadReply;
  scrollRef: RefObject<HTMLElement | null>;
  onJump: (key: string) => void;
}) {
  const { t } = useI18n();
  const turns = useMemo(() => turnPreviews(items, read), [items, read]);
  const [active, setActive] = useState(-1);
  const [hover, setHover] = useState<{ index: number; top: number }>();
  const railRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const panel = scrollRef.current;
    if (!panel || turns.length < MIN_TURNS) return;
    const targets = new Map<string, HTMLElement>();
    for (const row of panel.querySelectorAll<HTMLElement>(".user-message[data-transcript-key]")) {
      if (row.dataset.transcriptKey) targets.set(row.dataset.transcriptKey, row);
    }
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!railRef.current?.offsetWidth) return;
      const box = panel.getBoundingClientRect();
      const tops = turns.map((turn) => {
        const target = targets.get(turn.key);
        return target ? target.getBoundingClientRect().top - box.top + panel.scrollTop : 0;
      });
      const atEnd = panel.scrollHeight - panel.scrollTop - panel.clientHeight < END_SLACK_PX;
      setActive(
        activeTurnIndex(tops, panel.scrollTop + panel.clientHeight * READING_ANCHOR, atEnd),
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    panel.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(panel);
    if (panel.firstElementChild) observer.observe(panel.firstElementChild);
    return () => {
      cancelAnimationFrame(frame);
      panel.removeEventListener("scroll", schedule);
      observer.disconnect();
    };
  }, [scrollRef, turns]);

  useEffect(() => {
    const nav = navRef.current;
    const tick = nav?.children[active];
    if (!nav || !(tick instanceof HTMLElement)) return;
    nav.scrollTop = revealScrollTop(
      nav.scrollTop,
      nav.clientHeight,
      tick.offsetTop - nav.offsetTop,
      tick.offsetHeight,
    );
  }, [active]);

  if (turns.length < MIN_TURNS) return null;
  const focus = hover?.index ?? active;
  const preview = hover ? turns[hover.index] : undefined;
  const show = (index: number, target: HTMLElement) => {
    const rail = railRef.current?.getBoundingClientRect();
    const tick = target.getBoundingClientRect();
    setHover({ index, top: tick.top + tick.height / 2 - (rail?.top ?? 0) });
  };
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
    <div className="turn-rail" ref={railRef}>
      <nav
        ref={navRef}
        aria-label={t("Conversation turns")}
        onMouseLeave={() => setHover(undefined)}
        onKeyDown={keyDown}
      >
        {turns.map((turn, index) => (
          <button
            key={turn.key}
            type="button"
            tabIndex={index === Math.max(0, active) ? 0 : -1}
            aria-label={turn.question}
            aria-current={index === active || undefined}
            data-distance={Math.min(Math.abs(index - focus), 3)}
            onMouseEnter={(event) => show(index, event.currentTarget)}
            onFocus={(event) => show(index, event.currentTarget)}
            onBlur={() => setHover(undefined)}
            onClick={() => onJump(turn.key)}
          >
            <span />
          </button>
        ))}
      </nav>
      {preview && hover && (
        <div className="turn-rail-preview" style={{ top: hover.top }} aria-hidden="true">
          <strong>{preview.question}</strong>
          {preview.answer && <span>{preview.answer}</span>}
        </div>
      )}
    </div>
  );
});
