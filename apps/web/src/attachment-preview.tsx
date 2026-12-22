import { ChevronLeft, ChevronRight, Download, PencilLine, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { ImageMarkup, type MarkedImage } from "./image-markup.tsx";
import { ImagePreview } from "./image-preview.tsx";
import { isConversationBlobUrl } from "./preview.ts";

export type AttachmentPreviewContent =
  | { name: string; src: string; text?: never }
  | { name: string; text: string; src?: never };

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
  const [at, setAt] = useState(() => images.findIndex(({ src }) => src === content.src));
  const shown = (content.src !== undefined && images[at]) || content;
  const many = content.src !== undefined && images.length > 1 && at >= 0;
  const markable = mark?.(shown);
  const [marking, setMarking] = useState<MarkedImage>();
  const turn = (step: number) => setAt((at + step + images.length) % images.length);
  useOverlay(!marking, () => ref.current?.close());
  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="attachment-preview"
      aria-label={t(
        shown.src ? "Image lightbox" : edit ? "Edit pasted text" : "Pasted text preview",
      )}
      onClose={close}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !marking) event.currentTarget.close();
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
      ) : (
        <div className="attachment-preview-panel">
          <header>
            <span className="truncate">{shown.name}</span>
            {many && (
              <>
                <button
                  type="button"
                  className="icon"
                  aria-label={t("Previous image")}
                  title={t("Previous image")}
                  onClick={() => turn(-1)}
                >
                  <ChevronLeft />
                </button>
                <span className="text-xs text-muted tabular-nums">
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
              </>
            )}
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
            {markable && (
              <button type="button" className="button" onClick={() => setMarking(markable)}>
                <PencilLine />
                {t("Mark up")}
              </button>
            )}
            {shown.src && (
              <a
                className="icon"
                href={shown.src}
                download={shown.name}
                aria-label={t("Download image")}
                title={t("Download image")}
              >
                <Download />
              </a>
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
          {shown.src ? (
            <ImagePreview key={shown.src} url={shown.src} name={shown.name} />
          ) : edit ? (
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
