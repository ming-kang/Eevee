import type { DocumentedComponent } from "./components.ts";
import { DEFAULT_BOX, pathProblem, pointsProblem, svgBox } from "./geometry.ts";

export const PAINTS = [
  "none",
  "ink",
  "muted",
  "line",
  "surface",
  "accent",
  "blue",
  "green",
  "orange",
  "violet",
  "red",
  "black",
  "white",
  "gray",
  "lightblue",
  "transparent",
] as const;

const visual = { group: "visual", topic: "svg" } as const;
const shape = { ...visual, within: "Svg", children: "none" } as const;
const marks = [
  "Svg.Group",
  "Svg.Rect",
  "Svg.Circle",
  "Svg.Ellipse",
  "Svg.Line",
  "Svg.Polyline",
  "Svg.Polygon",
  "Svg.Path",
  "Svg.Text",
] as const;

const label = { type: "string", required: true, visible: true } as const;
const offset = { type: "number", min: -100_000, max: 100_000 } as const;
const coordinate = { ...offset, required: true } as const;
const position = { x: coordinate, y: coordinate };
const center = { cx: coordinate, cy: coordinate };
const length = { ...coordinate, min: 0 };
const opacity = { type: "number", min: 0, max: 1 } as const;
const paint = { type: "paint", values: PAINTS } as const;
const outline = {
  stroke: paint,
  strokeWidth: { type: "number", min: 0, max: 64 },
  dashed: { type: "boolean" },
  opacity,
} as const;
const painted = { ...outline, fill: paint, fillOpacity: opacity };
const points = (minimum: number) => ({ ...label, validate: pointsProblem(minimum) });

export const SVG_COMPONENTS = {
  Svg: {
    ...visual,
    summary:
      "Responsive drawing made of Svg.* shapes. Use state for movement, a Handle to drag or a Region to pick.",
    props: {
      label,
      viewBox: {
        type: "string",
        default: DEFAULT_BOX,
        strict: true,
        validate: (text) =>
          svgBox(text)
            ? undefined
            : 'needs four numbers "left top width height" with positive dimensions',
      },
    },
    children: [...marks, "Svg.Handle", "Svg.Region"],
    remark: true,
  },
  "Svg.Group": {
    ...shape,
    summary: "Moves its marks to x,y and rotates them there in degrees.",
    props: { x: offset, y: offset, rotate: offset, opacity },
    children: marks,
    remark: true,
  },
  "Svg.Rect": {
    ...shape,
    summary: "Rectangle from its top left, rounded by rx.",
    props: {
      x: offset,
      y: offset,
      width: length,
      height: length,
      rx: { ...offset, min: 0 },
      ...painted,
    },
  },
  "Svg.Circle": {
    ...shape,
    summary: "Circle from its center and radius.",
    props: { ...center, r: length, ...painted },
  },
  "Svg.Ellipse": {
    ...shape,
    summary: "Ellipse from its center and two radii.",
    props: { ...center, rx: length, ry: length, ...painted },
  },
  "Svg.Line": {
    ...shape,
    summary: "Line, optionally with an arrow at its end.",
    props: {
      x1: coordinate,
      y1: coordinate,
      x2: coordinate,
      y2: coordinate,
      arrow: { type: "boolean" },
      ...outline,
    },
  },
  "Svg.Polyline": {
    ...shape,
    summary: "Open line through space-separated x,y pairs.",
    props: { points: points(2), ...outline },
  },
  "Svg.Polygon": {
    ...shape,
    summary: "Closed shape through at least three x,y pairs.",
    props: { points: points(3), ...painted },
  },
  "Svg.Path": {
    ...shape,
    summary: "SVG path data starting with M. Curves and arcs work.",
    props: { d: { ...label, validate: pathProblem }, ...painted },
  },
  "Svg.Text": {
    ...shape,
    summary: "One short label on a baseline at x,y.",
    unknownProp: (name) =>
      name === "text" || name === "value"
        ? "Put the label inside the tag, as in <Svg.Text x={12} y={20}>Label</Svg.Text>."
        : undefined,
    props: {
      ...position,
      fill: paint,
      opacity,
      textAnchor: { type: "enum", values: ["start", "middle", "end"] },
      align: {
        type: "enum",
        values: ["left", "center", "right"],
        doc: "Physical alignment if textAnchor is absent.",
      },
      fontSize: { type: "number", min: 1, max: 128, default: 13 },
      strong: { type: "boolean" },
    },
    children: "text",
    labelled: true,
  },
  "Svg.Handle": {
    ...shape,
    summary: "Draggable point. A direct child of Svg, after the marks.",
    unknownProp: (name) =>
      name === "onDrag" || name === "onMove"
        ? "Use <Svg.Handle onChange={setPoint} ... />. It receives { x, y }. Read that same state in the handle and the marks."
        : undefined,
    props: {
      label,
      ...position,
      axis: { type: "enum", values: ["x", "y", "both"], default: "both", strict: true },
      valueText: {
        type: "string",
        visible: true,
        doc: "Meaning of this position, with units. Read aloud and quoted in place of coordinates.",
      },
      step: { type: "number", min: 0.001, max: 100_000, default: 1, strict: true },
      onChange: {
        type: "function",
        required: true,
        doc: "Receives { x, y } in viewBox units, by pointer or arrow key.",
      },
    },
  },
  "Svg.Region": {
    ...shape,
    summary: "A group of marks to pick, directly inside Svg.",
    unknownProp: (name) =>
      ["x", "y", "width", "height", "fill", "stroke", "onClick", "rx"].includes(name)
        ? 'Put the shape inside the region, as in <Svg.Region label="A" onSelect={() => setId(1)}><Svg.Rect x={8} y={8} width={64} height={40} /></Svg.Region>.'
        : undefined,
    props: {
      label,
      selected: { type: "boolean" },
      onSelect: {
        type: "function",
        required: true,
        doc: "Receives no arguments. Use a closure to choose this part.",
      },
    },
    children: marks,
    remark: true,
  },
} as const satisfies Record<string, DocumentedComponent>;
