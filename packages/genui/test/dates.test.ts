import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, createStateStore, render } from "../src/index.ts";
import { elements, interact } from "./interaction.ts";

const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
function show(expression: string, locale?: string) {
  const { tree, diagnostics } = render(compile(`<Text>{${expression}}</Text>`), {
    state: createStateStore(),
    host,
    locale,
  });
  const node = typeof tree === "string" ? undefined : tree.children[0];
  return diagnostics[0]?.message ?? (typeof node === "object" ? node.children[0] : undefined);
}

test("adds days across months, years and leap days", () => {
  assert.equal(show(`addDays("2027-01-20", 14)`), "2027-02-03");
  assert.equal(show(`addDays("2028-02-28", 1)`), "2028-02-29");
  assert.equal(show(`addDays("2027-01-06", -6)`), "2026-12-31");
});

test("counts days and formats with the weekday", () => {
  assert.equal(show(`daysBetween("2026-12-24", "2027-01-06")`), "13");
  assert.match(String(show(`formatDate("2027-01-06")`)), /2027/);
});

test("clock arithmetic keeps minutes and rolls a dated reading across midnight", () => {
  assert.equal(show('addHours("09:30", 24)'), "09:30");
  assert.equal(show('addHours("01:20", -3.5)'), "21:50");
  assert.equal(show('addHours("19:30", 5.75)'), "01:15");
  assert.equal(show('addMinutes("00:05", -10)'), "23:55");
  assert.equal(show('addMinutes("2028-03-01T00:05", -10)'), "2028-02-29T23:55");
  assert.equal(show('addHours("2028-12-31T23:45", 48)'), "2029-01-02T23:45");
  assert.equal(show('formatTime(addHours("09:30", 24))', "zh-CN"), "09:30");
  assert.match(String(show('formatTime("2028-01-02T13:05")', "en-US")), /1:05\s*PM/i);
});

test("a release slider shifts one instant before converting to both cities", () => {
  const { draw, fire } = interact(`const [hours, setHours] = useState(0)
<Slider label="Hours after release" min={0} max={3} step={0.5} value={hours} onChange={setHours} />
const instant = addHours("2026-12-31T16:30Z", hours)
const shanghai = inTimeZone(instant, "Asia/Shanghai")
const newYork = inTimeZone(instant, "America/New_York")
<Text>Shanghai: {shanghai.date} {shanghai.time}</Text>
<Text>New York: {newYork.date} {newYork.time}</Text>`);
  const initial = draw();
  assert.deepEqual(initial.diagnostics, []);
  fire(initial.tree, "Slider", "onChange", 0.5);
  const cities = elements(draw().tree, "Text").map(({ children }) => children.join(""));
  assert.deepEqual(cities, ["Shanghai: 2027-01-01 01:00", "New York: 2026-12-31 12:00"]);
});

test("shifts preserve fixed offsets and leave daylight saving to inTimeZone", () => {
  assert.equal(show('addHours("2026-12-31T23:30Z", 0.5)'), "2027-01-01T00:00Z");
  for (const offset of ["+05:30", "-03:30", "+14:00", "-00:00"]) {
    assert.equal(show(`addMinutes("2028-03-01T00:05${offset}", -10)`), `2028-02-29T23:55${offset}`);
  }
  const shifted = 'addMinutes("2027-03-28T00:59+00:00", 1)';
  assert.equal(show(shifted), "2027-03-28T01:00+00:00");
  assert.equal(show(`inTimeZone(${shifted}, "Europe/London").time`), "02:00");
});

test("clock arithmetic rejects ambiguous input, fractional minutes and out-of-range dates", () => {
  for (const value of [
    "09:30:00",
    "24:00",
    "9:30",
    "2027-02-29T09:30",
    "09:30Z",
    "09:30+08:00",
    "2027-08-01T02:30+14:01",
    "2027-08-01T02:30-03:60",
    "2027-08-01T02:30:00Z",
    "2027-02-29T02:30Z",
  ])
    assert.match(String(show(`addHours("${value}", 3)`)), /time|date/);
  assert.match(String(show('addHours("12:30", 1 / 0)')), /minute/);
  assert.match(String(show('addMinutes("00:05", 0.5)')), /minute/);
  assert.match(String(show('addMinutes("23:59", 9007199254740991)')), /minute/);
  assert.match(String(show('addHours("9999-12-31T23:45", 1)')), /range/);
  assert.match(String(show("formatTime(1675)")), /time/);
});

test("inTimeZone keeps calendar dates, fractional-hour offsets and the requested instant", () => {
  const local = 'inTimeZone("2028-03-01T01:15+08:00","America/Los_Angeles")';
  assert.equal(show(`${local}.date`, "zh-CN"), "2028-02-29");
  assert.equal(show(`${local}.time`), "09:15");
  assert.equal(show(`${local}.offsetMinutes`), "-480");
  const nepal = 'inTimeZone("2027-12-31T18:30Z","Asia/Kathmandu")';
  assert.equal(show(`${nepal}.date`), "2028-01-01");
  assert.equal(show(`${nepal}.time`, "en-US"), "00:15");
  assert.equal(show(`${nepal}.offsetMinutes`), "345");
  assert.equal(show('inTimeZone("2027-01-01T18:30-05:30","UTC").time'), "00:00");
});

test("inTimeZone follows the spring gap and the repeated hour in London", () => {
  const london = (value: string) => `inTimeZone("${value}", "Europe/London")`;
  assert.equal(show(`${london("2027-03-28T00:59Z")}.time`), "00:59");
  assert.equal(show(`${london("2027-03-28T01:00Z")}.time`), "02:00");
  for (const [hour, offset] of [
    ["00", "60"],
    ["01", "0"],
  ]) {
    const moment = london(`2027-10-31T${hour}:30Z`);
    assert.equal(show(`${moment}.time`), "01:30");
    assert.equal(show(`${moment}.offsetMinutes`), offset);
  }
});

test("time zone conversion never guesses the viewer's location or normalizes invalid dates", () => {
  for (const instant of [
    "2027-02-29T11:00Z",
    "2027-01-01T00:00",
    "12:30",
    "2027-05-01T24:00Z",
    "2027-05-01T11:30-26:30",
    "2027-05-01T11:30+08:71",
  ]) {
    assert.match(String(show(`inTimeZone("${instant}", "UTC").time`)), /instant|date|time/);
  }
  for (const zone of ["undefined", "null", '"Asia/MadeUp"', '"PST"', '"+02:00"', '""']) {
    assert.match(String(show(`inTimeZone("2028-03-01T09:00Z", ${zone}).date`)), /zone/);
  }
  assert.match(String(show('inTimeZone("9999-12-31T19:00Z","Asia/Tokyo").date')), /range/);
});

test("formatDuration prints the same reading as a chart, with signs and fractional seconds", () => {
  assert.equal(show("formatDuration(1675)"), "27:55");
  assert.equal(show("formatDuration(-3665.2)"), "-1:01:05.2");
  assert.equal(show("formatDuration(59.9999)"), "1:00");
  assert.equal(show('formatDuration(3599.9999,"m:ss")'), "60:00");
  assert.equal(show('formatDuration(-9.025,"hh:mm:ss")'), "-00:00:09.025");
  assert.match(String(show('formatDuration(65, "ms")')), /m:ss/);
  assert.match(String(show("formatDuration(1 / 0)")), /finite number/);
  assert.match(String(show("formatDuration(null)")), /finite number/);
});

test("explains invalid dates", () => {
  for (const bad of [`"2027-02-30"`, `"1月6日"`, "5", "undefined", "{}"])
    assert.match(String(show(`addDays(${bad}, 1)`)), /Expected a date/);
  assert.match(String(show(`addDays("9999-12-31", 1)`)), /out of range/);
  assert.match(String(show(`addDays("2027-01-01", 1/0)`)), /out of range/);
});

test("a program may still define its own helper with the same name", () => {
  const program = compile(
    `function addDays(date, n) { return "own" }\n<Text>{addDays("x", 1)}</Text>`,
  );
  const { tree, diagnostics } = render(program, { state: createStateStore(), host });
  assert.deepEqual(diagnostics, []);
  assert.match(JSON.stringify(tree), /own/);
});
