import assert from "node:assert/strict";
import { test } from "node:test";
import { beforePrepend, grewWhilePinned } from "./conversation-scroll.ts";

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

test("content that grows under a pinned conversation does not let go of the end", () => {
  const panel = { scrollHeight: 1200, scrollTop: 400, clientHeight: 600 };
  assert.equal(grewWhilePinned(panel, true, 400), true);
  assert.equal(grewWhilePinned(panel, true, 520), false, "scrolled up");
  assert.equal(grewWhilePinned(panel, false, 400), false, "already reading earlier messages");
  assert.equal(grewWhilePinned({ ...panel, scrollTop: 600 }, true, 400), false, "still at the end");
});
