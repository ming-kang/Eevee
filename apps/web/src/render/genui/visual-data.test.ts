import assert from "node:assert/strict";
import test from "node:test";
import { calendarFocus, calendarGrid, textChanges, timelineSpans } from "./visual-data.ts";

test("calendar respects first weekday, February 29 and keyboard bounds", () => {
  const zh = calendarGrid("2024-02-28", 3, "zh-CN");
  const en = calendarGrid("2024-02-28", 3, "en");
  assert.equal(zh.days[2]?.date, "2024-02-28");
  assert.equal(en.days[3]?.date, "2024-02-28");
  assert.equal(zh.days[3]?.date, "2024-02-29");
  assert.equal(zh.days[5]?.date, "2024-03-02");
  assert.equal(calendarFocus("ArrowDown", 12, 16), 16);
  assert.equal(calendarFocus("Home", 1, 8), 0);
  assert.equal(calendarFocus("ArrowUp", 3, 6), 0);
  assert.equal(calendarFocus("Escape", 2, 6), undefined);
});

test("timeline uses one axis for numeric spans and includes the last calendar day", () => {
  const spans = timelineSpans([
    { label: "A", start: -1, end: 1 },
    { label: "B", start: 3 },
  ]);
  assert.deepEqual(
    spans.map((s) => [s.left, s.width]),
    [
      [0, 50],
      [100, 0],
    ],
  );
  assert.equal(
    timelineSpans([{ label: "A", start: "2026-12-01", end: "2026-12-01" }])[0]?.width,
    100,
  );
  assert.deepEqual(timelineSpans([]), []);
});

test("word diff preserves each original text across mixed scripts, punctuation and fallback", () => {
  for (const [before, after] of [
    ["调整 time: 15 秒。\n", "调整 time: 30 秒。\n"],
    ["old ".repeat(180), "new ".repeat(180)],
  ] as const) {
    const parts = textChanges(before, after, "zh-CN");
    assert.equal(
      parts
        .filter((p) => p.kind !== "added")
        .map((p) => p.text)
        .join(""),
      before,
    );
    assert.equal(
      parts
        .filter((p) => p.kind !== "removed")
        .map((p) => p.text)
        .join(""),
      after,
    );
  }
});
