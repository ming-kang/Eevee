import { Copy } from "lucide-react";
import { type PointerEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import { useLabels } from "../surfaces/files/labels.ts";
import { Button, errorToast, IconButton, pushToast, Spinner } from "../ui/index.ts";
import type { Fallback } from "./FilePreview.tsx";
import {
  center,
  clampView,
  type Point,
  type Size,
  type ImageView as View,
  zoomAt,
} from "./image-geometry.ts";
import { usePreviewLabels } from "./labels.ts";
import { Zoom } from "./Zoom.tsx";
import "./preview.css";

function png(image: HTMLImageElement) {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(image, 0, 0);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Empty image"))), "image/png"),
  );
}

export default function ImageView({
  src,
  name,
  fallback,
  allowCopy = true,
}: {
  src: string;
  name: string;
  fallback: Fallback;
  allowCopy?: boolean;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const [view, setView] = useState<View>();
  const [room, setRoom] = useState<Size>({ width: 1, height: 1 });
  const [size, setSize] = useState<Size>();
  const [error, setError] = useState(false);
  const t = usePreviewLabels();
  const files = useLabels();
  const natural = size ?? room;
  const fit = Math.min(1, room.width / natural.width, room.height / natural.height);
  const min = fit / 4;
  const max = 8;
  const bound = (state?: View) => clampView(state ?? { ...center, scale: fit }, natural, room);
  const current = bound(view);
  function zoom(by: number, anchor = center) {
    setView((value) => {
      const before = bound(value);
      return bound(zoomAt(before, Math.min(max, Math.max(min, before.scale * by)), anchor));
    });
  }
  const wheel = useEffectEvent((e: WheelEvent) => {
    if (!size || !stage.current) return;
    e.preventDefault();
    const rect = stage.current.getBoundingClientRect();
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? room.height : 1);
    zoom(Math.exp(-delta * 0.002), {
      x: e.clientX - rect.x - rect.width / 2,
      y: e.clientY - rect.y - rect.height / 2,
    });
  });
  useEffect(() => {
    const node = stage.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth && node.clientHeight)
        setRoom({ width: node.clientWidth, height: node.clientHeight });
    });
    observer.observe(node);
    const onWheel = (event: WheelEvent) => wheel(event);
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      node.removeEventListener("wheel", onWheel);
    };
  }, []);
  function move(event: PointerEvent) {
    const prev = pointers.current.get(event.pointerId);
    if (!prev) return;
    const next = { x: event.clientX, y: event.clientY };
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    pointers.current.set(event.pointerId, next);
    if (other) {
      const old = Math.hypot(prev.x - other.x, prev.y - other.y);
      const rect = event.currentTarget.getBoundingClientRect();
      if (old)
        zoom(Math.hypot(next.x - other.x, next.y - other.y) / old, {
          x: (next.x + other.x - rect.width) / 2 - rect.x,
          y: (next.y + other.y - rect.height) / 2 - rect.y,
        });
    } else
      setView((value) => {
        const before = bound(value);
        return bound({
          scale: before.scale,
          x: before.x + next.x - prev.x,
          y: before.y + next.y - prev.y,
        });
      });
  }
  async function copy() {
    if (!image.current) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png(image.current) })]);
      pushToast({ title: files.copied, tone: "success" });
    } catch (error) {
      errorToast(files.copyFailed, error);
    }
  }
  if (error) return fallback();
  return (
    <div className="rich-view panel-stack">
      <div
        className="rich-image"
        role="document"
        aria-label={name}
        ref={stage}
        data-zoomed={current.scale > fit}
        onPointerDown={(event) => {
          if (event.button !== 0 || pointers.current.size >= 2) return;
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={move}
        onLostPointerCapture={(event) => pointers.current.delete(event.pointerId)}
        onDoubleClick={() =>
          setView(current.scale > fit ? undefined : { ...center, scale: fit === 1 ? 2 : 1 })
        }
      >
        {!size && <Spinner />}
        <img
          ref={image}
          src={src}
          alt={name}
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setError(true)}
          onLoad={({ currentTarget }) => {
            const { naturalWidth: width, naturalHeight: height } = currentTarget;
            if (width && height) setSize({ width, height });
            else setError(true);
          }}
          style={{
            visibility: size ? "visible" : "hidden",
            width: natural.width,
            height: natural.height,
            transform: `translate(${current.x}px, ${current.y}px) translate(-50%, -50%) scale(${current.scale})`,
          }}
        />
      </div>
      {size && (
        <div className="rich-controls">
          <span className="rich-dimensions">
            {size.width} × {size.height}
          </span>
          <Zoom
            min={min}
            max={max}
            scale={current.scale}
            zoom={zoom}
            fit={() => setView(undefined)}
          />
          <Button
            size="sm"
            title={t.actual}
            aria-label={t.actual}
            onClick={() => zoom(1 / current.scale)}
          >
            1:1
          </Button>
          {allowCopy &&
            typeof ClipboardItem !== "undefined" &&
            typeof navigator.clipboard?.write === "function" &&
            size.width * size.height <= 16_000_000 && (
              <IconButton size="sm" title={t.copyImage} onClick={() => void copy()}>
                <Copy size={15} />
              </IconButton>
            )}
        </div>
      )}
    </div>
  );
}
