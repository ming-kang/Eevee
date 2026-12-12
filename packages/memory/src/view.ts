import { contentText, type UserMessage } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type CompactionSettings,
  DEFAULT_COMPACTION_POLICY,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { type Leaf, sourceOf } from "./leaf.ts";
import {
  canMerge,
  covers,
  endOf,
  isVirtualSpan,
  labelOf,
  leafSpan,
  mergeDue,
  parentOf,
  parseLabel,
  type Span,
  splitSpan,
} from "./span.ts";
import { estimateTokens, fitTokens, oneLine } from "./text.ts";

export const LINE_TOKENS = 160;
export const PENDING_LINE = "(not summarized yet: zoom it)";

export type Budget = {
  readonly min: number;
  readonly max: number;
};

export type RecallBudget = {
  readonly compaction: CompactionSettings | null;
  readonly view: Budget;
};

export type MemoryNodeReader = {
  node(span: Span): string | undefined;
  leaf(index: number): Leaf | undefined;
};

export type MemoryViewStore = MemoryNodeReader & {
  leafCount(): number;
  leavesBefore(entry: number): number;
};

export type MemoryView = {
  readonly spans: readonly Span[];
  readonly lines: readonly string[];
  readonly tokens: number;
};

export const DEFAULT_MEMORY_VIEW_RATIO = 0.1;
export const DEFAULT_WORKER_KEEP_RECENT_RATIO = 0.1;
export const MAX_MEMORY_VIEW_RATIO = 0.85;
export const MAX_WORKER_KEEP_RATIO = 0.85;

// Rendered lines pass through `oneLine`, so closing tags only appear on their own line.
const MEMORY_BLOCK = /(?:^|\n)<memory>\n([\s\S]*?)\n<\/memory>(?:\n|$)/;

export const leafPreview = (leaf: Pick<Leaf, "kind" | "text">): string =>
  fitTokens(oneLine(sourceOf(leaf)), LINE_TOKENS);

/** The leaf's own words as its node line, or undefined when only a model summary fits. */
export function freeLeafLine(leaf: Pick<Leaf, "kind" | "text">): string | undefined {
  const line = oneLine(sourceOf(leaf));
  return estimateTokens(line) <= LINE_TOKENS ? line : undefined;
}

function builtText(store: MemoryNodeReader, span: Span): string | undefined {
  const built = store.node(span);
  if (built !== undefined) return built;
  if (!isVirtualSpan(span)) return undefined;
  const [left, right] = splitSpan(span);
  const leftText = builtText(store, left);
  const rightText = builtText(store, right);
  return leftText === undefined || rightText === undefined
    ? undefined
    : `${leftText}\n${rightText}`;
}

export function spanText(store: MemoryNodeReader, span: Span): string | undefined {
  const built = builtText(store, span);
  if (built !== undefined) return oneLine(built);
  if (span.size !== 1) return undefined;
  const leaf = store.leaf(span.start);
  return leaf && `${PENDING_LINE} ${leafPreview(leaf)}`;
}

export const lineOf = (store: MemoryNodeReader, span: Span): string =>
  `${labelOf(span)}|${spanText(store, span) ?? PENDING_LINE}`;

export function parseMemorySpans(entry: EntryRecord | undefined): Span[] | undefined {
  return parseMemoryLines(entry)?.map(({ span }) => span);
}

export function parseMemoryLines(entry: EntryRecord | undefined) {
  if (entry === undefined || !CompactionEntry.is(entry)) return undefined;
  const text = (entry.model ?? [])
    .filter((message): message is UserMessage => message.role === "user")
    .map((message) => contentText(message.content))
    .join("\n");
  const match = MEMORY_BLOCK.exec(text);
  const body = match?.[1]?.split("\n<opening>\n", 1)[0];
  if (!body) return undefined;
  const lines = [];
  for (const line of body.split("\n")) {
    const bar = line.indexOf("|");
    if (bar === -1) return undefined;
    const span = parseLabel(line.slice(0, bar));
    if (span === undefined) return undefined;
    lines.push({ span, line, text: line.slice(bar + 1) });
  }
  return lines;
}

function fitContextWindow(
  window: number | undefined,
  threshold: number,
): { readonly reserve: number; readonly usable: number } | undefined {
  if (window === undefined || window <= 1) return undefined;
  const minimumReserve = Math.min(
    DEFAULT_COMPACTION_POLICY.reserveTokens,
    Math.max(256, Math.floor(window * 0.25)),
  );
  const reserve = Math.min(window - 1, Math.max(minimumReserve, window - threshold));
  return { reserve, usable: window - reserve };
}

export function effectiveContextTokens(window: number | undefined, threshold: number): number {
  return fitContextWindow(window, threshold)?.usable ?? threshold;
}

export function compactionBudget(
  window: number | undefined,
  threshold: number,
  keepRecentRatio = DEFAULT_WORKER_KEEP_RECENT_RATIO,
): CompactionSettings | null {
  const fitted = fitContextWindow(window, threshold);
  if (fitted === undefined) return null;
  return {
    reserveTokens: fitted.reserve,
    keepRecentTokens: Math.max(
      0,
      Math.min(fitted.usable, Math.round(fitted.usable * keepRecentRatio)),
    ),
  };
}

export function recallBudget(
  window: number | undefined,
  threshold: number,
  memoryViewRatio = DEFAULT_MEMORY_VIEW_RATIO,
): RecallBudget {
  const compaction = compactionBudget(window, threshold, 0);
  const usable = effectiveContextTokens(window, threshold);
  const viewMax = Math.round(usable * memoryViewRatio);
  return {
    compaction,
    view: { min: Math.round(viewMax / 2), max: viewMax },
  };
}

type FoldNode = {
  readonly span: Span;
  readonly size: number;
  prev: FoldNode | undefined;
  next: FoldNode | undefined;
  alive: boolean;
};

type MergeCandidate = {
  readonly due: number;
  readonly left: FoldNode;
  readonly right: FoldNode;
  readonly parent: Span;
};

function isHigherCandidate(a: MergeCandidate, b: MergeCandidate): boolean {
  return a.due !== b.due ? a.due > b.due : a.left.span.start < b.left.span.start;
}

function heapPush(heap: MergeCandidate[], entry: MergeCandidate): void {
  let index = heap.length;
  heap.push(entry);
  while (index > 0) {
    const parent = (index - 1) >> 1;
    const parentEntry = heap[parent] as MergeCandidate;
    if (!isHigherCandidate(entry, parentEntry)) break;
    heap[index] = parentEntry;
    index = parent;
  }
  heap[index] = entry;
}

function heapPop(heap: MergeCandidate[]): MergeCandidate | undefined {
  if (heap.length === 0) return undefined;
  const top = heap[0] as MergeCandidate;
  const last = heap.pop() as MergeCandidate;
  if (heap.length > 0) {
    let index = 0;
    const len = heap.length;
    while (true) {
      const left = index * 2 + 1;
      if (left >= len) break;
      const right = left + 1;
      let best = left;
      if (
        right < len &&
        isHigherCandidate(heap[right] as MergeCandidate, heap[left] as MergeCandidate)
      ) {
        best = right;
      }
      const bestEntry = heap[best] as MergeCandidate;
      if (!isHigherCandidate(bestEntry, last)) break;
      heap[index] = bestEntry;
      index = best;
    }
    heap[index] = last;
  }
  return top;
}

// Fold highest mergeDue first so older large prefixes stay put and preserve prompt cache.
export function fold(
  view: readonly Span[],
  totalLeaves: number,
  budget: Budget,
  sizeOf: (span: Span) => number,
  built: (span: Span) => boolean,
): Span[] {
  if (view.length === 0) return [];
  let head: FoldNode | undefined;
  let prev: FoldNode | undefined;
  let totalSize = 0;
  for (let i = 0; i < view.length; i++) {
    const span = view[i] as Span;
    const size = sizeOf(span);
    totalSize += size;
    const node: FoldNode = { span, size, prev, next: undefined, alive: true };
    if (prev !== undefined) prev.next = node;
    else head = node;
    prev = node;
  }
  if (totalSize <= budget.max) return [...view];

  const heap: MergeCandidate[] = [];
  const consider = (left: FoldNode | undefined, right: FoldNode | undefined): void => {
    if (left === undefined || right === undefined) return;
    if (!canMerge(left.span, right.span)) return;
    const parent = parentOf(left.span);
    if (!built(parent)) return;
    heapPush(heap, { due: mergeDue(parent, totalLeaves), left, right, parent });
  };

  for (let cur = head; cur !== undefined && cur.next !== undefined; cur = cur.next) {
    consider(cur, cur.next);
  }

  while (totalSize > budget.min) {
    let chosen: MergeCandidate | undefined;
    while (heap.length > 0) {
      const top = heapPop(heap) as MergeCandidate;
      if (top.left.alive && top.right.alive && top.left.next === top.right) {
        chosen = top;
        break;
      }
    }
    if (chosen === undefined) break;
    const parentSize = sizeOf(chosen.parent);
    totalSize += parentSize - chosen.left.size - chosen.right.size;
    chosen.left.alive = false;
    chosen.right.alive = false;
    const merged: FoldNode = {
      span: chosen.parent,
      size: parentSize,
      prev: chosen.left.prev,
      next: chosen.right.next,
      alive: true,
    };
    if (merged.prev !== undefined) merged.prev.next = merged;
    else head = merged;
    if (merged.next !== undefined) merged.next.prev = merged;
    consider(merged.prev, merged);
    consider(merged, merged.next);
  }

  const result: Span[] = [];
  for (let cur = head; cur !== undefined; cur = cur.next) {
    result.push(cur.span);
  }
  return result;
}

export function composeView(
  store: MemoryViewStore,
  firstKept: number,
  previousSpans: readonly Span[] | undefined,
  budget: Budget,
): MemoryView {
  const covered = store.leavesBefore(firstKept);
  const previousEnd = previousSpans?.length ? endOf(previousSpans.at(-1) as Span) : 0;
  const kept =
    previousSpans !== undefined &&
    previousSpans.length > 0 &&
    previousEnd <= covered &&
    covers(previousSpans, previousEnd)
      ? previousSpans
      : [];
  const grown = [...kept];
  for (let index = kept.length === 0 ? 0 : previousEnd; index < covered; index++) {
    grown.push(leafSpan(index));
  }
  const lines = new Map<string, string>();
  const sizes = new Map<string, number>();
  const line = (span: Span) => {
    const label = labelOf(span);
    let text = lines.get(label);
    if (text === undefined) {
      text = lineOf(store, span);
      lines.set(label, text);
    }
    return text;
  };
  const sizeOf = (span: Span) => {
    const label = labelOf(span);
    let tokens = sizes.get(label);
    if (tokens === undefined) {
      tokens = estimateTokens(line(span));
      sizes.set(label, tokens);
    }
    return tokens;
  };
  const built = fold(
    grown,
    store.leafCount(),
    budget,
    sizeOf,
    (span) => builtText(store, span) !== undefined,
  );
  const spans = fold(built, store.leafCount(), budget, sizeOf, () => true);
  const rendered: string[] = [];
  let tokens = 0;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i] as Span;
    rendered.push(line(span));
    tokens += sizeOf(span);
  }
  return { spans, lines: rendered, tokens };
}
