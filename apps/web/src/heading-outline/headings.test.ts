import assert from "node:assert/strict";
import test from "node:test";
import {
  decorateHeadings,
  type HeadingItem,
  headingDisplayText,
  headingPreview,
  jumpTopFor,
  readingAt,
  scrollStops,
  shouldShowOutline,
} from "./headings.ts";

function fakeHeading(level: number, text: string): HTMLElement {
  return { tagName: `H${level}`, textContent: text } as unknown as HTMLElement;
}

test("decorateHeadings keeps real levels and distinguishes duplicate titles by occurrence", () => {
  const items = decorateHeadings([
    fakeHeading(1, "标题"),
    fakeHeading(2, "  验证  "),
    fakeHeading(3, "验证"),
    fakeHeading(2, "实现"),
    fakeHeading(3, "验证"),
  ]);
  assert.deepEqual(
    items.map((item) => [item.level, item.preview, item.occurrence, item.duplicates]),
    [
      [1, "标题", 1, 1],
      [2, "验证", 1, 3],
      [3, "验证", 2, 3],
      [2, "实现", 1, 1],
      [3, "验证", 3, 3],
    ],
  );
  assert.equal(headingDisplayText(items[1] as HeadingItem), "(1/3) 验证");
  assert.equal(headingDisplayText(items[3] as HeadingItem), "实现");
});

test("heading previews keep adjacent titles without repeating level labels or filling missing ends", () => {
  const items = decorateHeadings(["A", "B", "C", "B", "D"].map((text) => fakeHeading(3, text)));
  assert.deepEqual(headingPreview(items, 2), [
    { index: 1, text: "(1/2) B", title: "H3 · B" },
    { index: 2, text: "C", title: "H3 · C" },
    { index: 3, text: "(2/2) B", title: "H3 · B" },
  ]);
  assert.deepEqual(
    headingPreview(items, 0).map((row) => row.index),
    [0, 1],
  );
  assert.deepEqual(
    headingPreview(items, 4).map((row) => row.index),
    [3, 4],
  );
});

test("shouldShowOutline rejects short documents and non-scrollable content", () => {
  assert.equal(shouldShowOutline(0, 2000, 700), false);
  assert.equal(shouldShowOutline(1, 2000, 700), false);
  assert.equal(shouldShowOutline(2, 700, 700), false);
  assert.equal(shouldShowOutline(2, 732, 700), false);
  assert.equal(shouldShowOutline(2, 733, 700), true);
  assert.equal(shouldShowOutline(9, 2000, 0), false);
});

test("scrollStops and readingAt align jumps to the reading line and track between stops", () => {
  const stops = scrollStops([300, 340, 1000, 1050, 1100], 1000, 800);
  assert.deepEqual(stops, [0, 40, 700, 750, 800]);
  assert.deepEqual(readingAt(stops, 700, 800, 2), { index: 2, ratio: 0, pinned: true });
  assert.deepEqual(readingAt(stops, 700, 800), { index: 2, ratio: 0, pinned: false });
  assert.deepEqual(readingAt(stops, 20, 800), { index: 0, ratio: 0.5, pinned: false });
  assert.deepEqual(readingAt(stops, 800, 800), { index: 4, ratio: 1, pinned: false });
});

test("dense tail headings sharing a clamped bottom stop stay on the explicitly jumped one", () => {
  const stops = scrollStops([1000, 1010, 1020], 1000, 705);
  assert.deepEqual(stops, [700, 705, 705]);
  assert.deepEqual(readingAt(stops, 705, 705, 1), { index: 1, ratio: 0, pinned: true });
  assert.equal(readingAt(stops, 705, 705).index, 2);
  const released = readingAt(stops, 690, 705, 1);
  assert.equal(released.pinned, false);
  assert.equal(released.index, 0);
  assert.deepEqual(readingAt([], 100, 200), { index: 0, ratio: 0, pinned: false });
});

test("jumpTopFor places the heading at the reading line and clamps to scroll bounds", () => {
  const scroller = {
    scrollTop: 0,
    scrollHeight: 5000,
    clientHeight: 1000,
    getBoundingClientRect: () => ({ top: 100 }) as DOMRect,
  } as unknown as HTMLElement;
  const target = {
    getBoundingClientRect: () => ({ top: 1500 }) as DOMRect,
  } as unknown as HTMLElement;
  assert.equal(jumpTopFor(scroller, target), 1100);
  const late = {
    getBoundingClientRect: () => ({ top: 5300 }) as DOMRect,
  } as unknown as HTMLElement;
  assert.equal(jumpTopFor(scroller, late), 4000);
  const nearStart = {
    getBoundingClientRect: () => ({ top: 120 }) as DOMRect,
  } as unknown as HTMLElement;
  assert.equal(jumpTopFor(scroller, nearStart), 0);
});
