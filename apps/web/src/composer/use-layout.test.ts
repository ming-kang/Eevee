import assert from "node:assert/strict";
import test from "node:test";
import { watchComposerSize } from "./use-layout.ts";

test("late fonts resize a capped draft but follow only a focused end caret already at the bottom", (t) => {
  const previous = globalThis.ResizeObserver;
  t.after(() => {
    globalThis.ResizeObserver = previous;
  });
  let resize = () => {};
  class Observer {
    constructor(callback: () => void) {
      resize = callback;
    }
    observe() {}
    disconnect() {}
  }
  Object.assign(globalThis, { ResizeObserver: Observer });
  const fonts = new EventTarget();
  const probe = {} as HTMLDivElement;
  const area = {
    ownerDocument: { fonts, activeElement: null as unknown },
    get scrollHeight() {
      return Number.parseFloat(this.style.height);
    },
    style: { height: "" },
    scrollTop: 498,
    clientHeight: 186,
    selectionStart: 1740,
    selectionEnd: 1740,
    value: "1".repeat(1740),
  };
  area.ownerDocument.activeElement = area;
  let height = 684;
  const stop = watchComposerSize(probe, area as unknown as HTMLTextAreaElement, () => {
    area.style.height = `${height}px`;
  });
  const load = () => {
    height += 18;
    fonts.dispatchEvent(new Event("loadingdone"));
  };
  assert.equal(area.style.height, "684px");
  load();
  assert.equal(area.style.height, "702px");
  assert.equal(area.scrollTop, 516);
  load();
  assert.equal(area.scrollTop, 534);
  area.scrollTop = 60;
  load();
  assert.equal(area.scrollTop, 60);
  for (const [start, end, focused] of [
    [130, 130, true],
    [130, 1740, true],
    [1740, 1740, false],
  ] as const) {
    area.selectionStart = start;
    area.selectionEnd = end;
    area.ownerDocument.activeElement = focused ? area : null;
    const top = height - area.clientHeight;
    area.scrollTop = top;
    load();
    assert.equal(area.scrollTop, top);
  }
  area.ownerDocument.activeElement = area;
  const top = height - area.clientHeight;
  area.scrollTop = top;
  height += 18;
  resize();
  assert.equal(area.scrollTop, top);
  stop();
  load();
  assert.equal(area.style.height, `${height - 18}px`);
});
