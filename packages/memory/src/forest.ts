import { formatRange, formatTime } from "./format.ts";
import { childrenOf, endOf, labelOf, type Span } from "./span.ts";
import { estimateTokens, fitTokens, oneLine } from "./text.ts";
import type { MemoryLeaf, MemorySource } from "./types.ts";

export const MAX_NODE_TOKENS = 512;
export const MAX_SUMMARY_TOKENS = 768;
export const PENDING_PREVIEW_TOKENS = 64;

export type StoredSummary = {
  readonly text: string;
  readonly tokens: number;
  readonly at: number;
};

export interface MemorySummaryReader {
  readonly version: number;
  summary(key: string): StoredSummary | undefined;
}

export interface MemoryLeafReader {
  leafCount(): number;
  leaf(id: number): MemoryLeaf | undefined;
}

export type NodeForm = "raw" | "concat" | "summary";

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
  readonly tokens: number;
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

export function nodeLine(node: ForestNode): string {
  if (node.state === "ready") return `${nodeHead(node)} | ${oneLine(node.text)}`;
  if (node.preview !== undefined) return `${nodeHead(node)} | [pending summary] ${node.preview}`;
  return `${nodeHead(node)} | [pending summary; use memory zoom ${labelOf(node.span)} to inspect]`;
}

export const nodeLines = (node: ForestNode): string =>
  node.state === "ready" && node.form === "concat" ? node.text : nodeLine(node);

export const summaryKey = labelOf;

export class MemoryForest {
  readonly #leaves: MemoryLeafReader;
  readonly #summaries: MemorySummaryReader;
  readonly #base: MemoryForest | undefined;
  readonly #ready = new Map<string, ReadyNode>();
  #unready = new Map<string, UnreadyNode>();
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
    const stamp = `${count}:${this.#summaries.version}`;
    if (stamp !== this.#stamp) {
      this.#stamp = stamp;
      this.#unready = new Map();
    }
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

  pendingSpans(isEligible: (span: Span) => boolean = () => true): Span[] {
    const count = this.leafCount();
    const pending: Span[] = [];
    for (let size = 1; size <= count; size *= 2) {
      for (let start = 0; start + size <= count; start += size) {
        const span = { start, size };
        if (this.node(span).state === "pending" && isEligible(span)) pending.push(span);
      }
    }
    return pending;
  }

  #compute(span: Span, count: number): ForestNode {
    const first = endOf(span) <= count ? this.#leaves.leaf(span.start) : undefined;
    const last = first === undefined ? undefined : this.#leaves.leaf(endOf(span) - 1);
    if (first === undefined || last === undefined) {
      return { span, from: first?.at ?? 0, to: first?.at ?? 0, state: "blocked" };
    }
    const base = {
      span,
      from: first.at,
      to: last.at,
      ...(span.size === 1 ? { source: first.source } : {}),
    };
    const summary = this.#summaries.summary(summaryKey(span));
    if (summary !== undefined) {
      return {
        ...base,
        state: "ready",
        form: "summary",
        text: summary.text,
        tokens: summary.tokens,
      };
    }
    if (span.size === 1) {
      const text = oneLine(first.text);
      const tokens = estimateTokens(text);
      return tokens <= MAX_NODE_TOKENS
        ? { ...base, state: "ready", form: "raw", text, tokens }
        : { ...base, state: "pending", preview: fitTokens(text, PENDING_PREVIEW_TOKENS) };
    }
    const [left, right] = childrenOf(span).map((child) => this.node(child)) as [
      ForestNode,
      ForestNode,
    ];
    if (left.state !== "ready" || right.state !== "ready") return { ...base, state: "blocked" };
    const text = `${nodeLines(left)}\n${nodeLines(right)}`;
    const tokens = estimateTokens(text);
    return tokens <= MAX_NODE_TOKENS
      ? { ...base, state: "ready", form: "concat", text, tokens }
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
