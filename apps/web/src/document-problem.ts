import { MAX_PREVIEW_BYTES } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import type { previewKind } from "./preview.ts";

export type DocumentProblem =
  | "missing"
  | "too-large"
  | "encoding"
  | "unreadable"
  | "unsupported"
  | "image"
  | "media"
  | "pdf"
  | "workbook"
  | "diff"
  | "code";

export type DocumentProblemAction = "browse" | "close" | "download" | "retry";

export const problemCopy = {
  missing: {
    title: "This file is no longer here",
    detail: "It may have been moved, renamed or deleted.",
    actions: ["browse", "close"],
  },
  "too-large": {
    title: "This file is too large to preview",
    detail: "Previews stop at {limit} MB. Download it to see everything.",
    actions: ["download"],
  },
  encoding: {
    title: "This file isn’t readable text",
    detail: "It looks like binary data. Download it and open it in another app.",
    actions: ["download"],
  },
  unreadable: {
    title: "Couldn’t read this file",
    detail: "Make sure Eevee is still running and the file isn’t locked, then try again.",
    actions: ["retry"],
  },
  unsupported: {
    title: "No preview for this file type",
    detail: "Download it and open it in another app.",
    actions: ["download"],
  },
  image: {
    title: "Couldn’t show this image",
    detail: "The file may be damaged or in an unsupported format.",
    actions: ["retry", "download"],
  },
  media: {
    title: "This browser can’t play this file",
    detail: "The format may not be supported. Download it and open it in another app.",
    actions: ["retry", "download"],
  },
  pdf: {
    title: "This browser doesn’t show PDFs",
    detail: "Its built-in PDF viewer is off or missing. Download the file to open it.",
    actions: ["download"],
  },
  workbook: {
    title: "Couldn’t open this workbook",
    detail: "The file may be damaged or password-protected.",
    actions: ["retry", "download"],
  },
  diff: {
    title: "Couldn’t show this diff",
    detail: "Git may be busy. Try again in a moment.",
    actions: ["retry"],
  },
  code: {
    title: "Couldn’t show this file",
    detail: "Try again, or download it and open it in another app.",
    actions: ["retry", "download"],
  },
} as const satisfies Record<
  DocumentProblem,
  { title: LocaleKey; detail: LocaleKey; actions: readonly DocumentProblemAction[] }
>;

type PreviewKind = ReturnType<typeof previewKind>;

export const textKinds: ReadonlySet<PreviewKind> = new Set([
  "markdown",
  "table",
  "text",
  "unknown",
]);

export function previewLimit(kind: PreviewKind) {
  if (textKinds.has(kind) || kind === "html") return MAX_PREVIEW_BYTES;
  return kind === "spreadsheet" ? 16 * MAX_PREVIEW_BYTES : Number.POSITIVE_INFINITY;
}

export function responseProblem(
  response: Pick<Response, "ok" | "status" | "headers">,
  limit: number,
): DocumentProblem | undefined {
  if (response.status === 404) return "missing";
  if (!response.ok) return "unreadable";
  return Number(response.headers.get("Content-Length")) > limit ? "too-large" : undefined;
}
