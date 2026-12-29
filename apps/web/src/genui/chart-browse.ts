import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import type { ChartPoint } from "./chart-data.ts";

const STEPS: Readonly<Record<string, (from: number, last: number) => number>> = {
  ArrowRight: (from) => from + 1,
  ArrowDown: (from) => from + 1,
  ArrowLeft: (from) => from - 1,
  ArrowUp: (from) => from - 1,
  Home: () => 0,
  End: (_, last) => last,
};

const nameOf = ({ selection, key, name }: ChartPoint) => selection ?? key ?? name;

/** The point being looked at. It comes and goes with the pointer or focus; a selection doesn't. */
export function useBrowse(
  points: readonly ChartPoint[],
  {
    plot,
    chosen,
    choose,
  }: {
    readonly plot: HTMLElement | null;
    readonly chosen?: number;
    readonly choose?: (index: number) => void;
  },
) {
  const keyed = useRef(false);
  const pointer = useRef<{ x: number; y: number }>(undefined);
  const stepped = useRef(false);
  const [place, setPlace] = useState<{ index: number; name: string | number }>();
  const point = place && points[place.index];
  const active = point && nameOf(point) === place.name ? place.index : undefined;

  useEffect(() => {
    if (!stepped.current) return;
    stepped.current = false;
    if (active !== undefined)
      plot?.querySelector("[data-active]")?.scrollIntoView({ block: "nearest" });
  }, [active, plot]);

  function browse(index?: number) {
    const next = index === undefined ? undefined : points[index];
    setPlace(next && index !== undefined ? { index, name: nameOf(next) } : undefined);
  }

  /** Scrolling puts other points under a pointer that rests; that must not undo a key press. */
  function follow({ type, clientX: x, clientY: y, pointerType }: PointerEvent, index?: number) {
    if (pointerType === "touch") {
      if (type === "pointerleave") return;
      if (type === "pointerdown") plot?.focus({ preventScroll: true });
    }
    const last = pointer.current;
    pointer.current = { x, y };
    const rests = !last || (last.x === x && last.y === y);
    if (keyed.current && rests && type !== "pointerdown") return;
    keyed.current = false;
    if (index !== active) browse(index);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Escape") browse();
    if (choose && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      if (active !== undefined && !event.repeat) choose(active);
      return;
    }
    const last = points.length - 1;
    const next = STEPS[event.key]?.(active ?? chosen ?? -1, last);
    if (next === undefined) return;
    event.preventDefault();
    stepped.current = true;
    keyed.current = true;
    browse(Math.max(0, Math.min(last, next)));
  }

  return { active, browse, follow, onKeyDown };
}
