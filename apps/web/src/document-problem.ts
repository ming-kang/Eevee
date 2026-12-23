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
  | "word"
  | "diff"
  | "code";

export type DocumentProblemAction = "browse" | "close" | "download" | "native" | "retry";

export const problemCopy = {
  missing: {
    title: "This file is no longer here",
    actions: ["browse", "close"],
  },
  "too-large": {
    title: "Over {limit} MB, too large to preview",
    actions: ["native", "download"],
  },
  encoding: {
    title: "This file isn’t readable text",
    actions: ["native", "download"],
  },
  unreadable: {
    title: "Couldn’t read this file",
    actions: ["retry"],
  },
  unsupported: {
    title: "No preview for this file type",
    actions: ["native", "download"],
  },
  image: {
    title: "Couldn’t show this image",
    actions: ["retry", "native", "download"],
  },
  media: {
    title: "This browser can’t play this file",
    actions: ["native", "retry", "download"],
  },
  pdf: {
    title: "This PDF may be damaged or password-protected",
    actions: ["native", "download"],
  },
  workbook: {
    title: "This workbook may be damaged or password-protected",
    actions: ["retry", "native", "download"],
  },
  word: {
    title: "This document may be damaged or password-protected",
    actions: ["retry", "native", "download"],
  },
  diff: {
    title: "Couldn’t show this diff",
    actions: ["retry"],
  },
  code: {
    title: "Couldn’t show this file",
    actions: ["retry", "native", "download"],
  },
} as const satisfies Record<
  DocumentProblem,
  { title: LocaleKey; actions: readonly DocumentProblemAction[] }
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
  return kind === "spreadsheet" || kind === "word"
    ? 16 * MAX_PREVIEW_BYTES
    : Number.POSITIVE_INFINITY;
}

export function responseProblem(
  response: Pick<Response, "ok" | "status" | "headers">,
  limit: number,
): DocumentProblem | undefined {
  if (response.status === 404) return "missing";
  if (!response.ok) return "unreadable";
  return Number(response.headers.get("Content-Length")) > limit ? "too-large" : undefined;
}
