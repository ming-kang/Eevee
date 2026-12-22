type Size = { width: number; height: number };
type Point = { x: number; y: number };

function clampAxis(offset: number, overflow: number): number {
  const max = Math.max(0, overflow / 2);
  return Math.min(max, Math.max(-max, offset)) || 0;
}

export function clampPan(offset: Point, image: Size, viewport: Size): Point {
  return {
    x: clampAxis(offset.x, image.width - viewport.width),
    y: clampAxis(offset.y, image.height - viewport.height),
  };
}

export function zoomLimits(actual: number) {
  return { min: 0.25, max: Math.max(5, actual * 4) };
}
