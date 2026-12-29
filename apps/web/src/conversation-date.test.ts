import assert from "node:assert/strict";
import test from "node:test";
import { calendarDays, localDate, nextActiveDate, shiftMonth } from "./conversation-date-core.ts";
import type { TranscriptItem } from "./transcript.ts";
import { readingDate, transcriptDates } from "./transcript-position.ts";

test("month grid is Sunday-first with local dates even at leap and year boundaries", () => {
  const days = calendarDays("2024-02");
  assert.equal(days[0]?.column, 5);
  assert.equal(days.length, 29);
  assert.equal(days.at(-1)?.date, "2024-02-29");
  assert.equal(calendarDays("2025-02").length, 28);
  assert.equal(calendarDays("2026-03")[0]?.column, 1);
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
  assert.equal(shiftMonth("2024-02", 12), "2025-02");
  assert.equal(localDate(new Date(2026, 11, 31, 23, 59)), "2026-12-31");
});

test("day navigation skips dates without messages, including week jumps", () => {
  const keys = ["2026-03-01", "2026-03-04", "2026-03-09", "2026-03-23"];
  assert.equal(nextActiveDate(keys, keys[0], "ArrowRight"), keys[1]);
  assert.equal(nextActiveDate(keys, keys[0], "ArrowDown"), keys[2]);
  assert.equal(nextActiveDate(keys, keys[2], "ArrowUp"), keys[0]);
  assert.equal(nextActiveDate(keys, keys[2], "End"), keys[3]);
  assert.equal(nextActiveDate([], undefined, "Home"), undefined);
});

const at = (day: number) => new Date(2026, 11, day, 0, 5).getTime();
function panel(keys: string[], height = 240) {
  let reads = 0;
  const view = {
    scrollTop: 0,
    clientHeight: height,
    scrollHeight: Math.max(height, keys.length * 80),
    getBoundingClientRect: () => ({ top: 48 }),
    firstElementChild: {
      children: keys.map((key, i) => ({
        getAttribute: () => key,
        getBoundingClientRect: () => {
          reads++;
          const top = 48 + i * 80 - view.scrollTop;
          return { top, bottom: top + 60 };
        },
      })),
    },
  };
  return { view: view as unknown as HTMLElement, reads: () => reads };
}

test("reading day follows the visible window, not the clock, hidden history or a divider before a gap", () => {
  const rows: TranscriptItem[] = [
    { kind: "user", key: "1:0", text: "first", at: at(1) },
    { kind: "assistant", key: "2:0", text: "reply", at: at(1) },
    { kind: "gap", key: "gap", after: 2, before: 5 },
    { kind: "user", key: "5:0", text: "second", at: at(4) },
    { kind: "assistant", key: "6:0", text: "overnight", at: at(5) },
  ];
  const dates = transcriptDates(rows);
  const { view } = panel(rows.map((row) => row.key));
  assert.equal(readingDate(view, dates), "2026-12-01");
  view.scrollTop = 100;
  assert.equal(readingDate(view, dates), "2026-12-04");
  view.scrollTop = 160;
  assert.equal(readingDate(view, dates), "2026-12-05");
  assert.equal(readingDate(view, dates, "5:0"), "2026-12-04");
  assert.equal(readingDate(panel(["5:0", "6:0"]).view, dates), "2026-12-05");
  assert.equal(readingDate(panel([]).view, transcriptDates([])), undefined);
});

test("streamed text neither reindexes settled dates nor asks for another layout measurement", () => {
  let reads = 0;
  const prefix: TranscriptItem[] = Array.from({ length: 4096 }, (_, i) => ({
    kind: "user",
    get key() {
      reads++;
      return `${i}:0`;
    },
    at: at(1),
    text: "",
  }));
  const index = transcriptDates(prefix);
  const { view, reads: layouts } = panel(["4095:0", "streaming"]);
  const append = (text: string, stamp?: number) =>
    index.updateTail([{ kind: "assistant", key: "streaming", streaming: true, text, at: stamp }]);
  assert.ok(append("first"));
  assert.equal(readingDate(view, index), "2026-12-01");
  const before = { reads, layouts: layouts() };
  for (let n = 0; n < 120; n++) {
    if (append(String(n))) readingDate(view, index);
  }
  assert.deepEqual({ reads, layouts: layouts() }, before);
  assert.ok(append("next day", at(2)));
  assert.equal(readingDate(view, index), "2026-12-02");
  assert.ok(index.updateTail([]));
  assert.equal(readingDate(view, index), "2026-12-01");
});

test("a long transcript locates a visible date without reading the entire DOM", () => {
  const rows: TranscriptItem[] = Array.from({ length: 4096 }, (_, i) => ({
    kind: "user",
    key: `${i}:0`,
    text: "",
    at: at(i < 3000 ? 1 : 2),
  }));
  const { view, reads } = panel(rows.map((row) => row.key));
  view.scrollTop = 3020 * 80;
  assert.equal(readingDate(view, transcriptDates(rows)), "2026-12-02");
  assert.ok(reads() < 20);
});
