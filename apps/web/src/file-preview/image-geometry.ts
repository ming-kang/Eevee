export type Point = { x: number; y: number };
export type ImageView = Point & { scale: number };
export type Size = { width: number; height: number };

export const center = { x: 0, y: 0 };

export function clampView(view: ImageView, image: Size, room: Size): ImageView {
  const maxX = Math.max(0, (image.width * view.scale - room.width) / 2);
  const maxY = Math.max(0, (image.height * view.scale - room.height) / 2);
  return {
    scale: view.scale,
    x: Math.max(-maxX, Math.min(maxX, view.x)) || 0,
    y: Math.max(-maxY, Math.min(maxY, view.y)) || 0,
  };
}

export function zoomAt(view: ImageView, scale: number, anchor: Point) {
  const ratio = scale / view.scale;
  return {
    scale,
    x: anchor.x + (view.x - anchor.x) * ratio,
    y: anchor.y + (view.y - anchor.y) * ratio,
  };
}
