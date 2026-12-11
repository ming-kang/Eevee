import { useEffect, useRef, useState } from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { isBeyondSashDeadZone } from "./layout.ts";

export function Sash({
  side,
  label,
  controls,
  min,
  max,
  width,
  preview,
  commit,
  reset,
  stop,
}: {
  side: "left" | "right";
  label: string;
  controls: string;
  min: number;
  max: number;
  width: number;
  preview: (width: number) => void;
  commit: (width: number, dragged: boolean) => void;
  reset: () => void;
  stop: () => void;
}) {
  const drag = useRef<{
    id: number;
    x: number;
    width: number;
    pending: number;
    frame: number;
    moved: boolean;
  }>(null);
  const [active, setActive] = useState(false);
  const direction = side === "left" ? 1 : -1;
  useEffect(
    () => () => {
      if (drag.current) {
        cancelAnimationFrame(drag.current.frame);
        stop();
      }
    },
    [stop],
  );

  function finish(x?: number) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
    setActive(false);
    if (x !== undefined && current.moved) {
      commit(current.width + direction * (x - current.x), true);
    }
    stop();
  }
  function end(id: number, x?: number) {
    if (drag.current?.id === id) finish(x);
  }
  useEscapeLayer(active, () => finish());

  return (
    <hr
      className="sash"
      data-side={side}
      data-active={active}
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          width,
          pending: width,
          frame: 0,
          moved: false,
        };
        setActive(true);
        preview(width);
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current || current.id !== event.pointerId) return;
        if (!current.moved && !isBeyondSashDeadZone(current.x, event.clientX)) return;
        current.moved = true;
        current.pending = current.width + direction * (event.clientX - current.x);
        if (current.frame) return;
        current.frame = requestAnimationFrame(() => {
          current.frame = 0;
          preview(current.pending);
        });
      }}
      onPointerUp={(event) => end(event.pointerId, event.clientX)}
      onPointerCancel={(event) => end(event.pointerId)}
      onLostPointerCapture={(event) => end(event.pointerId)}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          commit(width + direction * (event.key === "ArrowLeft" ? -16 : 16), false);
        } else if (event.key === "Enter") {
          event.preventDefault();
          reset();
        }
      }}
      onDoubleClick={reset}
    />
  );
}
