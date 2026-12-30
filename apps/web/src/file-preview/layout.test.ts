import assert from "node:assert/strict";
import test from "node:test";
import { clampView, zoomAt } from "./image-geometry.ts";
import { PAGE_GAP, pageAt, pageLayout, pageMatch, pageText, visible } from "./pdf-layout.ts";

test("image zoom maintains the pointer anchor and cannot pan off-screen", () => {
  const view = zoomAt({ scale: 1, x: 10, y: -15 }, 2, { x: 40, y: 30 });
  assert.deepEqual(view, { scale: 2, x: -20, y: -60 });
  assert.deepEqual(clampView(view, { width: 140, height: 100 }, { width: 300, height: 150 }), {
    scale: 2,
    x: 0,
    y: -25,
  });
});

test("PDF virtual window includes one page of overscan, even at distant page offsets", () => {
  const sizes = Array.from({ length: 5000 }, () => ({ width: 500, height: 700 }));
  const { pages } = pageLayout(sizes, 500 + PAGE_GAP * 2);
  const page = pages[3999];
  assert.ok(page);
  assert.equal(page.number, 4000);
  assert.equal(pageAt(pages, page.top), 3999);
  assert.deepEqual(visible(pages, page.top, 500), { first: 3998, current: 3999, end: 4001 });
  assert.equal(visible(pages, 0, 500).first, 0);
  assert.equal(visible(pages, 1e9, 500).end, 5000);
  assert.equal(pageLayout([sizes[0] ?? page], 430, 1.5).pages[0]?.width, 1000);
});

test("PDF search joins wrapped words without adding spaces between Chinese characters", () => {
  const items = ["第一", "段文字", "first", "page", "　remaining"].map((str) => ({
    str,
    hasEOL: true,
  }));
  assert.equal(pageText(items), "第一段文字first page　remaining");
});

test("PDF page counter reaches the last page even when multiple pages fit", () => {
  const { pages, height } = pageLayout(Array(8).fill({ width: 600, height: 800 }), 320);
  assert.equal(visible(pages, height - 650, 650).current, 7);
  assert.equal(visible(pages, 0, 1200).current, 0);
});

test("PDF search maps a wrapped match to text layer offsets, including empty runs", () => {
  const items = ["a.B", "", "Cd", "中文", "换行"].map((str) => ({ str, hasEOL: true }));
  assert.deepEqual(pageMatch(items, ".b c"), { first: 0, start: 1, last: 2, end: 1 });
  assert.deepEqual(pageMatch(items, "文换"), { first: 3, start: 1, last: 4, end: 1 });
  assert.equal(pageMatch(items, "a*b"), undefined);
});
