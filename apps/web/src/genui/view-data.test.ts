import assert from "node:assert/strict";
import test from "node:test";
import {
  chartFields,
  chartSeries,
  genuiMarkdown,
  selectedRow,
  unitParts,
  withUnit,
} from "@eevee/genui";
import { createElement } from "react";
import { calendarWeeks, focusDay } from "./calendar-data.ts";
import {
  axisRatio,
  chartPoints,
  chartTicks,
  liesFlat,
  nameSpots,
  nameThatFits,
  niceTicks,
  pieShares,
  pointScale,
  scatterScale,
  shareText,
  sparkGeometry,
  tickFormat,
  tipPosition,
} from "./chart-data.ts";
import { chartDomain } from "./chart-domain.ts";
import { createFormat, segmentsFit, textWidth } from "./format.ts";
import { inputNumber, moveNumber } from "./number-data.ts";
import { rowId, rowKeys, sortRows, tableColumns } from "./table-data.ts";

test("scatter positions preserve distance, ties, and source values when choosing a point", () => {
  const rows = [
    { x: 10, y: 40 },
    { x: 10, y: 12 },
    { x: 30, y: null },
    { x: 20, y: 50 },
    { x: 50, y: 20 },
  ];
  const points = chartPoints(rows, chartFields(rows, { type: "scatter", x: "x", y: "y" }));
  const { middle, near } = scatterScale(points, 40, 360);
  assert.equal(middle(0), middle(1));
  assert.equal(middle(3) - middle(0), (middle(4) - middle(0)) / 4);
  const y = (v: number) => 100 - v;
  assert.equal(near(middle(0), 60, points, y), 0);
  assert.equal(near(middle(0) + 2, 87, points, y), 1);
  assert.equal(near(middle(2), 50, points, y), 3);
  assert.equal(near(middle(4), 81, points, y), 4);
  assert.deepEqual(chartTicks("scatter", [4100, 4000]), chartTicks("line", [4100, 4000]));
});

test("a sorted scatter plot and the source-order export pick the same elapsed reading", () => {
  const rows = [
    { id: 2, x: 30, time: "1:30" },
    { id: "2", x: 10, time: "1:05" },
  ];
  const data = rows.toSorted((a, b) => a.x - b.x);
  const fields = chartFields(data, {
    type: "scatter",
    x: "x",
    y: "time",
    yLabel: "Trip",
    selectBy: "id",
    format: "duration",
  });
  assert.deepEqual(fields.headings, ["Trip"]);
  const points = chartPoints(data, fields);
  const chosen = selectedRow(data, fields.selectBy, "2");
  assert.equal(chosen, 0);
  assert.equal(points[chosen]?.selection, "2");
  assert.deepEqual(points[chosen]?.values, [65]);
  const source = `<Chart title="Times" type="scatter" data={${JSON.stringify(rows)}} x="x" y="time" yLabel="Trip" selectBy="id" format="duration" selected="2" />`;
  assert.match(
    genuiMarkdown(source) ?? "",
    /id .* x .* Trip[\s\S]*☐ .* 30 .* 1:30[\s\S]*☑ .* 10 .* 1:05/,
  );
});

test("one x gets a centered tick, and scatter projections work across the finite number range", () => {
  const plot = (xs: number[]) =>
    scatterScale(
      xs.map((key) => ({ key, name: String(key), values: [2] })),
      20,
      320,
    );
  const one = plot([27, 27, 27]);
  assert.equal(one.middle(0), 170);
  assert.deepEqual(one.ticks, [27]);
  const many = plot([-1e308, 0, 1e308]);
  assert.ok(many.middle(0) > 20 && many.middle(2) < 320);
  assert.equal(many.middle(1), 170);
});

test("calendar weeks follow the locale, preserving leap day and all dates at the year boundary", () => {
  const zh = calendarWeeks("2028-02-28", 2, "zh-CN");
  assert.equal(zh.dates.length, 7);
  assert.deepEqual(zh.dates.slice(0, 3), ["2028-02-28", "2028-02-29", "2028-03-01"]);
  assert.equal(zh.labels[0], "周一");
  const en = calendarWeeks("2028-12-31", 2, "en");
  assert.equal(en.labels[0], "Sun");
  assert.equal(en.dates[2], "2029-01-02");
  assert.equal(calendarWeeks("1000-01-01", 1, "en").dates.filter(Boolean).at(0), "1000-01-01");
  assert.equal(calendarWeeks("9999-12-15", 16, "zh-CN").dates.filter(Boolean).at(-1), "9999-12-31");
  assert.equal(calendarWeeks("2026-11-01", 31, "zh-CN").dates.length, 42);
});

test("calendar navigation stays in the highlighted date range", () => {
  assert.equal(focusDay("ArrowDown", 1, 12), 8);
  assert.equal(focusDay("ArrowUp", 3, 12), 0);
  assert.equal(focusDay("ArrowRight", 12, 12), 12);
  assert.equal(focusDay("ArrowLeft", 12, 12), 11);
  assert.equal(focusDay("End", 3, 12), 12);
  assert.equal(focusDay("Home", 3, 12), 0);
  assert.equal(focusDay("Enter", 1, 12), undefined);
});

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

test("ticks stay finite, distinct and bracketing at the edges of the number range", () => {
  for (const [low, high] of [
    [100_000_000, 100_000_000.0001],
    [0, 1e-323],
    [-1e308, 1e308],
    [0, Number.MAX_VALUE],
  ] as const) {
    const ticks = niceTicks(low, high);
    assert.ok(ticks.length >= 2 && ticks.length <= 7, String(high));
    assert.ok((ticks[0] ?? 1) <= low && (ticks.at(-1) ?? 0) >= high);
    for (const [i, tick] of ticks.entries()) {
      assert.ok(Number.isFinite(tick));
      if (i) assert.ok(tick > (ticks[i - 1] ?? tick));
    }
  }
});

test("decimal steps keep fine adjustments while an unfinished number has no value", () => {
  assert.equal(inputNumber(" 12.123456789 "), 12.123456789);
  for (const draft of [undefined, " ", "-", "1e-", "Infinity", "5px"])
    assert.equal(inputNumber(draft), undefined);
  assert.equal(moveNumber(0.1, 0.2), 0.3);
  assert.equal(moveNumber(5.1, -0.01), 5.09);
  assert.equal(moveNumber(1e-7, 1.5e-7), 2.5e-7);
  assert.equal(moveNumber(1e-250, 1e-250), 2e-250);
  assert.equal(createFormat("en").reading(0.105, "%"), "0.105%");
});

test("small prices keep their magnitude in the chart, tooltip and controls", () => {
  const { quantity, compact } = createFormat("en");
  assert.equal(quantity(0.000148, "$"), "$0.000148");
  assert.equal(compact(-0.000145), "-0.000145");
  assert.notEqual(compact(1e-12), compact(2e-12));
});

test("the largest and smallest finite readings stay readable", () => {
  const { precise } = createFormat("en");
  for (const value of [Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, -Number.MIN_VALUE]) {
    const shown = Number(precise(value));
    assert.ok(Number.isFinite(shown), precise(value));
    assert.equal(Math.sign(shown), Math.sign(value));
  }
});

test("line scales show changes in a narrow range while bars retain their baseline", () => {
  const times = [1912, 1880, 1846, 1851, 1790, 1775, 1702, 1675];
  assert.deepEqual(chartTicks("line", times), [1600, 1700, 1800, 1900, 2000]);
  assert.deepEqual(chartTicks("line", times, "duration"), [1620, 1680, 1740, 1800, 1860, 1920]);
  assert.deepEqual(chartTicks("line", [2, 59], "duration"), [0, 15, 30, 45, 60]);
  assert.deepEqual(chartTicks("bar", [3600, 7200], "duration"), [0, 1800, 3600, 5400, 7200]);
  assert.ok(chartTicks("bar", times).includes(0));
  assert.ok(chartTicks("bar", [-100, -110]).includes(0));
  for (const value of [0, 1, -1]) assert.ok(chartTicks("line", [value]).length > 1);
  assert.equal(axisRatio(0, -1e308, 1e308), 0.5);
});

test("an axis switches to more precise labels if adjacent ticks would read alike", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const { compact, precise } = createFormat(locale);
    for (const data of [
      [220101, 220155],
      [1.00015, 1.00016],
      [1e-28, 1.001e-28],
    ]) {
      const ticks = chartTicks("line", data);
      const format = tickFormat(ticks, compact, precise);
      assert.equal(new Set(ticks.map(format)).size, ticks.length);
    }
  }
});

test("ordered numeric, date and time line charts preserve the distances between samples", () => {
  for (const keys of [
    [0, 1, 10],
    [15, 14, 5],
    ["2028-02-28", "2028-02-29", "2028-03-09"],
    ["09:00", "09:06", "10:00"],
    ["09:10:00", "09:09:59", "09:09:50"],
    ["2028-12-31T23:58", "2028-12-31T23:59", "2029-01-01T00:08"],
    ["2026-03-08T01:50", "2026-03-08T02:00", "2026-03-08T03:30"],
    ["2028-05-07T09:00Z", "2028-05-07T09:06Z", "2028-05-07T10:00Z"],
    ["2028-05-07T09:00+08:00", "2028-05-07T09:06+08:00", "2028-05-07T10:00+08:00"],
  ]) {
    const scale = pointScale(chartDomain("line", keys), 40, 340);
    assert.deepEqual(
      keys.map((_, index) => scale.middle(index)),
      [90, 110, 290],
    );
    assert.equal(scale.at(99), 0);
    assert.equal(scale.at(114), 1);
    assert.equal(scale.at(199), 1);
    assert.equal(scale.at(201), 2);
    assert.equal(scale.at(341), 3);
    assert.equal(scale.at(0), -1);
    const spots = nameSpots(["1", "2", "3"], {
      left: 40,
      right: 340,
      text: 10,
      width: 350,
      middle: scale.middle,
    });
    assert.deepEqual(
      spots.map(({ x }) => x),
      [90, 110, 290],
    );
  }
});

test("compact time labels move only the shared date and zone into the caption", () => {
  for (const [keys, context, labels] of [
    [["2028-02-28", "2028-03-02"], "2028", ["02-28", "03-02"]],
    [["2026-12-31", "2027-01-01"], "", ["2026-12-31", "2027-01-01"]],
    [["2028-05-02T09:00Z", "2028-05-02T10:39Z"], "2028-05-02 UTC", ["09:00", "10:39"]],
    [
      ["2028-05-02T23:10+08:00", "2028-05-03T07:30+08:00"],
      "2028 UTC+08:00",
      ["05-02 23:10", "05-03 07:30"],
    ],
  ] as const) {
    const domain = chartDomain("line", keys);
    assert.equal(domain.context, context);
    assert.deepEqual(domain.labels, labels);
    assert.deepEqual(chartDomain("bar", keys).labels, keys);
  }
});

test("touching a line mark favors its height over a neighboring date a pixel away", () => {
  const rows = [
    { day: 0, v: 35 },
    { day: 1, v: 85 },
    { day: 250, v: 40 },
  ];
  const points = chartPoints(rows, chartFields(rows, { type: "line", x: "day", y: "v" }));
  const scale = pointScale(
    chartDomain(
      "line",
      rows.map((row) => row.day),
    ),
    40,
    340,
  );
  const y = (value: number) => 100 - value;
  assert.equal(scale.near(94, 65, points, y), 0);
  assert.equal(scale.near(87, 13, points, y), 1);
  assert.equal(scale.near(94, 40, points, y), 1);
  assert.equal(scale.near(290, 60, points, y), 2);
  assert.equal(scale.near(0, 65, points, y), -1);
  assert.equal(scale.near(345, 65, points, y), 3);
});

test("pie shares work even when a total would overflow", () => {
  assert.equal(pieShares([undefined, 10]), undefined);
  assert.equal(pieShares([-3, 10]), undefined);
  assert.equal(pieShares([0, 0]), undefined);
  assert.deepEqual(pieShares([0, 2]), [0, 1]);
  assert.deepEqual(pieShares([2, 6]), [0.25, 0.75]);
  assert.deepEqual(pieShares([1e308, 1e308]), [0.5, 0.5]);
  assert.deepEqual([0, 0.001, 0.5, 0.999, 1].map(shareText), ["0%", "<1%", "50%", ">99%", "100%"]);
});

test("a sparkline breaks at missing readings, marks isolated values and respects shared bounds", () => {
  const gap = sparkGeometry([0, null, 2, 1], 0, 4);
  assert.equal(gap?.d, "M2 22M66 12L98 17");
  assert.deepEqual(gap?.dots, [
    { x: 2, y: 22 },
    { x: 98, y: 17 },
  ]);
  assert.equal(sparkGeometry([5, 5])?.d, "M2 12L98 12");
  assert.equal(sparkGeometry([null, null]), undefined);
  assert.equal(sparkGeometry([-1e308, 1e308])?.d, "M2 22L98 2");
});

test("bars, strings, mixed keys and unordered lines keep their original categories", () => {
  const keys = [
    [0, 1, 10],
    ["0", "1", "10"],
    [0, 2, 1],
    [0, 0, 1],
    ["2028-02-27", "2028-02-31", "2028-03-06"],
    ["10:00", "10:60", "17:00"],
    ["00:00", "07:00", "24:00"],
    ["09:00", "09:06", "09:04"],
    ["09:00", "09:06", "2026-08-10T10:00"],
    ["2026-08-10", "2026-08-10T10:00", "2026-08-11T10:00"],
    ["2028-05-07T09:00Z", "2028-05-07T09:06", "2028-05-07T10:00Z"],
    ["2028-05-07T09:00+08:00", "2028-05-07T09:06+08:00", "2028-05-07T10:00+07:00"],
    [0, "1", 10],
  ];
  for (const [i, names] of keys.entries()) {
    const scale = pointScale(chartDomain(i === 0 ? "bar" : "line", names), 40, 340);
    assert.deepEqual(
      names.map((_, index) => scale.middle(index)),
      [90, 190, 290],
    );
    assert.equal(scale.at(139), 0);
    assert.equal(scale.at(140), 1);
  }
  assert.equal(pointScale(chartDomain("line", [5]), 40, 340).middle(0), 190);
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

test("a duration chart plots seconds, including fractions, and keeps missing samples", () => {
  const rows = ["31:52", "30:14.5", null, "1:02:03.025", 47, "12:60"].map((time, i) => ({
    time,
    i,
  }));
  assert.deepEqual(
    chartPoints(
      rows,
      chartFields(rows, { type: "line", x: "i", y: "time", format: "duration" }),
    ).map((p) => p.values[0]),
    [1912, 1814.5, undefined, 3723.025, 47, undefined],
  );
});

test("a chart point keeps the x value it is selected by", () => {
  const rows = [{ x: 0, y: 1 }, { x: "0", y: null }, { y: 3 }];
  assert.deepEqual(
    chartPoints(rows, chartFields(rows, { type: "line", x: "x", y: "y" })).map(
      ({ key, values }) => [key, ...values],
    ),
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

test("long headings and touch tips stay inside a narrow plot on either side of the cursor", () => {
  for (const width of [136, 290, 512]) {
    for (const at of [0, width / 4, width / 2, width / 2 + 1, width]) {
      const { left, right, maxWidth } = tipPosition(at, width);
      const inset = left ?? right ?? -1;
      assert.ok(inset >= 0 && inset + maxWidth <= width);
      assert.ok(maxWidth >= Math.min(128, width));
    }
    const short = nameThatFits("一条实际宽度远超屏幕的横轴标签".repeat(8), width / 2, 12);
    assert.ok(short.endsWith("…"));
    assert.ok(textWidth(short, 12) <= width / 2);
  }
  assert.equal(nameThatFits("Oct 2", 70, 12), "Oct 2");
});

test("an id can't be taken for a row that has none", () => {
  const keys = rowKeys([{ id: "#1" }, { id: null }, { id: "row:1" }]);
  assert.equal(new Set(keys).size, 3);
});

test("a panel is known by its value, or by its key when that says nothing", () => {
  const panels = [{ key: "a" }, { key: "0", value: "a" }, { key: "1", value: "a" }, { key: "2" }];
  assert.deepEqual(panelIds(panels), ["key:a", "value:a", "key:1", "key:2"]);
});
