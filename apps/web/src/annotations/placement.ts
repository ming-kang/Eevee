export type RectBox = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type SizeBox = { width: number; height: number };

export function rectBox(left: number, top: number, width: number, height: number): RectBox {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(min, value), Math.max(min, max));
}

export function placeToolbar(anchor: RectBox, bar: SizeBox, bounds: RectBox, gap = 8) {
  const left = clamp(anchor.left, bounds.left, bounds.right - bar.width);
  const above = anchor.top - bar.height - gap;
  const below = anchor.bottom + gap;
  let top = above;
  if (above < bounds.top) top = below + bar.height <= bounds.bottom ? below : above;
  top = clamp(top, bounds.top, bounds.bottom - bar.height);
  return { left: Math.round(left), top: Math.round(top) };
}

export function placeNoteEditor(anchor: RectBox, editor: SizeBox, bounds: RectBox, gap = 6) {
  const left = clamp(anchor.left, bounds.left, bounds.right - editor.width);
  const below = anchor.bottom + gap;
  const above = anchor.top - editor.height - gap;
  const top = clamp(
    below + editor.height <= bounds.bottom ? below : above,
    bounds.top,
    bounds.bottom - editor.height,
  );
  return { left: Math.round(left), top: Math.round(top) };
}
