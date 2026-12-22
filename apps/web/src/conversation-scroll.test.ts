import assert from "node:assert/strict";
import { test } from "node:test";
import { grewWhilePinned } from "./conversation-scroll.ts";

test("content that grows under a pinned conversation does not let go of the end", () => {
  const panel = { scrollHeight: 1200, scrollTop: 400, clientHeight: 600 };
  assert.equal(grewWhilePinned(panel, true, 400), true);
  assert.equal(grewWhilePinned(panel, true, 520), false, "scrolled up");
  assert.equal(grewWhilePinned(panel, false, 400), false, "already reading earlier messages");
  assert.equal(grewWhilePinned({ ...panel, scrollTop: 600 }, true, 400), false, "still at the end");
});
