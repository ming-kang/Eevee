import type { MemoryForest } from "./forest.ts";
import {
  alignedCover,
  canMerge,
  covers,
  endOf,
  labelOf,
  leafSpan,
  parentOf,
  parseLabel,
  type Span,
} from "./span.ts";
import { estimateTokens } from "./text.ts";

export const VIEW_HIGH_RATIO = 0.1;

export const MEMORY_VIEW_GUIDE =
  "Use the memory tool to retrieve verbatim past discussions or reports. Check Tickets, Inbox, Notes, and workspace files for current state.";

export type ViewBudget = { readonly high: number; readonly low: number };

export function viewBudget(usableContextTokens: number): ViewBudget {
  const high = Math.max(0, Math.floor(usableContextTokens * VIEW_HIGH_RATIO));
  return { high, low: Math.floor(high / 2) };
}

export type MemoryView = { readonly spans: readonly Span[]; readonly lines: readonly string[] };

const OPEN_TAG = "<memory>\n";
const CLOSE_TAG = "\n</memory>";

const OPENING_PATTERN = /<opening>\n([\s\S]*?)\n<\/opening>/;

export type MemoryViewBlocks = { readonly lines: string[]; readonly opening?: string };

export function memoryViewBlocks(text: string): MemoryViewBlocks | undefined {
  if (parseMemoryView(text) === undefined) return undefined;
  const start = text.indexOf(OPEN_TAG) + OPEN_TAG.length;
  const end = text.indexOf(CLOSE_TAG, start);
  const lines = text.slice(start, end).split("\n");
  const opening = OPENING_PATTERN.exec(text.slice(end))?.[1];
  return opening === undefined ? { lines } : { lines, opening };
}

export function parseMemoryView(text: string): Span[] | undefined {
  const start = text.indexOf(OPEN_TAG);
  if (start === -1) return undefined;
  const end = text.indexOf(CLOSE_TAG, start + OPEN_TAG.length);
  if (end === -1) return undefined;
  const spans: Span[] = [];
  for (const line of text.slice(start + OPEN_TAG.length, end).split("\n")) {
    const span = parseLabel(
      line.slice(0, line.indexOf(" ") === -1 ? undefined : line.indexOf(" ")),
    );
    if (span === undefined) return undefined;
    spans.push(span);
  }
  const last = spans.at(-1);
  return last !== undefined && covers(spans, endOf(last)) ? spans : undefined;
}

const lineCost = (line: string): number => estimateTokens(line) + 1;

function startingSpans(previous: readonly Span[] | undefined, count: number): Span[] {
  const last = previous?.at(-1);
  const prevEnd = last === undefined ? 0 : endOf(last);
  const kept =
    previous !== undefined && prevEnd <= count && covers(previous, prevEnd) ? [...previous] : [];
  const from = kept.length === 0 ? 0 : prevEnd;
  for (let id = from; id < count; id++) kept.push(leafSpan(id));
  return kept;
}

function fold(forest: MemoryForest, spans: Span[], low: number, cost: () => number): void {
  let merged = true;
  while (merged && cost() > low) {
    merged = false;
    for (let i = 0; i + 1 < spans.length; i++) {
      const left = spans[i] as Span;
      const right = spans[i + 1] as Span;
      if (!canMerge(left, right)) continue;
      const parent = parentOf(left);
      if (forest.node(parent).state !== "ready") continue;
      spans.splice(i, 2, parent);
      merged = true;
      break;
    }
  }
}

function placeholderTail(forest: MemoryForest, spans: readonly Span[], high: number): Span[] {
  const costs = spans.map((span) => lineCost(forest.line(span)));
  let tail = 0;
  let best: Span[] | undefined;
  for (let index = spans.length; index >= 0; index--) {
    if (index < spans.length) tail += costs[index] ?? 0;
    const cut = index < spans.length ? (spans[index] as Span).start : endOf(spans.at(-1) as Span);
    const cover = alignedCover(0, cut);
    const total = tail + cover.reduce((sum, span) => sum + lineCost(forest.line(span)), 0);
    if (total > high && best !== undefined) break;
    best = [...cover, ...spans.slice(index)];
  }
  return best ?? alignedCover(0, endOf(spans.at(-1) as Span));
}

export function composeView(
  forest: MemoryForest,
  previous: readonly Span[] | undefined,
  count: number,
  budget: ViewBudget,
): MemoryView {
  if (count <= 0) return { spans: [], lines: [] };
  let spans = startingSpans(previous, count);
  const cost = () => spans.reduce((sum, span) => sum + lineCost(forest.line(span)), 0);
  if (cost() > budget.high) {
    fold(forest, spans, budget.low, cost);
    if (cost() > budget.high) spans = placeholderTail(forest, spans, budget.high);
  }
  return { spans, lines: spans.map((span) => forest.line(span)) };
}

export function renderMemoryView(view: MemoryView, opening: string | undefined): string {
  const parts = [`${OPEN_TAG}${view.lines.join("\n")}${CLOSE_TAG}`];
  if (opening !== undefined && opening.trim() !== "")
    parts.push(`<opening>\n${opening.trim()}\n</opening>`);
  return `${parts.join("\n")}\n\n${MEMORY_VIEW_GUIDE}`;
}

export const spanLabels = (spans: readonly Span[]): string[] => spans.map(labelOf);
