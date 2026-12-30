export type PageSize = { width: number; height: number };
export const PAGE_GAP = 14;
export const PDF_UNIT = 96 / 72;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;

export function pageLayout(sizes: PageSize[], width: number, zoom?: number) {
  let top = PAGE_GAP;
  const available = Math.max(1, width - PAGE_GAP * 2);
  const pages = sizes.map((size, index) => {
    const scale =
      zoom === undefined ? Math.min(PDF_UNIT * 1.25, available / size.width) : PDF_UNIT * zoom;
    const height = Math.max(1, Math.floor(size.height * scale));
    const page = {
      number: index + 1,
      top,
      scale,
      width: Math.max(1, Math.floor(size.width * scale)),
      height,
    };
    top += height + PAGE_GAP;
    return page;
  });
  return { pages, height: top };
}

export type PageBox = ReturnType<typeof pageLayout>["pages"][number];

export function pageAt(pages: PageBox[], top: number) {
  let low = 0;
  let high = pages.length - 1;
  while (low < high) {
    const index = (low + high) >>> 1;
    if ((pages[index + 1]?.top ?? Infinity) - PAGE_GAP / 2 <= top) low = index + 1;
    else high = index;
  }
  return low;
}

export function visible(pages: PageBox[], top: number, height: number) {
  const first = pageAt(pages, top);
  const last = pageAt(pages, top + height);
  const tail = pages.at(-1);
  const current =
    top <= 0
      ? 0
      : tail && top + height >= tail.top + tail.height + PAGE_GAP - 1
        ? pages.length - 1
        : pageAt(pages, top + height * 0.35);
  return { first: Math.max(0, first - 1), end: Math.min(pages.length, last + 2), current };
}

const unspaced = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef\s]`;
const end = new RegExp(`${unspaced}$`, "u");
const start = new RegExp(`^${unspaced}`, "u");

type TextItems = readonly { str: string; hasEOL: boolean }[];

export function pageText(items: TextItems, offsets?: number[]) {
  let text = "";
  let wrap = false;
  for (const { str, hasEOL } of items) {
    if (str) {
      if (wrap && text && !end.test(text) && !start.test(str)) text += " ";
      text += str;
      wrap = false;
    }
    offsets?.push(text.length - str.length);
    wrap ||= hasEOL;
  }
  return text;
}

export type TextMatch = { first: number; start: number; last: number; end: number };

export function pageMatch(items: TextItems, query: string): TextMatch | undefined {
  if (!query) return;
  const offsets: number[] = [];
  const text = pageText(items, offsets);
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const hit = pattern.exec(text);
  if (!hit) return;
  const end = hit.index + hit[0].length;
  const first = offsets.findLastIndex((offset) => offset <= hit.index);
  const last = offsets.findLastIndex((offset) => offset < end);
  return { first, start: hit.index - (offsets[first] ?? 0), last, end: end - (offsets[last] ?? 0) };
}
