export type Point = { x: number; y: number };
export type Tool = "pencil" | "box" | "arrow" | "number";
export type Mark = { tool: Tool; points: Point[] };

export function extendMark(mark: Mark, point: Point) {
  if (mark.tool === "pencil") mark.points.push(point);
  else if (mark.tool === "number") mark.points[0] = point;
  else mark.points[1] = point;
}

export function arrowHead(from: Point, to: Point, width: number) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.min(width * 5, Math.hypot(to.y - from.y, to.x - from.x) * 0.55);
  return [-0.53, 0.53].map((delta) => ({
    x: to.x - length * Math.cos(angle + delta),
    y: to.y - length * Math.sin(angle + delta),
  }));
}

export function paintMarks(
  ctx: CanvasRenderingContext2D,
  marks: Mark[],
  color: string,
  contrast: string,
) {
  const width = Math.max(2, Math.max(ctx.canvas.width, ctx.canvas.height) / 300);
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.strokeStyle = color;
  let next = 1;
  for (const { tool, points } of marks) {
    const a = points[0],
      b = points.at(-1);
    if (!a || !b) continue;
    ctx.beginPath();
    if (tool === "number") {
      ctx.fillStyle = color;
      ctx.arc(a.x, a.y, width * 4.5, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = contrast;
      ctx.font = `600 ${width * 5.5}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(next++), a.x, a.y, width * 8);
    } else if (tool === "box") ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    else {
      ctx.moveTo(a.x, a.y);
      for (const p of points) ctx.lineTo(p.x, p.y);
      if (tool === "arrow")
        for (const tip of arrowHead(a, b, width)) {
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(tip.x, tip.y);
        }
      ctx.stroke();
    }
  }
}
