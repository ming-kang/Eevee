export type Point = { readonly x: number; readonly y: number };
export type Size = { readonly width: number; readonly height: number };
export type MarkTool = "box" | "arrow" | "number";
export type Mark =
  | { readonly tool: "box"; readonly from: Point; readonly to: Point }
  | { readonly tool: "arrow"; readonly from: Point; readonly to: Point }
  | { readonly tool: "number"; readonly at: Point; readonly value: number };

const INK = "#e5342b";
const HALO = "rgb(255 255 255 / 0.9)";
const HEAD_ANGLE = Math.PI / 7;

export const markWidth = ({ width, height }: Size) =>
  Math.max(2, Math.min(24, Math.max(width, height) / 320));

export function fitImage({ width, height }: Size, room: Size) {
  const scale = Math.min(1, room.width / width, room.height / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale), scale };
}

export const pointIn = ({ x, y }: Point, { width, height }: Size): Point => ({
  x: Math.max(0, Math.min(width, x)),
  y: Math.max(0, Math.min(height, y)),
});

export const nextNumber = (marks: readonly Mark[]) =>
  Math.max(0, ...marks.map((mark) => (mark.tool === "number" ? mark.value : 0))) + 1;

export const isDrawn = (mark: Mark, least: number) =>
  mark.tool === "number" || Math.hypot(mark.to.x - mark.from.x, mark.to.y - mark.from.y) >= least;

export function arrowHead(from: Point, to: Point, width: number): readonly [Point, Point] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.min(width * 6, Math.hypot(to.x - from.x, to.y - from.y) * 0.6);
  const barb = (turn: number) => ({
    x: to.x - length * Math.cos(angle + turn),
    y: to.y - length * Math.sin(angle + turn),
  });
  return [barb(HEAD_ANGLE), barb(-HEAD_ANGLE)];
}

export function markedFile(name: string, type: string) {
  const kept = type === "image/jpeg";
  const base = name.replace(/\.[^./\\]*$/, "") || name;
  return kept ? { name, type } : { name: `${base}.png`, type: "image/png" };
}

type Pen = Pick<
  CanvasRenderingContext2D,
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "rect"
  | "arc"
  | "stroke"
  | "fill"
  | "fillText"
  | "strokeStyle"
  | "fillStyle"
  | "lineWidth"
  | "lineCap"
  | "lineJoin"
  | "font"
  | "textAlign"
  | "textBaseline"
>;

function outline(pen: Pen, width: number, trace: () => void) {
  for (const [color, extra] of [
    [HALO, width * 0.9],
    [INK, 0],
  ] as const) {
    pen.beginPath();
    trace();
    pen.strokeStyle = color;
    pen.lineWidth = width + extra;
    pen.stroke();
  }
}

export function drawMarks(pen: Pen, marks: readonly Mark[], width: number) {
  pen.lineCap = "round";
  pen.lineJoin = "round";
  for (const mark of marks) {
    if (mark.tool === "box") {
      const { from, to } = mark;
      outline(pen, width, () => pen.rect(from.x, from.y, to.x - from.x, to.y - from.y));
    } else if (mark.tool === "arrow") {
      const { from, to } = mark;
      const [left, right] = arrowHead(from, to, width);
      outline(pen, width, () => {
        pen.moveTo(from.x, from.y);
        pen.lineTo(to.x, to.y);
        pen.moveTo(left.x, left.y);
        pen.lineTo(to.x, to.y);
        pen.lineTo(right.x, right.y);
      });
    } else {
      const { at, value } = mark;
      const radius = width * 4.5;
      pen.beginPath();
      pen.arc(at.x, at.y, radius, 0, Math.PI * 2);
      pen.fillStyle = INK;
      pen.fill();
      pen.strokeStyle = HALO;
      pen.lineWidth = width * 0.7;
      pen.stroke();
      pen.fillStyle = "#ffffff";
      pen.font = `700 ${width * (value > 9 ? 4.6 : 5.8)}px system-ui, sans-serif`;
      pen.textAlign = "center";
      pen.textBaseline = "middle";
      pen.fillText(String(value), at.x, at.y + width * 0.3);
    }
  }
}
