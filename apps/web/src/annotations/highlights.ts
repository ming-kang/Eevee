import type { Annotation, ProjectId } from "@eevee/protocol";
import { sourceRoute } from "../lib/annotation-route.ts";
import type { RouteState } from "../route.ts";

export type ChunkSpan = {
  startChunk: number;
  startOffset: number;
  endChunk: number;
  endOffset: number;
};

export function findUniqueIndex(text: string, excerpt: string): number {
  if (!excerpt.trim()) return -1;
  const index = text.indexOf(excerpt);
  if (index < 0 || text.lastIndexOf(excerpt) !== index) return -1;
  return index;
}

export function locateInChunks(chunks: readonly string[], excerpt: string): ChunkSpan | undefined {
  const start = findUniqueIndex(chunks.join(""), excerpt);
  if (start < 0) return undefined;
  const end = start + excerpt.length;
  const offsets: number[] = [];
  let total = 0;
  for (const chunk of chunks) {
    offsets.push(total);
    total += chunk.length;
  }
  const startChunk = chunks.findIndex(
    (chunk, i) => chunk.length > 0 && (offsets[i] ?? 0) + chunk.length > start,
  );
  if (startChunk < 0) return undefined;
  const endChunk = chunks.findIndex(
    (chunk, i) =>
      chunk.length > 0 && (offsets[i] ?? 0) < end && (offsets[i] ?? 0) + chunk.length >= end,
  );
  if (endChunk < startChunk) return undefined;
  return {
    startChunk,
    startOffset: start - (offsets[startChunk] ?? 0),
    endChunk,
    endOffset: end - (offsets[endChunk] ?? 0),
  };
}

export function pointInRects(
  x: number,
  y: number,
  rects: Iterable<{ left: number; top: number; right: number; bottom: number }>,
): boolean {
  for (const rect of rects) {
    if (rect.right <= rect.left) continue;
    if (x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top - 2 && y <= rect.bottom + 2)
      return true;
  }
  return false;
}

export const DRAFT_HIGHLIGHT_NAME = "an-draft-quotes";
export const ACTIVE_HIGHLIGHT_NAME = "an-active-quote";

export type HighlightEntry = {
  key: number;
  item: Annotation;
  range: Range;
};

function supported() {
  return typeof Highlight !== "undefined" && typeof CSS !== "undefined" && !!CSS.highlights;
}

function visibleTextNodes(root: Node): Text[] {
  const doc = root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (typeof Text !== "undefined" && !(node instanceof Text)) return NodeFilter.FILTER_REJECT;
      const value = (node as Text).data;
      if (!value) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent || parent.closest("[data-an-overlay],script,style,[aria-hidden='true']"))
        return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const out: Text[] = [];
  while (walker.nextNode()) out.push(walker.currentNode as Text);
  return out;
}

function buildDomRange(root: Element, excerpt: string): Range | undefined {
  const nodes = visibleTextNodes(root);
  const span = locateInChunks(
    nodes.map((n) => n.data),
    excerpt,
  );
  if (!span) return undefined;
  const startNode = nodes[span.startChunk];
  const endNode = nodes[span.endChunk];
  if (!startNode || !endNode) return undefined;
  try {
    const range = root.ownerDocument.createRange();
    range.setStart(startNode, span.startOffset);
    range.setEnd(endNode, span.endOffset);
    return range;
  } catch {
    return undefined;
  }
}

export function rangeStillMatches(range: Range, excerpt: string): boolean {
  try {
    const container = range.commonAncestorContainer;
    if (!container || container.isConnected === false) return false;
    return range.toString().replace(/\s+/g, " ").trim() === excerpt.replace(/\s+/g, " ").trim();
  } catch {
    return false;
  }
}

type ReadingRoute = Pick<RouteState, "view" | "ticketId" | "workerId" | "path" | "ws">;

export function highlightScope(item: Annotation, projectId: ProjectId, route: ReadingRoute) {
  const source = item.source;
  const link = sourceRoute(projectId, item);
  if (!source || !link) return;
  if (link.view === "ticket") {
    if (
      route.view !== "ticket" ||
      route.ticketId !== link.ticketId ||
      route.workerId !== link.workerId
    )
      return;
    if (source.kind === "ticket") return ".td-prose";
    if (link.entry) return `.ct-session[data-agent="worker"] [data-ct-quote="${link.entry}"]`;
  }
  if (
    link.view === "file" &&
    route.view === "file" &&
    route.path === link.path &&
    route.ws === link.ws
  )
    return '.fp-prose, .fp-large, [data-rich-text], .rich-view[role="document"]';
  if (link.view !== "board" || !link.entry || source.kind !== "message") return;
  if (route.view === "history")
    return `.hs-context [data-entry-id="${link.entry}"][data-conversation-id="${source.conversationId}"]`;
  if (route.view === "board")
    return `.ct-session[data-agent="router"] [data-ct-quote="${link.entry}"]`;
}

export function findDomDraftRange(
  item: Annotation,
  projectId: ProjectId,
  route: ReadingRoute,
): Range | undefined {
  const excerpt = item.excerpt?.trim();
  if (!excerpt || typeof document === "undefined") return;
  const selector = highlightScope(item, projectId, route);
  if (!selector) return;
  const scopes = Array.from(document.querySelectorAll(selector)).filter(
    (el) => !el.closest("[hidden], [data-an-overlay], dialog"),
  );
  const uniqueScopes = scopes.filter(
    (el) => !scopes.some((other) => other !== el && other.contains(el)),
  );
  const matches: Range[] = [];
  for (const scope of uniqueScopes) {
    const range = buildDomRange(scope, excerpt);
    if (range) matches.push(range);
    if (matches.length > 1) return undefined;
  }
  return matches[0];
}

export function createHighlightRegistry() {
  const entries: HighlightEntry[] = [];
  function setHighlight(name: string, ranges: Range[]) {
    if (!supported()) return;
    if (!ranges.length) CSS.highlights.delete(name);
    else CSS.highlights.set(name, new Highlight(...ranges));
  }
  function apply(next: HighlightEntry[]) {
    entries.splice(0, entries.length, ...next);
    setHighlight(
      DRAFT_HIGHLIGHT_NAME,
      next.map((e) => e.range),
    );
  }
  return {
    entries: () => entries,
    apply,
    clear() {
      apply([]);
    },
    setActive(range?: Range) {
      setHighlight(ACTIVE_HIGHLIGHT_NAME, range ? [range] : []);
    },
    hitTest(x: number, y: number): HighlightEntry | undefined {
      if (!entries.length) return;
      if (typeof document === "undefined" || !document.caretRangeFromPoint) return;
      const point = document.caretRangeFromPoint(x, y);
      if (point?.startContainer.nodeType !== 3) return;
      for (const entry of entries) {
        try {
          if (
            entry.range.comparePoint(point.startContainer, point.startOffset) === 0 &&
            pointInRects(x, y, entry.range.getClientRects())
          )
            return entry;
        } catch {}
      }
      return;
    },
  };
}
