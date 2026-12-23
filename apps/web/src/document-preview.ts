import type { GitFileStatusCode } from "@eevee/protocol";
import type { FileFocus } from "./document-quote.ts";

type PreviewMode = {
  focus?: FileFocus;
  visit?: number;
  mode: "file" | "diff" | "pending" | "dirty" | "unavailable";
};

export type PreviewRevision = {
  readonly visit?: number;
  readonly revision: number;
};

export function syncPreviewRevision(
  current: PreviewRevision,
  visit: number | undefined,
  hasDraft: boolean,
): PreviewRevision {
  if (current.visit === visit) return current;
  return { visit, revision: hasDraft ? current.revision : current.revision + 1 };
}

export function previewMode(
  previous: PreviewMode | undefined,
  focus: FileFocus | undefined,
  visit: number | undefined,
  status: GitFileStatusCode | "pending" | undefined,
  dirty: boolean,
): PreviewMode {
  const sameVisit = previous !== undefined && previous.visit === visit;
  if (sameVisit && focus === undefined) {
    const mode =
      status === "D" && !dirty
        ? "diff"
        : previous.mode === "diff" && !dirty && status !== undefined && status !== "pending"
          ? "diff"
          : "file";
    return previous.focus === undefined && previous.mode === mode
      ? previous
      : { focus: undefined, visit, mode };
  }
  const current = sameVisit && previous.focus === focus ? previous : undefined;
  const requested = current?.mode ?? (focus?.diff || focus?.revision === "HEAD" ? "diff" : "file");
  let mode = requested;
  if (status === "D" && !dirty) mode = "diff";
  else if (requested === "dirty" && !dirty) mode = "file";
  else if (requested === "diff" || requested === "pending") {
    if (dirty) mode = "dirty";
    else if (status === "pending") mode = "pending";
    else if (focus?.deliveredAt !== undefined && focus.revision !== "HEAD")
      mode = status && status !== "U" ? "diff" : "file";
    else mode = status ? "diff" : "unavailable";
  }
  return current?.mode === mode ? current : { focus, visit, mode };
}
