import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG, check, controlValues, genuiMarkdown, replyProblems } from "../src/index.ts";
import { elements, interact } from "./interaction.ts";

const sample = '<Calendar title="Release" start="2028-02-28" startHour="09:30" duration={2} />';
const fence = (s: string) => `\`\`\`genui\n${s}\n\`\`\``;

test("a calendar span counts complete days across leap day and year boundaries", () => {
  assert.deepEqual(replyProblems(fence(sample)), []);
  assert.equal(genuiMarkdown(sample), "Release: 2028-02-28 09:30 → 2028-03-01 09:30");
  assert.equal(
    genuiMarkdown(sample.replace("2028-02-28", "2028-12-31")),
    "Release: 2028-12-31 09:30 → 2029-01-02 09:30",
  );
  const noTime = sample.replace(' startHour="09:30"', "");
  assert.equal(
    genuiMarkdown(noTime.replace("2028-02-28", "2025-03-08")),
    "Release: 2025-03-08 → 2025-03-10",
  );
  assert.equal(
    genuiMarkdown(noTime.replace("2028-02-28", "1000-01-01")),
    "Release: 1000-01-01 → 1000-01-03",
  );
  assert.equal(
    genuiMarkdown(noTime.replace("2028-02-28", "9999-12-29")),
    "Release: 9999-12-29 → 9999-12-31",
  );
});

test("a selected calendar day is quoted without moving the scheduled start", () => {
  const source = `const [day,pick]=useState("2028-02-28")
<Calendar title="Release" start="2028-02-28" duration={2} selected={day} onSelect={pick} />
<Text>{daysBetween("2028-02-28", day)}</Text>`;
  const { draw, fire, errors } = interact(source);
  const { tree } = draw();
  assert.deepEqual(controlValues(tree), ["Release: 2028-02-28"]);
  fire(tree, "Calendar", "onSelect", "2028-02-29");
  const next = draw().tree;
  assert.deepEqual(controlValues(next), ["Release: 2028-02-29"]);
  assert.equal(elements(next, "Calendar")[0]?.props.start, "2028-02-28");
  assert.equal(elements(next, "Text")[0]?.children[0], "1");
  assert.deepEqual(errors, []);
  assert.deepEqual(replyProblems(fence(source)), []);
  const broken = source.replace(
    'daysBetween("2028-02-28", day)',
    'day === "2028-02-29" ? day.date : day',
  );
  assert.equal(replyProblems(fence(broken))[0]?.after, "Calendar");
});

test("impossible calendar spans, invalid times and hidden selections are diagnosed", () => {
  for (const [from, to] of [
    ["2028-02-28", "2027-02-29"],
    ["2028-02-28", "9999-12-30"],
    ["09:30", "24:30"],
    ["{2}", "{1.5}"],
    ["{2}", "{0}"],
    ["{2}", "{32}"],
    ["/>", 'selected="2028-03-02" />'],
  ] as const) {
    const code = sample.replace(from, to);
    assert.equal(check(code, { catalog: CATALOG }).sound, false, code);
  }
  assert.deepEqual(replyProblems(fence(sample.replace("{2}", "{31}"))), []);
});

test("calendar selection is a local action", () => {
  const source = sample.replace("/>", "onSelect={v => eevee.draft(v)} />");
  const { draw, fire, calls, errors } = interact(source);
  fire(draw().tree, "Calendar", "onSelect", "2028-02-29");
  assert.deepEqual(calls, []);
  assert.match(errors[0] ?? "", /Button/);
});
