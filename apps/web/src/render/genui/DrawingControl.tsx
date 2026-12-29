import { movePoint, stepPoint, type ViewNode } from "@eevee/genui";
import { type PointerEvent, type ReactNode, useRef } from "react";
import { useLocale } from "../../i18n.ts";
import { labels } from "../labels.ts";

type Props = Exclude<ViewNode, string>["props"];
export type DrawingBox = Parameters<typeof movePoint>[0];

type Drag = { id: number; offsetX: number; offsetY: number };

function position(event: PointerEvent<SVGGElement>) {
  const matrix = event.currentTarget.ownerSVGElement?.getScreenCTM();
  if (!matrix) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  if (Number.isFinite(point.x) && Number.isFinite(point.y)) return point;
}

export function Handle({ box, props: p }: { box: DrawingBox; props: Props }) {
  const drag = useRef<Drag>(undefined);
  const t = labels[useLocale()];
  const x = Number(p.x),
    y = Number(p.y);
  const axis = p.axis === "x" || p.axis === "y" ? p.axis : "both";
  const handle = { x, y, axis, step: Number(p.step ?? 1) } as const;
  const vertical = axis === "y";
  const minimum = vertical ? box.y : box.x;
  const change = p.onChange;
  if (typeof change !== "function") return null;
  return (
    <g
      className="md-handle"
      role="slider"
      aria-label={String(p.label)}
      aria-description={t.point}
      aria-valuemin={minimum}
      aria-valuemax={minimum + (vertical ? box.height : box.width)}
      aria-valuenow={vertical ? y : x}
      aria-valuetext={
        typeof p.valueText === "string"
          ? p.valueText
          : axis === "both"
            ? `X ${x}, Y ${y}`
            : undefined
      }
      aria-orientation={vertical ? "vertical" : "horizontal"}
      tabIndex={0}
      transform={`translate(${x} ${y})`}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || drag.current) return;
        const at = position(event);
        if (!at) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, offsetX: x - at.x, offsetY: y - at.y };
        event.currentTarget.focus({ preventScroll: true });
      }}
      onPointerMove={(event) => {
        const held = drag.current;
        if (!held || held.id !== event.pointerId) return;
        const at = position(event);
        if (!at) return;
        const point = movePoint(box, handle, { x: at.x + held.offsetX, y: at.y + held.offsetY });
        if (point.x !== x || point.y !== y) change(point);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id === event.pointerId) drag.current = undefined;
      }}
      onKeyDown={(event) => {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const point = stepPoint(box, handle, event.key, event.shiftKey);
        if (point) {
          event.preventDefault();
          change(point);
        }
      }}
    >
      <circle
        r={6}
        fill="transparent"
        stroke="transparent"
        strokeWidth={32}
        vectorEffect="non-scaling-stroke"
      />
      <circle r={11} fill="var(--accent)" fillOpacity={0.18} />
      <circle r={5} fill="var(--accent)" stroke="var(--bg-raised)" strokeWidth={2} />
    </g>
  );
}

export function Region({ props: p, children }: { props: Props; children: ReactNode }) {
  const select = p.onSelect;
  if (typeof select !== "function") return children;
  return (
    // biome-ignore lint/a11y/useSemanticElements: SVG groups cannot contain native HTML buttons.
    <g
      className="md-region"
      role="button"
      tabIndex={0}
      aria-label={String(p.label)}
      aria-pressed={typeof p.selected === "boolean" ? p.selected : undefined}
      onClick={() => select()}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        if (!event.repeat) select();
      }}
    >
      {children}
    </g>
  );
}
