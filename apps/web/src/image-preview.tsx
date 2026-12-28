import { Minus, Plus } from "lucide-react";
import { type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import {
  beginPress,
  clampPan,
  type LightboxPress,
  movePress,
  releaseClosesBlank,
  zoomAt,
  zoomLimits,
} from "./image-geometry.ts";

type Point = { x: number; y: number };
type ImageView = Point & { scale: number };
const fit = { x: 0, y: 0, scale: 1 };
export type ImageSize = { readonly width: number; readonly height: number };

export function ImagePreview({
  url,
  name,
  onLoad,
  onError,
  onClose,
}: {
  url: string;
  name: string;
  onLoad?: (size: ImageSize) => void;
  onError?: () => void;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState(fit);
  const [dragging, setDragging] = useState(false);
  const [actual, setActual] = useState(1);
  const limits = useMemo(() => zoomLimits(actual), [actual]);
  const viewport = useRef<HTMLDivElement>(null);
  const framed = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const press = useRef<LightboxPress | undefined>(undefined);
  const pinchedAt = useRef(-Infinity);
  const updateView = useCallback((change: (current: ImageView) => ImageView) => {
    setView((current) => {
      const next = change(current);
      const node = viewport.current;
      const image = framed.current;
      if (next === current || !node || !image) return next;
      const offset = clampPan(
        next,
        { width: image.offsetWidth * next.scale, height: image.offsetHeight * next.scale },
        { width: node.clientWidth, height: node.clientHeight },
      );
      return { ...next, ...offset };
    });
  }, []);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta =
        event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1);
      const rect = node.getBoundingClientRect();
      const anchor = {
        x: event.clientX - rect.x - rect.width / 2,
        y: event.clientY - rect.y - rect.height / 2,
      };
      updateView((current) => zoomAt(current, Math.exp(-delta * 0.002), anchor, limits));
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [updateView, limits]);
  useEffect(() => {
    const image = framed.current;
    if (!image) return;
    const measure = () => {
      if (image.clientWidth && image.naturalWidth)
        setActual(image.naturalWidth / image.clientWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(image);
    return () => observer.disconnect();
  }, []);
  const control = (factor: number) => updateView((current) => zoomAt(current, factor, fit, limits));
  const atActual = Math.abs(view.scale - actual) < 0.005;
  function release(event: PointerEvent) {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size === 0) press.current = undefined;
    setDragging(pointers.current.size > 0);
  }
  return (
    <div className="image-preview">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pan/zoom surface, not a control; the zoom buttons are the keyboard path. */}
      <div
        className="image-viewport"
        data-zoomed={view.scale > 1}
        data-dragging={dragging}
        ref={viewport}
        onPointerDown={(event) => {
          if (event.button !== 0 || pointers.current.size >= 2) return;
          if (pointers.current.size === 0) {
            if (onClose) {
              press.current = beginPress(
                event.pointerId,
                { x: event.clientX, y: event.clientY },
                event.target === event.currentTarget,
              );
            }
          } else {
            pinchedAt.current = event.timeStamp;
            if (press.current) press.current = { ...press.current, pinched: true };
          }
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onDoubleClick={(event) => {
          if (pointers.current.size > 0 || event.timeStamp - pinchedAt.current < 350) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const anchor = {
            x: event.clientX - rect.x - rect.width / 2,
            y: event.clientY - rect.y - rect.height / 2,
          };
          updateView((current) =>
            current.scale > 1 ? fit : zoomAt(current, 2 / current.scale, anchor, limits),
          );
        }}
        onLostPointerCapture={release}
        onPointerUp={(event) => {
          const closes =
            onClose !== undefined &&
            releaseClosesBlank(press.current, event.pointerId, pointers.current.size);
          release(event);
          if (closes) onClose();
        }}
        onPointerCancel={release}
        onPointerMove={(event) => {
          const previous = pointers.current.get(event.pointerId);
          if (!previous) return;
          const next = { x: event.clientX, y: event.clientY };
          const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
          pointers.current.set(event.pointerId, next);
          if (press.current) press.current = movePress(press.current, next);
          if (other) {
            pinchedAt.current = event.timeStamp;
            if (press.current) press.current = { ...press.current, pinched: true };
            const distance = Math.hypot(previous.x - other.x, previous.y - other.y);
            const rect = event.currentTarget.getBoundingClientRect();
            if (distance > 0) {
              const anchor = {
                x: (next.x + other.x - rect.width) / 2 - rect.x,
                y: (next.y + other.y - rect.height) / 2 - rect.y,
              };
              updateView((current) =>
                zoomAt(
                  current,
                  Math.hypot(next.x - other.x, next.y - other.y) / distance,
                  anchor,
                  limits,
                ),
              );
            }
          } else {
            updateView((current) =>
              current.scale > 1
                ? {
                    ...current,
                    x: current.x + next.x - previous.x,
                    y: current.y + next.y - previous.y,
                  }
                : current,
            );
          }
        }}
      >
        <img
          ref={framed}
          src={url}
          alt={name}
          draggable={false}
          onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
            onLoad?.({ width: naturalWidth, height: naturalHeight })
          }
          onError={onError}
          style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}
        />
      </div>
      <fieldset className="image-zoom" aria-label={t("Image zoom")}>
        <button
          className="icon"
          type="button"
          disabled={view.scale <= limits.min}
          title={t("Zoom out")}
          aria-label={t("Zoom out")}
          onClick={() => control(0.8)}
        >
          <Minus />
        </button>
        <button
          className="tab"
          type="button"
          title={t("Fit image")}
          aria-label={t("Fit image")}
          onClick={() => setView(fit)}
        >
          {Math.round((view.scale / actual) * 100)}%
        </button>
        <button
          className="tab"
          type="button"
          aria-pressed={atActual}
          title={t("Actual size")}
          aria-label={t("Actual size")}
          onClick={() =>
            updateView((current) => zoomAt(current, actual / current.scale, fit, limits))
          }
        >
          1:1
        </button>
        <button
          className="icon"
          type="button"
          disabled={view.scale >= limits.max}
          title={t("Zoom in")}
          aria-label={t("Zoom in")}
          onClick={() => control(1.25)}
        >
          <Plus />
        </button>
      </fieldset>
    </div>
  );
}
