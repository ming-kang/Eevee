import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, createStateStore, render } from "../src/index.ts";

const host = { useTicket: () => undefined, draft() {}, open() {}, copy() {} };
function show(expression: string) {
  const { tree, diagnostics } = render(compile(`<Text>{${expression}}</Text>`), {
    state: createStateStore(),
    host,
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
