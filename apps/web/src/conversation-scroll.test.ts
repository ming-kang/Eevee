import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beforePrepend,
  grewWhilePinned,
  isInnerScroll,
  isPinnedToBottom,
  revealRange,
  targetAlignment,
} from "./conversation-scroll.ts";

test("a scrollable work list owns upward input even at its edge; a short one leaves history reachable", () => {
  const steps = { scrollHeight: 300, clientHeight: 250, scrollTop: 0, parentElement: null };
  const preview = { scrollHeight: 120, clientHeight: 120, parentElement: { closest: () => steps } };
  const hit = { closest: () => preview } as unknown as Element;
  assert.equal(isInnerScroll(hit), true);
  steps.scrollTop = 20;
  assert.equal(isInnerScroll(hit), true);
  steps.scrollHeight = 251;
  assert.equal(isInnerScroll(hit), false);
  assert.equal(isInnerScroll(null), false);
});

test("a match in a horizontal preview is also revealed inside the work group and transcript", () => {
  const box = (top: number, height: number) => ({
    scrollLeft: 0,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top, bottom: top + height, left: 0, right: 200 }),
  });
  const preview = box(120, 400),
    steps = box(100, 133),
    panel = box(0, 200);
  const hit = () => {
    const top = 440 - steps.scrollTop - panel.scrollTop;
    return {
      top,
      bottom: top + 20,
      left: 280 - preview.scrollLeft,
      right: 320 - preview.scrollLeft,
    };
  };
  revealRange({ getBoundingClientRect: hit }, [preview, steps, panel]);
  assert.ok(hit().top >= 100 && hit().bottom <= 200);
  assert.ok(hit().left >= 0 && hit().right <= 200);
  assert.equal(preview.scrollTop, 0);
  assert.equal(panel.scrollTop, 0);
});

test("a tall tool anchors at the command rather than centering the output in a smaller list", () => {
  assert.equal(targetAlignment(364, 576, 230), "start");
  assert.equal(targetAlignment(28, 576, 230), "center");
  assert.equal(targetAlignment(364, 320), "start");
  assert.equal(targetAlignment(364, 576), "center");
});

test("an earlier page compensates for new content above the first stable reply, not below it", () => {
  const panel = {
    scrollHeight: 2400,
    scrollTop: 280,
    getBoundingClientRect: () => ({ top: 60 }),
    querySelector: () => row,
  };
  let heightBefore = 120;
  const row = {
    isConnected: true,
    getBoundingClientRect: () => ({ top: 60 + heightBefore - panel.scrollTop }),
  };
  const restore = beforePrepend(panel as never);
  panel.scrollTop -= 170;
  heightBefore += 3100;
  panel.scrollHeight += 3100 + 220;
  restore();
  assert.equal(panel.scrollTop, 3210);
  assert.equal(row.getBoundingClientRect().top, 70);
});

test("a page made entirely of regrouped tools can still keep the previous content in view", () => {
  const panel = { scrollHeight: 570, scrollTop: 0, querySelector: () => null };
  const restore = beforePrepend(panel as never);
  panel.scrollHeight = 720;
  restore();
  assert.equal(panel.scrollTop, 150);
});

test("only a true bottom position follows the next message", () => {
  const panel = { scrollHeight: 800, scrollTop: 200, clientHeight: 600 };
  assert.ok(isPinnedToBottom(panel));
  assert.ok(isPinnedToBottom({ ...panel, scrollTop: 199 }), "fractional scroll rounding");
  assert.ok(isPinnedToBottom({ ...panel, scrollHeight: 600, scrollTop: 0 }));
  assert.ok(isPinnedToBottom({ ...panel, scrollTop: 198 }));
  for (const gap of [3, 10, 16, 20, 40]) {
    assert.equal(isPinnedToBottom({ ...panel, scrollTop: 200 - gap }), false);
  }
});

test("content that grows under a pinned conversation does not let go of the end", () => {
  const panel = { scrollHeight: 1200, scrollTop: 400, clientHeight: 600 };
  assert.equal(grewWhilePinned(panel, true, 400, 1000), true);
  assert.equal(grewWhilePinned(panel, true, 400, 1200), false, "only the viewport shrank");
  assert.equal(grewWhilePinned(panel, true, 410, 1010), false, "small scroll up before resize");
  assert.equal(grewWhilePinned(panel, true, 520, 1120), false, "scrolled up");
  assert.equal(grewWhilePinned(panel, false, 400, 1000), false, "already reading earlier messages");
  assert.equal(
    grewWhilePinned({ ...panel, scrollTop: 600 }, true, 400, 1000),
    false,
    "still at the end",
  );
});
