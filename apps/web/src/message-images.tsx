import { useState } from "react";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { useI18n } from "./i18n.tsx";
import type { TranscriptImages } from "./transcript.ts";

export function MessageImages({ images }: { images: TranscriptImages }) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
  const shown = images.flatMap(({ mimeType, data, blobUrl }, position) => {
    const source = data ?? (blobUrl ? { blobUrl } : undefined);
    const name = t("Image {number}", { number: position + 1 });
    const image = source && imagePreview(mimeType, source, name);
    return image ? [image] : [];
  });
  if (!shown.length) return null;
  return (
    <div className="message-images">
      {shown.map((image) => (
        <button
          key={image.name}
          type="button"
          aria-label={t("Preview {name}", { name: image.name })}
          onClick={() => setPreview(image)}
        >
          <img src={image.src} alt="" loading="lazy" />
        </button>
      ))}
      {preview && (
        <AttachmentPreview content={preview} images={shown} close={() => setPreview(undefined)} />
      )}
    </div>
  );
}
