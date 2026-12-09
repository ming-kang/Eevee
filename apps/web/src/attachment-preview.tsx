import { Download, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { isConversationBlobUrl } from "./preview.ts";

export type AttachmentPreviewContent =
  | { name: string; src: string; text?: never }
  | { name: string; text: string; src?: never };

export function imagePreview(
  mimeType: string,
  source: string | { readonly blobUrl: string },
  name?: string,
): (AttachmentPreviewContent & { src: string }) | undefined {
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) return undefined;
  if (typeof source !== "string" && !isConversationBlobUrl(source.blobUrl)) return undefined;
  const src = typeof source === "string" ? `data:${mimeType};base64,${source}` : source.blobUrl;
  return { src, name: name ?? "Attached image" };
}

export function AttachmentPreview({
  content,
  close,
}: {
  content: AttachmentPreviewContent;
  close: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const [tiny, setTiny] = useState(false);
  useEscapeLayer(true, () => ref.current?.close());
  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="attachment-preview"
      aria-label={t(content.src ? "Image lightbox" : "Pasted text preview")}
      onClose={close}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <div className="attachment-preview-panel">
        <header>
          <span className="truncate">{content.name}</span>
          {content.src && (
            <a
              className="icon"
              href={content.src}
              download={content.name}
              aria-label={t("Download image")}
            >
              <Download />
            </a>
          )}
          <button
            type="button"
            className="icon"
            aria-label={t("Close preview")}
            onClick={() => ref.current?.close()}
          >
            <X />
          </button>
        </header>
        {content.src ? (
          <div className="attachment-preview-image">
            <img
              src={content.src}
              alt={content.name}
              data-tiny={tiny || undefined}
              onLoad={({ currentTarget }) =>
                setTiny(Math.max(currentTarget.naturalWidth, currentTarget.naturalHeight) <= 32)
              }
            />
          </div>
        ) : (
          <pre className="scroll">{content.text}</pre>
        )}
      </div>
    </dialog>
  );
}
