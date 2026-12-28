import type { QuoteContext } from "@eevee/protocol";
import { type RefObject, useEffect, useState } from "react";
import type { TicketQuoteFocus } from "./board.ts";
import type { QuoteAnchor } from "./quote.ts";

type TicketQuoteAnchor = Extract<QuoteAnchor, { kind: "ticket" }>;

export const TICKET_CONTEXT_CHARS = 32;
const MAX_OCCURRENCES = 1000;
const HIGHLIGHT_NAME = "eevee-focus";
const SPACE_RUN = /\s+/g;
const SPACE_CHAR = /\s/;

const normalizeQuoteText = (text: string) => text.replace(SPACE_RUN, " ");

export function ticketQuoteFocus(
  anchor: TicketQuoteAnchor,
  excerpt?: string,
): TicketQuoteFocus | undefined {
  const text = excerpt?.trim();
  if (anchor.revision === undefined || anchor.context === undefined || !text) return undefined;
  return {
    excerpt: text,
    context: anchor.context,
    revision: anchor.revision,
  };
}

export function ticketQuoteContext(beforeText: string, afterText: string): QuoteContext {
  const before = Array.from(normalizeQuoteText(beforeText));
  const after = Array.from(normalizeQuoteText(afterText));
  return {
    before: before.slice(Math.max(0, before.length - TICKET_CONTEXT_CHARS)).join(""),
    after: after.slice(0, TICKET_CONTEXT_CHARS).join(""),
  };
}

function contextMatches(
  haystack: string,
  found: { from: number; to: number },
  before: string,
  after: string,
): boolean {
  const beforeOk = before
    ? haystack.slice(Math.max(0, found.from - before.length), found.from) === before
    : found.from === 0;
  const afterOk = after
    ? haystack.slice(found.to, found.to + after.length) === after
    : found.to === haystack.length;
  return beforeOk && afterOk;
}

function locateNormalized(
  haystack: string,
  quote: Pick<TicketQuoteFocus, "excerpt" | "context">,
): { from: number; to: number } | undefined {
  const needle = normalizeQuoteText(quote.excerpt).trim();
  if (!needle) return undefined;
  const before = normalizeQuoteText(quote.context.before);
  const after = normalizeQuoteText(quote.context.after);
  const occurrences: { from: number; to: number }[] = [];
  for (
    let from = haystack.indexOf(needle);
    from >= 0 && occurrences.length <= MAX_OCCURRENCES;
    from = haystack.indexOf(needle, from + 1)
  ) {
    occurrences.push({ from, to: from + needle.length });
  }
  if (!occurrences.length || occurrences.length > MAX_OCCURRENCES) return undefined;
  const matching = occurrences.filter((found) => contextMatches(haystack, found, before, after));
  return matching.length === 1 ? matching[0] : undefined;
}

// Returned offsets index the whitespace-collapsed text (runs of whitespace become one space).
export function locateTicketQuote(
  text: string,
  quote: Pick<TicketQuoteFocus, "excerpt" | "context">,
): { from: number; to: number } | undefined {
  return locateNormalized(normalizeQuoteText(text), quote);
}

export function ticketSelectionContext(range: Range, root: HTMLElement): QuoteContext {
  const before = document.createRange();
  before.selectNodeContents(root);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.selectNodeContents(root);
  after.setStart(range.endContainer, range.endOffset);
  return ticketQuoteContext(before.toString(), after.toString());
}

function readNormalizedText(root: HTMLElement) {
  const points: { node: Text; start: number; end: number }[] = [];
  const parts: string[] = [];
  let inSpace = false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue;
    const { data } = node;
    for (let i = 0; i < data.length; ) {
      const unit = data[i] ?? "";
      if (SPACE_CHAR.test(unit)) {
        if (!inSpace) {
          inSpace = true;
          parts.push(" ");
          points.push({ node, start: i, end: i + 1 });
        }
        i += 1;
        continue;
      }
      inSpace = false;
      const codePoint = data.codePointAt(i) ?? 0;
      const width = codePoint > 0xffff ? 2 : 1;
      const token = data.slice(i, i + width);
      parts.push(token);
      for (let k = 0; k < width; k++) points.push({ node, start: i, end: i + width });
      i += width;
    }
  }
  return { text: parts.join(""), points };
}

export function findTicketQuoteRange(
  root: HTMLElement,
  focus: Pick<TicketQuoteFocus, "excerpt" | "context">,
): Range | undefined {
  const { text, points } = readNormalizedText(root);
  const found = locateNormalized(text, focus);
  if (!found) return undefined;
  const start = points[found.from];
  const end = points[found.to - 1];
  if (!start || !end || !root.contains(start.node) || !root.contains(end.node)) return undefined;
  const range = document.createRange();
  range.setStart(start.node, start.start);
  range.setEnd(end.node, end.end);
  return range;
}

export function useTicketQuoteHighlight(
  scope: RefObject<HTMLElement | null>,
  focus: TicketQuoteFocus | undefined,
  body: string | undefined,
): TicketQuoteFocus | undefined {
  const [missed, setMissed] = useState<TicketQuoteFocus>();
  useEffect(() => {
    if (!focus || body === undefined) {
      setMissed((current) => (current === undefined ? current : undefined));
      return;
    }
    const root = scope.current;
    if (!root || !body.trim()) {
      setMissed(focus);
      return;
    }
    const canHighlight =
      typeof Highlight !== "undefined" && typeof CSS !== "undefined" && Boolean(CSS.highlights);
    let cancelled = false;
    let request: number | undefined;
    let painted: Highlight | undefined;
    const clearPaint = () => {
      if (painted && typeof CSS !== "undefined" && CSS.highlights?.get(HIGHLIGHT_NAME) === painted)
        CSS.highlights.delete(HIGHLIGHT_NAME);
      painted = undefined;
    };
    const apply = (scroll: boolean) => {
      request = undefined;
      if (cancelled || !root.isConnected) return;
      const range = findTicketQuoteRange(root, focus);
      clearPaint();
      if (range && canHighlight) {
        painted = new Highlight(range);
        CSS.highlights.set(HIGHLIGHT_NAME, painted);
      }
      if (range && scroll)
        range.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" });
      setMissed((current) =>
        range ? (current === undefined ? current : undefined) : current === focus ? current : focus,
      );
    };
    const schedule = () => {
      if (request === undefined) request = requestAnimationFrame(() => apply(false));
    };
    apply(true);
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    schedule();
    return () => {
      cancelled = true;
      if (request !== undefined) cancelAnimationFrame(request);
      observer.disconnect();
      clearPaint();
    };
  }, [scope, focus, body]);
  return focus && missed === focus ? missed : undefined;
}
