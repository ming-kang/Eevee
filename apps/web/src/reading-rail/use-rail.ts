import {
  type Dispatch,
  type KeyboardEvent,
  type PointerEvent,
  type SetStateAction,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { scrub, WheelSequence } from "./browse.ts";
import { clamp, createScale, type Position, stepTurn } from "./scale.ts";

export type Choice = { turn: number; wheelY?: number };
type Selection = {
  choice?: Choice;
  choose: Dispatch<SetStateAction<Choice | undefined>>;
  commit: (turn: number) => void;
  pending?: boolean;
};
type Geometry = {
  total: number;
  height: number;
  compact: boolean;
  position?: Position;
  pan?: boolean;
};

export function useRail(
  { total, height, compact, position, pan = false }: Geometry,
  { choice, choose, commit, pending }: Selection,
) {
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; turn: number }>(undefined);
  const [keyboard, setKeyboard] = useState(false);
  const [browse, setBrowse] = useState<number>();
  const scale = createScale(total);
  const frame = position && scale.frame(position, height, browse);
  const offset = frame?.offset ?? 0;
  const turn = clamp(choice?.turn ?? position?.turn ?? 0, 0, total - 1);
  const cancel = useCallback(() => {
    drag.current = undefined;
    choose(undefined);
  }, [choose]);
  const reset = useCallback(() => {
    cancel();
    setBrowse(undefined);
  }, [cancel]);
  const visible = !!frame;
  useLayoutEffect(() => {
    if (!visible || (choice && choice.turn >= total)) reset();
  }, [choice, total, visible, reset]);

  const pointer = useRef<number>(undefined);
  const shift = useRef(offset);
  useLayoutEffect(() => {
    shift.current = offset;
  }, [offset]);
  const advance = useEffectEvent((steps: number, y: number) => {
    if (drag.current || pending || !frame) return;
    if (pan) {
      const next = scale.pan(shift.current, height, steps);
      if (next === shift.current) return;
      shift.current = next;
      setBrowse(next);
      choose({ turn: scale.hit(y - next).turn });
      return;
    }
    const hit = scale.hit(y - offset).turn;
    choose((previous) => ({
      turn: clamp((previous?.turn ?? hit) + steps, 0, total - 1),
      wheelY: previous?.wheelY ?? (previous ? offset + scale.offset(previous.turn) : y),
    }));
    setBrowse((previous) =>
      clamp((previous ?? offset) - steps * scale.offset(1), height - 20 - scale.offset(total), 20),
    );
  });
  useLayoutEffect(() => {
    if (!visible) return;
    const rail = root.current;
    const viewport = rail?.parentElement;
    if (!rail || !viewport) return;
    const sequence = new WheelSequence();
    const clear = () => sequence.reset();
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    viewport.addEventListener(
      "wheel",
      (event) => {
        if (event.ctrlKey || !event.deltaY || !(event.target instanceof Node)) return;
        const region = rail.contains(event.target) ? "rail" : "body";
        const steps = sequence.step(region, event.deltaY, event.deltaMode, event.timeStamp, pan);
        if (steps === undefined) return;
        event.preventDefault();
        if (!steps) return;
        const y = pointer.current;
        const clientY =
          pan && y !== undefined && Math.abs(y - event.clientY) < 1 ? y : event.clientY;
        advance(steps, clientY - rail.getBoundingClientRect().top);
      },
      { ...options, passive: false },
    );
    viewport.addEventListener("pointerdown", clear, options);
    viewport.addEventListener("keydown", clear, options);
    return () => events.abort();
  }, [visible, pan]);

  const hovering = !!choice && !pending;
  useLayoutEffect(() => {
    if (!hovering) return;
    function dismiss(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) reset();
    }
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [hovering, reset]);

  type Pointer = PointerEvent<HTMLInputElement>;
  const localY = (event: Pointer) =>
    event.clientY - event.currentTarget.getBoundingClientRect().top;
  const point = (event: Pointer) => {
    const y = localY(event);
    return drag.current ? scrub(drag.current, y, height, total) : scale.hit(y - offset).turn;
  };
  const input = {
    min: 1,
    max: total,
    value: turn + 1,
    onChange(event: React.ChangeEvent<HTMLInputElement>) {
      if (!drag.current) commit(event.currentTarget.valueAsNumber - 1);
    },
    onFocus(event: React.FocusEvent<HTMLInputElement>) {
      if (drag.current) return;
      setKeyboard(event.currentTarget.matches(":focus-visible"));
      choose({ turn });
    },
    onBlur() {
      setKeyboard(false);
      cancel();
    },
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      const next = stepTurn(event.key, turn, total);
      if (next !== undefined) {
        const tick = offset + scale.offset(next);
        if (tick < 18 || tick > height - 18) setBrowse(height * 0.5 - scale.offset(next));
        choose({ turn: next });
      } else if (event.key === "Enter" || event.key === " ") commit(turn);
      else if (event.key === "Escape") reset();
      else return;
      setKeyboard(true);
      event.preventDefault();
      event.stopPropagation();
    },
    onPointerDown(event: Pointer) {
      if (!event.isPrimary || event.button !== 0) return;
      setKeyboard(false);
      event.preventDefault();
      const hit =
        choice?.wheelY !== undefined && event.pointerType === "mouse" ? turn : point(event);
      drag.current = { id: event.pointerId, start: localY(event), turn: hit };
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      choose({ turn: hit });
    },
    onPointerMove(event: Pointer) {
      if (!event.isPrimary || pending) return;
      pointer.current = event.clientY;
      choose({ turn: point(event) });
    },
    onPointerUp(event: Pointer) {
      if (drag.current?.id !== event.pointerId) return;
      const selected = point(event);
      drag.current = undefined;
      commit(selected);
    },
    onPointerCancel: cancel,
    onLostPointerCapture() {
      if (drag.current) cancel();
    },
  };
  const y = offset + scale.offset(turn);
  return {
    root,
    frame,
    input,
    turn,
    height,
    compact,
    commit,
    reset,
    reading: position?.turn,
    preview: choice?.turn,
    location: clamp(choice?.wheelY ?? y, 12, height - 12),
    focus: keyboard ? clamp(y, 6, height - 6) : undefined,
    leave() {
      pointer.current = undefined;
      if (!drag.current && !pending) cancel();
    },
  };
}
