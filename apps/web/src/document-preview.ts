import type { GitFileStatusCode, Workspace } from "@eevee/protocol";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import type { LoadedFile } from "./document-file.ts";
import { type DocumentProblem, type PreviewKind, textKinds } from "./document-problem.ts";
import type { FileFocus } from "./document-quote.ts";
import type { LocaleKey } from "./i18n-core.ts";
import { workspacePath } from "./workspace-path.ts";

const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

export function documentLocation(
  directory: string,
  path: string,
  workspaces: readonly Workspace[],
) {
  const name = directoryName(directory);
  const ambiguous = workspaces.some(
    (root) => root.path !== directory && directoryName(root.path) === name,
  );
  const root = ambiguous ? directory : name;
  const parent = path.split("/").slice(0, -1).join("/");
  return parent ? workspacePath(root, parent) : root;
}

export type PreviewMode = {
  focus?: FileFocus;
  visit?: number;
  mode: "file" | "diff" | "pending" | "dirty" | "unavailable";
};

export type GitStatus = GitFileStatusCode | "pending" | undefined;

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
  status: GitStatus,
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

type PreviewBody =
  | { readonly kind: "diff" | "loading" | "paged" | "pdf" | "image" | "audio" | "video" }
  | { readonly kind: "problem"; readonly problem: DocumentProblem }
  | { readonly kind: "frame"; readonly sandboxed: boolean }
  | { readonly kind: "spreadsheet" | "word"; readonly bytes: ArrayBuffer }
  | { readonly kind: "markdown" | "table" | "code"; readonly content: string };

export type DocumentPreview = PreviewBody & {
  readonly text: boolean;
};

export const showsFile = (mode: PreviewMode["mode"]) => mode !== "diff" && mode !== "pending";

type PreviewInput = {
  readonly mode: PreviewMode["mode"];
  readonly requested: PreviewKind;
  readonly loaded?: LoadedFile;
  readonly failed: boolean;
  readonly drafted: boolean;
  readonly mediaFailed: boolean;
  readonly framesPdf: boolean;
};

function previewProblem({
  requested,
  loaded,
  failed,
  mediaFailed,
  framesPdf,
}: PreviewInput): DocumentProblem | undefined {
  if (failed) return "unreadable";
  if (loaded?.problem) return loaded.problem;
  if (requested === "download") return loaded && "unsupported";
  if (!mediaFailed) return;
  if (requested === "audio" || requested === "video") return "media";
  if (requested === "image") return "image";
  if (requested === "pdf" && !framesPdf) return "pdf";
}

function previewBody(input: PreviewInput): PreviewBody {
  const { mode, requested, loaded, mediaFailed } = input;
  if (mode === "diff") return { kind: "diff" };
  const problem = previewProblem(input);
  if (problem === "too-large" && textKinds.has(requested)) return { kind: "paged" };
  if (problem) return { kind: "problem", problem };
  if (mode === "pending" || !loaded) return { kind: "loading" };
  const { content, bytes } = loaded;
  switch (requested) {
    case "html":
      return { kind: "frame", sandboxed: true };
    case "pdf":
      return mediaFailed ? { kind: "frame", sandboxed: false } : { kind: "pdf" };
    case "image":
    case "audio":
    case "video":
      return { kind: requested };
    case "spreadsheet":
    case "word":
      return bytes ? { kind: requested, bytes } : { kind: "loading" };
    case "markdown":
    case "table":
      return content === undefined ? { kind: "loading" } : { kind: requested, content };
    default:
      return content === undefined ? { kind: "loading" } : { kind: "code", content };
  }
}

export function documentPreview(input: PreviewInput): DocumentPreview {
  const { mode, requested, loaded, drafted } = input;
  const recognized = requested !== "unknown" || drafted || loaded?.content !== undefined;
  return {
    ...previewBody(input),
    text: showsFile(mode) && textKinds.has(requested) && recognized,
  };
}

export function threadKind({ kind }: DocumentPreview) {
  switch (kind) {
    case "pdf":
      return "pages";
    case "word":
    case "markdown":
    case "table":
      return "prose";
    case "code":
      return "code";
    default:
      return "whole";
  }
}

function canPointToQuote(preview: DocumentPreview) {
  if (preview.kind === "pdf" || preview.kind === "word") return true;
  if (preview.kind === "problem" && preview.problem === "missing") return true;
  return preview.text && preview.kind !== "paged";
}

export function previewNotice({
  mode,
  preview,
  focus,
  gitStatus,
  dirty,
  mtimeMs,
  quoteChanged,
}: {
  mode: PreviewMode["mode"];
  preview: DocumentPreview;
  focus: FileFocus | undefined;
  gitStatus: GitStatus;
  dirty: boolean;
  mtimeMs: number | undefined;
  quoteChanged: boolean;
}): LocaleKey | undefined {
  if (mode === "dirty") return "Save or discard your edits to see the diff.";
  if (mode === "unavailable") return "Diff content is unavailable.";
  if (mode === "diff" && gitStatus === "D") return "Deleted";
  if (!focus) return;
  const { deliveredAt } = focus;
  if (deliveredAt !== undefined) {
    if (mode === "diff") return "Compared with the last commit";
    if (dirty || (mtimeMs !== undefined && mtimeMs > deliveredAt)) return "Changed since delivery";
    if (!preview.text || mtimeMs === undefined) return "May have changed since delivery";
  }
  if (mode === "pending") return;
  if (focus.revision === "HEAD")
    return dirty || !gitStatus ? "The quoted change is no longer there" : undefined;
  if (mode === "diff") return;
  if (quoteChanged) return "The quoted text has changed";
  const quotesPlace =
    focus.start !== undefined || focus.end !== undefined || !!focus.excerpt?.trim();
  return quotesPlace && !canPointToQuote(preview)
    ? "This preview can’t point to the quoted place."
    : undefined;
}
