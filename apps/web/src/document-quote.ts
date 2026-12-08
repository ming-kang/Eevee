import type { WorkspaceGitDiffResponse } from "@eevee/protocol";

export type SelectedSource = { text: string; start?: number; end?: number };

export type LineRangeSelection = {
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

export type DiffLine =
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

const lineCount = (text: string) => text.replace(/\n$/, "").split("\n").length;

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

export function selectedSource(range: Range, text: string): SelectedSource {
  const editor = sharedAncestor(range, ".document-editor");
  if (editor) {
    const picked = editorSelections.get(editor)?.();
    if (picked?.text.trim()) return picked;
  }
  const code = sharedAncestor(range, "pre.code-preview");
  if (code) {
    const before = document.createRange();
    before.selectNodeContents(code);
    before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().split("\n").length;
    return { text, start, end: start + lineCount(range.toString()) - 1 };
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
  return { text };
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
  const lines = content.replace(/\r\n/g, "\n").split("\n");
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
