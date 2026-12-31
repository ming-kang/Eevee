import { ChevronLeft, ChevronRight, ImageOff } from "lucide-react";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "../i18n.ts";
import { Dialog, IconButton, Spinner } from "../ui/index.ts";
import { labels } from "./labels.ts";
import "./gallery.css";

export type ImageGalleryProps = {
  images: readonly {
    src: string;
    fullSrc?: string;
    name: string;
    alt?: string;
    sizeLabel?: string;
  }[];
  className?: string;
  lightbox?: {
    title: string;
    className: string;
    footer?: (close: () => void) => ReactNode;
  };
};

type ImageItem = ImageGalleryProps["images"][number];

function Unavailable() {
  const t = labels[useLocale()];
  return (
    <span className="md-unavailable">
      <ImageOff size={18} />
      {t.unavailable}
    </span>
  );
}

const ImageView = lazy(() =>
  import("../file-preview/ImageView.tsx").catch(() => ({ default: Unavailable })),
);

function Picture({ image }: { image: ImageItem }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Unavailable />;
  return (
    <img
      src={image.src}
      alt={image.alt ?? image.name}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function Lightbox({
  images,
  start,
  close,
  lightbox,
}: {
  images: ImageGalleryProps["images"];
  lightbox?: ImageGalleryProps["lightbox"];
  start: number;
  close: () => void;
}) {
  const [index, setIndex] = useState(start);
  const t = labels[useLocale()];
  const stage = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const count = images.length;
  const current = index % count;
  const image = images[current];
  const move = useCallback(
    (by: number) => setIndex((value) => (value + by + count) % count),
    [count],
  );
  useEffect(() => {
    const dialog = stage.current?.closest("dialog");
    function onKey(event: KeyboardEvent) {
      if (lightbox && (event.key === "Escape" || event.key.startsWith("Arrow")))
        event.stopPropagation();
      if (event.defaultPrevented || count < 2) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const back = event.key === "ArrowLeft";
      if (stage.current?.contains(document.activeElement))
        (back ? previous : next).current?.focus();
      move(back ? -1 : 1);
    }
    dialog?.addEventListener("keydown", onKey);
    return () => dialog?.removeEventListener("keydown", onKey);
  }, [count, move, lightbox]);
  if (!image) return null;
  return (
    <Dialog
      open
      onClose={close}
      title={lightbox?.title ?? (image.name || t.preview)}
      className={`md-lightbox ${lightbox?.className ?? ""}`}
      width="lg"
      footer={lightbox?.footer?.(close)}
    >
      <div ref={stage} className="md-lightbox-stage">
        <Suspense fallback={<Spinner />}>
          <ImageView
            key={`${current}:${image.fullSrc ?? image.src}`}
            src={image.fullSrc ?? image.src}
            name={image.alt || image.name}
            allowCopy={false}
            fallback={() => <Unavailable />}
          />
        </Suspense>
      </div>
      {count > 1 && (
        <div className="md-lightbox-controls">
          <IconButton ref={previous} aria-label={t.previous} onClick={() => move(-1)}>
            <ChevronLeft size={18} />
          </IconButton>
          <span aria-live="polite">
            {current + 1} / {count}
          </span>
          <IconButton ref={next} aria-label={t.next} onClick={() => move(1)}>
            <ChevronRight size={18} />
          </IconButton>
        </div>
      )}
    </Dialog>
  );
}

export function ImageGallery({ images, className = "", lightbox }: ImageGalleryProps) {
  const [open, setOpen] = useState<number>();
  const t = labels[useLocale()];
  if (!images.length) return null;
  const occurrences = new Map<string, number>();
  return (
    <span className={`md-gallery ${className}`}>
      {images.map((image, i) => {
        const order = occurrences.get(image.src) ?? 0;
        occurrences.set(image.src, order + 1);
        return (
          <button
            type="button"
            key={`${image.src}:${order}`}
            className="md-thumbnail"
            title={image.name}
            aria-label={`${t.preview}: ${image.name}`}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setOpen(i);
            }}
          >
            <Picture image={image} />
            {image.sizeLabel && <span className="md-image-size">{image.sizeLabel}</span>}
          </button>
        );
      })}
      {open !== undefined && (
        <Lightbox
          images={images}
          start={open}
          close={() => setOpen(undefined)}
          lightbox={lightbox}
        />
      )}
    </span>
  );
}
