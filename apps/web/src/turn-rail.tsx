import {
  type KeyboardEvent,
  memo,
  type PointerEvent,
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
import type { TranscriptItem } from "./transcript.ts";
import {
  type EdgeTurn,
  TurnPositionIndex,
  type TurnPreview,
  turnPreviews,
} from "./turn-rail-core.ts";
import type { Choice } from "./turn-rail-track.ts";
import {
  type RouterRail,
  type ScrollRange,
  useTurnWindow,
  type Viewport,
} from "./turn-rail-window.ts";

export const TurnRail = memo(function TurnRail({
  items,
  read,
  scrollRef,
  onJump,
  edgeTurn,
  currentTurnRef,
  router,
}: {
  items: readonly TranscriptItem[];
  read: ReadReply;
  scrollRef: RefObject<HTMLElement | null>;
  onJump: (key: string) => void;
  edgeTurn?: EdgeTurn;
  currentTurnRef?: RefObject<string | undefined>;
  router?: RouterRail;
}) {
  const turns = useMemo(() => turnPreviews(items, read), [items, read]);
  const contiguous = useMemo(
    () => !items.some((item) => item.kind === "gap" || (item.kind === "user" && !item.markEntryId)),
    [items],
  );
  const [positions] = useState(() => new TurnPositionIndex());
  const [viewport, setViewport] = useState<Viewport>();
  const measure = useEffectEvent((resize: boolean) => {
    const panel = scrollRef.current;
    if (!panel) return;
    const height = panel.clientHeight;
    const index = positions.active(panel, edgeTurn);
    if (currentTurnRef && height) currentTurnRef.current = positions.keyAt(index);
    if (!height || panel.offsetWidth < 280) {
      setViewport(undefined);
      return;
    }
    if (!resize && viewport?.index === index) return;
    const range = router && positions.scrollRange(panel, index);
    if (
      viewport?.height !== height ||
      viewport.index !== index ||
      viewport.range?.start !== range?.start ||
      viewport.range?.end !== range?.end
    )
      setViewport({ height, index, range });
  });
  useLayoutEffect(() => {
    positions.setKeys(turns.map((turn) => turn.key));
    void edgeTurn;
    measure(true);
  }, [positions, turns, edgeTurn]);
  useEffect(() => {
    const panel = scrollRef.current;
    if (!panel) return;
    const update = () => measure(false);
    const resize = () => measure(true);
    const observer = new ResizeObserver(resize);
    const mutations = new MutationObserver(() => positions.markRowsChanged());
    observer.observe(panel);
    const content = panel.firstElementChild;
    if (content) {
      observer.observe(content);
      mutations.observe(content, { childList: true });
    }
    panel.addEventListener("scroll", update, { passive: true });
    panel.addEventListener("toggle", resize, true);
    resize();
    return () => {
      panel.removeEventListener("scroll", update);
      panel.removeEventListener("toggle", resize, true);
      observer.disconnect();
      mutations.disconnect();
    };
  }, [positions, scrollRef]);

  if (!viewport || viewport.height < 160) return null;
  return (
    <TurnTrack
      key={`${router?.projectId}:${router?.conversationId}`}
      router={router && { ...router, contiguous }}
      scrollRef={scrollRef}
      turns={turns}
      viewport={viewport}
      onJump={onJump}
    />
  );
});

function TurnTrack({
  router,
  scrollRef,
  turns,
  viewport,
  onJump,
}: {
  router?: RouterRail;
  scrollRef: RefObject<HTMLElement | null>;
  turns: readonly TurnPreview[];
  viewport: Viewport;
  onJump: (key: string) => void;
}) {
  const { t } = useI18n();
  const [choice, choose] = useState<Choice>();
  const drag = useRef<number>(undefined);
  const { active, total, turn, scale, selected, rows, key, failed } = useTurnWindow(
    router,
    turns,
    viewport,
    choice,
  );
  const jump = useEffectEvent(onJump);
  useLayoutEffect(() => {
    if (choice?.jump && key) {
      choose(undefined);
      jump(key);
    }
  }, [choice, key]);
  const rail = useCallback(
    (track: HTMLDivElement | null) => {
      if (!track) return;
      const wheel = (event: WheelEvent) => {
        const panel = scrollRef.current;
        if (!panel || event.ctrlKey || !event.deltaY) return;
        event.preventDefault();
        const unit = event.deltaMode === 2 ? panel.clientHeight : event.deltaMode === 1 ? 16 : 1;
        panel.scrollTop += event.deltaY * unit;
      };
      track.addEventListener("wheel", wheel, { passive: false });
      return () => track.removeEventListener("wheel", wheel);
    },
    [scrollRef],
  );
  if (!scale) return null;
  const focus = scale.tick(turn);
  const label = (row: TurnPreview) =>
    [row.question, row.imageCount ? `${t("Image")} × ${row.imageCount}` : ""]
      .filter(Boolean)
      .join(" · ") || t("Attachment");
  const detail = (row: TurnPreview) => row.decision || (!row.question && row.answer);
  const number = `${turn + 1} / ${total}`;
  const message = selected
    ? [label(selected), detail(selected)].filter(Boolean).join(" · ")
    : failed
      ? t("Couldn’t load the message.")
      : t("Loading…");
  const value = selected || choice ? `${number} · ${message}` : number;
  const top = scale.offset(turn);
  const select = (next: number) => choose({ turn: next, jump: true });
  const point = (next: number) => {
    if (next !== choice?.turn || choice.jump || failed) choose({ turn: next });
  };
  const cancel = () => {
    drag.current = undefined;
    choose(undefined);
  };
  const atPointer = (event: PointerEvent<HTMLInputElement>) =>
    scale.at(event.clientY - event.currentTarget.getBoundingClientRect().top);
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const next = scale.step(event.key, turn);
    if (next !== undefined) point(next);
    else if (event.key === "Enter" || event.key === " ") select(turn);
    else if (event.key === "Escape") cancel();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div
      className="turn-rail"
      style={{ height: scale.height }}
      ref={rail}
      data-router={router ? true : undefined}
      onPointerLeave={() => {
        if (drag.current === undefined && (!choice?.jump || failed)) choose(undefined);
      }}
    >
      <div className="turn-ticks" aria-hidden="true">
        {scale.ticks.map(({ index, start }) => (
          <span
            key={index}
            data-current={index === scale.tick(active) || undefined}
            data-distance={Math.min(3, Math.abs(index - focus))}
            style={{ top: scale.offset(start) }}
          />
        ))}
      </div>
      <input
        type="range"
        min={1}
        max={total}
        value={turn + 1}
        aria-label={t("Conversation turns")}
        aria-orientation="vertical"
        aria-valuetext={value}
        onChange={(event) => {
          if (drag.current === undefined) select(event.currentTarget.valueAsNumber - 1);
        }}
        onFocus={() => {
          if (drag.current === undefined) point(active);
        }}
        onBlur={cancel}
        onKeyDown={keyDown}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          drag.current = event.pointerId;
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          point(atPointer(event));
        }}
        onPointerMove={(event) => {
          if (!event.isPrimary || (choice?.jump && !failed)) return;
          if (
            drag.current !== undefined &&
            (router
              ? event.clientX < event.currentTarget.getBoundingClientRect().left
              : event.clientX > event.currentTarget.getBoundingClientRect().right)
          )
            return;
          point(atPointer(event));
        }}
        onPointerUp={(event) => {
          if (drag.current !== event.pointerId) return;
          drag.current = undefined;
          const target = document.elementFromPoint(event.clientX, event.clientY);
          const preview = target?.closest(".turn-rail-preview");
          if (preview && event.currentTarget.parentElement?.contains(preview)) {
            const row = target?.closest<HTMLElement>("[data-rail-turn]");
            if (row) select(Number(row.dataset.railTurn));
            else cancel();
          } else select(atPointer(event));
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={() => {
          if (drag.current !== undefined) cancel();
        }}
      />
      {viewport.range && (
        <TurnScroll
          scrollRef={scrollRef}
          range={viewport.range}
          top={scale.offset(active) + 10}
          height={scale.slot - 10}
          onHover={() => {
            if (!choice?.jump) choose(undefined);
          }}
        />
      )}
      {choice && (
        <div
          className="turn-rail-preview"
          aria-busy={(!selected && !failed) || undefined}
          style={{
            top,
            transform: `translateY(-${(100 * top) / scale.height}%)`,
            maxHeight: viewport.height - 32,
          }}
        >
          <div>{number}</div>
          {rows.map(({ turn: index, row }) => {
            const current = index === turn;
            if (!row) {
              if (failed)
                return current ? (
                  <span role="status" key={index}>
                    {message}
                  </span>
                ) : null;
              return (
                <span
                  key={index}
                  className="turn-placeholder"
                  data-selected={current || undefined}
                  aria-hidden="true"
                />
              );
            }
            return (
              <button
                key={row.key}
                type="button"
                tabIndex={-1}
                data-rail-turn={index}
                data-selected={current || undefined}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => select(index)}
              >
                <strong>{label(row)}</strong>
                {current && detail(row) && <span>{detail(row)}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TurnScroll({
  scrollRef,
  range,
  top,
  height,
  onHover,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  range: ScrollRange;
  top: number;
  height: number;
  onHover: () => void;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const { start, end } = range;
  useLayoutEffect(() => {
    const panel = scrollRef.current;
    const slider = input.current;
    if (!panel || !slider) return;
    const update = () => {
      slider.valueAsNumber = ((panel.scrollTop - start) / (end - start)) * 100;
      slider.ariaValueText = `${Math.round(slider.valueAsNumber)}%`;
    };
    update();
    panel.addEventListener("scroll", update, { passive: true });
    return () => panel.removeEventListener("scroll", update);
  }, [scrollRef, start, end]);
  return (
    <input
      ref={input}
      className="turn-scroll"
      type="range"
      step="any"
      aria-orientation="vertical"
      aria-label={t("Position in this turn")}
      title={t("Position in this turn")}
      style={{ top, height }}
      onPointerEnter={onHover}
      onChange={(event) => {
        const panel = scrollRef.current;
        if (panel)
          panel.scrollTop = start + ((end - start) * event.currentTarget.valueAsNumber) / 100;
      }}
    />
  );
}
