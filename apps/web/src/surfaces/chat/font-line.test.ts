import assert from "node:assert/strict";
import test from "node:test";
import { fontLine } from "./font-line.ts";

function fixture() {
  const paragraph = { getBoundingClientRect: () => ({ top: -1200 }) };
  const text = { nodeType: 3, parentElement: { closest: () => paragraph } };
  let top = 155;
  const range = {
    startContainer: text,
    startOffset: 580,
    setStart(node: unknown, offset: number) {
      assert.equal(node, text);
      assert.equal(offset, 580);
    },
    getBoundingClientRect: () => ({ top }),
  };
  const doc = {
    fonts: { status: "loading" },
    getSelection: () => ({ isCollapsed: true }),
    caretPositionFromPoint: () => ({ offsetNode: text, offset: 580 }),
    createRange: () => range,
  };
  const scroll = {
    ownerDocument: doc,
    scrollTop: 1300,
    clientWidth: 320,
    clientHeight: 700,
    contains: (node: unknown) => node === text,
    getBoundingClientRect: () => ({ top: 60, left: 0, width: 320 }),
  };
  return {
    scroll,
    doc,
    paragraph,
    range,
    capture: () => fontLine(scroll as unknown as HTMLElement),
    reflow: () => {
      top += 160;
    },
  };
}

test("a late font wrapping above the visible text preserves that line rather than its paragraph top", () => {
  const f = fixture();
  const restore = f.capture();
  f.reflow();
  assert.equal(restore?.(), true);
  assert.equal(f.scroll.scrollTop, 1460);
});

test("text replacement, selection or width changes leave restoration to the normal block anchor", () => {
  for (const change of ["stream", "selection", "resize"]) {
    const f = fixture();
    const restore = f.capture();
    f.reflow();
    if (change === "stream") f.range.startOffset = 0;
    if (change === "selection") f.doc.getSelection = () => ({ isCollapsed: false });
    if (change === "resize") f.scroll.clientWidth = 600;
    assert.equal(restore?.(), false);
    assert.equal(f.scroll.scrollTop, 1300);
  }
});

test("a paragraph starting near the viewport keeps its block anchor", () => {
  const f = fixture();
  f.paragraph.getBoundingClientRect = () => ({ top: 52 });
  assert.equal(f.capture(), undefined);
});

test("settled fonts do not sample text during ordinary scrolling", () => {
  const f = fixture();
  f.doc.fonts.status = "loaded";
  f.doc.caretPositionFromPoint = () => {
    throw new Error("unnecessary text measurement");
  };
  assert.equal(f.capture(), undefined);
});
