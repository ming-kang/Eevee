import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolSlot } from "@eevee/protocol";
import { backgroundTask, editPreview, nestedPreview, previewText } from "./tool-evidence.ts";
import { isEdit, ticketEditNoop } from "./tool-evidence-edit.ts";
import { type ToolStep, toolCallStep } from "./transcript.ts";
import {
  stepChanges,
  stepContent,
  stepHeading,
  stepSearchText,
  stepStatus,
  summarizeWork,
  toolNotes,
} from "./work-summary.ts";

const call = (name: string, args: ToolStep["args"], extra: Partial<ToolStep> = {}): ToolStep => ({
  name,
  key: "call",
  args,
  output: "model receipt",
  status: "done",
  ...extra,
});
const edit = (oldText: string, newText: string, extra?: Partial<ToolStep>) =>
  call(
    "ticket",
    {
      action: "edit",
      ticketId: "t-8",
      revision: 3,
      edits: [{ oldText, newText }],
    },
    extra,
  );

test("history headings describe the requested search, not a hit count or a first-person filter", () => {
  const list = call("history", { action: "search", source: "user", limit: 2 });
  assert.equal(stepHeading(list, "zh-CN").label, "查看最近 2 条用户消息");
  const query = call("history", {
    action: "search",
    source: "user",
    query: "大纲",
    marked: true,
    ticketId: "t-3",
    from: "2026-12-01",
  });
  const { label, detail } = stepHeading(query, "zh-CN");
  assert.equal(label, "在用户消息中搜索「大纲」");
  assert.match(detail, /已标记.*t-3.*2026-12-01/);
  assert.doesNotMatch(
    stepHeading(call("history", { ...list.args, cursor: 0 }), "zh-CN").label,
    /最近/,
  );
  assert.match(stepHeading({ ...query, status: "running" }, "zh-CN").label, /正在.*大纲/);
});

test("a long file name and its line range survive the compact heading", () => {
  const file = "worker-transcript-history-result-targets.test.ts";
  const step = call("read", { path: `packages/web/src/${file}`, offset: 42, limit: 1 });
  const heading = stepHeading(step, "zh-CN");
  assert.equal(heading.label, `读取 ${file}`);
  assert.match(heading.detail, /42/);
  assert.match(stepSearchText(step), /targets\.test\.ts/);
});

test("a new ticket is distinct from reopening an existing one", () => {
  assert.equal(
    stepHeading(call("ticket", { action: "open", content: "# Plan" }), "zh-CN").label,
    "新建工单",
  );
  assert.equal(
    stepHeading(call("ticket", { action: "open", ticketId: "t-6" }), "zh-CN").label,
    "重新打开工单",
  );
  assert.equal(
    stepHeading(call("read", { path: "src/example.ts" }), "zh-CN").label,
    "读取 example.ts",
  );
});

test("search uses the recorded snippets and typed targets, not URIs or cursors in the raw output", () => {
  const row = {
    entryId: 16,
    at: 100,
    source: "user",
    preview: "大纲建议",
    quote: "原文",
    imageCount: 3,
  };
  const step = call(
    "history",
    { action: "search", query: "大纲" },
    {
      output: "eevee:m-202 [Continue with cursor=100]",
      details: {
        kind: "history",
        rows: [row, { ...row, entryId: 33, source: "tool", preview: "eevee:m-999" }],
      },
    },
  );
  const content = stepContent(step, "zh-CN");
  assert.equal(content.output, "");
  assert.deepEqual(content.results?.rows[0]?.target, { kind: "local", key: "16:0" });
  assert.equal(content.results?.rows[1]?.target, undefined);
  const search = stepSearchText(step, "zh-CN");
  assert.match(search, /大纲建议.*引用 · 原文.*3 张图片/);
  assert.doesNotMatch(search, /202|Continue|cursor/);
  for (const details of [undefined, { kind: "history", rows: [{ ...row, entryId: -2 }] }]) {
    assert.equal(stepContent({ ...step, details }).results, undefined);
    assert.equal(stepContent({ ...step, details }).output, step.output);
  }
  assert.equal(stepContent({ ...step, status: "failed" }).output, step.output);
});

test("ticket list results retain their recorded titles and states; grep resolves paths in its scope", () => {
  const list = call(
    "ticket",
    { action: "list" },
    {
      details: { kind: "tickets", tickets: [{ ticketId: "t-7", title: "原始标题", closed: true }] },
    },
  );
  const row = stepContent(list, "zh-CN").results?.rows[0];
  assert.equal(row?.text, "原始标题");
  assert.equal(row?.target?.kind, "ticket");
  assert.match(stepSearchText(list, "zh-CN"), /t-7.*原始标题.*已关闭/);
  const grep = call(
    "grep",
    { path: "src" },
    {
      details: { kind: "grep", matches: [{ file: "short.ts", line: 42, text: "found" }] },
    },
  );
  assert.deepEqual(stepContent(grep).results?.rows[0]?.target, {
    kind: "match",
    path: "src/short.ts",
    line: 42,
  });
});

test("history targets distinguish questions, Worker replies, and unsent or missing replies", () => {
  const event = { entryId: 8, at: 90, preview: "notes" };
  const step = call(
    "history",
    { action: "read", range: "m-8..m-11" },
    {
      details: {
        kind: "history",
        rows: [
          { ...event, source: "question", questionId: "q-3" },
          { ...event, source: "reply", workerId: "w-7", answerEntryId: 25 },
          { ...event, source: "reply", workerId: "w-9" },
          { ...event, source: "router", entryId: 11 },
        ],
      },
    },
  );
  assert.deepEqual(
    stepContent(step).results?.rows.map((row) => row.target),
    [
      { kind: "local", key: "question:q-3" },
      { kind: "message", workerId: "w-7", entryId: 25 },
      undefined,
      { kind: "local", key: "11:0" },
    ],
  );
});

test("history rows from one multi-reply entry keep distinct ids and precise targets", () => {
  const event = { entryId: 9, at: 90, preview: "notes" };
  const step = call(
    "history",
    { action: "read", range: "m-9" },
    {
      details: {
        kind: "history",
        rows: [
          { ...event, source: "worker", workerId: "w-1" },
          { ...event, source: "reply", workerId: "w-1", answerEntryId: 41 },
          { ...event, source: "reply", workerId: "w-2", answerEntryId: 42 },
        ],
      },
    },
  );
  const rows = stepContent(step).results?.rows ?? [];
  assert.equal(new Set(rows.map((row) => row.id)).size, 3);
  assert.deepEqual(
    rows.map((row) => row.target),
    [
      { kind: "local", key: "9:0" },
      { kind: "message", workerId: "w-1", entryId: 41 },
      { kind: "message", workerId: "w-2", entryId: 42 },
    ],
  );
});

test("ticket replacements keep common context without inventing document line numbers", () => {
  const step = edit("# title\nold\ncontext\nremove", "# title\nnew\ncontext");
  assert.deepEqual(stepChanges(step), { added: 1, removed: 2 });
  assert.deepEqual(stepContent(step).edit, {
    requested: false,
    lines: [
      { kind: "ctx", text: "# title" },
      { kind: "del", text: "old" },
      { kind: "add", text: "new" },
      { kind: "ctx", text: "context" },
      { kind: "del", text: "remove" },
    ],
  });
  assert.equal(stepContent(step).output, "");
  assert.doesNotMatch(stepSearchText(step), /model receipt/);
  assert.match(stepSearchText(step), /context/);
  assert.deepEqual(stepContent(edit("same", "same")).edit?.lines, []);
  assert.deepEqual(stepChanges(edit("gone", "")), { added: 0, removed: 1 });
  assert.deepEqual(stepChanges(edit("same", "same")), { added: 0, removed: 0 });
  assert.deepEqual(stepChanges(edit("a", "b", { status: "unpaired" })), { added: 0, removed: 0 });
});

test("recorded patch wins over arguments, preserves EOF and spaces, and numbers distinct hunks", () => {
  const step = call(
    "edit",
    { path: "a", edits: [{ oldText: "wrong", newText: "guess" }] },
    {
      details: {
        patch:
          "--- a\n+++ a\n@@ -4,2 +4,2 @@\n common\n--- old\n+++ new\n@@ -80 +80 @@\n-gone\n+  \n\\ No newline at end of file\n",
      },
    },
  );
  assert.deepEqual(stepChanges(step), { added: 2, removed: 2 });
  assert.deepEqual(stepContent(step).edit?.lines, [
    { kind: "ctx", number: 4, text: "common" },
    { kind: "del", number: 5, text: "-- old" },
    { kind: "add", number: 5, text: "++ new" },
    { kind: "meta", text: "…" },
    { kind: "del", number: 80, text: "gone" },
    { kind: "add", number: 80, text: "  " },
    { kind: "meta", text: "\\ No newline at end of file" },
  ]);
  assert.doesNotMatch(stepSearchText(step), /guess|model receipt/);
  const fallback = { ...step, details: { diff: "- 7 x\n+ 7 y" } };
  assert.deepEqual(stepContent(fallback).edit?.lines[1], { kind: "add", number: 7, text: "y" });
});

test("unsettled edits show only the requested replacement and retain failures", () => {
  for (const status of ["pending", "running", "unpaired", "failed"] as const) {
    const step = edit("first", "second", { status, output: "explanation" });
    assert.equal(stepContent(step).edit?.requested, true);
    assert.equal(stepContent(step).output, "explanation");
    assert.deepEqual(stepChanges(step), { added: 0, removed: 0 });
  }
  assert.equal(
    stepContent(call("edit", { edits: [{ oldText: "a", newText: "b" }] })).edit?.requested,
    true,
  );
  assert.equal(stepContent(call("edit", undefined)).output, "model receipt");
});

test("previews bound huge lines and show change context or the last shell output", () => {
  const output = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  assert.equal(previewText(output).text.split("\n").length, 10);
  assert.equal(previewText(output, true).text.split("\n")[0], "line 190");
  const huge = "📓".repeat(10000);
  const preview = previewText(`x${huge}`);
  assert.equal(preview.shortened, true);
  assert.ok(preview.text.length <= 2048);
  const step = edit(`${output}\nold`, `${output}\n${huge}`);
  const { shown, shortened } = editPreview(stepContent(step).edit?.lines ?? []);
  assert.deepEqual(
    shown.map((row) => row.kind),
    ["ctx", "ctx", "ctx", "del", "add"],
  );
  assert.equal(shortened, true);
  assert.ok((shown.at(-1)?.text.length ?? 0) < 520);
  const bash = call("bash", { command: "run" }, { output });
  assert.doesNotMatch(stepSearchText(bash), /line 10\n/);
  assert.match(stepSearchText(bash), /line 199/);
});

test("writing content is not proof that all its lines were added", () => {
  const write = call("write", { path: "a", content: "foo\nbar\n" });
  assert.deepEqual(stepChanges(write), { added: 0, removed: 0 });
  assert.equal(stepHeading(write).label, "Wrote a");
  assert.equal(stepContent(write).input?.text, "foo\nbar\n");
  assert.equal(stepContent(write).output, "");
  assert.equal(stepContent({ ...write, status: "failed" }).input?.label, "Requested content");
  const request = call("edit", { path: "a", edits: [{ oldText: "foo", newText: "bar" }] });
  assert.deepEqual(stepChanges(request), { added: 0, removed: 0 });
});

test("tool discovery and workspace searches stay distinct in the work summary", () => {
  const discovery = call("tool_search", { query: "documentation" });
  assert.equal(summarizeWork([discovery]), "Searched tools");
  assert.equal(
    summarizeWork([discovery, call("grep", { pattern: "todo" })]),
    "Searched tools, searched files",
  );
});

test("the result, not the requested read limit, determines the range", () => {
  const read = call("read", { path: "a", offset: 8, limit: 50 }, { output: "a\nb" });
  assert.equal(stepHeading(read).detail, "lines 8–9");
  assert.equal(stepHeading({ ...read, status: "failed" }).detail.includes("57"), false);
});

test("failed and unpaired operations do not claim edits, dispatches or closure", () => {
  for (const status of ["failed", "unpaired"] as const) {
    const step = edit("a", "b", { status });
    assert.notEqual(stepHeading(step).label, "Edited ticket");
    assert.doesNotMatch(summarizeWork([step]), /updated/i);
    assert.notEqual(
      stepHeading(call("worker", { action: "send" }, { status })).label,
      "Sent to Worker",
    );
  }
  const close = call("worker", { action: "close", workerId: "w-1" });
  assert.equal(stepHeading(close).label, "Requested Worker closure");
  assert.doesNotMatch(summarizeWork([close]), /closed/i);
});

test("a finished slot without a matching entry is not evidence of success", () => {
  const slot: ToolSlot = {
    name: "edit",
    callId: "a",
    status: "done",
    output: "partial",
    details: { x: 1 },
  };
  const step = toolCallStep({ key: "a", name: "edit" }, undefined, "unpaired", slot);
  assert.equal(step.status, "unpaired");
  assert.equal(step.output, "partial");
  assert.deepEqual(step.details, { x: 1 });
});

test("PowerShell uses shell command, tail and exit status like Bash", () => {
  const step = call(
    "powershell",
    { command: "Get-Date" },
    { status: "failed", details: { exitCode: 9 } },
  );
  assert.equal(stepContent(step).command, "Get-Date");
  assert.equal(stepStatus(step), "Exit code 9");
});

test("a detached shell links only the actual recorded task and never claims completion", () => {
  const step = call(
    "bash",
    { command: "run", async: true },
    { details: { backgrounded: true, taskId: "task-3" } },
  );
  assert.equal(backgroundTask(step), "task-3");
  assert.equal(stepHeading(step).label, "Sent to background");
  assert.equal(stepContent(step).output, "");
  assert.equal(backgroundTask({ ...step, details: { taskId: "task-3" } }), undefined);
  const detached = { ...step, args: { command: "run" }, output: "progress" };
  assert.equal(stepContent(detached).output, "progress");
  assert.equal(stepStatus({ ...step, details: { timedOut: true } }), "Timed out");
});

test("coordination shows the actual request but keeps conditional results and unknown tools", () => {
  const start = call(
    "worker",
    { action: "start", ticketId: "t-2", title: "Review", prompt: "Check the profile" },
    { details: { workerId: "w-42", ticketId: "t-2" } },
  );
  assert.match(stepHeading(start).detail, /w-42/);
  assert.equal(stepContent(start).input?.text, "Check the profile");
  assert.equal(stepContent(start).output, "");
  for (const item of [
    call("worker", { action: "send", message: "reply" }),
    call("message_router", { message: "reply" }),
  ]) {
    assert.equal(stepContent(item).input?.text, "reply");
    assert.equal(stepContent(item).output, "");
  }
  assert.equal(stepContent(call("worker", { action: "close" })).output, "model receipt");
  for (const name of ["mcp__docs__read", "custom"]) {
    const result = stepContent(call(name, { url: "https://example.org", filter: "recent" }));
    assert.match(result.input?.text ?? "", /recent/);
    assert.equal(result.output, "model receipt");
  }
});

test("Code Mode surfaces failed children first and can reveal one buried search hit", () => {
  const calls = Array.from({ length: 100 }, (_, i) =>
    call(
      "read",
      { path: `file-${i}` },
      { key: `code/c${i}`, status: i === 90 ? "failed" : "done" },
    ),
  );
  assert.deepEqual(
    nestedPreview(calls, 0).map((step) => step.key),
    ["code/c90"],
  );
  assert.deepEqual(
    nestedPreview(calls, 0, "code/c80").map((step) => step.key),
    ["code/c90", "code/c80"],
  );
  assert.equal(nestedPreview(calls, 10).length, 10);
  assert.equal(nestedPreview(calls.slice(0, 80), 0).length, 0);
});

test("retained diagnostics still show when a duplicate is outside the visible preview", () => {
  const step = {
    output: "error\n".repeat(50),
    diagnostics: [{ severity: "error" as const, message: "error" }],
  };
  assert.deepEqual(toolNotes(step).errors, []);
  assert.deepEqual(toolNotes(step, "").errors, ["error"]);
});

test("represent partial tool results separately from preview limits", () => {
  assert.equal(toolNotes({ output: "", details: { truncated: true } }).partial, true);
  assert.equal(
    toolNotes({
      output: "",
      diagnostics: [{ code: "entry_limit", severity: "info", message: "limit" }],
    }).partial,
    true,
  );
});

test("ticket edits apply atomic replacements from one revision without legacy top-level fields", () => {
  const step = call(
    "ticket",
    {
      action: "edit",
      ticketId: "t-8",
      revision: 3,
      edits: [
        { oldText: "alpha", newText: "alpha plus" },
        { oldText: "beta\ngamma", newText: "beta" },
      ],
    },
    { details: { ticketId: "t-8", revision: 4, changed: true } },
  );
  assert.equal(isEdit(step), true);
  assert.deepEqual(stepChanges(step), { added: 1, removed: 2 });
  const content = stepContent(step);
  assert.equal(content.edit?.requested, false);
  assert.deepEqual(content.edit?.lines, [
    { kind: "del", text: "alpha" },
    { kind: "add", text: "alpha plus" },
    { kind: "meta", text: "…" },
    { kind: "ctx", text: "beta" },
    { kind: "del", text: "gamma" },
  ]);
  assert.equal(content.output, "");
  assert.equal(stepHeading(step).label, "Edited ticket");
  assert.equal(stepHeading(step).detail, "t-8");
  assert.equal(summarizeWork([step]), "Updated 1 ticket");

  const legacy = call(
    "ticket",
    { action: "edit", ticketId: "t-8", oldText: "alpha", newText: "omega" },
    { details: { ticketId: "t-8", revision: 4, changed: true } },
  );
  assert.equal(stepContent(legacy).edit, undefined);
  assert.deepEqual(stepChanges(legacy), { added: 0, removed: 0 });
  assert.equal(stepContent(legacy).output, "model receipt");
});

test("ticket close only renders a diff when final edits are supplied", () => {
  const plain = call(
    "ticket",
    { action: "close", ticketId: "t-8", revision: 3 },
    { details: { ticketId: "t-8", revision: 4, changed: true } },
  );
  assert.equal(isEdit(plain), false);
  assert.equal(stepContent(plain).edit, undefined);
  assert.equal(stepContent(plain).output, "model receipt");
  assert.deepEqual(stepChanges(plain), { added: 0, removed: 0 });
  assert.equal(stepHeading(plain).label, "Closed ticket");
  assert.equal(summarizeWork([plain]), "Closed 1 ticket");

  const finalEdits = call(
    "ticket",
    {
      action: "close",
      ticketId: "t-8",
      revision: 3,
      edits: [{ oldText: "doing", newText: "done" }],
    },
    { details: { ticketId: "t-8", revision: 4, changed: true } },
  );
  assert.equal(isEdit(finalEdits), true);
  assert.equal(stepContent(finalEdits).edit?.requested, false);
  assert.deepEqual(stepChanges(finalEdits), { added: 1, removed: 1 });
  assert.equal(stepHeading(finalEdits).label, "Closed ticket");
  assert.equal(summarizeWork([finalEdits]), "Closed 1 ticket");

  const unchangedTextClose = call(
    "ticket",
    {
      action: "close",
      ticketId: "t-8",
      revision: 3,
      edits: [{ oldText: "same", newText: "same" }],
    },
    { details: { ticketId: "t-8", revision: 4, changed: true } },
  );
  assert.deepEqual(unchangedTextClose && stepContent(unchangedTextClose).edit?.lines, []);
  assert.deepEqual(stepChanges(unchangedTextClose), { added: 0, removed: 0 });
  assert.equal(summarizeWork([unchangedTextClose]), "Closed 1 ticket");
});

test("no-op ticket edits rely on recorded changed rather than raw snippet equality", () => {
  const cancelling = call(
    "ticket",
    {
      action: "edit",
      ticketId: "t-8",
      revision: 3,
      edits: [
        { oldText: "a", newText: "b" },
        { oldText: "b", newText: "a" },
      ],
    },
    { details: { ticketId: "t-8", revision: 3, changed: false }, output: "Unchanged t-8" },
  );
  assert.equal(ticketEditNoop(cancelling), true);
  assert.deepEqual(stepChanges(cancelling), { added: 0, removed: 0 });
  assert.deepEqual(stepContent(cancelling).edit, { requested: false, lines: [] });
  assert.equal(stepHeading(cancelling).label, "Ticket");
  assert.equal(summarizeWork([cancelling]), "Checked tickets");

  const sameText = edit("same", "same", {
    details: { ticketId: "t-8", revision: 3, changed: false },
  });
  assert.equal(summarizeWork([sameText]), "Checked tickets");
  assert.deepEqual(stepChanges(sameText), { added: 0, removed: 0 });
});

test("failed or unpaired ticket edits and closes never claim applied diffs or closure", () => {
  for (const status of ["failed", "unpaired"] as const) {
    const close = call(
      "ticket",
      {
        action: "close",
        ticketId: "t-8",
        revision: 3,
        edits: [{ oldText: "doing", newText: "done" }],
      },
      { status, output: "Cannot close Ticket t-8: w-1 (running).", details: { changed: false } },
    );
    assert.equal(stepContent(close).edit?.requested, true);
    assert.equal(stepContent(close).output, close.output);
    assert.deepEqual(stepChanges(close), { added: 0, removed: 0 });
    assert.notEqual(stepHeading(close).label, "Closed ticket");
    assert.doesNotMatch(summarizeWork([close]), /closed|updated/i);
  }
});

test("ticket guidance is inspectable without claiming delivery or suppressing receipts alone", () => {
  const guidance = [{ workerId: "w-2", message: "原起点作废，改用主目录" }];
  const step = call(
    "ticket",
    {
      action: "edit",
      ticketId: "t-8",
      revision: 3,
      edits: [{ oldText: "old", newText: "new" }],
      guidance,
    },
    { details: { ticketId: "t-8", revision: 4, changed: true } },
  );
  const content = stepContent(step);
  assert.match(content.input?.text ?? "", /w-2.*改用主目录/);
  assert.equal(content.input?.replacesReceipt, undefined);
  assert.equal(content.input?.label, undefined);
  assert.match(stepSearchText(step), /改用主目录/);

  const failed = { ...step, status: "failed" as const, output: "Worker w-2 is closed." };
  assert.equal(stepContent(failed).output, "Worker w-2 is closed.");
  assert.equal(stepContent(failed).edit?.requested, true);
  assert.doesNotMatch(
    `${stepHeading(step).label} ${summarizeWork([step])}`,
    /Sent|delivered|已送达|已发送/,
  );
});

test("ticket edit evidence bounds long multi-edit previews and keeps partial markers", () => {
  const long = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
  const step = call(
    "ticket",
    {
      action: "edit",
      ticketId: "t-8",
      revision: 3,
      edits: [{ oldText: long, newText: long.replaceAll("line", "row") }],
    },
    { details: { ticketId: "t-8", revision: 4, changed: true, truncated: true } },
  );
  const lines = stepContent(step).edit?.lines ?? [];
  const preview = editPreview(lines);
  assert.ok(preview.shown.length <= 10);
  assert.ok(preview.remaining > 0);
  assert.equal(toolNotes(step).partial, true);
});
