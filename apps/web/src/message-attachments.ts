import { assetUrl, type ProjectId, type WorkspaceKey } from "@eevee/protocol";
import { formatBytes } from "./document-text.ts";
import { userReferenceKey } from "./message-references.ts";
import { isConversationBlobUrl } from "./preview.ts";
import { isTextLikeFile } from "./text-preview-core.ts";
import type { Prose, TranscriptImages } from "./transcript.ts";

type AttachmentInput = Pick<Prose, "references"> & {
  images?: readonly (TranscriptImages[number] & { readonly assetId?: string })[];
};

export type GalleryImage = {
  key: string;
  src: string;
  name: string;
  sizeLabel?: string;
  alt: string;
  fullSize: { src: string; name: string };
};

export type FileChip = { key: string; name: string; sizeLabel?: string } & (
  | { action: "view-text"; href: string; assetId: string; size: number }
  | { action: "download"; href: string }
  | { action: "open-file"; ref: { kind: "file"; workspace: WorkspaceKey; path: string } }
  | { action: "copy-path"; path: string }
);

const imageType = /^image\/[a-z0-9.+-]+$/i;

export function messageAttachments(
  item: AttachmentInput,
  projectId: ProjectId | undefined,
  imageName: (number: number) => string,
) {
  const images: GalleryImage[] = [];
  const files: FileChip[] = [];
  const seen = new Set<string>();
  function add(key: string, src: string, name: string, sizeLabel?: string) {
    const alt = [name, sizeLabel].filter(Boolean).join(" · ");
    images.push({ key, src, name, sizeLabel, alt, fullSize: { name, src } });
  }
  for (const [position, reference] of (item.references ?? []).entries()) {
    const { file, label: name } = reference;
    if (!file || !projectId) continue;
    const chip = {
      key: `${userReferenceKey(reference)}:${position}`,
      name,
      ...(file.size !== undefined && { sizeLabel: formatBytes(file.size) }),
    };
    if (file.kind === "asset") {
      const href = assetUrl(projectId, file.assetId);
      if (imageType.test(file.mimeType)) {
        if (seen.has(file.assetId)) continue;
        seen.add(file.assetId);
        add(`asset:${file.assetId}`, href, name, chip.sizeLabel);
      } else if (isTextLikeFile(file.mimeType, name)) {
        files.push({ ...chip, action: "view-text", href, assetId: file.assetId, size: file.size });
      } else files.push({ ...chip, action: "download", href });
    } else if (file.kind === "workspace") {
      files.push({
        ...chip,
        action: "open-file",
        ref: { kind: "file", workspace: file.workspace, path: file.path },
      });
    } else files.push({ ...chip, action: "copy-path", path: file.path });
  }
  for (const [index, image] of (item.images ?? []).entries()) {
    const { assetId, mimeType, data, blobUrl } = image;
    if (!imageType.test(mimeType) || (assetId && seen.has(assetId))) continue;
    const src = data
      ? `data:${mimeType};base64,${data}`
      : blobUrl && isConversationBlobUrl(blobUrl) && blobUrl;
    if (!src) continue;
    if (assetId) seen.add(assetId);
    add(`inline:${index}`, src, imageName(images.length + 1));
  }
  return { images, files };
}
