import { isRgbHex, svgBox, type ViewNode } from "@eevee/genui";
import { createElement, type ReactNode } from "react";
import { type DrawingBox, Handle, Region } from "./DrawingControl.tsx";

const shapes = new Map([
  ["Svg.Rect", "rect"],
  ["Svg.Circle", "circle"],
  ["Svg.Ellipse", "ellipse"],
  ["Svg.Line", "line"],
  ["Svg.Polyline", "polyline"],
  ["Svg.Polygon", "polygon"],
  ["Svg.Path", "path"],
]);
const colors = new Map([
  ["ink", "var(--text-primary)"],
  ["muted", "var(--text-secondary)"],
  ["line", "var(--border-strong)"],
  ["surface", "var(--bg-surface)"],
  ["accent", "var(--accent)"],
  ["none", "none"],
  ["transparent", "transparent"],
  ["green", "var(--success)"],
  ["red", "var(--danger)"],
  ["orange", "var(--warning)"],
  ["blue", "var(--md-blue)"],
  ["lightblue", "color-mix(in srgb, var(--md-blue) 22%, var(--bg-surface))"],
  ["violet", "var(--md-violet)"],
  ["black", "var(--text-primary)"],
  ["white", "var(--bg-surface)"],
  ["gray", "var(--text-secondary)"],
]);
const geometry = [
  "x",
  "y",
  "width",
  "height",
  "rx",
  "ry",
  "r",
  "cx",
  "cy",
  "x1",
  "x2",
  "y1",
  "y2",
  "d",
  "points",
  "fillOpacity",
  "strokeWidth",
];
function color(value: unknown, fallback: string) {
  if (typeof value !== "string") return fallback;
  return isRgbHex(value) ? value : (colors.get(value) ?? fallback);
}
function anchor(value: unknown, align: unknown) {
  if (value === "start" || value === "middle" || value === "end") return value;
  return align === "center" ? "middle" : align === "right" ? "end" : "start";
}
function mark(node: ViewNode, box: DrawingBox): ReactNode {
  if (typeof node === "string") return null;
  const { key, tag, props: p } = node;
  const opacity = typeof p.opacity === "number" ? p.opacity : 1;
  const children = () => node.children.map((child) => mark(child, box));
  if (tag === "Svg.Region")
    return (
      <Region key={key} props={p}>
        {children()}
      </Region>
    );
  if (tag === "Svg.Handle") return <Handle key={key} box={box} props={p} />;
  if (tag === "Svg.Group")
    return (
      <g
        key={key}
        opacity={opacity}
        transform={`translate(${p.x ?? 0} ${p.y ?? 0}) rotate(${p.rotate ?? 0})`}
      >
        {children()}
      </g>
    );
  if (tag === "Svg.Text")
    return (
      <text
        key={key}
        x={Number(p.x)}
        y={Number(p.y)}
        fill={color(p.fill, "currentColor")}
        fontSize={Number(p.fontSize ?? 13)}
        fontWeight={p.strong ? 600 : 400}
        textAnchor={anchor(p.textAnchor, p.align)}
        opacity={opacity}
      >
        {node.children.join("")}
      </text>
    );
  const shape = shapes.get(tag);
  if (!shape) return null;
  const outline = shape === "line" || shape === "polyline" || shape === "path";
  const attributes: Record<string, unknown> = {};
  for (const name of geometry) if (Object.hasOwn(p, name)) attributes[name] = p[name];
  const stroke = color(p.stroke, outline ? "currentColor" : "none");
  const element = createElement(shape, {
    key,
    ...attributes,
    opacity,
    fill: color(p.fill, outline || p.stroke ? "none" : "var(--accent)"),
    stroke,
    strokeDasharray: p.dashed ? "4 3" : undefined,
  });
  if (shape !== "line" || !p.arrow) return element;
  const dx = Number(p.x2) - Number(p.x1),
    dy = Number(p.y2) - Number(p.y1);
  const angle = (180 * Math.atan2(dy, dx)) / Math.PI;
  const size = Math.min(Math.hypot(dx, dy) / 2, 5 * Number(p.strokeWidth ?? 1.5));
  return (
    <g key={key}>
      {element}
      <path
        d="M-1 -.55 L0 0 L-1 .55"
        transform={`translate(${p.x2} ${p.y2}) rotate(${angle}) scale(${size})`}
        fill="none"
        stroke={stroke}
        opacity={opacity}
        strokeWidth={0.24}
      />
    </g>
  );
}

export function Drawing({ node }: { node: Exclude<ViewNode, string> }) {
  const box = svgBox(String(node.props.viewBox ?? "0 0 320 180"));
  if (!box) return null;
  const interactive = node.children.some(
    (child) =>
      typeof child === "object" && (child.tag === "Svg.Region" || child.tag === "Svg.Handle"),
  );
  return (
    <svg
      className="md-g-drawing"
      viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
      role={interactive ? "group" : "img"}
      aria-label={String(node.props.label)}
    >
      <title>{String(node.props.label)}</title>
      {node.children.map((child) => mark(child, box))}
    </svg>
  );
}
