import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecordPayload, LiveState, NestedToolSlot } from "@eevee/protocol";
import { reduceTranscript, type ToolStep } from "./transcript.ts";
import { cleanOutput, nestedSteps } from "./transcript-tools.ts";

const toolEntry = (
  id: number,
  callId: string,
  blocks: { type: string; text?: string }[],
  options: {
    diagnostics?: { severity: "info" | "warn" | "error"; message: string; code?: string }[];
    durationMs?: number;
    details?: unknown;
    isError?: boolean;
    timestamp?: number;
  } = {},
): EntryRecordPayload => ({
  id,
  conversationId: 1,
  kind: "pi.tool-result",
  data: { diagnostics: options.diagnostics ?? [] },
  model: [
    {
      role: "toolResult",
      toolCallId: callId,
      toolName: "bash",
      content: blocks,
      isError: options.isError ?? false,
      ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
      ...(options.details !== undefined ? { details: options.details } : {}),
      ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
    },
  ],
});

const assistantCall = (callId: string, name = "bash"): EntryRecordPayload => ({
  id: 1,
  conversationId: 1,
  kind: "pi.assistant",
  model: [
    {
      role: "assistant",
      content: [{ type: "toolCall", id: callId, name, arguments: { command: "printf" } }],
      timestamp: 1000,
    },
  ],
});

const stepsOf = (entries: EntryRecordPayload[], live?: LiveState): ToolStep[] =>
  reduceTranscript(entries, live)
    .filter((item) => item.kind === "worked")
    .flatMap((item) =>
      item.kind === "worked" ? item.steps.filter((s): s is ToolStep => !("thinking" in s)) : [],
    );

test("tool result diagnostics are structured while bash <harness> output stays in body", () => {
  const bodyText = "line 1\n<harness>\nbash printed tag\n</harness>";
  const diagnosticBlock = "<harness>\n[warn] truncated 3 lines\n[error] exit 1\n</harness>";
  const entries = [
    assistantCall("c1"),
    toolEntry(
      2,
      "c1",
      [
        { type: "text", text: bodyText },
        { type: "text", text: diagnosticBlock },
      ],
      {
        diagnostics: [
          { severity: "warn", message: "truncated 3 lines", code: "output_cut" },
          { severity: "error", message: "exit 1" },
        ],
        durationMs: 42,
        timestamp: 99_999,
        details: { exitCode: 1 },
        isError: true,
      },
    ),
  ];
  const [step] = stepsOf(entries);
  assert.ok(step);
  assert.equal(step.output, bodyText);
  assert.equal(step.output.includes("[warn]"), false);
  assert.equal(step.status, "failed");
  assert.equal(step.durationMs, 42);
  assert.deepEqual(step.details, { exitCode: 1 });
  assert.deepEqual(step.diagnostics, [
    { severity: "warn", message: "truncated 3 lines", code: "output_cut" },
    { severity: "error", message: "exit 1" },
  ]);

  const noDiagnostics = stepsOf([
    assistantCall("c2"),
    toolEntry(3, "c2", [{ type: "text", text: "<harness>\nraw\n</harness>" }]),
  ]);
  assert.equal(noDiagnostics[0]?.output, "<harness>\nraw\n</harness>");
  assert.equal(noDiagnostics[0]?.diagnostics, undefined);
});

test("done ToolSlot reads slot.entry result instead of cleared output and details", () => {
  const result = toolEntry(9, "done-call", [{ type: "text", text: "persisted output" }], {
    durationMs: 77,
    details: { ok: true },
  });
  const live = {
    tools: [
      {
        callId: "done-call",
        name: "bash",
        status: "done",
        entry: 9,
      },
    ],
  } as unknown as LiveState;
  const [step] = stepsOf(
    [
      { ...assistantCall("done-call"), id: 1 },
      { ...result, id: 9 },
    ],
    live,
  );
  assert.equal(step?.output, "persisted output");
  assert.equal(step?.durationMs, 77);
  assert.deepEqual(step?.details, { ok: true });
  assert.equal(cleanOutput("\u001b[31mred\u001b[0m\r\ntail"), "red\ntail");
});

test("live nested steps use complete slot arguments and status without touching settled calls", () => {
  const slots = [
    {
      callId: "parent/c1",
      parentCallId: "parent",
      parentTaskId: 1,
      taskId: 2,
      name: "read",
      status: "sleeping",
      arguments: { path: "a.ts", offset: 12 },
    },
    {
      callId: "parent/c2",
      parentCallId: "parent",
      parentTaskId: 1,
      taskId: 3,
      name: "bash",
      status: "running",
      arguments: { command: "echo hi" },
      summary: { isError: true, error: "boom", durationMs: 15 },
    },
    {
      callId: "other/c1",
      parentCallId: "other",
      parentTaskId: 4,
      taskId: 5,
      name: "read",
      status: "running",
      arguments: {},
    },
  ] as unknown as NestedToolSlot[];
  const steps = nestedSteps("parent", undefined, slots);
  assert.deepEqual(
    steps.map((step) => [step.key, step.status, step.args]),
    [
      ["parent/c1", "sleeping", { path: "a.ts", offset: 12 }],
      ["parent/c2", "failed", { command: "echo hi" }],
    ],
  );
  assert.equal(steps[1]?.output, "boom");
  assert.equal(steps[1]?.durationMs, 15);
});

test("settled codemode details drive steps from status, subject and error without JSON.parse", () => {
  const details = {
    calls: [
      {
        id: 1,
        name: "read",
        args: '{"path":"cut-off',
        subject: { path: "src/a.ts" },
        status: "ok",
        durationMs: 12,
      },
      {
        id: 2,
        name: "bash",
        args: "{broken",
        status: "cancelled",
        error: "aborted by user",
      },
    ],
  };
  const staleSlots = [
    {
      callId: "parent/c1",
      parentCallId: "parent",
      parentTaskId: 1,
      taskId: 2,
      name: "read",
      status: "running",
      arguments: {},
    },
  ] as unknown as NestedToolSlot[];
  const steps = nestedSteps("parent", details, staleSlots);
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0], {
    key: "parent/c1",
    name: "read",
    args: { path: "src/a.ts" },
    status: "done",
    output: "",
    durationMs: 12,
  });
  assert.equal(steps[1]?.status, "failed");
  assert.equal(steps[1]?.output, "aborted by user");
});
