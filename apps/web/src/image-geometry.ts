type Size = { width: number; height: number };
type Point = { x: number; y: number };
type ImageView = Point & { scale: number };
type Limits = ReturnType<typeof zoomLimits>;

const CENTER = { x: 0, y: 0 };
const TAP_SLOP = 6;

export type LightboxPress = {
  readonly pointerId: number;
  readonly start: Point;
  readonly blank: boolean;
  readonly moved: boolean;
  readonly pinched: boolean;
};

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

export function zoomAt(
  view: ImageView,
  factor: number,
  anchor: Point,
  { min, max }: Limits,
): ImageView {
  const scale = Math.max(min, Math.min(max, view.scale * factor));
  if (scale <= 1) return { ...CENTER, scale };
  const ratio = scale / view.scale;
  return {
    scale,
    x: anchor.x + (view.x - anchor.x) * ratio,
    y: anchor.y + (view.y - anchor.y) * ratio,
  };
}

export function beginPress(pointerId: number, start: Point, blank: boolean): LightboxPress {
  return { pointerId, start, blank, moved: false, pinched: false };
}

export function movePress(press: LightboxPress, at: Point): LightboxPress {
  if (press.moved) return press;
  return Math.hypot(at.x - press.start.x, at.y - press.start.y) > TAP_SLOP
    ? { ...press, moved: true }
    : press;
}

export function releaseClosesBlank(
  press: LightboxPress | undefined,
  pointerId: number,
  openPointers: number,
): boolean {
  return Boolean(
    press &&
      press.pointerId === pointerId &&
      press.blank &&
      !press.moved &&
      !press.pinched &&
      openPointers === 1,
  );
}
