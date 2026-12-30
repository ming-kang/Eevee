import assert from "node:assert/strict";
import test from "node:test";
import { watchScroll } from "./scroll-memory.ts";

test("deferred restoration waits for the sheet and yields to user input, navigation or explicit anchors", (t) => {
  let resize = () => {};
  let observing = false;
  class Observer {
    constructor(callback: () => void) {
      resize = callback;
    }
    observe() {
      observing = true;
    }
    disconnect() {
      observing = false;
    }
  }
  const previous = globalThis.ResizeObserver;
  t.after(() => {
    globalThis.ResizeObserver = previous;
  });
  Object.assign(globalThis, { ResizeObserver: Observer });
  class ScrollBox extends EventTarget {
    clientHeight = 500;
    limit = 10;
    top = 0;
    get scrollTop() {
      return this.top;
    }
    set scrollTop(value: number) {
      this.top = Math.min(this.limit, value);
    }
  }
  const box = new ScrollBox();
  const sheet = {} as HTMLElement;
  const memory = watchScroll(box, 210, sheet);
  assert.ok(observing);
  assert.equal(memory.position(), 210);
  box.limit = 500;
  resize();
  assert.equal(box.scrollTop, 210);
  assert.equal(observing, false);
  memory.stop();
  for (const action of ["scroll", "wheel", "pointerdown", "keydown", "stop", "anchor"]) {
    box.limit = 10;
    const pending = watchScroll(box, 210, action === "anchor" ? undefined : sheet);
    assert.equal(observing, action !== "anchor");
    if (action === "stop") pending.stop();
    else {
      if (action === "scroll") box.scrollTop = 5;
      box.dispatchEvent(new Event(action));
    }
    assert.equal(observing, false);
    box.limit = 500;
    resize();
    assert.equal(box.scrollTop, action === "scroll" ? 5 : 10);
    pending.stop();
  }
});
