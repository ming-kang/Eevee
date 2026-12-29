import { knownFileType, MAX_PREVIEW_BYTES } from "@eevee/protocol";

export type RichFormat = "image" | "audio" | "video" | "pdf" | "word" | "excel" | "csv" | "tsv";

export function richFormat(path: string, mimeType: string): RichFormat | undefined {
  const mime = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  const type =
    !mime || mime === "application/octet-stream" || mime === "text/plain"
      ? knownFileType(path.split(/[/\\]/).at(-1) ?? "")
      : mime;
  if (type?.startsWith("image/")) return "image";
  if (type?.startsWith("audio/")) return "audio";
  if (type?.startsWith("video/")) return "video";
  switch (type) {
    case "application/pdf":
      return "pdf";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return "word";
    case "application/vnd.ms-excel":
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return "excel";
    case "text/csv":
      return "csv";
    case "text/tab-separated-values":
      return "tsv";
  }
}

export function isRichPreview(path: string, mimeType: string): boolean {
  return richFormat(path, mimeType) !== undefined;
}

export function byteLimit(kind: RichFormat): number {
  switch (kind) {
    case "csv":
    case "tsv":
      return MAX_PREVIEW_BYTES;
    case "word":
    case "excel":
      return 16 * 1024 ** 2;
    case "image":
      return 64 * 1024 ** 2;
    case "pdf":
      return 512 * 1024 ** 2;
    case "audio":
    case "video":
      return Infinity;
  }
}
