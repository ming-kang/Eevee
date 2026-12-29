import { showDiagramSource } from "./diagrams.ts";
import { blockText } from "./genui/block-text.ts";
import { lineGap } from "./pdf-text.ts";
import { BREAK, searchable, visibleText } from "./visible-text.ts";

const SKIPPED = [
  ".thoughts-toggle",
  ".tool-meta",
  ".tool-outcome",
  ".tool-copy",
  ".tool-show-more",
  ".fence-toolbar",
  ".fence-expand",
  ".row-time",
  ".katex",
  ".message-actions",
  ".message-meta",
  ".message-origin",
  ".assistant-footer",
  ".question-progress",
  ".question-ticket",
  ".question-reply > summary",
  ".sr-only",
  ".genui",
  ".genui-pending",
  "[data-find-skip]",
].join(",");
const BLOCK =
  "p,li,td,th,pre,h1,h2,h3,h4,h5,h6,div,dt,dd,section,article,summary,button,ul,ol,.tool-summary,.tool-result span,.task-notice code";

type Piece = { readonly node: Text; readonly start: number };

function readText(root: Element) {
  const pieces: Piece[] = [];
  let text = "";
  let block: Element | null | undefined;
  const skip = root.classList.contains("message") ? `${SKIPPED},.thoughts` : SKIPPED;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!(node instanceof Text) || !parent || parent.closest(skip)) continue;
    const within = parent.closest(BLOCK);
    const broken = node.previousSibling?.nodeName === "BR";
    if (broken || (block !== undefined && within !== block)) text += BREAK;
    else if (parent.matches(".pdf-text > br + *")) text += lineGap(text, node.data);
    block = within;
    pieces.push({ node, start: text.length });
    text += node.data;
  }
  return { pieces, text };
}

export function uncoverRange(range: Range) {
  const diagram = range.startContainer.parentElement?.closest('[data-diagram="shown"]');
  if (diagram) showDiagramSource(diagram, true);
  return () => {
    if (diagram) showDiagramSource(diagram, false);
  };
}

/** The interactive block a range stands for: these match as a whole. */
export function matchedBlock({ startContainer, startOffset }: Range): Element | undefined {
  const node = startContainer.childNodes[startOffset];
  return node instanceof Element && blockText(node) ? node : undefined;
}

function blockRanges(root: Element, needle: string): Range[] {
  return Array.from(root.querySelectorAll(".genui")).flatMap((block) => {
    const text = blockText(block)?.initial();
    if (!text || !searchable(visibleText(text)).includes(needle)) return [];
    const range = new Range();
    range.selectNode(block);
    return [range];
  });
}

export function findRanges(root: Element, query: string): Range[] {
  const needle = searchable(query.trim());
  if (!needle) return [];
  const { pieces, text } = readText(root);
  const haystack = searchable(text);
  const ranges: Range[] = [];
  let at = 0;
  const pieceAt = (offset: number) => {
    while (pieces[at + 1] && (pieces[at + 1] as Piece).start <= offset) at++;
    return pieces[at];
  };
  for (
    let start = haystack.indexOf(needle);
    start >= 0;
    start = haystack.indexOf(needle, start + needle.length)
  ) {
    const first = pieceAt(start);
    const last = pieceAt(start + needle.length - 1);
    if (!first || !last) break;
    const range = new Range();
    range.setStart(first.node, Math.min(first.node.length, start - first.start));
    range.setEnd(last.node, Math.min(last.node.length, start + needle.length - last.start));
    ranges.push(range);
  }
  const blocks = blockRanges(root, needle);
  if (!blocks.length) return ranges;
  return [...ranges, ...blocks].sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b));
}
