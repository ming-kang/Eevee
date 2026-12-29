import assert from "node:assert/strict";
import { test } from "node:test";
import { type Translate, translate } from "./i18n-core.ts";
import { messageActions, messageMeta } from "./message-meta.ts";
import { isGroupedMessage, type Prose } from "./transcript.ts";

const t: Translate = (key, params) => translate("en", key, params);
const options = { t, locale: "en" } as const;
const at = new Date(2026, 11, 29, 9, 2).getTime();
const reply: Prose = {
  kind: "assistant",
  key: "5:0",
  text: "Ready",
  at,
  model: "model",
  durationMs: 6000,
  tokens: 1234,
  speed: 13,
};

test("one timestamp survives grouping; technical details are separate and only for final replies", () => {
  const user: Prose = { kind: "user", key: "1:0", text: "Review", at };
  assert.deepEqual(messageMeta(user, options), { speaker: "You", time: "09:02", details: "" });
  assert.deepEqual(messageMeta(reply, { ...options, observedSpeed: 17 }), {
    speaker: "Router",
    time: "09:02",
    details: "model · 6s · 1,234 tokens · 17 tok/s",
  });
  for (const message of [user, reply]) {
    assert.ok(isGroupedMessage(message, { ...message, key: "6:0" }));
    assert.equal(messageMeta(message, { ...options, groupedNext: true }), undefined);
  }
  for (const partial of [
    { streaming: true },
    { interim: true },
    { text: "", thinking: "checking" },
  ]) {
    const row = { ...reply, ...partial };
    assert.equal(isGroupedMessage(reply, row), false);
    assert.equal(messageMeta(row, options), undefined);
  }
});

test("the message menu only offers available actions and forwards unmodified text", () => {
  const calls: string[] = [];
  const actions = messageActions(
    "  **A**",
    (text) => calls.push(`copy:${text}`),
    (text) => calls.push(`reply:${text}`),
    () => calls.push("mark"),
  );
  assert.deepEqual(
    actions.map(({ label }) => label),
    ["Copy", "Reply", "Mark message"],
  );
  for (const action of actions) action.run();
  assert.deepEqual(calls, ["copy:  **A**", "reply:  **A**", "mark"]);
  assert.deepEqual(
    messageActions("A", () => {}).map(({ label }) => label),
    ["Copy"],
  );
  assert.deepEqual(
    messageActions(
      " ",
      () => {},
      () => {},
    ),
    [],
  );
});
