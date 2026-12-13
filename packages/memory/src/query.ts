import { type ForestNode, type MemoryForest, nodeLine } from "./forest.ts";
import { formatTime, parseTimeBound } from "./format.ts";
import { alignedCover, childrenOf, endOf, labelOf, parseLabel, type Span } from "./span.ts";
import { estimateTokens, fitTokens, oneLine, prefixWithinTokens } from "./text.ts";
import {
  MEMORY_SOURCES,
  type MemoryLeaf,
  type MemoryLeafStore,
  type MemoryOrder,
  type MemoryReportRef,
  type MemorySource,
} from "./types.ts";

export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;
export const ZOOM_BUDGET_TOKENS = 2000;
export const ZOOM_MAX_AROUND = 10;
const SNIPPET_LEAD = 40;
const SNIPPET_LENGTH = 200;
const MAX_MATCHES_PER_HIT = 20;
const AROUND_PREVIEW_TOKENS = 60;

export type MemoryQueryErrorCode = "not_ready" | "invalid_request" | "not_found";

export class MemoryQueryError extends Error {
  readonly code: MemoryQueryErrorCode;

  constructor(code: MemoryQueryErrorCode, message: string) {
    super(message);
    this.name = "MemoryQueryError";
    this.code = code;
  }
}

export const MEMORY_NOT_READY =
  "Memory is still being rebuilt from the Router history; try again shortly.";

export type MemoryLeafRefs = {
  readonly ticketIds: string[];
  readonly inboxId?: string;
  readonly report?: MemoryReportRef;
};

export type MemorySearchInput = {
  readonly query?: string;
  readonly sources?: readonly MemorySource[];
  readonly ticketId?: string;
  readonly since?: string;
  readonly until?: string;
  readonly order?: MemoryOrder;
  readonly limit?: number;
  readonly cursor?: number;
};

export type MemoryMatch = [start: number, end: number];

export type MemorySearchHit = MemoryLeafRefs & {
  readonly leafId: number;
  readonly at: number;
  readonly source: MemorySource;
  readonly length: number;
  readonly snippet: string;
  readonly snippetStart: number;
  readonly matches: MemoryMatch[];
};

export type MemorySearchResult = {
  readonly hits: MemorySearchHit[];
  readonly nextCursor?: number;
};

export type MemoryZoomInput = {
  readonly span: string;
  readonly around?: number;
  readonly offset?: number;
};

export type MemoryLeafPreview = {
  readonly leafId: number;
  readonly at: number;
  readonly source: MemorySource;
  readonly preview: string;
};

export type MemoryLeafPage = MemoryLeafRefs & {
  readonly leafId: number;
  readonly at: number;
  readonly source: MemorySource;
  readonly text: string;
  readonly offset: number;
  readonly length: number;
  readonly nextOffset?: number;
};

export type MemoryZoomNode = {
  readonly span: string;
  readonly from: number;
  readonly to: number;
  readonly source?: MemorySource;
  readonly state: ForestNode["state"];
  readonly form?: "raw" | "concat" | "summary";
  readonly line: string;
};

export type MemoryZoomResult =
  | {
      readonly kind: "leaf";
      readonly leaf: MemoryLeafPage;
      readonly before: MemoryLeafPreview[];
      readonly after: MemoryLeafPreview[];
    }
  | { readonly kind: "branch"; readonly span: string; readonly nodes: MemoryZoomNode[] };

type Folded = { readonly text: string; readonly starts: number[]; readonly ends: number[] };

function fold(text: string): Folded {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const char of text) {
    const lower = char.toLowerCase();
    for (let i = 0; i < lower.length; i++) {
      starts.push(offset);
      ends.push(offset + char.length);
    }
    folded += lower;
    offset += char.length;
  }
  return { text: folded, starts, ends };
}

function termsOf(query: string | undefined): string[] {
  if (query === undefined) return [];
  return [...new Set(query.split(/\s+/).filter((term) => term !== ""))].map((term) =>
    term.toLowerCase(),
  );
}

function findMatches(folded: Folded, term: string): MemoryMatch[] {
  const matches: MemoryMatch[] = [];
  let index = folded.text.indexOf(term);
  while (index !== -1) {
    const start = folded.starts[index] ?? 0;
    const end = folded.ends[index + term.length - 1] ?? start;
    matches.push([start, end]);
    index = folded.text.indexOf(term, index + term.length);
  }
  return matches;
}

function mergeMatches(matches: MemoryMatch[]): MemoryMatch[] {
  const sorted = [...matches].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const isLowSurrogate = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

function snippetOf(text: string, first: MemoryMatch | undefined): { start: number; text: string } {
  let start = Math.max(0, (first?.[0] ?? 0) - SNIPPET_LEAD);
  if (start > 0 && isLowSurrogate(text, start)) start--;
  let end = Math.min(text.length, start + SNIPPET_LENGTH);
  if (end < text.length && isLowSurrogate(text, end)) end++;
  return { start, text: text.slice(start, end) };
}

export const refsOf = (leaf: MemoryLeaf): MemoryLeafRefs => ({
  ticketIds: [...leaf.ticketIds],
  ...(leaf.inboxId === undefined ? {} : { inboxId: leaf.inboxId }),
  ...(leaf.report === undefined ? {} : { report: leaf.report }),
});

function refsText(leaf: MemoryLeaf): string {
  return [...leaf.ticketIds, ...(leaf.inboxId === undefined ? [] : [leaf.inboxId])]
    .join(" ")
    .toLowerCase();
}

function boundOf(value: string | undefined, edge: "since" | "until"): number | undefined {
  if (value === undefined) return undefined;
  const bound = parseTimeBound(value, edge);
  if (bound === undefined) {
    throw new MemoryQueryError(
      "invalid_request",
      `${edge} "${value}" must be a YYYY-MM-DD date or an ISO-8601 timestamp.`,
    );
  }
  return bound;
}

function assertReady(store: MemoryLeafStore): void {
  if (!store.status().ready) throw new MemoryQueryError("not_ready", MEMORY_NOT_READY);
}

export function searchMemory(store: MemoryLeafStore, input: MemorySearchInput): MemorySearchResult {
  assertReady(store);
  const since = boundOf(input.since, "since");
  const until = boundOf(input.until, "until");
  if (since !== undefined && until !== undefined && since > until) {
    throw new MemoryQueryError("invalid_request", "since must not be later than until.");
  }
  const sources = input.sources?.filter((source) => MEMORY_SOURCES.includes(source));
  const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, input.limit ?? SEARCH_DEFAULT_LIMIT));
  const order = input.order ?? "newest";
  const terms = termsOf(input.query);
  const hits: MemorySearchHit[] = [];
  let nextCursor: number | undefined;
  for (const leaf of store.scanLeaves({
    order,
    ...(sources === undefined || sources.length === 0 ? {} : { sources }),
    ...(input.ticketId === undefined ? {} : { ticketId: input.ticketId }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  })) {
    const folded = terms.length === 0 ? undefined : fold(leaf.text);
    const refs = terms.length === 0 ? "" : refsText(leaf);
    const found: MemoryMatch[] = [];
    let matched = true;
    for (const term of terms) {
      const inText = folded === undefined ? [] : findMatches(folded, term);
      if (inText.length === 0 && !refs.includes(term)) {
        matched = false;
        break;
      }
      found.push(...inText);
    }
    if (!matched) continue;
    if (hits.length === limit) {
      nextCursor = hits.at(-1)?.leafId;
      break;
    }
    const matches = mergeMatches(found).slice(0, MAX_MATCHES_PER_HIT);
    const snippet = snippetOf(leaf.text, matches[0]);
    hits.push({
      leafId: leaf.id,
      at: leaf.at,
      source: leaf.source,
      ...refsOf(leaf),
      length: leaf.text.length,
      snippet: snippet.text,
      snippetStart: snippet.start,
      matches,
    });
  }
  return nextCursor === undefined ? { hits } : { hits, nextCursor };
}

function previewOf(leaf: MemoryLeaf): MemoryLeafPreview {
  return {
    leafId: leaf.id,
    at: leaf.at,
    source: leaf.source,
    preview: fitTokens(oneLine(leaf.text), AROUND_PREVIEW_TOKENS),
  };
}

export function parseSpan(label: string, leafCount: number): Span {
  const span = parseLabel(label);
  if (span === undefined) {
    throw new MemoryQueryError(
      "invalid_request",
      `span "${label}" must be an aligned node such as 8+2 or 15 (start divisible by a power-of-two size).`,
    );
  }
  if (endOf(span) > leafCount) {
    throw new MemoryQueryError(
      "invalid_request",
      `span ${labelOf(span)} reaches past the ${leafCount} recorded leaves.`,
    );
  }
  return span;
}

export function zoomNode(node: ForestNode): MemoryZoomNode {
  return {
    span: labelOf(node.span),
    from: node.from,
    to: node.to,
    ...(node.source === undefined ? {} : { source: node.source }),
    state: node.state,
    ...(node.state === "ready" ? { form: node.form } : {}),
    line: nodeLine(node),
  };
}

export const topNodes = (forest: MemoryForest, count: number): MemoryZoomNode[] =>
  alignedCover(0, count).map((span) => zoomNode(forest.node(span)));

export function expandBranch(
  forest: MemoryForest,
  span: Span,
  budget = ZOOM_BUDGET_TOKENS,
): ForestNode[] {
  let frontier = [forest.node(span)];
  const cost = (nodes: readonly ForestNode[]) =>
    nodes.reduce((total, node) => total + estimateTokens(nodeLine(node)) + 1, 0);
  for (;;) {
    let pick: number | undefined;
    frontier.forEach((node, index) => {
      if (node.span.size === 1) return;
      const best = pick === undefined ? undefined : frontier[pick];
      if (
        best === undefined ||
        node.span.size > best.span.size ||
        (node.span.size === best.span.size && node.state !== "ready" && best.state === "ready")
      )
        pick = index;
    });
    if (pick === undefined) return frontier;
    const target = frontier[pick] as ForestNode;
    const expanded = [
      ...frontier.slice(0, pick),
      ...childrenOf(target.span).map((child) => forest.node(child)),
      ...frontier.slice(pick + 1),
    ];
    if (cost(expanded) > budget) return frontier;
    frontier = expanded;
  }
}

export function zoomMemory(
  store: MemoryLeafStore,
  forest: MemoryForest,
  input: MemoryZoomInput,
): MemoryZoomResult {
  assertReady(store);
  const span = parseSpan(input.span, store.status().leafCount);
  if (span.size > 1) {
    return {
      kind: "branch",
      span: labelOf(span),
      nodes: expandBranch(forest, span).map(zoomNode),
    };
  }
  const leaf = store.getLeaf(span.start);
  if (leaf === undefined) throw new MemoryQueryError("not_ready", MEMORY_NOT_READY);
  const offset = Math.min(Math.max(0, input.offset ?? 0), leaf.text.length);
  const end = Math.max(
    prefixWithinTokens(leaf.text, ZOOM_BUDGET_TOKENS, offset),
    Math.min(leaf.text.length, offset + 1),
  );
  const around = Math.min(ZOOM_MAX_AROUND, Math.max(0, input.around ?? 0));
  return {
    kind: "leaf",
    leaf: {
      leafId: leaf.id,
      at: leaf.at,
      source: leaf.source,
      ...refsOf(leaf),
      text: leaf.text.slice(offset, end),
      offset,
      length: leaf.text.length,
      ...(end < leaf.text.length ? { nextOffset: end } : {}),
    },
    before: store.getLeaves(leaf.id - around, Math.min(around, leaf.id)).map(previewOf),
    after: around === 0 ? [] : store.getLeaves(leaf.id + 1, around).map(previewOf),
  };
}

function refsLabel(refs: MemoryLeafRefs): string {
  const parts = [
    ...refs.ticketIds,
    ...(refs.inboxId === undefined ? [] : [refs.inboxId]),
    ...(refs.report === undefined ? [] : [`[${refs.report.status}]`]),
  ];
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

function previewLine(preview: MemoryLeafPreview): string {
  return `${preview.leafId} ${formatTime(preview.at)} ${preview.source} | ${preview.preview}`;
}

export function formatSearchResult(result: MemorySearchResult): string {
  if (result.hits.length === 0) return "No matching leaves.";
  const lines = result.hits.map((hit) => {
    const lead = hit.snippetStart > 0 ? "…" : "";
    const tail = hit.snippetStart + hit.snippet.length < hit.length ? "…" : "";
    return `${hit.leafId} ${formatTime(hit.at)} ${hit.source}${refsLabel(hit)} | ${lead}${oneLine(hit.snippet)}${tail}`;
  });
  if (result.nextCursor !== undefined)
    lines.push(`More hits: search again with cursor=${result.nextCursor}.`);
  return lines.join("\n");
}

export function formatZoomResult(result: MemoryZoomResult): string {
  if (result.kind === "branch") return result.nodes.map((node) => node.line).join("\n");
  const { leaf } = result;
  const lines: string[] = [];
  if (result.before.length > 0) lines.push("Before:", ...result.before.map(previewLine), "");
  lines.push(`${leaf.leafId} ${formatTime(leaf.at)} ${leaf.source}${refsLabel(leaf)}`, "");
  lines.push(
    leaf.offset > 0 ? `[…from offset ${leaf.offset} of ${leaf.length}]\n${leaf.text}` : leaf.text,
  );
  if (leaf.nextOffset !== undefined)
    lines.push("", `[Continues; zoom ${leaf.leafId} with offset=${leaf.nextOffset}.]`);
  if (result.after.length > 0) lines.push("", "After:", ...result.after.map(previewLine));
  return lines.join("\n");
}
