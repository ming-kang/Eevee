import type { QuoteContext, WorkspaceGitDiffResponse, WorkspaceKey } from "@eevee/protocol";
import type { DocumentPreview } from "./document-preview.ts";
import { renderedSource } from "./quote-locator.ts";

type SelectedSource = {
  text: string;
  start?: number;
  end?: number;
  context?: QuoteContext;
};

export function documentQuote(
  { workspace, path }: { workspace: WorkspaceKey; path: string },
  kind: DocumentPreview["kind"],
  { text, start, end, context }: SelectedSource,
) {
  return {
    text,
    source: {
      kind: "file" as const,
      workspace,
      path,
      ...(start !== undefined &&
        kind !== "word" &&
        (kind === "pdf" ? { page: start } : { start, end })),
      ...(context && { context }),
    },
  };
}

type LineRangeSelection = {
  readonly start: number;
  readonly end: number;
  readonly side?: "additions" | "deletions";
  readonly endSide?: "additions" | "deletions";
};

export type ExtractedLineSelection = {
  readonly text: string;
  readonly start: number;
  readonly end: number;
};

type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "meta"; text: string }
  | { kind: "add"; text: string; newLine: number }
  | { kind: "del"; text: string; oldLine: number }
  | { kind: "ctx"; text: string; oldLine: number; newLine: number };

export const editorSelections = new WeakMap<Element, () => SelectedSource | undefined>();

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);

function sharedAncestor(range: Range, selector: string) {
  const start = elementOf(range.startContainer)?.closest(selector);
  return start && start === elementOf(range.endContainer)?.closest(selector) ? start : undefined;
}

export function composedSelectionRange(
  selection: Selection,
  panel: HTMLElement,
): Range | undefined {
  const shadows = Array.from(panel.querySelectorAll("[data-pierre-code] diffs-container")).flatMap(
    (host) => (host.shadowRoot ? [host.shadowRoot] : []),
  );
  if (shadows.length) {
    const composed = selection.getComposedRanges?.({ shadowRoots: shadows })[0];
    if (
      composed &&
      !composed.collapsed &&
      composed.startContainer.getRootNode() === composed.endContainer.getRootNode()
    ) {
      const root = composed.startContainer.getRootNode();
      if (root instanceof ShadowRoot && shadows.includes(root)) {
        const range = document.createRange();
        range.setStart(composed.startContainer, composed.startOffset);
        range.setEnd(composed.endContainer, composed.endOffset);
        if (!range.collapsed) return range;
      }
    }
  }
  if (!selection.rangeCount || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return undefined;
  if (panel.contains(range.startContainer) && panel.contains(range.endContainer)) return range;
  if (
    shadows.some((root) => root.contains(range.startContainer) && root.contains(range.endContainer))
  ) {
    return range;
  }
}

export function holdPassagePosition(range: Range | undefined) {
  if (!range) return;
  const scroller = elementOf(range.startContainer)?.closest(".scroll");
  if (!scroller) return;
  const grid = scroller.closest(".workbench");
  const passage = range.cloneRange();
  const top = passage.getBoundingClientRect().top;
  const align = () => {
    if (!scroller.clientWidth || passage.collapsed) return;
    scroller.scrollTop += passage.getBoundingClientRect().top - top;
    if (
      grid
        ?.getAnimations()
        .some(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.transitionProperty === "grid-template-columns",
        )
    )
      requestAnimationFrame(align);
  };
  requestAnimationFrame(align);
}

export function selectedSource(range: Range, text: string): SelectedSource {
  const editor = sharedAncestor(range, ".document-editor");
  if (editor) {
    const picked = editorSelections.get(editor)?.();
    if (picked?.text.trim()) return picked;
  }
  const root = range.startContainer.getRootNode();
  if (
    root instanceof ShadowRoot &&
    root.host.closest("[data-pierre-code]") &&
    range.endContainer.getRootNode() === root
  ) {
    const start = Number(
      elementOf(range.startContainer)?.closest("[data-line]")?.getAttribute("data-line"),
    );
    const end = Number(
      elementOf(range.endContainer)?.closest("[data-line]")?.getAttribute("data-line"),
    );
    if (start > 0 && end >= start) return { text, start, end };
  }
  return { text, ...renderedSource(range) };
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseUnifiedDiff(raw: string): DiffLine[] {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const result: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      result.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("rename ") ||
        line.startsWith("similarity ")
      ) {
        continue;
      }
      result.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      result.push({ kind: "add", text: line.slice(1), newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", text: line.slice(1), oldLine });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      result.push({ kind: "ctx", text: line.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else if (line.startsWith("\\")) {
      result.push({ kind: "meta", text: line });
    }
  }

  return result;
}

function splitContentLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function extractSelectedFileLines(
  content: string,
  range: Pick<LineRangeSelection, "start" | "end">,
): ExtractedLineSelection | undefined {
  const lines = splitContentLines(content);
  if (lines.length === 0) return undefined;
  const start = Math.max(1, Math.min(range.start, range.end));
  const end = Math.min(lines.length, Math.max(range.start, range.end));
  if (start > end) return undefined;
  const text = lines.slice(start - 1, end).join("\n");
  if (!text.trim()) return undefined;
  return { text, start, end };
}

export function extractSelectedDiffLines(
  data: Pick<WorkspaceGitDiffResponse, "diff" | "oldContent" | "newContent">,
  range: LineRangeSelection,
): ExtractedLineSelection | undefined {
  if (range.side && range.endSide && range.side !== range.endSide) return undefined;
  const preferDeletions = (range.side ?? range.endSide) === "deletions";

  if (data.oldContent !== undefined || data.newContent !== undefined) {
    const primary = preferDeletions ? data.oldContent : data.newContent;
    return primary == null ? undefined : extractSelectedFileLines(primary, range);
  }

  const parsed = parseUnifiedDiff(data.diff);
  if (parsed.length === 0) return undefined;
  const minLine = Math.min(range.start, range.end);
  const maxLine = Math.max(range.start, range.end);
  const picked: string[] = [];
  const lineNumbers: number[] = [];

  for (const line of parsed) {
    if (line.kind === "hunk" || line.kind === "meta") continue;
    const lineNum = preferDeletions
      ? line.kind === "del" || line.kind === "ctx"
        ? line.oldLine
        : undefined
      : line.kind === "add" || line.kind === "ctx"
        ? line.newLine
        : undefined;
    if (lineNum !== undefined && lineNum >= minLine && lineNum <= maxLine) {
      picked.push(line.text);
      lineNumbers.push(lineNum);
    }
  }

  if (picked.length === 0) return undefined;
  const text = picked.join("\n");
  if (!text.trim()) return undefined;
  return {
    text,
    start: Math.min(...lineNumbers),
    end: Math.max(...lineNumbers),
  };
}

export function diffQuotePath(
  data: Pick<WorkspaceGitDiffResponse, "prevRelPath" | "relPath">,
  range: LineRangeSelection,
) {
  return (range.side ?? range.endSide) === "deletions"
    ? (data.prevRelPath ?? data.relPath)
    : data.relPath;
}

export type FileFocus = {
  deliveredAt?: number;
  path: string;
  workspace: WorkspaceKey;
  start?: number;
  end?: number;
  page?: number;
  heading?: string;
  excerpt?: string;
  context?: QuoteContext;
  revision?: "HEAD";
  diff?: true;
};

type FileFocusResolution =
  | {
      readonly kind: "match";
      readonly start: number;
      readonly end: number;
      readonly verified: boolean;
    }
  | { readonly kind: "changed" }
  | { readonly kind: "none" };

function normalizeFocusPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function fileFocusMatchesPaths(focusPath: string, candidates: readonly string[]): boolean {
  const focus = normalizeFocusPath(focusPath);
  if (!focus) return false;
  return candidates.some((candidate) => {
    const path = normalizeFocusPath(candidate);
    return (
      path !== "" && (path === focus || path.endsWith(`/${focus}`) || focus.endsWith(`/${path}`))
    );
  });
}

export function fileFocusMatchesFile(
  focus: FileFocus,
  file: { readonly workspace: WorkspaceKey; readonly path: string; readonly label?: string },
): boolean {
  return (
    focus.workspace === file.workspace &&
    normalizeFocusPath(focus.path) === normalizeFocusPath(file.path)
  );
}

function normalizedExcerpt(excerpt: string): string {
  return excerpt.replace(/\r\n?/g, "\n").trim();
}

export function resolveFileFocus(
  content: string,
  focus: Pick<FileFocus, "start" | "end" | "excerpt" | "context">,
): FileFocusResolution {
  const lines = splitContentLines(content);
  const excerpt =
    focus.excerpt === undefined || focus.context ? "" : normalizedExcerpt(focus.excerpt);
  const hasRange = focus.start !== undefined || focus.end !== undefined;
  if (hasRange) {
    const rawStart = focus.start ?? focus.end;
    const rawEnd = focus.end ?? rawStart;
    if (
      rawStart === undefined ||
      !Number.isSafeInteger(rawStart) ||
      !Number.isSafeInteger(rawEnd) ||
      rawEnd === undefined
    ) {
      return { kind: "changed" };
    }
    const start = Math.min(rawStart, rawEnd);
    const end = Math.max(rawStart, rawEnd);
    if (start < 1 || end > lines.length) return { kind: "changed" };
    if (
      excerpt &&
      lines
        .slice(start - 1, end)
        .join("\n")
        .trim() !== excerpt
    ) {
      return { kind: "changed" };
    }
    return { kind: "match", start, end, verified: excerpt !== "" };
  }
  if (!excerpt) return { kind: "none" };
  const normalized = content.replace(/\r\n?/g, "\n");
  const index = normalized.indexOf(excerpt);
  if (index < 0) return { kind: "changed" };
  const start = normalized.slice(0, index).split("\n").length;
  const end = start + excerpt.split("\n").length - 1;
  return { kind: "match", start, end: Math.max(start, end), verified: true };
}

type DiffFileFocusResolution =
  | {
      readonly kind: "match";
      readonly side: "additions" | "deletions";
      readonly start: number;
      readonly end: number;
      readonly verified: boolean;
    }
  | { readonly kind: "changed" | "unavailable" | "none"; readonly side: "additions" | "deletions" };

export function resolveDiffFileFocus(
  data: WorkspaceGitDiffResponse,
  focus: FileFocus,
): DiffFileFocusResolution {
  const side = focus.revision === "HEAD" ? "deletions" : "additions";
  if (
    focus.workspace !== data.workspace ||
    !fileFocusMatchesPaths(focus.path, [data.relPath, data.prevRelPath ?? ""])
  ) {
    return { kind: "unavailable", side };
  }
  const content = side === "deletions" ? data.oldContent : data.newContent;
  if (content != null) {
    const resolution = resolveFileFocus(content, focus);
    return resolution.kind === "match" ? { ...resolution, side } : { kind: resolution.kind, side };
  }
  const parsed = parseUnifiedDiff(data.diff);
  const entries = parsed.flatMap((line) => {
    if (side === "deletions")
      return line.kind === "del" || line.kind === "ctx"
        ? [{ line: line.oldLine, text: line.text }]
        : [];
    return line.kind === "add" || line.kind === "ctx"
      ? [{ line: line.newLine, text: line.text }]
      : [];
  });
  const excerpt = focus.excerpt === undefined ? "" : normalizedExcerpt(focus.excerpt);
  if (focus.start !== undefined || focus.end !== undefined) {
    const first = focus.start ?? focus.end ?? 0;
    const last = focus.end ?? first;
    const start = Math.min(first, last);
    const end = Math.max(first, last);
    const selected = entries.filter((entry) => entry.line >= start && entry.line <= end);
    if (
      selected.length !== end - start + 1 ||
      selected.some((entry, index) => entry.line !== start + index)
    ) {
      return { kind: "unavailable", side };
    }
    if (
      excerpt &&
      selected
        .map((entry) => entry.text)
        .join("\n")
        .trim() !== excerpt
    )
      return { kind: "changed", side };
    return { kind: "match", side, start, end, verified: excerpt !== "" };
  }
  if (!excerpt) return { kind: "none", side };
  if (!entries.length) return { kind: "unavailable", side };
  const haystack = entries.map((entry) => entry.text).join("\n");
  const index = haystack.indexOf(excerpt);
  if (index < 0) return { kind: "changed", side };
  const endIndex = index + excerpt.length - 1;
  let offset = 0;
  let start = entries[0]?.line ?? 1;
  let end = start;
  let locatedStart = false;
  for (const entry of entries) {
    const entryEnd = offset + entry.text.length;
    if (!locatedStart && index <= entryEnd) {
      start = entry.line;
      locatedStart = true;
    }
    if (endIndex <= entryEnd) {
      end = entry.line;
      break;
    }
    offset = entryEnd + 1;
  }
  return { kind: "match", side, start, end: Math.max(start, end), verified: true };
}
