import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, WorkerId } from "@eevee/protocol";
import type { ToolStep } from "./transcript.ts";
import {
  defaultWorkedOpen,
  dispatchedWorkers,
  failureOutcome,
  hasToolMatch,
  isWorkerDelegation,
  stepStatus,
  toolNotes,
  workedGroupOpen,
  workRecordTarget,
} from "./work-summary.ts";

const tool = (partial: Partial<ToolStep> & Pick<ToolStep, "key" | "name">): ToolStep => ({
  args: {},
  output: "",
  status: "done",
  ...partial,
});

test("dispatchedWorkers reads real ticket and worker IDs from start details and titles from args", () => {
  const steps = [
    { key: "thought", thinking: "delegating" },
    tool({
      key: "c1",
      name: "worker",
      args: { action: "start", ticketId: "t-7", title: "分离原文与坐标", prompt: "do A" },
      details: { workerId: "w-11", ticketId: "t-7" },
    }),
    tool({ key: "c2", name: "bash", args: { command: "npm test" } }),
    tool({
      key: "c3",
      name: "worker",
      args: { action: "send", workerId: "w-1", message: "ping" },
      details: { workerId: "w-1", ticketId: "t-1" },
    }),
    tool({
      key: "c4",
      name: "worker",
      args: { action: "start", ticketId: "t-7", prompt: "untitled fallback" },
      details: { workerId: "w-12", ticketId: "t-7", extra: true },
    }),
  ];
  assert.deepEqual(dispatchedWorkers(steps), [
    {
      key: "c1",
      workerId: WorkerId.parse("w-11"),
      ticketId: TicketId.parse("t-7"),
      title: "分离原文与坐标",
    },
    { key: "c4", workerId: WorkerId.parse("w-12"), ticketId: TicketId.parse("t-7") },
  ]);
});

test("dispatchedWorkers never parses English output and skips failed, unfinished or malformed steps", () => {
  const steps = [
    tool({
      key: "no-details",
      name: "worker",
      args: { action: "start", ticketId: "t-3", title: "Legacy" },
      output: "Started Worker w-99 on t-3. Its reply arrives as a notice; don't poll.",
    }),
    tool({
      key: "failed",
      name: "worker",
      status: "failed",
      args: { action: "start", ticketId: "t-3", title: "Failed" },
      output: "Started Worker w-99 on t-3.",
      details: { workerId: "w-99", ticketId: "t-3" },
    }),
    tool({
      key: "running",
      name: "worker",
      status: "running",
      args: { action: "start", ticketId: "t-3", title: "Running" },
    }),
    tool({
      key: "bad-details",
      name: "worker",
      args: { action: "start", ticketId: "t-3", title: "Bad" },
      output: "Started Worker w-99 on t-3.",
      details: { workerId: "worker-99", ticketId: "ticket-3" },
    }),
    tool({
      key: "mismatch",
      name: "worker",
      args: { action: "start", ticketId: "t-3", title: "Actual" },
      details: { workerId: "w-5", ticketId: "t-8" },
    }),
  ];
  assert.deepEqual(dispatchedWorkers(steps), [
    {
      key: "mismatch",
      workerId: WorkerId.parse("w-5"),
      ticketId: TicketId.parse("t-8"),
      title: "Actual",
    },
  ]);
});

test("dispatchedWorkers deduplicates repeated worker IDs", () => {
  const steps = [
    tool({
      key: "a",
      name: "worker",
      args: { action: "start", ticketId: "t-1", title: "First" },
      details: { workerId: "w-2", ticketId: "t-1" },
    }),
    tool({
      key: "b",
      name: "worker",
      args: { action: "start", ticketId: "t-1", title: "Duplicate" },
      details: { workerId: "w-2", ticketId: "t-1" },
    }),
  ];
  assert.deepEqual(dispatchedWorkers(steps), [
    {
      key: "a",
      workerId: WorkerId.parse("w-2"),
      ticketId: TicketId.parse("t-1"),
      title: "First",
    },
  ]);
});

test("workRecordTarget resolves the latest settled tool via entryKey and toolAnchor, never live guesses", () => {
  const steps = [
    tool({ key: "call-early", entryKey: "40:0", name: "read" }),
    tool({ key: "call-later", entryKey: "52:2", name: "bash" }),
    tool({ key: "call-live", name: "bash" }),
    { key: "thought:53:0", thinking: "next" },
  ];
  assert.deepEqual(workRecordTarget(steps), {
    entryId: 52,
    toolCallId: "call-later",
    anchor: "tool:52:2:call-later",
  });
});

test("workRecordTarget returns undefined without a valid persisted entryKey", () => {
  assert.equal(workRecordTarget([]), undefined);
  assert.equal(workRecordTarget([{ key: "t1", thinking: "only thoughts" }]), undefined);
  assert.equal(workRecordTarget([tool({ key: "live", name: "read" })]), undefined);
  assert.equal(
    workRecordTarget([
      tool({ key: "bad", entryKey: "not-an-entry:0", name: "read" }),
      tool({ key: "zero", entryKey: "0:0", name: "read" }),
      tool({ key: "nan", entryKey: "abc:2", name: "read" }),
    ]),
    undefined,
  );
  const orphan = workRecordTarget([tool({ key: "result-call-9", entryKey: "88:1", name: "read" })]);
  assert.equal(orphan?.entryId, 88);
  assert.equal(orphan?.toolCallId, "result-call-9");
});

test("completed work folds despite earlier recovered failures while live or ending failures stay visible", () => {
  const recovered = {
    live: false,
    autoOpen: true,
    steps: [
      tool({ key: "a", name: "bash", status: "failed" }),
      tool({ key: "b", name: "bash", status: "done" }),
    ],
  };
  assert.equal(defaultWorkedOpen(recovered), false);
  assert.equal(workedGroupOpen(recovered), false);
  assert.equal(workedGroupOpen(recovered, true), true);
  assert.equal(workedGroupOpen(recovered, undefined, true), true);

  assert.equal(
    defaultWorkedOpen({
      live: false,
      autoOpen: true,
      steps: [
        tool({ key: "a", name: "bash", status: "done" }),
        tool({ key: "b", name: "bash", status: "failed" }),
      ],
    }),
    true,
  );
  assert.equal(
    defaultWorkedOpen({
      live: false,
      autoOpen: true,
      steps: [tool({ key: "w", name: "ask_user", status: "waiting" })],
    }),
    true,
  );
  assert.equal(
    defaultWorkedOpen({
      live: false,
      autoOpen: false,
      steps: [tool({ key: "a", name: "read", status: "done" })],
    }),
    false,
  );
  assert.equal(
    defaultWorkedOpen({
      live: true,
      autoOpen: false,
      steps: [tool({ key: "a", name: "read", status: "running" })],
    }),
    true,
  );
});

test("hasToolMatch finds nested codemode matches at any depth and ignores undefined keys", () => {
  const tree = tool({
    key: "outer",
    name: "codemode",
    children: [
      tool({
        key: "mid",
        name: "codemode",
        children: [tool({ key: "deep", name: "read" })],
      }),
    ],
  });
  assert.equal(hasToolMatch(tree, "deep"), true);
  assert.equal(hasToolMatch(tree, "outer"), false);
  assert.equal(hasToolMatch(tree, undefined), false);
});

test("isWorkerDelegation marks only Router assignment notices carrying the ticket reference, not follow-ups", () => {
  assert.equal(
    isWorkerDelegation({
      kind: "notice" as const,
      from: "router" as const,
      references: [{ kind: "ticket" as const, label: "工单阅读位置", detail: "t-7" }],
    }),
    true,
  );
  assert.equal(isWorkerDelegation({ kind: "notice", from: "router", references: [] }), false);
  assert.equal(
    isWorkerDelegation({
      kind: "notice",
      from: "router",
      references: [{ kind: "file", label: "a.ts", detail: "src/a.ts" }],
    }),
    false,
  );
  assert.equal(isWorkerDelegation({ kind: "notice", from: WorkerId.parse("w-3") }), false);
  assert.equal(isWorkerDelegation({ kind: "user" }), false);
});

test("toolNotes hides model instructions and duplicate exit codes while keeping unique human errors", () => {
  const notes = toolNotes({
    output: "EV_INLINE_FAIL_CMD\nEV_INLINE_FAIL_ERR 预期失败\n",
    details: { exitCode: 7 },
    diagnostics: [
      { severity: "info", message: "Read image file shots/a.webp [image/webp].", code: "image" },
      { severity: "info", message: "3 more lines in file. Use offset=216 to continue." },
      {
        severity: "info",
        code: "truncated",
        message: "Showing lines 270-331 of 553. Use offset=332 to continue.",
      },
      { severity: "error", code: "exit_code", message: "Command exited with code 7" },
    ],
  });
  assert.deepEqual(notes, { errors: [], warnings: [], partial: true });

  const failed = toolNotes({
    output: "",
    diagnostics: [
      {
        severity: "error",
        code: "tool_error",
        message: "Offset 99 is beyond end of file (12 lines total)",
      },
      {
        severity: "error",
        code: "tool_error",
        message: "Offset 99 is beyond end of file (12 lines total)",
      },
    ],
  });
  assert.deepEqual(failed.errors, ["Offset 99 is beyond end of file (12 lines total)"]);

  const inBody = toolNotes({
    output: "ENOENT: missing file\n",
    diagnostics: [{ severity: "error", message: "ENOENT: missing file" }],
  });
  assert.deepEqual(inBody.errors, []);

  const longLine = toolNotes({
    output: "abc",
    diagnostics: [
      {
        severity: "warn",
        code: "truncated",
        message: "Line 1 is 2 MB, exceeds the 50 KB limit. Use bash: sed -n '1p' a.ts",
      },
      { severity: "warn", code: "full_output", message: "Full output was not saved: disk full" },
    ],
  });
  assert.deepEqual(longLine, {
    errors: [],
    warnings: ["Full output was not saved: disk full"],
    partial: true,
  });
});

test("a failed command keeps the reason when its output already reports the exit status", () => {
  const step = tool({
    key: "shell",
    name: "bash",
    status: "failed",
    details: { exitCode: 2 },
    output: "Command exited with code 2\nError: src/main.ts not found",
  });
  assert.equal(failureOutcome(step).line, "Error: src/main.ts not found");
  assert.equal(stepStatus(step, "zh-CN", step.output), undefined);
  assert.equal(stepStatus(step, "zh-CN"), "退出码 2");
  assert.equal(stepStatus(step, "en", "Expected exit code 0"), "Exit code 2");
});

test("failureOutcome shows exit code and error line once without repeating harness noise or stack frames", () => {
  assert.deepEqual(
    failureOutcome({
      name: "bash",
      status: "failed",
      details: { exitCode: 1 },
      output: "<harness>\n[error] Error: Assertion failed\n    at check (a.ts:10:1)\n</harness>",
    }),
    { status: "Exit code 1", line: "Error: Assertion failed" },
  );
  assert.deepEqual(
    failureOutcome({
      name: "bash",
      status: "failed",
      details: { exitCode: 2 },
      output: "Exit code 2\n",
    }),
    { status: "Exit code 2", line: "" },
  );
  assert.deepEqual(
    failureOutcome({
      name: "bash",
      status: "failed",
      details: { exitCode: 1 },
      output: "Process exited with code 1",
    }),
    { status: "Exit code 1", line: "" },
  );
  assert.deepEqual(
    failureOutcome({ name: "read", status: "failed", output: "ENOENT: missing file" }, "zh-CN"),
    { status: "失败", line: "ENOENT: missing file" },
  );
});
