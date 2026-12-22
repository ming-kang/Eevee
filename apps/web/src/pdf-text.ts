const UNSPACED = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef\s]`;
const NO_SPACE_AFTER = new RegExp(`${UNSPACED}$`, "u");
const NO_SPACE_BEFORE = new RegExp(`^${UNSPACED}`, "u");

export const lineGap = (before: string, after: string) =>
  !before || NO_SPACE_AFTER.test(before) || NO_SPACE_BEFORE.test(after) ? "" : " ";

type TextPart = { readonly str?: string; readonly hasEOL?: boolean };

export function pageText(parts: readonly TextPart[]) {
  let text = "";
  let wrapped = false;
  for (const { str, hasEOL } of parts) {
    if (str) {
      if (wrapped) text += lineGap(text, str);
      text += str;
      wrapped = false;
    }
    wrapped ||= hasEOL === true;
  }
  return text;
}

export function selectedLines(range: Range) {
  const root = range.commonAncestorContainer;
  if (root instanceof Text) return range.toString();
  let text = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text) || !range.intersectsNode(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (from >= to) continue;
    if (text && node.parentElement?.matches(".pdf-text > :is(br + *, :first-child)")) text += "\n";
    text += node.data.slice(from, to);
  }
  return text;
}

export const PDF_UNIT = 96 / 72;
export const PAGE_GAP = 12;
const COMFORTABLE = 1.25;
const STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6];

export type PageSize = { readonly width: number; readonly height: number };

export const pageScale = (zoom: number | undefined, { width }: PageSize, room: number) =>
  PDF_UNIT * (zoom ?? Math.max(0.1, Math.min(COMFORTABLE, room / (width * PDF_UNIT))));

export function nextZoom(zoom: number, direction: 1 | -1) {
  const next =
    direction > 0
      ? STEPS.find((step) => step > zoom + 0.01)
      : STEPS.findLast((step) => step < zoom - 0.01);
  return next ?? zoom;
}

export function pagesInView(heights: readonly number[], top: number, height: number) {
  let first = -1;
  let last = 0;
  let at = PAGE_GAP;
  for (const [index, tall] of heights.entries()) {
    if (at > top + height) break;
    at += tall + PAGE_GAP;
    if (first < 0 && at > top + PAGE_GAP) first = index;
    last = index;
  }
  return { first: (first < 0 ? last : first) + 1, last: last + 1 };
}

export function linkedPage(heading: string | undefined) {
  const page = /^page=([1-9]\d{0,6})$/.exec(heading ?? "")?.[1];
  return page === undefined ? undefined : Number(page);
}
