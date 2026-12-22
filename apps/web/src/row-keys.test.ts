import assert from "node:assert/strict";
import { test } from "node:test";
import { createRowKeys } from "./row-keys.ts";
import type { TranscriptItem } from "./transcript.ts";

const reply = (key: string, text: string): TranscriptItem => ({
  kind: "assistant",
  key,
  text,
  ...(key === "streaming" && { streaming: true }),
});

test("a reply keeps its row when it finishes streaming", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", "Hel")])("streaming");
  assert.equal(keys([], [reply("streaming", "Hello there")])("streaming"), live);
  const settled = [reply("4:0", "Hello there, done.")];
  assert.equal(keys(settled, [])("4:0"), live);
  const next = keys(settled, [reply("streaming", "Second")]);
  assert.equal(next("4:0"), live);
  assert.notEqual(next("streaming"), live);
  assert.equal(keys([...settled, reply("6:0", "Stopped elsewhere")], [])("6:0"), "6:0");
});
