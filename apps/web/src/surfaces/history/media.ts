import {
  API_PREFIX,
  assetUrl,
  isImageAttachment,
  type MessageAttachment,
  type ProjectId,
  type TreeRow,
} from "@eevee/protocol";
import { messageAttachments } from "../chat/messages.ts";
import { readEntry, type Target } from "./lookup.ts";

export function historyMedia(projectId: ProjectId, row: TreeRow) {
  const images: { src: string; name: string }[] = [];
  const files: MessageAttachment[] = [];
  let unavailable = 0;
  for (const file of row.files ?? []) {
    const path = file.kind === "asset" ? file.name : file.path;
    if (!isImageAttachment(file)) {
      files.push(file);
    } else if (file.kind === "local") {
      files.push(file);
      unavailable++;
    } else {
      const src =
        file.kind === "asset"
          ? assetUrl(projectId, file.assetId)
          : `${API_PREFIX}/projects/${projectId}/files/raw?${new URLSearchParams({ workspace: file.workspace, relPath: file.path })}`;
      images.push({ src, name: file.name ?? path });
    }
  }
  const native =
    row.source === "user" && !!row.imageCount && !row.files?.length && !row.imageRefs?.length;
  return { images, files, native, unavailable };
}

export async function nativeImages(
  projectId: ProjectId,
  target: Target,
  read: Parameters<typeof readEntry>[0],
  signal: AbortSignal,
  label: string,
) {
  const entry = await readEntry(read, target, signal);
  const message = entry?.model?.find((part) => part.role === "user");
  return messageAttachments(projectId, undefined, message?.content, label).images;
}
