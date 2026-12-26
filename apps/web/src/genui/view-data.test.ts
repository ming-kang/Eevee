import assert from "node:assert/strict";
import test from "node:test";
import { chartSeries, unitParts, withUnit } from "@eevee/genui";
import { createElement } from "react";
import { chartPoints, liesFlat, nameSpots, niceTicks } from "./chart-data.ts";
import { createFormat, segmentsFit, textWidth } from "./format.ts";
import { rowId, rowKeys, sortRows, tableColumns } from "./table-data.ts";
import { panelIds } from "./tabs-data.ts";
import { layTimeline } from "./timeline-data.ts";

const widths = (cells: string[]) =>
  tableColumns({ columns: ["x"], rows: cells.map((x) => ({ x })) })[0]?.width;

test("cells wrap by the width of their text, not by its length", () => {
  assert.equal(widths(["running", "done"]), "short");
  assert.equal(widths(["等待你的回答"]), "short");
  assert.equal(widths(["把草稿保存移到后台"]), "medium");
  assert.equal(widths(["a file path of medium size"]), "medium");
  assert.equal(widths(["把草稿保存移到后台线程并在页面关闭之前写完"]), "long");
});

test("text inside an element counts towards the width of its cell", () => {
  const cell = createElement("p", null, "把草稿保存移到后台线程", ["并在页面关闭", "之前写完"]);
  assert.equal(tableColumns({ columns: ["x"], rows: [{ x: cell }] })[0]?.width, "long");
});

test("columns of numbers align right; only plain columns sort", () => {
  const rows = [
    { name: "a", size: 1, link: null },
    { name: "b", size: 2, link: ["x"] },
  ];
  const columns = tableColumns({ columns: ["name", "size", "link"], rows, sortable: true });
  assert.deepEqual(
    columns.map(({ number, sorts }) => [number, sorts]),
    [
      [false, true],
      [true, true],
      [false, false],
    ],
  );
});

test("sorting is numeric, keeps blanks last and leaves the data alone", () => {
  const rows = [{ v: "v10" }, {}, { v: "v9" }];
  assert.deepEqual(sortRows(rows, { key: "v", down: false }, "en"), [
    { v: "v9" },
    { v: "v10" },
    {},
  ]);
  assert.deepEqual(sortRows(rows, { key: "v", down: true }, "en"), [{ v: "v10" }, { v: "v9" }, {}]);
  assert.deepEqual(rows, [{ v: "v10" }, {}, { v: "v9" }]);
});

test("rows that repeat an id still get their own key", () => {
  const rows = [{ id: "a" }, { id: "a" }, {}, { id: createElement("code", null, "a") }];
  assert.deepEqual(rowKeys(rows), ['id:"a"', "row:1", "row:2", "row:3"]);
});

test('rows with the ids 1 and "1" keep their type and get different keys', () => {
  const rows = [{ id: 1 }, { id: "1" }, { id: 1 }, { id: Number.NaN }, { id: true }];
  assert.deepEqual(rows.map(rowId), [1, "1", 1, undefined, undefined]);
  assert.equal(new Set(rowKeys(rows)).size, rows.length);
  assert.deepEqual(rowKeys(rows.toReversed()).slice(-2).toReversed()[1], rowKeys(rows)[1]);
});

test("a series is a key or a labelled key, and a pie shows one", () => {
  const y = ["a", { key: "b", label: "B" }];
  assert.deepEqual(chartSeries("line", y), [
    { key: "a", label: "a" },
    { key: "b", label: "B" },
  ]);
  assert.equal(chartSeries("pie", y).length, 1);
  assert.deepEqual(chartSeries("line", [{ key: "n", label: null }]), [{ key: "n", label: "n" }]);
});

test("bars lie flat only when their names do not fit under upright ones", () => {
  const one = { type: "bar", series: 1 };
  const box = { width: 360, text: 11 };
  assert.equal(liesFlat(one, ["Mon", "Tue"], [1, 2], box), false);
  assert.equal(liesFlat(one, Array(9).fill("packages/genui"), [1, 2], box), true);
  assert.equal(liesFlat(one, Array(9).fill("packages/genui"), [1, -2], box), false);
});

test("ticks cover the data, including tiny and flat ranges", () => {
  assert.deepEqual(niceTicks(0, 87), [0, 25, 50, 75, 100]);
  assert.deepEqual(niceTicks(-3, 5), [-4, -2, 0, 2, 4, 6]);
  assert.equal(new Set(niceTicks(0, 1e-12)).size, niceTicks(0, 1e-12).length);
  assert.ok(niceTicks(0, 0).length > 1);
});

test("units sit where the reader expects them", () => {
  assert.equal(withUnit("-3", "$"), "-$3");
  assert.equal(withUnit("\u22123", "$"), "\u2212$3");
  assert.equal(withUnit("3", "%"), "3%");
  assert.equal(withUnit("3", "°"), "3°");
  assert.deepEqual(unitParts("-1,234", "$"), ["-$", "1,234", ""]);
  assert.equal(createFormat("en").quantity(-1234.5, "$"), "-$1,234.5");
  assert.equal(withUnit("3", "天"), "3\u00a0天");
  assert.equal(createFormat("zh-CN").compact(123_456), "12.3万");
  assert.equal(createFormat("en").compact(123_456), "123.5K");
});

test("options become segments only when all of them fit", () => {
  const box = { width: 300, size: 13 };
  assert.equal(segmentsFit(["A", "B", "C"], box), true);
  assert.equal(segmentsFit(["A"], box), false);
  assert.equal(segmentsFit(["A", "B", "C", "D", "E"], box), false);
  assert.equal(segmentsFit(["方案一", "方案二"], { width: 60, size: 13 }), false);
  assert.equal(segmentsFit(["a rather long option", "B"], box), false);
});

test("an end date covers its whole day but is named as that day", () => {
  const { spans, length, show, last } = layTimeline(
    [
      { label: "Build", start: "2027-01-06", end: "2027-01-08" },
      { label: "Ship", start: "2027-01-10" },
    ],
    String,
  );
  const day = 86_400_000;
  assert.equal((spans[0]?.end ?? 0) - (spans[0]?.start ?? 0), 3 * day);
  assert.equal(spans[1]?.end, undefined);
  assert.equal(length, 4 * day);
  assert.deepEqual([show(spans[0]?.last ?? 0), show(last)], ["1/8", "1/10"]);
});

test("times on one day leave the date out; numbers use their own format", () => {
  const { show, from } = layTimeline(
    [{ label: "Run", start: "2027-01-06T09:30", end: "2027-01-06T10:05" }],
    String,
  );
  assert.equal(show(from), "09:30");
  assert.equal(
    layTimeline([{ label: "a", start: 1, end: 3 }], (value) => `#${value}`).show(2),
    "#2",
  );
});

test("a chart point keeps the x value it is selected by", () => {
  const rows = [{ x: 0, y: 1 }, { x: "0", y: null }, { y: 3 }];
  assert.deepEqual(
    chartPoints(rows, "x", [{ key: "y", label: "Y" }]).map(({ key, values }) => [key, ...values]),
    [
      [0, 1],
      ["0", undefined],
      [undefined, 3],
    ],
  );
});

test("the selected point is always named, inside the chart and clear of other names", () => {
  const at = (names: string[], chosen?: number) =>
    nameSpots(names, { left: 40, right: 340, width: 344, text: 10, chosen });
  const days = Array.from(
    { length: 26 },
    (_, day) => `2026-12-${String(day + 1).padStart(2, "0")}`,
  );
  for (const chosen of [undefined, 0, 1, 12, 24, 25]) {
    const spots = at(days, chosen);
    if (chosen !== undefined) assert.ok(spots.some(({ index }) => index === chosen));
    let end = 0;
    for (const { index, x } of spots) {
      const half = textWidth(days[index] as string, 10) / 2;
      assert.ok(x - half >= end, `${chosen}: ${index}`);
      end = x + half;
    }
    assert.ok(end <= 344, `${chosen}`);
  }
  assert.deepEqual(
    at(["a", "b", "c"], 1).map(({ index, x }) => [index, x]),
    [
      [0, 90],
      [1, 190],
      [2, 290],
    ],
  );
});

test("an id can't be taken for a row that has none", () => {
  const keys = rowKeys([{ id: "#1" }, { id: null }, { id: "row:1" }]);
  assert.equal(new Set(keys).size, 3);
});

test("a panel is known by its value, or by its key when that says nothing", () => {
  const panels = [{ key: "a" }, { key: "0", value: "a" }, { key: "1", value: "a" }, { key: "2" }];
  assert.deepEqual(panelIds(panels), ["key:a", "value:a", "key:1", "key:2"]);
});
