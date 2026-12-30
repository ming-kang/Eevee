import assert from "node:assert/strict";
import test from "node:test";
import { messageInfo } from "./message-info.ts";
import type { ReplyRow, UserRow } from "./timeline.ts";

const reply: ReplyRow = {
  kind: "assistant",
  key: "reply",
  text: "Checked",
  streaming: false,
  model: "sample",
  durationMs: 2450,
  tokens: 1234,
};
const user: UserRow = { kind: "user", key: "go", bodyText: "Go", content: "Go", items: [] };

test("chat keeps sender names for assistive technology, not visible headings, and ties model details to the reply", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    assert.deepEqual(messageInfo(user, "router", locale), {
      sender: locale === "zh-CN" ? "你" : "You",
      side: "end",
      showSender: false,
    });
    assert.deepEqual(messageInfo(reply, "router", locale), {
      sender: "Router",
      side: "start",
      showSender: false,
      meta: "sample · 2.5 s · 1,234 tokens",
    });
  }
});

test("Worker identity does not change with reports, follow-up messages or interim tool use", () => {
  assert.equal(messageInfo(user, "worker", "en").sender, "Router");
  for (const report of [true, false]) {
    const info = messageInfo({ ...reply, report }, "worker", "zh-CN");
    assert.equal(info.sender, "Worker");
    assert.equal(info.showSender, true);
  }
  assert.equal(messageInfo(reply, "worker", "en", true).showSender, false);
  assert.equal(messageInfo({ ...reply, interim: true }, "worker", "en", true).showSender, true);
});
