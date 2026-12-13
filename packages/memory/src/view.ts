import { contentText } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type Cursor,
  type EntryRecord,
  type Page,
} from "@earendil-works/pi-durable";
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
  "Use the memory tool to retrieve verbatim past discussions or reports. Check Tickets, Inbox, Today, and workspace files for current state.";

export type ViewBudget = { readonly high: number; readonly low: number };

export function viewBudget(usableContextTokens: number): ViewBudget {
  const high = Math.max(0, Math.floor(usableContextTokens * VIEW_HIGH_RATIO));
  return { high, low: Math.floor(high / 2) };
}

export type MemoryView = { readonly spans: readonly Span[]; readonly lines: readonly string[] };

const OPEN_TAG = "<memory>\n";
const CLOSE_TAG = "\n</memory>";

const OPENING_PATTERN = /<opening>\n([\s\S]*?)\n<\/opening>/;

export type ParsedMemoryView = {
  readonly spans: Span[];
  readonly lines: string[];
  readonly opening?: string;
};

export type MemoryEntryView = {
  readonly entryId: number;
  readonly at: number;
  readonly spans: Span[];
  readonly lines: string[];
  readonly opening?: string;
};

export function parseMemoryViewBlocks(text: string): ParsedMemoryView | undefined {
  const open = text.indexOf(OPEN_TAG);
  if (open === -1) return undefined;
  const start = open + OPEN_TAG.length;
  const end = text.indexOf(CLOSE_TAG, start);
  if (end === -1) return undefined;
  const lines = text.slice(start, end).split("\n");
  const spans: Span[] = [];
  for (const line of lines) {
    const space = line.indexOf(" ");
    const span = parseLabel(space === -1 ? line : line.slice(0, space));
    if (span === undefined) return undefined;
    spans.push(span);
  }
  const last = spans.at(-1);
  if (last === undefined || !covers(spans, endOf(last))) return undefined;
  const opening = OPENING_PATTERN.exec(text.slice(end + CLOSE_TAG.length))?.[1];
  return opening === undefined ? { spans, lines } : { spans, lines, opening };
}

export const parseMemoryView = (text: string): Span[] | undefined =>
  parseMemoryViewBlocks(text)?.spans;

export function memoryViewOfEntry(entry: EntryRecord): MemoryEntryView | undefined {
  if (!CompactionEntry.is(entry)) return undefined;
  const message = entry.model?.find((item) => item.role === "user");
  if (message?.role !== "user") return undefined;
  const parsed = parseMemoryViewBlocks(contentText(message.content));
  return parsed === undefined ? undefined : { entryId: entry.id, at: message.timestamp, ...parsed };
}

export async function findLatestMemoryView(
  scan: (cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>,
): Promise<MemoryEntryView | undefined> {
  let cursor: Cursor | undefined;
  do {
    const page = await scan(cursor);
    for (const entry of page.items) {
      const view = memoryViewOfEntry(entry);
      if (view !== undefined) return view;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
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

function fold(
  forest: MemoryForest,
  spans: readonly Span[],
  costs: readonly number[],
  initialTotal: number,
  low: number,
): { readonly spans: Span[]; readonly costs: number[]; readonly total: number } {
  const kept: Span[] = [];
  const keptCosts: number[] = [];
  let total = initialTotal;
  let index = 0;
  while (total > low && index < spans.length) {
    kept.push(spans[index] as Span);
    keptCosts.push(costs[index] as number);
    index++;
    while (total > low && kept.length >= 2) {
      const left = kept.at(-2) as Span;
      const right = kept.at(-1) as Span;
      if (!canMerge(left, right)) break;
      const parent = parentOf(left);
      if (forest.node(parent).state !== "ready") break;
      const parentCost = lineCost(forest.line(parent));
      total += parentCost - (keptCosts.pop() as number) - (keptCosts.pop() as number);
      kept.length -= 2;
      kept.push(parent);
      keptCosts.push(parentCost);
    }
  }
  for (; index < spans.length; index++) {
    kept.push(spans[index] as Span);
    keptCosts.push(costs[index] as number);
  }
  return { spans: kept, costs: keptCosts, total };
}

function placeholderTail(
  forest: MemoryForest,
  spans: readonly Span[],
  costs: readonly number[],
  high: number,
): Span[] {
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
  let costs = spans.map((span) => lineCost(forest.line(span)));
  let total = costs.reduce((sum, cost) => sum + cost, 0);
  if (total > budget.high) {
    const folded = fold(forest, spans, costs, total, budget.low);
    spans = folded.spans;
    costs = folded.costs;
    total = folded.total;
    if (total > budget.high) spans = placeholderTail(forest, spans, costs, budget.high);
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
