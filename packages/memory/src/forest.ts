import type { MemoryNodeForm } from "@eevee/protocol";
import { formatRange, formatTime } from "./format.ts";
import { childrenOf, endOf, labelOf, type Span } from "./span.ts";
import { estimateTokens, fitTokens, oneLine } from "./text.ts";
import type { MemoryLeaf, MemorySource } from "./types.ts";

export const MAX_NODE_TOKENS = 512;
export const MAX_SUMMARY_TOKENS = 768;
export const PENDING_PREVIEW_TOKENS = 64;

export interface MemorySummaryReader {
  readonly version: number;
  summary(key: string): string | undefined;
}

export interface MemoryLeafReader {
  leafCount(): number;
  leaf(id: number): MemoryLeaf | undefined;
}

export type NodeForm = MemoryNodeForm;

type NodeBase = {
  readonly span: Span;
  readonly from: number;
  readonly to: number;
  readonly source?: MemorySource;
};

export type ReadyNode = NodeBase & {
  readonly state: "ready";
  readonly form: NodeForm;
  readonly text: string;
};

export type UnreadyNode = NodeBase & {
  readonly state: "pending" | "blocked";
  readonly preview?: string;
};

export type ForestNode = ReadyNode | UnreadyNode;

export const nodeHead = (node: ForestNode): string =>
  node.span.size === 1
    ? `${labelOf(node.span)} ${formatTime(node.from)}${node.source === undefined ? "" : ` ${node.source}`}`
    : `${labelOf(node.span)} ${formatRange(node.from, node.to)}`;

export function nodeBody(node: ForestNode): string {
  if (node.state === "ready") return oneLine(node.text);
  if (node.preview !== undefined) return `[pending summary] ${node.preview}`;
  return `[pending summary; use memory zoom ${labelOf(node.span)} to inspect]`;
}

export const nodeLine = (node: ForestNode): string => `${nodeHead(node)} | ${nodeBody(node)}`;

export const nodeLines = (node: ForestNode): string =>
  node.state === "ready" && node.form === "concat" ? node.text : nodeLine(node);

export const summaryKey = labelOf;

export class MemoryForest {
  readonly #leaves: MemoryLeafReader;
  readonly #summaries: MemorySummaryReader;
  readonly #base: MemoryForest | undefined;
  readonly #ready = new Map<string, ReadyNode>();
  #unready = new Map<string, UnreadyNode>();
  #pendingCache: readonly Span[] | undefined;
  #stamp = "";

  constructor(leaves: MemoryLeafReader, summaries: MemorySummaryReader, base?: MemoryForest) {
    this.#leaves = leaves;
    this.#summaries = summaries;
    this.#base = base;
  }

  leafCount(): number {
    return this.#leaves.leafCount();
  }

  leaf(id: number): MemoryLeaf | undefined {
    return this.#leaves.leaf(id);
  }

  overlay(extra: MemoryLeaf | undefined): MemoryForest {
    if (extra === undefined) return this;
    const base = this.#leaves;
    return new MemoryForest(
      {
        leafCount: () => Math.max(base.leafCount(), extra.id + 1),
        leaf: (id) => (id === extra.id ? extra : base.leaf(id)),
      },
      this.#summaries,
      this,
    );
  }

  node(span: Span): ForestNode {
    const count = this.leafCount();
    if (this.#base !== undefined && endOf(span) <= this.#base.leafCount())
      return this.#base.node(span);
    const key = labelOf(span);
    const ready = this.#ready.get(key);
    if (ready !== undefined) return ready;
    this.#syncStamp(count);
    const unready = this.#unready.get(key);
    if (unready !== undefined) return unready;
    const node = this.#compute(span, count);
    if (node.state === "ready") this.#ready.set(key, node);
    else this.#unready.set(key, node);
    return node;
  }

  line(span: Span): string {
    return nodeLine(this.node(span));
  }

  pendingCount(): number {
    return this.#pendingList().length;
  }

  pendingSpans(isEligible?: (span: Span) => boolean): Span[] {
    const list = this.#pendingList();
    return isEligible === undefined ? [...list] : list.filter(isEligible);
  }

  #syncStamp(count: number): void {
    const stamp = `${count}:${this.#summaries.version}`;
    if (stamp === this.#stamp) return;
    this.#stamp = stamp;
    this.#unready = new Map();
    this.#pendingCache = undefined;
  }

  #pendingList(): readonly Span[] {
    const count = this.leafCount();
    this.#syncStamp(count);
    if (this.#pendingCache !== undefined) return this.#pendingCache;
    const pending: Span[] = [];
    let readyStarts = new Set<number>();
    for (let start = 0; start < count; start++) {
      const span = { start, size: 1 };
      const state = this.node(span).state;
      if (state === "ready") readyStarts.add(start);
      else if (state === "pending") pending.push(span);
    }
    for (let size = 2; size <= count && readyStarts.size >= 2; size *= 2) {
      const half = size / 2;
      const nextReady = new Set<number>();
      for (const start of readyStarts) {
        if (start % size !== 0 || !readyStarts.has(start + half)) continue;
        const span = { start, size };
        const state = this.node(span).state;
        if (state === "ready") nextReady.add(start);
        else if (state === "pending") pending.push(span);
      }
      readyStarts = nextReady;
    }
    this.#pendingCache = pending;
    return pending;
  }

  #compute(span: Span, count: number): ForestNode {
    if (endOf(span) > count) return { span, from: 0, to: 0, state: "blocked" };
    if (span.size === 1) {
      const leaf = this.#leaves.leaf(span.start);
      if (leaf === undefined) return { span, from: 0, to: 0, state: "blocked" };
      const base = { span, from: leaf.at, to: leaf.at, source: leaf.source };
      const summary = this.#summaries.summary(summaryKey(span));
      if (summary !== undefined) return { ...base, state: "ready", form: "summary", text: summary };
      const text = oneLine(leaf.text);
      return estimateTokens(text) <= MAX_NODE_TOKENS
        ? { ...base, state: "ready", form: "raw", text }
        : { ...base, state: "pending", preview: fitTokens(text, PENDING_PREVIEW_TOKENS) };
    }
    const summary = this.#summaries.summary(summaryKey(span));
    if (summary !== undefined) {
      const first = this.#leaves.leaf(span.start);
      const last = first === undefined ? undefined : this.#leaves.leaf(endOf(span) - 1);
      if (first === undefined || last === undefined) {
        return { span, from: first?.at ?? 0, to: first?.at ?? 0, state: "blocked" };
      }
      return { span, from: first.at, to: last.at, state: "ready", form: "summary", text: summary };
    }
    const [left, right] = childrenOf(span).map((child) => this.node(child)) as [
      ForestNode,
      ForestNode,
    ];
    const base = { span, from: left.from, to: right.to };
    if (left.state !== "ready" || right.state !== "ready") return { ...base, state: "blocked" };
    const text = `${nodeLines(left)}\n${nodeLines(right)}`;
    return estimateTokens(text) <= MAX_NODE_TOKENS
      ? { ...base, state: "ready", form: "concat", text }
      : { ...base, state: "pending" };
  }
}

export function storeLeafReader(store: {
  status(): { leafCount: number };
  getLeaf(id: number): MemoryLeaf | undefined;
}): MemoryLeafReader {
  return { leafCount: () => store.status().leafCount, leaf: (id) => store.getLeaf(id) };
}

export const NO_SUMMARIES: MemorySummaryReader = { version: 0, summary: () => undefined };
