type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };
type Handle = Point & { axis?: "x" | "y" | "both"; step?: number };

export function movePoint(box: Box, { x, y, axis, step = 1 }: Handle, to: Point): Point {
  const move = (next: number, low: number, size: number) => {
    if (next <= low) return low;
    if (next >= low + size) return low + size;
    const snapped = low + Math.round((next - low) / step) * step;
    if (low + size - next < Math.abs(next - snapped)) return low + size;
    return Math.max(low, Math.min(low + size, Number(snapped.toFixed(9))));
  };
  return {
    x: axis === "y" ? x : move(to.x, box.x, box.width),
    y: axis === "x" ? y : move(to.y, box.y, box.height),
  };
}

export function stepPoint(box: Box, handle: Handle, key: string, shift: boolean) {
  const { x, y, step = 1, axis } = handle;
  const advance = (value: number, low: number, back: boolean) => {
    const at = Number(((value - low) / step).toFixed(6));
    const by = shift ? 10 : 1;
    return low + (back ? Math.ceil(at) - by : Math.floor(at) + by) * step;
  };
  const horizontal = (next: number) => movePoint(box, { ...handle, axis: "x" }, { x: next, y });
  const vertical = (next: number) => movePoint(box, { ...handle, axis: "y" }, { x, y: next });
  switch (key) {
    case "ArrowLeft":
    case "ArrowRight":
      if (axis === "y") return;
      return horizontal(advance(x, box.x, key === "ArrowLeft"));
    case "ArrowUp":
    case "ArrowDown":
      if (axis === "x") return;
      return vertical(advance(y, box.y, key === "ArrowUp"));
    case "Home":
    case "End":
      return axis === "y"
        ? vertical(box.y + (key === "End" ? box.height : 0))
        : horizontal(box.x + (key === "End" ? box.width : 0));
    default:
      return;
  }
}
