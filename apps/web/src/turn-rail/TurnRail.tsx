import type { ProjectId, RouterTurn } from "@eevee/protocol";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type Locale, pickLabel, useLocale } from "../i18n.ts";
import { getRoute } from "../router-store.ts";
import { clamp, type Position, stepTurn } from "./scale.ts";
import { useTurnIndex, useTurnPreview } from "./use-turns.ts";
import "./turn-rail.css";

type Props = {
  projectId: ProjectId;
  conversationId: number;
  latestEntryId?: number;
  active: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  jumpToEntry: (entryId: number) => void;
};
type Choice = Position & { route?: ReturnType<typeof getRoute> };
type Drag = { id: number; start: number; turn: number };
type Window = NonNullable<ReturnType<typeof useTurnIndex>>;

export function TurnRail(props: Props) {
  return props.active ? (
    <Conversation key={`${props.projectId}:${props.conversationId}`} {...props} />
  ) : null;
}

function Conversation(props: Props) {
  const data = useTurnIndex(props);
  return data && <Track key={data.page.firstEntryId} {...props} {...data} />;
}

function promptText(locale: Locale, row: RouterTurn) {
  return (
    [row.preview, row.imageCount && `${pickLabel(locale, "图片", "Images")} × ${row.imageCount}`]
      .filter(Boolean)
      .join(" · ") || pickLabel(locale, "附件", "Attachment")
  );
}

function scrub(drag: Drag, y: number, height: number, count: number) {
  const start = drag.start;
  const range = y < start ? drag.turn : count - 1 - drag.turn;
  const distance = y < start ? start - 12 : height - 12 - start;
  return clamp(drag.turn + Math.round(((y - start) * range) / Math.max(1, distance)), 0, count - 1);
}

function Track({
  projectId,
  conversationId,
  scrollRef,
  jumpToEntry,
  map,
  page,
  top,
  view,
  accept,
}: Props & Window) {
  const locale = useLocale();
  const [choice, choose] = useState<Choice>();
  const [pin, setPin] = useState<number>();
  const landed = useRef(false);
  const drag = useRef<Drag>(undefined);
  const { total, slots, scale } = map;
  const { position, pinned } = map.read(top, pin);
  const { height } = view;
  const { row, preview, error } = useTurnPreview(
    { projectId, conversationId },
    page,
    choice?.turn,
    !!choice?.route,
  );
  const input = useCallback(
    (node: HTMLInputElement | null) => {
      if (!node) return;
      const wheel = (event: WheelEvent) => {
        const panel = scrollRef.current;
        if (!panel || event.ctrlKey || !event.deltaY) return;
        event.preventDefault();
        const unit = event.deltaMode === 2 ? panel.clientHeight : event.deltaMode === 1 ? 16 : 1;
        panel.scrollTop += event.deltaY * unit;
      };
      node.addEventListener("wheel", wheel, { passive: false });
      return () => node.removeEventListener("wheel", wheel);
    },
    [scrollRef],
  );
  useLayoutEffect(() => {
    if (pinned) landed.current = true;
    else if (landed.current) {
      landed.current = false;
      setPin(undefined);
    }
  }, [pinned]);
  useLayoutEffect(() => {
    void top;
    choose(undefined);
    drag.current = undefined;
  }, [top]);
  useLayoutEffect(() => {
    if (!choice?.route) return;
    if (choice.route !== getRoute() || error) {
      choose(error ? { turn: choice.turn, ratio: 0 } : undefined);
      return;
    }
    const slot = slots.get(choice.turn);
    const entryId =
      slot?.entryId ?? row?.entryId ?? (choice.turn === 0 ? page.firstEntryId : undefined);
    if (choice.ratio && slot && scrollRef.current) {
      choose(undefined);
      landed.current = false;
      setPin(undefined);
      scrollRef.current.scrollTop = slot.start + choice.ratio * (slot.end - slot.start);
    } else if (entryId) {
      choose(undefined);
      landed.current = false;
      if (row && preview?.rows.includes(row)) accept(preview);
      setPin(choice.turn);
      jumpToEntry(entryId);
    }
  }, [choice, error, slots, row, preview, accept, jumpToEntry, scrollRef, page.firstEntryId]);
  if (!position) return null;
  const frame = scale.frame(position, height);
  const turn = choice?.turn ?? position.turn;
  const number = `${turn + 1} / ${total}`;
  const message = row
    ? promptText(locale, row)
    : (error ?? pickLabel(locale, "加载中…", "Loading…"));
  const y = choice
    ? frame.offset +
      scale.offset(turn) +
      (scale.offset(turn + 1) - scale.offset(turn)) * choice.ratio
    : 0;
  const location = clamp(y, 12, height - 12);
  const commit = (target: Position) => choose({ ...target, route: getRoute() });
  const cancel = () => {
    drag.current = undefined;
    choose(undefined);
  };
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const next = stepTurn(event.key, turn, total);
    if (next !== undefined) choose({ turn: next, ratio: 0 });
    else if (event.key === "Enter" || event.key === " ") commit(choice ?? { turn, ratio: 0 });
    else if (event.key === "Escape") cancel();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const point = (event: PointerEvent<HTMLInputElement>) => {
    const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
    const held = drag.current;
    if (held && Math.abs(y - held.start) > 5)
      return { turn: scrub(held, y, height, total), ratio: 0 };
    const hit = scale.hit(y - frame.offset);
    const slot = slots.get(hit.turn);
    return slot && slot.end > slot.start ? hit : { turn: hit.turn, ratio: 0 };
  };
  return (
    <div className="turn-rail">
      <div
        className="turn-rail-track"
        aria-hidden="true"
        style={
          {
            "--track-start": `${Math.max(0, frame.offset)}px`,
            "--track-end": `${Math.max(0, height - frame.length - frame.offset)}px`,
          } as CSSProperties
        }
      >
        {frame.ticks.map((tick) => (
          <i
            key={tick.turn}
            data-turn={tick.turn}
            data-major={(tick.turn + 1) % 5 === 0 || undefined}
            data-preview={tick.turn === choice?.turn || undefined}
            data-reading={tick.turn === position.turn || undefined}
            style={{ top: tick.top }}
          />
        ))}
        <b style={{ top: frame.head - frame.progress, height: frame.progress }} />
        <span style={{ top: frame.head }} />
      </div>
      <input
        ref={input}
        type="range"
        min={1}
        max={total}
        value={turn + 1}
        aria-orientation="vertical"
        aria-label={pickLabel(locale, "对话轮次", "Conversation turns")}
        aria-valuetext={choice ? `${number} · ${message}` : number}
        onChange={(event) => {
          if (!drag.current) commit({ turn: event.currentTarget.valueAsNumber - 1, ratio: 0 });
        }}
        onFocus={() => {
          if (!drag.current) choose({ turn, ratio: 0 });
        }}
        onBlur={cancel}
        onKeyDown={keyDown}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          const hit = point(event);
          drag.current = {
            id: event.pointerId,
            start: event.clientY - event.currentTarget.getBoundingClientRect().top,
            turn: hit.turn,
          };
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          choose(hit);
        }}
        onPointerMove={(event) => {
          if (event.isPrimary && !choice?.route) choose(point(event));
        }}
        onPointerUp={(event) => {
          if (drag.current?.id !== event.pointerId) return;
          const selected = point(event);
          drag.current = undefined;
          commit(selected);
        }}
        onPointerLeave={() => {
          if (!drag.current && !choice?.route) cancel();
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={() => {
          if (drag.current) cancel();
        }}
      />
      {choice && (
        <div
          className="turn-rail-peek"
          aria-hidden="true"
          style={{ top: location, transform: `translateY(-${(100 * location) / height}%)` }}
        >
          <div>
            {number}
            {choice.ratio ? ` · ${Math.round(choice.ratio * 100)}%` : null}
            {row && (
              <time>
                {new Date(row.at).toLocaleString(locale, {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            )}
          </div>
          <p>{message}</p>
        </div>
      )}
    </div>
  );
}
