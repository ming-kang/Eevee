import assert from "node:assert/strict";
import test from "node:test";
import { textChanges } from "./diff-data.ts";

test("the highlights reconstruct both versions including spaces, newlines and emoji", () => {
  for (const [before, after] of [
    ["Invite 10 teams.\nShip Tuesday.", "Invite 25 teams.\nShip Thursday."],
    ["请在周二发布 👩🏻‍💻", "请在周四发布 👨🏻‍💻"],
    ["计划：\r\n  版本 A", "计划：\n  版本 B  "],
    ["", "Start"],
    ["Stop", ""],
    ["no changes", "no changes"],
    ["old ".repeat(700), "new ".repeat(700)],
  ] as const) {
    const chunks = textChanges(before, after, "zh-CN");
    for (const [skip, expected] of [
      ["added", before],
      ["removed", after],
    ] as const)
      assert.equal(
        chunks
          .filter(({ kind }) => kind !== skip)
          .map(({ text }) => text)
          .join(""),
        expected,
      );
  }
});

test("edits stay local and never split a grapheme", () => {
  const english = textChanges("Ship Tuesday.", "Ship Thursday.", "en");
  assert.deepEqual(
    english.map(({ kind, text }) => [kind, text]),
    [
      ["same", "Ship "],
      ["removed", "Tuesday"],
      ["added", "Thursday"],
      ["same", "."],
    ],
  );
  const mixed = textChanges("北京 👩🏻‍💻 热", "北京 👨🏻‍💻 热", "zh-CN");
  assert.ok(mixed.some(({ kind, text }) => kind === "removed" && text === "👩🏻‍💻"));
  assert.ok(mixed.some(({ kind, text }) => kind === "added" && text === "👨🏻‍💻"));
});
