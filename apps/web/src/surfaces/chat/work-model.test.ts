import assert from "node:assert/strict";
import test from "node:test";
import {
  asConversationView,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  liveStateOf,
  type ProjectId,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TranscriptItem,
} from "@eevee/protocol";
import { projectHistory, type ToolStep, timeline } from "./timeline.ts";
import {
  hasVisibleWorkSteps,
  hiddenAnchorSteps,
  outputPreview,
  taskLineState,
  toolInputDetail,
  toolInspectorRequest,
  toolItemState,
  toolLineContent,
  visibleWorkSteps,
  workSummary,
} from "./work-model.ts";

function pick<T>(value: T | undefined): T {
  assert.ok(value !== undefined, "expected defined value");
  return value;
}

const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name = "read", args: Record<string, unknown> = { path: "a.ts" }) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
function entry(
  id: number,
  kind: string,
  message?: EntryModelMessagePayload,
  data?: unknown,
): TranscriptItem {
  const payload: EntryRecordPayload = {
    id,
    conversationId: 1,
    kind,
    byTaskId: id + 100,
    ...(message && { model: [{ timestamp: id * 1000, ...message }] }),
    data,
  };
  const item = asConversationView({ conversation: { id: 1 }, entries: [payload], docs: {} })
    .entries[0];
  assert.ok(item);
  return { kind: "entry", entry: item };
}
const assistant = (id: number, ...blocks: unknown[]) =>
  entry(id, "pi.assistant", { role: "assistant", content: blocks });
const result = (
  id: number,
  toolCallId: string,
  toolName = "read",
  isError = false,
  details?: unknown,
  outputText?: string,
) =>
  entry(id, "pi.toolResult", {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [text(outputText ?? (isError ? "boom: command failed" : "ok output"))],
    durationMs: 20,
    isError,
    details,
  });
const taskEntry = (id: number, status: "completed" | "failed", exitCode?: number, error?: string) =>
  entry(id, TASK_NOTIFICATION_ENTRY_KIND, undefined, {
    taskId: `task-${id}`,
    command: `node bg-${id}.mjs`,
    status,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error ? { error } : {}),
  });

function toolSteps(items: readonly TranscriptItem[]): ToolStep[] {
  return timeline(projectHistory(items))
    .flatMap((row) => (row.kind === "process" ? row.steps : []))
    .filter((step): step is ToolStep => step.kind === "tool");
}

test("toolItemState maps aborted to cancelled, non-zero exit to warning, hard failure to failed, running/waiting correctly", () => {
  const [ok, nonZero, failed, aborted] = toolSteps([
    assistant(
      1,
      call("a"),
      call("b", "bash", { command: "grep x" }),
      call("c", "read", { path: "missing.ts" }),
      call("d", "bash", { command: "sleep 99" }),
    ),
    result(2, "a"),
    result(3, "b", "bash", true, { exitCode: 1 }),
    result(4, "c", "read", true, {}, "ENOENT: no such file or directory"),
    result(5, "d", "bash", true, { exitCode: 130 }, "Bash execution was aborted"),
  ]);
  assert.equal(toolItemState(pick(ok)), "done");
  assert.equal(toolItemState(pick(nonZero)), "warning");
  assert.equal(toolItemState(pick(failed)), "failed");
  assert.equal(
    toolItemState(pick(aborted)),
    "cancelled",
    "aborted single command never shows done/warning",
  );

  const pending = toolSteps([assistant(10, call("r", "bash", { command: "ls" }))])[0];
  assert.equal(toolItemState(pick(pending)), "waiting");
  const liveRunning = pick(
    timeline(
      projectHistory([assistant(11, call("lr", "bash", { command: "ls" }))]),
      liveStateOf({
        docs: {
          "pi.live": { tools: [{ name: "bash", callId: "lr", status: "running", output: "" }] },
        },
      } as never),
    )
      .flatMap((r) => (r.kind === "process" ? r.steps : []))
      .find((st) => st.kind === "tool"),
  );
  assert.equal(toolItemState(liveRunning as ToolStep), "running");
});

test("taskLineState aligns non-zero exit code with Bash warning semantics and cancelled with cancelled", () => {
  const rows = timeline(
    projectHistory([
      taskEntry(1, "completed"),
      taskEntry(2, "failed", 7),
      taskEntry(3, "failed", undefined, "spawn failed"),
      taskEntry(4, "failed", undefined, "interrupted by user"),
    ]),
  );
  const tasks = rows
    .flatMap((r) => (r.kind === "process" ? r.steps : []))
    .filter((s) => s.kind === "task");
  assert.equal(tasks.length, 4);
  assert.equal(taskLineState(pick(tasks[0]).task), "done");
  assert.equal(
    taskLineState(pick(tasks[1]).task),
    "warning",
    "task non-zero exit uses warning like Bash",
  );
  assert.equal(taskLineState(pick(tasks[2]).task), "failed");
});

test("open shows its requested ref and details distinguish path resolution from content range reads", () => {
  const ref = "eevee:work/docs/文%20件.md";
  const [step] = toolSteps([assistant(1, call("p", "open", { ref, as: "path" }))]);
  assert.equal(toolLineContent(pick(step), "退出码"), ref);
  const detail = toolInputDetail(pick(step), {
    headerText: ref,
    headerClipped: false,
  });
  assert.ok(detail);
  assert.ok(detail.includes("as: path"));
  assert.ok(!detail.includes(ref));

  const [contentStep] = toolSteps([
    assistant(
      2,
      call("c", "open", { ref: "eevee:ws-2/src/a.ts", offset: 20, limit: 40, secret: "x" }),
    ),
  ]);
  assert.equal(toolLineContent(pick(contentStep), "退出码"), "eevee:ws-2/src/a.ts");
  const contentDetail = toolInputDetail(pick(contentStep), {
    headerText: "eevee:ws-2/src/a.ts",
    headerClipped: false,
  });
  assert.ok(contentDetail);
  assert.ok(contentDetail.includes("20") && contentDetail.includes("40"));
  assert.ok(!contentDetail.includes("as: path") && !contentDetail.includes("secret"));
});

test("toolLineContent keeps grep pattern when path also present and appends non-zero exit label", () => {
  const [grep, bash] = toolSteps([
    assistant(
      1,
      call("g", "grep", { pattern: "useReading", path: "apps/web/src" }),
      call("b", "bash", { command: "npm run check" }),
    ),
    result(2, "g", "grep", false, { exitCode: 0 }),
    result(3, "b", "bash", true, { exitCode: 1 }),
  ]);
  assert.equal(toolLineContent(pick(grep), "退出码"), "useReading · apps/web/src");
  assert.equal(toolLineContent(pick(bash), "退出码"), "npm run check · 退出码 1");
});

test("pairDispatches only pairs proven workerId match and never mispairs mismatched worker or failed call", () => {
  const PROMPT = "核对深色分段样式";
  const rows = timeline(
    projectHistory([
      assistant(1, call("w1", "worker", { action: "start", ticketId: "t-1" })),
      result(2, "w1", "worker", false, { workerId: "w-1", ticketId: "t-1" }),
      entry(3, "eevee.router-dispatch", undefined, {
        ticketId: "t-1",
        workerId: "w-2",
        text: "给 w-2 的委派",
        at: 3000,
      }),
      assistant(4, call("w3", "worker", { action: "send", workerId: "w-3", message: "hi" })),
      result(5, "w3", "worker", false, { workerId: "w-3", ticketId: "t-3" }),
      entry(6, "eevee.router-dispatch", undefined, {
        ticketId: "t-1",
        workerId: "w-1",
        text: PROMPT,
        at: 6000,
      }),
    ]),
  ).filter((r) => r.kind === "process");
  const group = pick(rows[0]);
  assert.ok(group.kind === "process");
  const visible = visibleWorkSteps(group.steps);
  const kinds = visible.map((s) => s.kind);
  assert.ok(kinds.includes("dispatch"), "mismatched dispatch w-2 stays its own visible item");
  const tools = group.steps.filter((s): s is ToolStep => s.kind === "tool");
  const w1Tool = pick(tools.find((t) => t.callId === "w1"));
  const w3Tool = pick(tools.find((t) => t.callId === "w3"));
  assert.equal(
    w1Tool.dispatchNote?.entryId,
    6,
    "w-1 dispatch pairs back to its proven worker call",
  );
  assert.equal(
    w3Tool.dispatchNote,
    undefined,
    "unrelated nearest worker w-3 never steals w-1 dispatch",
  );
  const pairedSummary = workSummary(group.steps, "zh-CN");
  assert.equal(
    pairedSummary.total,
    3,
    "paired dispatch not double counted: w1 tool + w2 orphan dispatch + w3 tool",
  );

  const failedPair = timeline(
    projectHistory([
      assistant(10, call("wf", "worker", { action: "start", ticketId: "t-1" })),
      result(11, "wf", "worker", true, { exitCode: 1 }, "worker start failed"),
      entry(12, "eevee.router-dispatch", undefined, {
        ticketId: "t-1",
        workerId: "w-9",
        text: PROMPT,
      }),
    ]),
  ).flatMap((r) => (r.kind === "process" ? r.steps : []));
  assert.ok(visibleWorkSteps(failedPair).some((s) => s.kind === "dispatch"));
});

test("workSummary reports full totals without ellipsis omission, localizes en cleanly, and exposes CodeMode child issues and cancelled state", () => {
  const items: TranscriptItem[] = [
    assistant(1, call("c1", "codemode", { code: "await Promise.allSettled(...)" })),
    result(2, "c1", "codemode", false, {
      exitCode: 0,
      calls: [
        { childId: "0", name: "read", status: "ok" },
        { childId: "1", name: "read", status: "error", error: "ENOENT" },
        { childId: "2", name: "grep", status: "error", error: "boom" },
      ],
    }),
    assistant(3, call("w", "worker", { action: "send", workerId: "w-1", message: "x" })),
    result(4, "w", "worker", false, { workerId: "w-1" }),
    assistant(5, call("k", "ticket", { action: "edit", ticketId: "t-1" })),
    result(6, "k", "ticket", false, { ticketId: "t-1" }),
    taskEntry(7, "completed"),
    assistant(8, call("ab", "bash", { command: "sleep 5" })),
    result(9, "ab", "bash", true, { exitCode: 130 }, "Tool bash was aborted"),
  ];
  const rows = timeline(projectHistory(items)).filter((r) => r.kind === "process");
  const steps = rows.flatMap((r) => (r.kind === "process" ? r.steps : []));
  const cm = pick(steps.find((s): s is ToolStep => s.kind === "tool" && s.name === "codemode"));
  assert.equal(toolItemState(cm), "done", "CodeMode parent stays done even with child errors");

  const zh = workSummary(steps, "zh-CN");
  assert.equal(
    zh.issues,
    2,
    "two failed CodeMode children surface as group issues while parent is done",
  );
  assert.equal(zh.state, "warning", "outer group warns on CodeMode child issues");
  assert.ok(
    !zh.summary.includes("…") && !zh.summary.includes(" 等"),
    `no omitted items: ${zh.summary}`,
  );
  const expectedTotal = visibleWorkSteps(steps).filter((s) => s.kind !== "thinking").length;
  assert.equal(zh.total, expectedTotal);

  const en = workSummary(steps, "en");
  assert.equal(/[一-龥]/.test(en.summary), false, `en summary has no Chinese: ${en.summary}`);
  assert.ok(en.summary.includes("2 issues"));

  const cancelledOnly = workSummary(
    steps.filter((s) => s.kind === "tool" && s.name === "bash"),
    "zh-CN",
  );
  assert.equal(
    cancelledOnly.state,
    "cancelled",
    "group of only aborted calls is not done checkmark",
  );
  assert.ok(cancelledOnly.summary.includes("已中断"));
});

test("hidden end_turn produces zero visible steps, keeps locatable anchor, and report text never enters summary", () => {
  const REPORT = "报告正文不在工具摘要重复_SENTINEL";
  const steps = timeline(
    projectHistory([
      assistant(1, call("r", "read")),
      result(2, "r"),
      assistant(3, call("mr", "message_router", { message: REPORT })),
      result(4, "mr", "message_router", false, undefined, `Question delivered: ${REPORT}`),
      assistant(5, call("et", "end_turn", {})),
      result(6, "et", "end_turn", false, undefined, "Turn ended."),
    ]),
  ).flatMap((r) => (r.kind === "process" ? r.steps : []));

  assert.equal(
    visibleWorkSteps(steps).length,
    1,
    "only read visible; message_router done & end_turn hidden",
  );
  const summary = workSummary(steps, "zh-CN").summary;
  assert.equal(summary.includes(REPORT), false);
  assert.equal(summary, "1 项操作");

  const endTurnOnly = timeline(
    projectHistory([
      assistant(10, call("et2", "end_turn", {})),
      result(11, "et2", "end_turn", false, undefined, "Turn ended."),
    ]),
  ).flatMap((r) => (r.kind === "process" ? r.steps : []));
  assert.equal(hasVisibleWorkSteps(endTurnOnly), false);
  assert.deepEqual(
    hiddenAnchorSteps(endTurnOnly).map((a) => a.entryId),
    [10],
  );
  assert.equal(hiddenAnchorSteps(endTurnOnly)[0]?.resultId, 11);
});

test("bounded previews only use whitelisted fields and toolInspectorRequest carries childId without callEntryId when result-only", () => {
  const cmd = pick(
    toolSteps([
      assistant(60, call("cmd1", "bash", { command: "node a.mjs --flag", apiKey: "SECRET_KEY" })),
      result(61, "cmd1", "bash"),
    ])[0],
  );
  assert.equal(
    toolInputDetail(cmd, { headerText: "node a.mjs --flag", headerClipped: true }),
    "node a.mjs --flag",
  );
  assert.equal(
    toolInputDetail(cmd, { headerText: "node a.mjs --flag", headerClipped: false }),
    undefined,
  );
  assert.equal(
    toolInputDetail(cmd, { headerText: "node a.mjs --flag", headerClipped: true })?.includes(
      "SECRET_KEY",
    ),
    false,
  );
  const long = outputPreview([
    text(`${"x".repeat(5000)}\n${Array.from({ length: 40 }, () => "line").join("\n")}`),
  ]);
  assert.equal(long.truncated, true);
  assert.ok(long.text.length <= 1200);

  const orphan = pick(toolSteps([result(50, "tc-orphan", "bash", true, { exitCode: 1 })])[0]);
  const ctx = {
    projectId: "p-7k3m9x2d6r" as ProjectId,
    owner: { kind: "router" } as const,
    conversationId: 7,
  };
  const req = toolInspectorRequest(orphan, ctx);
  assert.equal(req.toolCallId, "tc-orphan");
  assert.equal("callEntryId" in req, false);
  assert.equal("childId" in req, false);
  const withChild = toolInspectorRequest(orphan, ctx, "child-2");
  assert.equal(withChild.childId, "child-2");
  assert.equal(withChild.toolCallId, "tc-orphan");
});

test("toolLineContent surfaces ask_user question text and withdraw_question questionId for fallback tool lines", () => {
  const [ask, wd] = toolSteps([
    assistant(
      1,
      call("a", "ask_user", {
        questions: [{ question: "非法失败提问", options: [{ label: "是" }] }],
      }),
      call("w", "withdraw_question", { questionId: "q-88" }),
    ),
    result(2, "a", "ask_user", true, {}, "Not allowed"),
    result(3, "w", "withdraw_question", true, {}, "Cannot withdraw"),
  ]);
  assert.equal(toolLineContent(pick(ask), "退出码"), "非法失败提问");
  assert.equal(toolLineContent(pick(wd), "退出码"), "q-88");
});
