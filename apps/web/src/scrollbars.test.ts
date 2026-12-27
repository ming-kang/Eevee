import assert from "node:assert/strict";
import { test } from "node:test";
import { enableScrollbars } from "./scrollbars.ts";

class Pane extends EventTarget {
  scrolling = false;

  setAttribute(name: string) {
    if (name === "data-scrolling") this.scrolling = true;
  }

  removeAttribute(name: string) {
    if (name === "data-scrolling") this.scrolling = false;
  }
}

test("a gesture shows only the moving pane, and auto-follow cannot keep it visible", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [name, value] of Object.entries({
    Element: Pane,
    KeyboardEvent: class extends Event {},
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const document = new EventTarget();
  const code = new Pane();
  const chat = new Pane();
  function emit(type: string, target: Pane) {
    const event = new Event(type);
    Object.defineProperty(event, "target", { value: target });
    event.composedPath = () => [target, chat, document];
    document.dispatchEvent(event);
  }
  const detach = enableScrollbars(document as Document);
  emit("scroll", chat);
  assert.equal(chat.scrolling, false);
  emit("wheel", code);
  assert.equal(code.scrolling, false);
  emit("scroll", code);
  assert.equal(code.scrolling, true);
  emit("wheel", code);
  emit("scroll", chat);
  assert.equal(code.scrolling, false);
  assert.equal(chat.scrolling, true);
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(100);
    emit("scroll", chat);
  }
  assert.equal(chat.scrolling, false);
  emit("touchmove", code);
  emit("scroll", code);
  assert.equal(code.scrolling, true);
  detach();
  assert.equal(code.scrolling, false);
});
