import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAnsi, resolveCarriageReturns, stripAnsi } from "../src/lib/ansi.ts";

test("parseAnsi parses basic SGR colors, styles, resets, and merges adjacent spans", () => {
  const spans = parseAnsi("\u001b[1;32mPASS\u001b[0m src/a.test.ts");
  assert.deepEqual(spans, [
    { text: "PASS", style: { bold: true, fg: { kind: "named", name: "green" } } },
    { text: " src/a.test.ts", style: {} },
  ]);
});

test("parseAnsi supports 256-color, colon-separated SGR, and 24-bit RGB sequences", () => {
  const spans = parseAnsi("\u001b[38:5:208morange\u001b[39m \u001b[38;2;10;20;30mrgb\u001b[0m");
  assert.equal(spans.length, 3);
  assert.equal(spans[0]?.text, "orange");
  assert.deepEqual(spans[0]?.style.fg, { kind: "rgb", css: "rgb(255 135 0)" });
  assert.equal(spans[1]?.text, " ");
  assert.equal(spans[1]?.style.fg, undefined);
  assert.equal(spans[2]?.text, "rgb");
  assert.deepEqual(spans[2]?.style.fg, { kind: "rgb", css: "rgb(10 20 30)" });
});

test("resolveCarriageReturns collapses in-place progress updates while keeping CRLF lines", () => {
  assert.equal(resolveCarriageReturns("line1\r\n10%\r50%\r100%\r\ndone"), "line1\n100%\ndone");
});

test("stripAnsi removes CSI and OSC escape codes cleanly", () => {
  assert.equal(stripAnsi("\u001b]0;title\u0007\u001b[31mERR\u001b[0m ok"), "ERR ok");
});
