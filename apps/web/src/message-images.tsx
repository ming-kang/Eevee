import { useState } from "react";
import { AttachmentPreview } from "./attachment-preview.tsx";
import { useI18n } from "./i18n.tsx";
import { type GalleryImage, messageAttachments } from "./message-attachments.ts";
import type { TranscriptImages } from "./transcript.ts";

function Thumbnail({ image, open }: { image: GalleryImage; open: () => void }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      title={image.alt}
      aria-label={t("Preview {name}", { name: image.name })}
      onClick={open}
    >
      {failed ? (
        t("Image unavailable")
      ) : (
        <img src={image.src} alt={image.alt} loading="lazy" onError={() => setFailed(true)} />
      )}
    </button>
  );
}

export function AttachmentGallery({ images }: { images: readonly GalleryImage[] }) {
  const [preview, setPreview] = useState<GalleryImage["fullSize"]>();
  if (!images.length) return null;
  return (
    <div className="message-images" data-grid={images.length > 1 || undefined}>
      {images.map((image) => (
        <Thumbnail key={image.key} image={image} open={() => setPreview(image.fullSize)} />
      ))}
      {preview && (
        <AttachmentPreview
          content={preview}
          images={images.map((image) => image.fullSize)}
          close={() => setPreview(undefined)}
        />
      )}
    </div>
  );
}

export function MessageImages({ images }: { images: TranscriptImages }) {
  const { t } = useI18n();
  const gallery = messageAttachments({ images }, undefined, (number) =>
    t("Image {number}", { number }),
  );
  return <AttachmentGallery images={gallery.images} />;
}
