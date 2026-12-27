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

test("an expanded tool group keeps its row as older calls join it across pages", () => {
  const work = (...calls: string[]): TranscriptItem => ({
    kind: "worked",
    key: `worked:${calls[0]}`,
    steps: calls.map((key) => ({ key, name: "bash", status: "done", output: "" })),
    live: false,
    autoOpen: false,
  });
  const keys = createRowKeys();
  const last = reply("90:0", "Done");
  const first = keys([work("c"), last], [])("worked:c");
  assert.equal(keys([work("b", "c"), last], [])("worked:b"), first);
  const fromStart = keys([reply("1:0", "Starting"), work("a", "b", "c"), last], []);
  assert.equal(fromStart("worked:a"), first);
  assert.notEqual(fromStart("worked:unrelated"), first);
});

const opening = "x".repeat(60);

test("the next reply opening the same way gets its own row", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", opening)])("streaming");
  const next = keys([reply("4:0", opening)], [reply("streaming", opening)]);
  assert.equal(next("4:0"), live);
  assert.notEqual(next("streaming"), live);
});

test("the earliest of two replies that settle together takes the live row", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", opening)])("streaming");
  const settled = keys([reply("4:0", opening), reply("6:0", opening)], []);
  assert.equal(settled("4:0"), live);
  assert.equal(settled("6:0"), "6:0");
});

test("an older reply that opens the same way never takes the live row", () => {
  const keys = createRowKeys();
  const live = keys([reply("2:0", opening)], [reply("streaming", opening)])("streaming");
  const settled = keys([reply("2:0", opening), reply("4:0", opening)], []);
  assert.equal(settled("4:0"), live);
  assert.equal(settled("2:0"), "2:0");
});

test("a retried generation starts a new row", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", `${opening}A`)])("streaming");
  assert.notEqual(keys([], [reply("streaming", `${opening}B`)])("streaming"), live);
});
