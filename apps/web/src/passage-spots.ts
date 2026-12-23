import { type RefObject, useEffect, useRef, useState } from "react";
import type { PreviewRange } from "./preview-focus.ts";
import { type LocatedQuote, readDocumentText } from "./quote-locator.ts";

type PassageTone = "thread" | "draft" | "focus";

export type Passage = {
  readonly id: string;
  readonly tone: PassageTone;
  readonly quote?: LocatedQuote;
  readonly lines?: PreviewRange;
  readonly page?: number;
};

export type Spot = { readonly top: number; readonly bottom: number };

type Placement = {
  readonly spots: ReadonlyMap<string, Spot>;
  readonly missing: ReadonlySet<string>;
};

const TONES: readonly PassageTone[] = ["thread", "draft", "focus"];
const EMPTY: Placement = { spots: new Map(), missing: new Set() };

const shadowOf = (view: HTMLElement) =>
  view.querySelector("[data-pierre-code] diffs-container")?.shadowRoot ?? undefined;

function lineRange(root: ShadowRoot, { start, end }: PreviewRange) {
  const lines = Array.from(root.querySelectorAll<HTMLElement>("[data-line]")).filter((line) => {
    const number = Number(line.dataset.line);
    return number >= start && number <= end;
  });
  const [first] = lines;
  const last = lines.at(-1);
  if (!first || !last) return;
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.childNodes.length);
  return range;
}

const isUnread = (view: HTMLElement, page: number) =>
  !view.querySelector(`.pdf-page[data-line="${page}"] > .pdf-text[data-ready]`);

function paint(ranges: ReadonlyMap<string, Range>, passages: readonly Passage[]) {
  if (typeof Highlight === "undefined") return;
  for (const tone of TONES) {
    const shown = passages.flatMap(({ id, tone: own }) => (own === tone && ranges.get(id)) || []);
    if (shown.length) CSS.highlights.set(`eevee-${tone}`, new Highlight(...shown));
    else CSS.highlights.delete(`eevee-${tone}`);
  }
}

const samePlacement = (a: Placement, b: Placement) =>
  JSON.stringify([[...a.spots], [...a.missing]]) === JSON.stringify([[...b.spots], [...b.missing]]);

export function usePassageSpots({
  frame,
  view,
  passages,
  content,
  active,
}: {
  frame: RefObject<HTMLElement | null>;
  view: RefObject<HTMLElement | null>;
  passages: readonly Passage[];
  content: string | undefined;
  active: boolean;
}) {
  const [placement, setPlacement] = useState(EMPTY);
  const found = useRef<ReadonlyMap<string, Range>>(new Map());
  const signature = JSON.stringify(passages);
  useEffect(() => {
    const passages: readonly Passage[] = JSON.parse(signature);
    const box = frame.current;
    const page = view.current;
    if (!active || !box || !page || content === undefined || !passages.length) {
      setPlacement(EMPTY);
      return;
    }
    let request: number | undefined;
    let stale = true;
    let shadow: ShadowRoot | undefined;
    const ranges = new Map<string, Range>();
    const observer = new MutationObserver(() => {
      stale = true;
      schedule();
    });
    function locate(page: HTMLElement) {
      const root = shadowOf(page);
      if (root && root !== shadow) {
        shadow = root;
        observer.observe(root, { childList: true, subtree: true });
      }
      const inCode = passages.some(({ lines }) => lines);
      if (!stale && !inCode) return;
      stale = false;
      ranges.clear();
      const text = passages.some(({ quote }) => quote) ? readDocumentText(page) : undefined;
      for (const { id, quote, lines, page: number } of passages) {
        if (number && isUnread(page, number)) continue;
        const range = lines ? root && lineRange(root, lines) : quote && text?.find(quote);
        if (range) ranges.set(id, range);
      }
      paint(ranges, passages);
    }
    function measure() {
      request = undefined;
      if (!box || !page) return;
      locate(page);
      const { top, height } = box.getBoundingClientRect();
      const spots = new Map<string, Spot>();
      const missing = new Set<string>();
      for (const { id, lines, page: number } of passages) {
        const rect = ranges.get(id)?.getBoundingClientRect();
        if (!rect) {
          if (!lines && !(number && isUnread(page, number))) missing.add(id);
        } else if (rect.bottom > top && rect.top < top + height)
          spots.set(id, {
            top: Math.round(rect.top - top),
            bottom: Math.round(rect.bottom - top),
          });
      }
      const next = { spots, missing };
      setPlacement((current) => (samePlacement(current, next) ? current : next));
    }
    function schedule() {
      request ??= requestAnimationFrame(measure);
    }
    found.current = ranges;
    observer.observe(page, { childList: true, subtree: true });
    const resized = new ResizeObserver(schedule);
    resized.observe(box);
    box.addEventListener("scroll", schedule, { capture: true, passive: true });
    schedule();
    return () => {
      if (request !== undefined) cancelAnimationFrame(request);
      observer.disconnect();
      resized.disconnect();
      box.removeEventListener("scroll", schedule, true);
      found.current = new Map();
      paint(new Map(), []);
    };
  }, [frame, view, signature, content, active]);
  return { ...placement, found };
}

export function passageAt(ranges: ReadonlyMap<string, Range>, x: number, y: number) {
  const point = document.caretPositionFromPoint?.(x, y);
  if (point) {
    for (const [id, range] of ranges)
      if (range.isPointInRange(point.offsetNode, point.offset)) return id;
  }
  for (const [id, range] of ranges)
    for (const rect of range.getClientRects())
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return id;
}
