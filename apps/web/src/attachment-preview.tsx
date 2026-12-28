import { ChevronLeft, ChevronRight, Download, PencilLine, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { ImageMarkup, type MarkedImage } from "./image-markup.tsx";
import { ImagePreview } from "./image-preview.tsx";
import { isConversationBlobUrl, pictureIndex } from "./preview.ts";

export type AttachmentPreviewContent =
  { name: string; src: string; text?: never } | { name: string; text: string; src?: never };

type ImageContent = AttachmentPreviewContent & { src: string };

export function imagePreview(
  mimeType: string,
  source: string | { readonly blobUrl: string },
  name: string,
): ImageContent | undefined {
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) return undefined;
  if (typeof source !== "string" && !isConversationBlobUrl(source.blobUrl)) return undefined;
  const src = typeof source === "string" ? `data:${mimeType};base64,${source}` : source.blobUrl;
  return { src, name };
}

export function AttachmentPreview({
  content,
  images = [],
  edit,
  mark,
  close,
}: {
  content: AttachmentPreviewContent;
  images?: readonly AttachmentPreviewContent[];
  edit?: { change: (text: string) => void; inline: () => void };
  mark?: (content: AttachmentPreviewContent) => MarkedImage | undefined;
  close: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const image = content.src !== undefined;
  const [at, setAt] = useState(() => pictureIndex(images, content));
  const shown = (content.src !== undefined && images[at]) || content;
  const many = content.src !== undefined && images.length > 1 && at >= 0;
  const markable = mark?.(shown);
  const [marking, setMarking] = useState<MarkedImage>();
  const lightbox = content.src !== undefined && !marking;
  const turn = (step: number) => setAt((at + step + images.length) % images.length);
  useOverlay(!marking, () => ref.current?.close());
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!image) {
      dialog.showModal();
      return;
    }
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const positions: Array<{ el: Element; top: number; left: number }> = [];
    for (let node = active?.parentElement; node; node = node.parentElement) {
      if (node.scrollTop || node.scrollLeft)
        positions.push({ el: node, top: node.scrollTop, left: node.scrollLeft });
    }
    const restoreScroll = () => {
      for (const { el, top, left } of positions) el.scrollTo({ top, left, behavior: "instant" });
    };
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    restoreScroll();
    queueMicrotask(restoreScroll);
    return () => {
      if (active?.isConnected) active.focus({ preventScroll: true });
      restoreScroll();
      queueMicrotask(restoreScroll);
    };
  }, [image]);
  return (
    <dialog
      ref={ref}
      tabIndex={image ? -1 : undefined}
      className={lightbox ? "attachment-preview attachment-preview-lightbox" : "attachment-preview"}
      aria-label={t(
        shown.src ? "Image lightbox" : edit ? "Edit pasted text" : "Pasted text preview",
      )}
      onClose={close}
      onPointerDown={(event) => {
        if (!lightbox && event.target === event.currentTarget && !marking)
          event.currentTarget.close();
      }}
      onKeyDown={(event) => {
        if (!many || marking || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
        event.preventDefault();
        turn(event.key === "ArrowLeft" ? -1 : 1);
      }}
    >
      {marking ? (
        <div className="attachment-preview-panel">
          <ImageMarkup file={marking} leave={() => setMarking(undefined)} />
        </div>
      ) : shown.src !== undefined ? (
        <div className="attachment-preview-panel">
          <ImagePreview
            key={shown.src}
            url={shown.src}
            name={shown.name}
            onClose={() => ref.current?.close()}
          />
          <div className="attachment-lightbox-bar">
            <div className="attachment-lightbox-start">
              <span className="attachment-lightbox-name" title={shown.name}>
                {shown.name}
              </span>
              {many && (
                <div className="attachment-lightbox-group attachment-lightbox-nav">
                  <button
                    type="button"
                    className="icon"
                    aria-label={t("Previous image")}
                    title={t("Previous image")}
                    onClick={() => turn(-1)}
                  >
                    <ChevronLeft />
                  </button>
                  <span className="attachment-lightbox-count tabular-nums">
                    {at + 1} / {images.length}
                  </span>
                  <button
                    type="button"
                    className="icon"
                    aria-label={t("Next image")}
                    title={t("Next image")}
                    onClick={() => turn(1)}
                  >
                    <ChevronRight />
                  </button>
                </div>
              )}
            </div>
            <div className="attachment-lightbox-group">
              {markable && (
                <button
                  type="button"
                  className="button attachment-lightbox-mark"
                  aria-label={t("Mark up")}
                  title={t("Mark up")}
                  onClick={() => setMarking(markable)}
                >
                  <PencilLine />
                  <span className="attachment-lightbox-mark-label">{t("Mark up")}</span>
                </button>
              )}
              <a
                className="icon"
                href={shown.src}
                download={shown.name}
                aria-label={t("Download image")}
                title={t("Download image")}
              >
                <Download />
              </a>
              <button
                type="button"
                className="icon"
                aria-label={t("Close preview")}
                title={t("Close preview")}
                onClick={() => ref.current?.close()}
              >
                <X />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="attachment-preview-panel">
          <header>
            <span className="truncate">{shown.name}</span>
            {edit && (
              <button
                type="button"
                className="button"
                onClick={() => {
                  edit.inline();
                  ref.current?.close();
                }}
              >
                {t("Put back in the message")}
              </button>
            )}
            <button
              type="button"
              className="icon"
              aria-label={t("Close preview")}
              title={t("Close preview")}
              onClick={() => ref.current?.close()}
            >
              <X />
            </button>
          </header>
          {edit ? (
            <textarea
              className="scroll"
              aria-label={t("Edit pasted text")}
              value={shown.text}
              onChange={(event) => edit.change(event.target.value)}
            />
          ) : (
            <pre className="scroll">{shown.text}</pre>
          )}
        </div>
      )}
    </dialog>
  );
}
