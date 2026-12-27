import assert from "node:assert/strict";
import { test } from "node:test";
import { updateTabStops } from "./keyboard-scroll.ts";

function box({
  scrollWidth = 100,
  overflowX = "auto",
  attributes = {},
  inside = [] as Box[],
} = {}) {
  const held = new Map<string, string>(Object.entries(attributes));
  return {
    scrollWidth,
    clientWidth: 100,
    scrollHeight: 20,
    clientHeight: 20,
    overflowX,
    overflowY: "visible",
    hasAttribute: (name: string) => held.has(name),
    setAttribute: (name: string, value: string) => void held.set(name, value),
    removeAttribute: (name: string) => void held.delete(name),
    querySelector: () => inside.find((child) => child.tabIndex() === "0") ?? null,
    tabIndex: () => held.get("tabindex"),
  };
}
type Box = {
  readonly tabIndex: () => string | undefined;
};

const update = (...boxes: ReturnType<typeof box>[]) =>
  updateTabStops(boxes as never[], (element) => element as never);

test("Tab stops at code that scrolls, and no longer once it fits", () => {
  const code = box({ scrollWidth: 400 });
  update(code);
  assert.equal(code.tabIndex(), "0");
  code.scrollWidth = 100;
  update(code);
  assert.equal(code.tabIndex(), undefined);
});

test("Tab skips clipped text, content that fits and scrollers reached through their content", () => {
  const clipped = box({ scrollWidth: 400, overflowX: "hidden" });
  const fits = box();
  const inner = box({ scrollWidth: 400 });
  const outer = box({ scrollWidth: 400, inside: [inner] });
  update(outer, inner, clipped, fits);
  assert.deepEqual(
    [outer, inner, clipped, fits].map((each) => each.tabIndex()),
    [undefined, "0", undefined, undefined],
  );
});

test("Tab does not measure layout for ordinary text or for a clipped axis", () => {
  const text = box({ overflowX: "visible" });
  const code = box({ scrollWidth: 400 });
  for (const element of [text, code]) {
    Object.defineProperty(element, "scrollHeight", { get: () => assert.fail("height") });
  }
  Object.defineProperty(text, "scrollWidth", { get: () => assert.fail("width") });
  update(text, code);
  assert.equal(code.tabIndex(), "0");
  code.overflowX = "hidden";
  update(text, code);
  assert.equal(code.tabIndex(), undefined);
});

test("a tabindex chosen by the page is left alone", () => {
  const list = box({ scrollWidth: 400, attributes: { tabindex: "-1" } });
  update(list);
  assert.equal(list.tabIndex(), "-1");
});
