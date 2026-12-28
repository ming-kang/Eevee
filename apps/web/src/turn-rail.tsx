import {
  type KeyboardEvent,
  memo,
  type PointerEvent,
  type RefObject,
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
import { turnScale } from "./turn-rail-track.ts";
import { type Choice, type RouterRail, useTurnWindow } from "./turn-rail-window.ts";

function systemUsesOverlay() {
  const host = document.createElement("div");
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;visibility:hidden;width:50px;height:50px;overflow:scroll";
  host.attachShadow({ mode: "closed" }).append(probe);
  document.body.append(host);
  const overlay = probe.offsetWidth === probe.clientWidth;
  host.remove();
  return overlay;
}

type Viewport = { height: number; index: number; long: boolean };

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
    if (!height || panel.clientWidth < 280) {
      setViewport(undefined);
      return;
    }
    if (!resize && viewport?.index === index) return;
    const long = index < 0 || positions.spansScreens(panel, index);
    if (viewport?.height !== height || viewport.index !== index || viewport.long !== long)
      setViewport({ height, index, long });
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
      turns={turns}
      viewport={viewport}
      onJump={onJump}
    />
  );
});

function TurnTrack({
  router,
  turns,
  viewport,
  onJump,
}: {
  router?: RouterRail;
  turns: readonly TurnPreview[];
  viewport: Viewport;
  onJump: (key: string) => void;
}) {
  const { t } = useI18n();
  const [overlay, setOverlay] = useState(false);
  useEffect(() => setOverlay(systemUsesOverlay()), []);
  const [choice, choose] = useState<Choice>();
  const drag = useRef<number>(undefined);
  const { active, total, at, key, failed } = useTurnWindow(router, turns, viewport.index, choice);
  const jump = useEffectEvent(onJump);
  useLayoutEffect(() => {
    if (choice?.jump && key) {
      choose(undefined);
      jump(key);
    }
  }, [choice, key]);
  if (total < 4) return null;
  const scale = turnScale(total, viewport.height);
  const turn = choice?.turn ?? active;
  const focus = scale.tick(turn);
  const range = scale.ticks[focus];
  const preview = at(turn);
  const label = (row: TurnPreview) =>
    [row.question, row.imageCount ? `${t("Image")} × ${row.imageCount}` : ""]
      .filter(Boolean)
      .join(" · ") || t("Attachment");
  const value = preview ? `${turn + 1} / ${total} · ${label(preview)}` : `${turn + 1} / ${total}`;
  const number =
    range && scale.dense && !preview ? `${range.start + 1}–${range.end + 1}` : turn + 1;
  const nearby =
    !scale.dense || viewport.height < 250
      ? [0]
      : viewport.height < 360
        ? [-1, 0, 1]
        : [-2, -1, 0, 1, 2];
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
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    const next = scale.step(event.key, turn);
    if (next !== undefined) point(next);
    else if (event.key === "Enter" || event.key === " ") select(turn);
    else if (event.key === "Escape") cancel();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return (
    <div
      className="turn-rail"
      style={{ height: scale.height }}
      data-overlay={(router && overlay && !viewport.long && !failed) || undefined}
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
            event.clientX > event.currentTarget.getBoundingClientRect().right
          )
            return;
          point(atPointer(event));
        }}
        onPointerUp={(event) => {
          if (drag.current !== event.pointerId) return;
          drag.current = undefined;
          const row = document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest<HTMLElement>("[data-rail-turn]");
          select(
            row && event.currentTarget.parentElement?.contains(row)
              ? Number(row.dataset.railTurn)
              : atPointer(event),
          );
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={() => {
          if (drag.current !== undefined) cancel();
        }}
      />
      {choice && (
        <div
          className="turn-rail-preview"
          style={{
            top,
            transform: `translateY(-${(100 * top) / scale.height}%)`,
            maxHeight: viewport.height - 32,
          }}
        >
          <div>
            {number} / {total}
          </div>
          {preview
            ? nearby.map((delta) => {
                const row = at(turn + delta);
                if (!row) return null;
                return (
                  <button
                    key={row.key}
                    type="button"
                    tabIndex={-1}
                    data-rail-turn={turn + delta}
                    data-selected={delta === 0 || undefined}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => select(turn + delta)}
                  >
                    <strong>{label(row)}</strong>
                    {!delta && !row.question && row.answer && <span>{row.answer}</span>}
                  </button>
                );
              })
            : failed && <span>{t("Couldn’t load the message.")}</span>}
        </div>
      )}
    </div>
  );
}
