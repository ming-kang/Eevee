import { Download, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useEscapeLayer } from "./escape-stack.ts";

export type AttachmentPreviewContent =
  | { name: string; src: string; text?: never }
  | { name: string; text: string; src?: never };

export function imagePreview(
  mimeType: string,
  source: string | { readonly blobUrl: string },
  name?: string,
): (AttachmentPreviewContent & { src: string }) | undefined {
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) return undefined;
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
  const ref = useRef<HTMLDialogElement>(null);
  useEscapeLayer(true, () => ref.current?.close());
  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="attachment-preview"
      aria-label={content.src ? "Image lightbox" : "Pasted text preview"}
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
              aria-label="Download image"
            >
              <Download />
            </a>
          )}
          <button
            type="button"
            className="icon"
            aria-label="Close preview"
            onClick={() => ref.current?.close()}
          >
            <X />
          </button>
        </header>
        {content.src ? (
          <img src={content.src} alt={content.name} />
        ) : (
          <pre className="scroll">{content.text}</pre>
        )}
      </div>
    </dialog>
  );
}
