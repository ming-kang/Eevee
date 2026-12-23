import { showDiagramSource } from "./diagrams.ts";
import { lineGap } from "./pdf-text.ts";
import { BREAK, searchable } from "./visible-text.ts";

const SKIPPED = [
  ".tool-meta",
  ".tool-outcome",
  ".tool-copy",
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
].join(",");
const BLOCK =
  "p,li,td,th,pre,h1,h2,h3,h4,h5,h6,div,dt,dd,section,article,summary,button,ul,ol,.tool-summary";

type Piece = { readonly node: Text; readonly start: number };

function readText(root: Element) {
  const pieces: Piece[] = [];
  let text = "";
  let block: Element | null | undefined;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!(node instanceof Text) || !parent || parent.closest(SKIPPED)) continue;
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
  return ranges;
}
