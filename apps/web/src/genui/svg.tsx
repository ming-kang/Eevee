import { isRgbHex, movePoint, stepPoint, svgBox } from "@eevee/genui";
import { createContext, isValidElement, type PointerEvent, useContext, useRef } from "react";
import { useI18n } from "../i18n.tsx";
import { flatten } from "./flow.tsx";
import type { GenuiProps } from "./props.ts";

type Paint = NonNullable<GenuiProps<"Svg.Text">["fill"]>;
const colors = {
  none: "none",
  ink: "var(--ev-fg)",
  muted: "var(--ev-muted)",
  line: "var(--ev-border-strong)",
  surface: "var(--ev-canvas)",
  accent: "var(--ev-accent)",
  blue: "var(--ev-ansi-blue)",
  green: "var(--ev-ansi-green)",
  orange: "var(--ev-ansi-orange)",
  violet: "var(--ev-ansi-violet)",
  red: "var(--ev-danger)",
  black: "var(--ev-fg)",
  white: "var(--ev-canvas)",
  gray: "var(--ev-muted)",
  lightblue: "color-mix(in oklab, var(--ev-ansi-blue) 22%, var(--ev-canvas))",
  transparent: "transparent",
} satisfies Record<Exclude<Paint, `#${string}`>, string>;

const color = (paint: Paint) => (isRgbHex(paint) ? paint : colors[paint]);

type PaintProps = Pick<
  GenuiProps<"Svg.Circle">,
  "fill" | "fillOpacity" | "stroke" | "strokeWidth" | "dashed" | "opacity"
>;

function paint(
  { stroke, strokeWidth = 1.5, fill, fillOpacity, dashed, opacity }: PaintProps,
  open = false,
) {
  return {
    fill: color(fill ?? (open || stroke ? "none" : "accent")),
    fillOpacity,
    stroke: color(stroke ?? (open ? "ink" : "none")),
    strokeWidth,
    strokeDasharray: dashed ? "4 4" : undefined,
    opacity,
  };
}

const Box = createContext(svgBox());

export function Svg({ label, viewBox, children }: GenuiProps<"Svg">) {
  const box = svgBox(viewBox);
  const interactive = flatten(children).some(
    (child) => isValidElement(child) && (child.type === Handle || child.type === Region),
  );
  if (!box) return null;
  return (
    <Box value={box}>
      <svg
        className="genui-svg"
        role={interactive ? "group" : "img"}
        aria-label={label}
        viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
        strokeLinejoin="round"
        strokeLinecap="round"
      >
        {children}
      </svg>
    </Box>
  );
}

const Group = ({ x = 0, y = 0, rotate = 0, opacity, children }: GenuiProps<"Svg.Group">) => (
  <g opacity={opacity} transform={`translate(${x} ${y}) rotate(${rotate})`}>
    {children}
  </g>
);

const Rect = ({ x, y, width, height, rx, ...props }: GenuiProps<"Svg.Rect">) => (
  <rect {...paint(props)} x={x} y={y} width={width} height={height} rx={rx} />
);

const Circle = ({ cx, cy, r, ...props }: GenuiProps<"Svg.Circle">) => (
  <circle {...paint(props)} cx={cx} cy={cy} r={r} />
);

const Ellipse = ({ cx, cy, rx, ry, ...props }: GenuiProps<"Svg.Ellipse">) => (
  <ellipse {...paint(props)} cx={cx} cy={cy} rx={rx} ry={ry} />
);

function Line({ x1, y1, x2, y2, arrow, ...props }: GenuiProps<"Svg.Line">) {
  const ink = paint(props, true);
  const line = <line {...ink} x1={x1} y1={y1} x2={x2} y2={y2} />;
  if (!arrow || (x1 === x2 && y1 === y2)) return line;
  const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
  const length = Math.min(Math.hypot(x2 - x1, y2 - y1) / 2, 4 * ink.strokeWidth);
  return (
    <g>
      {line}
      <path
        d="M-1 -0.6 L0 0 L-1 0.6"
        fill="none"
        stroke={ink.stroke}
        opacity={ink.opacity}
        strokeWidth={0.3}
        transform={`translate(${x2} ${y2}) rotate(${angle}) scale(${length})`}
      />
    </g>
  );
}

const Polyline = ({ points, ...props }: GenuiProps<"Svg.Polyline">) => (
  <polyline {...paint(props, true)} points={points} />
);
const Polygon = ({ points, ...props }: GenuiProps<"Svg.Polygon">) => (
  <polygon {...paint(props)} points={points} />
);
const Path = ({ d, ...props }: GenuiProps<"Svg.Path">) => <path {...paint(props, true)} d={d} />;

const anchors = { left: "start", center: "middle", right: "end" } as const;
const Text = ({
  x,
  y,
  textAnchor,
  align,
  fill = "ink",
  opacity,
  fontSize = 13,
  strong,
  children,
}: GenuiProps<"Svg.Text">) => (
  <text
    x={x}
    y={y}
    textAnchor={textAnchor ?? (align && anchors[align])}
    fontSize={fontSize}
    fontWeight={strong ? 600 : 400}
    fill={color(fill)}
    className={fill === "ink" ? "genui-ink" : undefined}
    opacity={opacity}
  >
    {children}
  </text>
);

function Region({ label, selected, onSelect, children }: GenuiProps<"Svg.Region">) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: an SVG group cannot contain an HTML button.
    <g
      className="genui-region"
      data-selectable
      role="button"
      aria-label={label}
      aria-pressed={selected}
      tabIndex={0}
      onClick={() => onSelect(undefined)}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        if (!event.repeat) onSelect(undefined);
      }}
    >
      {children}
    </g>
  );
}

function position({ currentTarget, clientX, clientY }: PointerEvent<SVGGElement>) {
  const matrix = currentTarget.ownerSVGElement?.getScreenCTM();
  if (!matrix) return;
  const { x, y } = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
  if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
}

// Some browsers ignore touch-action on SVG marks. Leave the rest of the drawing scrollable.
function holdTouch(group: SVGGElement | null) {
  if (!group) return;
  const hold = (event: TouchEvent) => {
    if (event.cancelable && event.touches.length === 1) event.preventDefault();
  };
  group.addEventListener("touchstart", hold, { passive: false });
  return () => group.removeEventListener("touchstart", hold);
}

function Handle(props: GenuiProps<"Svg.Handle">) {
  const { x, y, label, axis = "both", onChange } = props;
  const box = useContext(Box);
  const { t } = useI18n();
  const drag = useRef<{ id: number; dx: number; dy: number }>(undefined);
  if (!box) return null;
  const vertical = axis === "y";
  const min = vertical ? box.y : box.x;
  function move(event: PointerEvent<SVGGElement>) {
    const held = drag.current;
    if (!held || held.id !== event.pointerId || !box) return;
    const to = position(event);
    if (!to) return;
    const next = movePoint(box, props, { x: to.x + held.dx, y: to.y + held.dy });
    if (next.x !== x || next.y !== y) onChange(next);
  }
  return (
    <g
      ref={holdTouch}
      className="genui-handle"
      data-selectable
      data-axis={axis}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={min + (vertical ? box.height : box.width)}
      aria-valuenow={vertical ? y : x}
      aria-valuetext={props.valueText ?? (axis === "both" ? `X ${x}, Y ${y}` : undefined)}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-description={t("Drag this point or use the arrow keys. Hold Shift for larger steps.")}
      transform={`translate(${x} ${y})`}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        const from = position(event);
        if (!from) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, dx: x - from.x, dy: y - from.y };
        event.currentTarget.focus({ preventScroll: true });
      }}
      onPointerMove={move}
      onLostPointerCapture={(event) => {
        if (event.pointerId === drag.current?.id) drag.current = undefined;
      }}
      onKeyDown={(event) => {
        if (event.altKey || event.metaKey || event.ctrlKey) return;
        const next = stepPoint(box, props, event.key, event.shiftKey);
        if (!next) return;
        event.preventDefault();
        event.stopPropagation();
        onChange(next);
      }}
    >
      <circle
        r={5}
        fill="transparent"
        stroke="transparent"
        strokeWidth={36}
        vectorEffect="non-scaling-stroke"
      />
      <circle r={11} fill={colors.accent} fillOpacity={0.15} />
      <circle r={5.5} fill={colors.accent} stroke={colors.surface} strokeWidth={2} />
    </g>
  );
}

export const SVG_VIEWS = {
  Svg,
  "Svg.Group": Group,
  "Svg.Rect": Rect,
  "Svg.Circle": Circle,
  "Svg.Ellipse": Ellipse,
  "Svg.Line": Line,
  "Svg.Polygon": Polygon,
  "Svg.Polyline": Polyline,
  "Svg.Path": Path,
  "Svg.Text": Text,
  "Svg.Handle": Handle,
  "Svg.Region": Region,
};
