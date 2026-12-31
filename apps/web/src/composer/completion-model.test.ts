import assert from "node:assert/strict";
import test from "node:test";
import { messageMentions } from "../lib/message-mentions.ts";
import {
  type Completion,
  commandChoices,
  completionTabEnter,
  insertCompletion,
  triggerAt,
} from "./completion-model.ts";

test("without a candidate, Enter closes without sending, Tab and newlines pass through", () => {
  const input = { tab: false, repeat: false, newline: false, hasChoice: false };
  assert.equal(completionTabEnter(input), "close");
  assert.equal(completionTabEnter({ ...input, tab: true }), "pass");
  assert.equal(completionTabEnter({ ...input, newline: true }), "pass");
});

test("Tab and Enter only pick once when a candidate is ready", () => {
  for (const tab of [true, false]) {
    const input = { tab, repeat: false, newline: false, hasChoice: true };
    assert.equal(completionTabEnter(input), "pick");
    assert.equal(completionTabEnter({ ...input, repeat: true }), "swallow");
  }
});

test("mid-sentence picks leave the original word to the right of the caret intact", () => {
  for (const [trigger, insert, kind] of [
    ["@doc", "@work/docs/notes.md", "file"],
    ["/pdf", "/skill:pdf", "skill"],
  ] as const) {
    const before = `Read ${trigger}`;
    for (const after of ["before submitting", "Chapter-A."]) {
      const text = before + after;
      const token = triggerAt(text, before.length);
      assert.ok(token, text);
      assert.deepEqual(insertCompletion(text, token, { insert, kind, label: insert, hint: "" }), {
        text: `Read ${insert} ${after}`,
        cursor: `Read ${insert} `.length,
      });
    }
  }
  assert.equal(triggerAt("Look at /dir/file", 12), undefined);
  assert.equal(triggerAt("Look at /report.md", 12), undefined);
});

test("inline slash completes a skill, but not a path, URL, email or code", () => {
  for (const text of ["试试／pdf", "用 /skill:pdf", "问题：/pdf"]) {
    assert.equal(triggerAt(text, text.length)?.kind, "slash");
  }
  for (const text of [
    "https://foo",
    "https://中文/pdf",
    "src/文档/pdf",
    "C:\\工具/pdf",
    "https://中文@host",
    "/etc/hosts",
    "C:/tmp",
    "foo/bar",
    "a@b",
    "示例 `用 /pdf",
    "~~~ts\n /pdf",
    "\n```\n@note",
    "/tmp/foo.md",
    "看@ws-1/demo.md",
    "查 @t-2，",
  ]) {
    assert.equal(triggerAt(text, text.length), undefined, text);
  }
});

test("action ranking uses the short skill name and only offers inline skills after text", () => {
  const commands: Completion[] = [
    { kind: "command", insert: "/compact", label: "Compact context", hint: "/compact" },
    { kind: "template", insert: "/compare", label: "compare PDFs", hint: "/compare" },
    { kind: "skill", insert: "/skill:pdf", label: "Read a document", hint: "/skill:pdf" },
  ];
  assert.deepEqual(commandChoices(commands, "", false), commands);
  assert.equal(commandChoices(commands, "pdf", false)[0]?.insert, "/skill:pdf");
  assert.deepEqual(commandChoices(commands, "", true), commands.slice(-1));
  assert.deepEqual(commandChoices(commands, "compact", true), []);
  assert.equal(triggerAt("请用／skill：pdf", 12)?.query, "skill:pdf");
});

test("only explicit mentions receive UTF-16 ranges in the composer", () => {
  const text =
    '🐾 对照@ws-1/初访/043.txt 和 @"work/第二 次/043.txt"，看@t-12。 x@t-13 @foo / @t-2.md ` @t-3 `';
  assert.deepEqual(
    messageMentions(text).map(({ start, end }) => text.slice(start, end)),
    ["@ws-1/初访/043.txt", '@"work/第二 次/043.txt"', "@t-12"],
  );
});
