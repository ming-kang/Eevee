import type { QuoteContext } from "@eevee/protocol";
import { intersects, type PreviewRange } from "./preview-focus.ts";

const CONTEXT_CHARS = 32;
const IN_RANGE_SCORE = 24;
const MAX_OCCURRENCES = 1000;

export type LocatedQuote = {
  readonly excerpt: string;
  readonly start?: number;
  readonly end?: number;
  readonly context?: QuoteContext;
};

const squash = (text: string) => text.replace(/\s+/g, "");

function sharedLength(a: string, b: string) {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length += 1;
  return length;
}

const reversed = (text: string) => Array.from(text).reverse().join("");

export function bestOccurrence(
  text: string,
  quote: LocatedQuote,
  linesAt: (index: number) => PreviewRange | undefined,
): { from: number; to: number } | undefined {
  const needle = squash(quote.excerpt);
  if (!needle) return;
  const before = reversed(squash(quote.context?.before ?? ""));
  const after = squash(quote.context?.after ?? "");
  const range =
    quote.start === undefined
      ? undefined
      : { start: quote.start, end: Math.max(quote.start, quote.end ?? quote.start) };
  let best: { from: number; to: number; score: number } | undefined;
  let from = text.indexOf(needle);
  for (let seen = 0; from >= 0 && seen < MAX_OCCURRENCES; seen += 1) {
    const to = from + needle.length;
    const lines = range && linesAt(from);
    const score =
      sharedLength(before, reversed(text.slice(Math.max(0, from - before.length * 2), from))) +
      sharedLength(after, text.slice(to, to + after.length)) +
      (lines && intersects(lines, range) ? IN_RANGE_SCORE : 0);
    if (!best || score > best.score) best = { from, to, score };
    from = text.indexOf(needle, from + 1);
  }
  return best && { from: best.from, to: best.to };
}

function linesOf(element: Element | null | undefined): PreviewRange | undefined {
  const lines = /^(\d+)-(\d+)$/.exec(element?.getAttribute("data-lines") ?? "");
  return lines ? { start: Number(lines[1]), end: Number(lines[2]) } : undefined;
}

const blockOf = (node: Node) =>
  (node instanceof Element ? node : node.parentElement)?.closest("[data-lines]");

type TextSpan = { readonly node: Text; readonly from: number };

export function readDocumentText(root: HTMLElement) {
  const spans: TextSpan[] = [];
  const parts: string[] = [];
  let length = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const part = squash((node as Text).data);
    if (!part) continue;
    spans.push({ node: node as Text, from: length });
    parts.push(part);
    length += part.length;
  }
  const text = parts.join("");

  function spanAt(index: number) {
    let low = 0;
    let high = spans.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((spans[middle]?.from ?? 0) <= index) low = middle;
      else high = middle - 1;
    }
    return spans[low];
  }

  function pointAt(index: number) {
    const span = spanAt(index);
    if (!span) return;
    let left = index - span.from;
    const { data } = span.node;
    for (let offset = 0; offset < data.length; offset += 1) {
      if (/\s/.test(data[offset] ?? "")) continue;
      if (left === 0) return { node: span.node, offset };
      left -= 1;
    }
  }

  return {
    find(quote: LocatedQuote): Range | undefined {
      const found = bestOccurrence(text, quote, (index) => {
        const span = spanAt(index);
        return span && linesOf(blockOf(span.node));
      });
      const start = found && pointAt(found.from);
      const end = found && pointAt(found.to - 1);
      if (!start || !end || !start.node.isConnected || !end.node.isConnected) return;
      const range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset + 1);
      return range;
    },
  };
}

export function renderedSource(range: Range) {
  const first = blockOf(range.startContainer);
  const last = blockOf(range.endContainer) ?? first;
  const start = linesOf(first)?.start;
  const end = linesOf(last)?.end;
  if (!first || !last || start === undefined || end === undefined) return;
  const before = document.createRange();
  before.selectNodeContents(first);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.selectNodeContents(last);
  after.setStart(range.endContainer, range.endOffset);
  return {
    start,
    end: Math.max(start, end),
    context: {
      before: before.toString().slice(-CONTEXT_CHARS),
      after: after.toString().slice(0, CONTEXT_CHARS),
    },
  };
}
