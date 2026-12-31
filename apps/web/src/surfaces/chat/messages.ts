import {
  API_PREFIX,
  assetUrl,
  BLOB_ID_PATTERN,
  formatEeveeRef,
  type MessageAttachment,
  type ProjectId,
  type RouterInputData,
  workspaceMentions,
} from "@eevee/protocol";

import type { ReplyRow, UserRow } from "./timeline.ts";

function separateAttachments(input: RouterInputData | undefined) {
  const files = input?.files ?? input?.attachments ?? [];
  if (!input || !files.some((file) => file.kind === "workspace")) return files;
  const { bodyText } = splitPastedSegments(input.text, input.pastes);
  const visible = new Set(
    workspaceMentions(bodyText).map(({ workspace, path }) => `${workspace}:${path}`),
  );
  return files.filter(
    (file) => file.kind !== "workspace" || !visible.has(`${file.workspace}:${file.path}`),
  );
}

export function messageText(row: UserRow | ReplyRow) {
  if (row.kind === "assistant") return row.text;
  const parts =
    row.input?.annotations?.map((item) =>
      [
        item.source?.kind === "file" && !item.excerpt && !item.source.revision
          ? formatEeveeRef(item.source)
          : item.excerpt,
        item.feedback,
      ]
        .filter(Boolean)
        .join("\n"),
    ) ?? [];
  const files = separateAttachments(row.input).map((file) =>
    file.kind === "workspace"
      ? formatEeveeRef({ kind: "file", workspace: file.workspace, path: file.path })
      : file.kind === "asset"
        ? file.name
        : file.path,
  );
  return [...parts, row.input?.text ?? row.bodyText, ...files].filter(Boolean).join("\n\n");
}

export type Paste = { name: string; text: string };

export function splitPastedSegments(
  promptText: string,
  pastes?: readonly { name: string; length: number }[],
): { bodyText: string; items: Paste[] } {
  const plain = { bodyText: promptText, items: [] };
  if (!pastes?.length) return plain;
  const separator = "\n\n";
  const chunks = pastes.filter(({ length }) => length !== 0);
  const pasteSize =
    chunks.reduce((n, part) => n + part.length, 0) +
    Math.max(0, chunks.length - 1) * separator.length;
  const rest = promptText.length - pasteSize;
  const size = rest && pasteSize ? rest - separator.length : rest;
  if (size < 0 || (rest && pasteSize && !size)) return plain;
  const bodyLast = size >= 30_000;
  const bodyText = bodyLast ? promptText.slice(-size) : promptText.slice(0, size);
  let cursor = bodyLast ? 0 : size;
  const items: Paste[] = [];
  for (const { name, length } of pastes) {
    if (!Number.isSafeInteger(length) || length < 0) return plain;
    if (length && cursor) {
      if (!promptText.startsWith(separator, cursor)) return plain;
      cursor += separator.length;
    }
    items.push({ name, text: promptText.slice(cursor, cursor + length) });
    cursor += length;
  }
  if (bodyLast) {
    if (cursor && !promptText.startsWith(separator, cursor)) return plain;
    cursor += size + (cursor ? separator.length : 0);
  }
  return cursor === promptText.length ? { bodyText, items } : plain;
}

const blobId = new RegExp(BLOB_ID_PATTERN);
const imageMime = /^image\/(?:png|jpe?g|gif|webp|avif)$/i;

export function messageAttachments(
  projectId: ProjectId,
  input: RouterInputData | undefined,
  content: unknown,
  imageName: string,
) {
  const files: MessageAttachment[] = [];
  const images: { src: string; name: string }[] = [];
  for (const file of separateAttachments(input)) {
    if (file.kind === "asset" && imageMime.test(file.mimeType)) {
      images.push({ name: file.name, src: assetUrl(projectId, file.assetId) });
    } else files.push(file);
  }
  if (!images.length && Array.isArray(content)) {
    const prefix = `${API_PREFIX}/projects/${projectId}/blobs/`;
    for (const part of content) {
      if (part?.type !== "image" || !imageMime.test(part.mimeType)) continue;
      const { blobUrl, data, mimeType } = part;
      const name = `${imageName} ${images.length + 1}`;
      if (typeof data === "string") images.push({ name, src: `data:${mimeType};base64,${data}` });
      else if (
        typeof blobUrl === "string" &&
        blobUrl.startsWith(prefix) &&
        blobId.test(blobUrl.slice(prefix.length))
      ) {
        images.push({ name, src: blobUrl });
      }
    }
  }
  return { images, files };
}

export function commandTailLabel(command: string) {
  const tail = command
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^cd\s+.+?\s*&&\s*/, "")
    .replace(/^(?:env\s+)?(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "");
  const script =
    /(?:^|[\s"'\\/])([^\s"'\\/]+\.(?:[cm]?[jt]sx?|py|sh|ps1|cmd|bat))(?=["'\s]|$)/i.exec(tail);
  const label = script?.[1]
    ? script[1] + tail.slice(script.index + script[0].length).replace(/^["']/, "")
    : tail;
  if (label.length <= 64) return label;
  const chars = Array.from(label);
  return `${chars.slice(0, 34).join("")}…${chars.slice(-26).join("")}`;
}
