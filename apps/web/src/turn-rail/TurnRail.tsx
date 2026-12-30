import type { ProjectId } from "@eevee/protocol";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { pickLabel, useLocale } from "../i18n.ts";
import { getRoute } from "../router-store.ts";
import { clamp, type Position, type ProgressAnchor, progressAt, stepTurn } from "./scale.ts";
import { promptText, TurnPeek } from "./TurnPeek.tsx";
import { useTurnWheel } from "./use-turn-wheel.ts";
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
type Choice = Position & { route?: ReturnType<typeof getRoute>; wheelY?: number };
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

function scrub(drag: Drag, y: number, height: number, count: number) {
  const start = drag.start;
  const range = y < start ? drag.turn : count - 1 - drag.turn;
  const distance = y < start ? start - 12 : height - 12 - start;
  return clamp(drag.turn + Math.round(((y - start) * range) / Math.max(1, distance)), 0, count - 1);
}

function useProgress(view: Window["view"], reading?: Position) {
  const previous = useRef<{ view: Window["view"]; position: Position } | undefined>(undefined);
  const [anchor, setAnchor] = useState<ProgressAnchor>();
  const position = reading && progressAt(reading, anchor);
  useLayoutEffect(() => {
    if (!position || !reading) return;
    const prior = previous.current;
    if (
      prior &&
      prior.view !== view &&
      prior.position.turn === reading.turn &&
      prior.position.ratio > 0 &&
      prior.position.ratio < 1 &&
      reading.ratio > 0 &&
      reading.ratio < 1
    ) {
      if (prior.position.ratio !== position.ratio)
        setAnchor({ ...prior.position, measured: reading.ratio });
    } else if (
      anchor &&
      (anchor.turn !== position.turn || reading.ratio === 0 || reading.ratio === 1)
    )
      setAnchor(undefined);
    previous.current = { view, position };
  }, [view, position, reading, anchor]);
  return position;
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
  const [keyboard, setKeyboard] = useState(false);
  const [pin, setPin] = useState<number>();
  const landed = useRef(false);
  const drag = useRef<Drag>(undefined);
  const { total, slots, scale } = map;
  const { position: reading, pinned } = map.read(top, pin);
  const position = useProgress(view, reading);
  const height = view.height - 42;
  const [browse, setBrowse] = useState<number>();
  const frame = position && scale.frame(position, height, browse);
  const offset = frame?.offset ?? 0;
  const compact = height < 300 || view.width < 390;
  const { entries, row, preview, error } = useTurnPreview(
    { projectId, conversationId },
    page,
    choice?.turn,
    compact ? 3 : 5,
    !!choice?.route,
  );
  useTurnWheel(scrollRef, (steps, y) => {
    if (drag.current || choice?.route || !frame) return;
    const hit = scale.hit(y - offset).turn;
    choose((previous) => ({
      turn: clamp((previous?.turn ?? hit) + steps, 0, total - 1),
      ratio: 0,
      wheelY: previous?.wheelY ?? (previous ? offset + scale.offset(previous.turn) : y),
    }));
    setBrowse((previous) =>
      clamp((previous ?? offset) - steps * scale.offset(1), height - 20 - scale.offset(total), 20),
    );
  });
  const hovering = !!choice && !choice.route;
  useLayoutEffect(() => {
    if (!hovering) return;
    function dismiss(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      choose(undefined);
      setBrowse(undefined);
      drag.current = undefined;
    }
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [hovering]);
  useLayoutEffect(() => {
    if (pinned) landed.current = true;
    else if (landed.current) {
      landed.current = false;
      setPin(undefined);
    }
  }, [pinned]);
  useLayoutEffect(() => {
    void top;
    setBrowse(undefined);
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
    if (entryId) {
      setBrowse(undefined);
      choose(undefined);
      landed.current = false;
      if (row && preview?.rows.includes(row)) accept(preview);
      setPin(choice.turn);
      jumpToEntry(entryId);
    }
  }, [choice, error, slots, row, preview, accept, jumpToEntry, page.firstEntryId]);
  if (!position || !frame) return null;
  const turn = choice?.turn ?? position.turn;
  const number = `${turn + 1} / ${total}`;
  const message = row
    ? promptText(locale, row)
    : (error ?? pickLabel(locale, "加载中…", "Loading…"));
  const y = choice?.wheelY ?? frame.offset + scale.offset(turn);
  const location = clamp(y, 12, height - 12);
  const commit = (target: Position) => choose({ ...target, route: getRoute() });
  const cancel = () => {
    drag.current = undefined;
    choose(undefined);
  };
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const next = stepTurn(event.key, turn, total);
    if (next !== undefined) {
      const tick = offset + scale.offset(next);
      if (tick < 18 || tick > height - 18) setBrowse(height * 0.5 - scale.offset(next));
      choose({ turn: next, ratio: 0 });
    } else if (event.key === "Enter" || event.key === " ") commit(choice ?? { turn, ratio: 0 });
    else if (event.key === "Escape") {
      cancel();
      setBrowse(undefined);
    } else return;
    setKeyboard(true);
    event.preventDefault();
    event.stopPropagation();
  };
  const point = (event: PointerEvent<HTMLInputElement>) => {
    const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
    const held = drag.current;
    if (held)
      return {
        turn: Math.abs(y - held.start) > 5 ? scrub(held, y, height, total) : held.turn,
        ratio: 0,
      };
    return scale.hit(y - frame.offset);
  };
  return (
    <div
      className="turn-rail"
      onPointerLeave={() => {
        if (!drag.current && !choice?.route) cancel();
      }}
    >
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
      {keyboard && (
        <span
          aria-hidden="true"
          className="turn-rail-focus"
          style={{ top: clamp(frame.offset + scale.offset(turn), 6, height - 6) }}
        />
      )}
      <input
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
        onFocus={(event) => {
          if (drag.current) return;
          setKeyboard(event.currentTarget.matches(":focus-visible"));
          choose({ turn, ratio: 0 });
        }}
        onBlur={() => {
          setKeyboard(false);
          cancel();
        }}
        onKeyDown={keyDown}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          setKeyboard(false);
          event.preventDefault();
          const hit =
            choice?.wheelY !== undefined && event.pointerType === "mouse" ? choice : point(event);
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
        onPointerCancel={cancel}
        onLostPointerCapture={() => {
          if (drag.current) cancel();
        }}
      />
      {choice && (
        <TurnPeek
          entries={entries}
          turn={turn}
          total={total}
          location={location}
          compact={compact}
          height={height}
          error={error}
          select={(turn) => commit({ turn, ratio: 0 })}
        />
      )}
    </div>
  );
}
