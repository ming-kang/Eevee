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
  const live = keys([], [reply("streaming", "Hel")])(reply("streaming", ""));
  assert.equal(keys([], [reply("streaming", "Hello there")])(reply("streaming", "")), live);
  const settled = [reply("4:0", "Hello there, done.")];
  assert.equal(keys(settled, [])(reply("4:0", "")), live);
  const next = keys(settled, [reply("streaming", "Second")]);
  assert.equal(next(reply("4:0", "")), live);
  assert.notEqual(next(reply("streaming", "")), live);
  assert.equal(keys([...settled, reply("6:0", "Stopped elsewhere")], [])(reply("6:0", "")), "6:0");
});

const work = (...calls: string[]): TranscriptItem => ({
  kind: "worked",
  key: `worked:${calls[0]}`,
  steps: calls.map((key) => ({ key, name: "bash", status: "done", output: "" })),
  live: false,
  autoOpen: false,
});
test("an earlier tool row stops borrowing the expanded row key when a notice is revealed", () => {
  const keys = createRowKeys();
  const a = work("a");
  const b = work("b");
  const user = { kind: "user", key: "1:0", text: "test" } as const;
  const notice = { kind: "notice", key: "2:0", text: "report" } as const;
  const expanded = keys([b], [])(b);
  for (let i = 0; i < 3; i++) {
    const joined = keys([user, work("a", "b")], []);
    assert.equal(joined(work("a", "b")), expanded);
    const split = keys([user, a, notice], [b]);
    assert.equal(split(b), expanded);
    assert.notEqual(split(a), expanded);
  }
});

test("an expanded tool group keeps its row as older calls join it across pages", () => {
  const keys = createRowKeys();
  const last = reply("90:0", "Done");
  const first = keys([work("c"), last], [])(work("c"));
  assert.equal(keys([work("b", "c"), last], [])(work("b", "c")), first);
  const fromStart = keys([reply("1:0", "Starting"), work("a", "b", "c"), last], []);
  assert.equal(fromStart(work("a", "b", "c")), first);
  assert.notEqual(fromStart(work("unrelated")), first);
});

const opening = "x".repeat(60);

test("the next reply opening the same way gets its own row", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", opening)])(reply("streaming", ""));
  const next = keys([reply("4:0", opening)], [reply("streaming", opening)]);
  assert.equal(next(reply("4:0", "")), live);
  assert.notEqual(next(reply("streaming", "")), live);
});

test("the earliest of two replies that settle together takes the live row", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", opening)])(reply("streaming", ""));
  const settled = keys([reply("4:0", opening), reply("6:0", opening)], []);
  assert.equal(settled(reply("4:0", "")), live);
  assert.equal(settled(reply("6:0", "")), "6:0");
});

test("an older reply that opens the same way never takes the live row", () => {
  const keys = createRowKeys();
  const live = keys([reply("2:0", opening)], [reply("streaming", opening)])(reply("streaming", ""));
  const settled = keys([reply("2:0", opening), reply("4:0", opening)], []);
  assert.equal(settled(reply("4:0", "")), live);
  assert.equal(settled(reply("2:0", "")), "2:0");
});

test("a retried generation starts a new row", () => {
  const keys = createRowKeys();
  const live = keys([], [reply("streaming", `${opening}A`)])(reply("streaming", ""));
  assert.notEqual(keys([], [reply("streaming", `${opening}B`)])(reply("streaming", "")), live);
});
