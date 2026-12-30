import { messageNeighbors } from "../reading-rail/browse.ts";
import { clamp } from "../reading-rail/scale.ts";

export type HeadingItem = {
  index: number;
  el: HTMLElement;
  level: number;
  text: string;
  preview: string;
  occurrence: number;
  duplicates: number;
};

export const HEADING_TAG_SELECTOR = "h1,h2,h3,h4,h5,h6";
export const TOP_LEVEL_HEADING_SELECTOR =
  ":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6";
export const MIN_OVERFLOW = 32;

export function collectTopLevelHeadings(mdRoot: ParentNode): HTMLElement[] {
  return Array.from(mdRoot.querySelectorAll<HTMLElement>(TOP_LEVEL_HEADING_SELECTOR)).filter((el) =>
    Boolean(el.textContent?.trim()),
  );
}

export function collectTicketHeadings(panel: ParentNode): HTMLElement[] {
  const title = panel.querySelector<HTMLElement>("h1.td-title");
  const md = panel.querySelector<HTMLElement>("[data-markdown-view]");
  const rest = md ? collectTopLevelHeadings(md) : [];
  return title?.textContent?.trim() ? [title, ...rest] : rest;
}

export function decorateHeadings(elements: readonly HTMLElement[]): HeadingItem[] {
  const counts = new Map<string, number>();
  for (const el of elements) {
    const key = (el.textContent ?? "").trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const items: HeadingItem[] = [];
  elements.forEach((el, index) => {
    const text = (el.textContent ?? "").trim();
    const preview = text.replace(/\s+/g, " ");
    const occurrence = (seen.get(text) ?? 0) + 1;
    seen.set(text, occurrence);
    const parsed = Number(el.tagName.slice(1));
    items.push({
      index,
      el,
      level: parsed >= 1 && parsed <= 6 ? parsed : 2,
      text,
      preview,
      occurrence,
      duplicates: counts.get(text) ?? 1,
    });
  });
  return items;
}

export function headingDisplayText(item: HeadingItem): string {
  return item.duplicates > 1
    ? `(${item.occurrence}/${item.duplicates}) ${item.preview}`
    : item.preview;
}

export function headingPreview(items: readonly HeadingItem[], index: number) {
  return messageNeighbors(index, items.length).flatMap((i) => {
    const item = items[i];
    return item
      ? [{ index: i, text: headingDisplayText(item), title: `H${item.level} · ${item.preview}` }]
      : [];
  });
}

export function shouldShowOutline(
  count: number,
  scrollHeight: number,
  clientHeight: number,
): boolean {
  return clientHeight > 0 && count >= 2 && scrollHeight - clientHeight > MIN_OVERFLOW;
}

export const READING_LINE_RATIO = 0.3;

export function scrollStops(
  tops: readonly number[],
  clientHeight: number,
  maxScroll: number,
): number[] {
  const line = clientHeight * READING_LINE_RATIO;
  return tops.map((top) => clamp(Math.round(top - line), 0, maxScroll));
}

export function readingAt(
  stops: readonly number[],
  scrollTop: number,
  maxScroll: number,
  confirmed?: number,
): { index: number; ratio: number; pinned: boolean } {
  if (
    confirmed !== undefined &&
    confirmed >= 0 &&
    confirmed < stops.length &&
    Math.abs((stops[confirmed] ?? 0) - scrollTop) < 1
  ) {
    return { index: confirmed, ratio: 0, pinned: true };
  }
  if (stops.length === 0) return { index: 0, ratio: 0, pinned: false };
  let low = 0;
  let high = stops.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const stop = stops[mid] ?? Infinity;
    if (stop <= scrollTop) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const index = Math.max(0, found);
  const start = stops[index] ?? 0;
  const next =
    index + 1 < stops.length ? (stops[index + 1] ?? start) : Math.max(maxScroll, start + 1);
  const ratio =
    maxScroll > 0 && scrollTop >= maxScroll - 1
      ? 1
      : clamp((scrollTop - start) / Math.max(1, next - start), 0, 1);
  return { index, ratio, pinned: false };
}

export function measureTops(scroller: HTMLElement, elements: readonly HTMLElement[]): number[] {
  const base = scroller.scrollTop - scroller.getBoundingClientRect().top;
  return elements.map((el) => el.getBoundingClientRect().top + base);
}

export function jumpTopFor(scroller: HTMLElement, el: HTMLElement): number {
  const docTop =
    el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const line = scroller.clientHeight * READING_LINE_RATIO;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return clamp(Math.round(docTop - line), 0, maxScroll);
}
