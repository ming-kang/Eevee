import assert from "node:assert/strict";
import test from "node:test";
import {
  asConversationView,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  INPUT_ENTRY_KIND,
  type LiveState,
  liveStateOf,
  ROUTER_MESSAGE_ENTRY_KIND,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TranscriptItem,
} from "@eevee/protocol";
import { tailIdentity, targetRow } from "./locations.ts";
import {
  messageOrigin,
  needsDialogue,
  projectHistory,
  shouldCompactSender,
  timeline,
} from "./timeline.ts";

test("a tool-dense window requests context; dispatches retain deep links inside one process", () => {
  const items: TranscriptItem[] = [
    { kind: "earlier" },
    assistant(1, call("w", "worker")),
    entry(2, "eevee.router-dispatch", undefined, {
      ticketId: "t-1",
      workerId: "w-2",
      at: 2000,
      text: "follow up",
    }),
    result(3, "w"),
    assistant(4, thinking("next")),
  ];
  const rows = chat(items);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["earlier", "process"],
  );
  assert.equal(targetRow(rows, 2), rows[1]);
  assert.equal(needsDialogue(rows), true);
  assert.equal(needsDialogue(chat([...items, user(5, "prompt")])), false);
  assert.equal(needsDialogue(chat([...items, assistant(5, text("conclusion"))])), false);
  assert.equal(needsDialogue(chat(items.slice(1))), false);
});

const text = (text: string) => ({ type: "text", text });
const thinking = (thinking: string) => ({ type: "thinking", thinking });
const call = (id: string, name = "read", args: Record<string, unknown> = { path: "file.ts" }) => ({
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
const user = (id: number, body: string) => entry(id, "pi.user", { role: "user", content: body });
const result = (id: number, toolCallId: string, isError = false) =>
  entry(id, "pi.toolResult", {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [text("full evidence")],
    durationMs: 41,
    isError,
    details: { exitCode: Number(isError) },
  });
function chat(items: TranscriptItem[], live?: LiveState) {
  return timeline(projectHistory(items), live).filter((row) => row.kind !== "date");
}
const state = (value: unknown) => liveStateOf({ docs: { "pi.live": value } });

test("Worker reports have their own result target even when a mixed message reuses a call id", () => {
  const send = (body: string) => call("again", "message_router", { message: body });
  const receipt = (id: number) =>
    entry(id, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "again",
      toolName: "message_router",
      content: [text("Sent")],
      isError: false,
    });
  const items = [
    assistant(2, text("working"), send("first")),
    receipt(3),
    assistant(4, send("second")),
    receipt(5),
  ];
  const rows = chat(items);
  for (const [id, body] of [
    [2, "working"],
    [3, "first"],
    [5, "second"],
  ] as const) {
    const row = targetRow(rows, id);
    assert.equal(row?.kind === "assistant" && row.text, body);
    assert.ok(row);
    assert.deepEqual(messageOrigin(row), { entryId: id });
  }
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  const prior = assistant(2, send("wrong"));
  const last = receipt(5);
  assert.ok(prior.kind === "entry" && last.kind === "entry");
  const orphan: TranscriptItem[] = [
    prior,
    { kind: "gap", after: prior.entry.id, upTo: last.entry.id },
    last,
  ];
  const partial = projectHistory(orphan);
  assert.deepEqual([...partial.missingReports], [5]);
  const hydrated = projectHistory(orphan, new Map([[5, "confirmed"]]));
  const target = targetRow(hydrated.rows, 5);
  assert.ok(target?.kind === "assistant" && target.report && target.text === "confirmed");
  assert.equal(
    partial.rows.some((row) => row.kind === "assistant" && row.report),
    false,
  );
});

test("compact timestamps never hide the change from a Worker report to its final reply", () => {
  const rows = chat([
    user(1, "check"),
    assistant(2, text("still checking"), call("status", "message_router", { message: "progress" })),
    result(3, "status"),
    assistant(4, text("done")),
    assistant(5, text("more details")),
  ]);
  const messages = rows.flatMap((row, index) =>
    row.kind === "assistant" || row.kind === "user"
      ? [[row.kind === "user" ? row.bodyText : row.text, shouldCompactSender(row, rows[index - 1])]]
      : [],
  );
  assert.deepEqual(messages, [
    ["check", false],
    ["still checking", true],
    ["progress", false],
    ["done", false],
    ["more details", true],
  ]);
});

test("routine cross-agent chatter and successful work collapse without losing evidence or hiding urgent facts", () => {
  const notice = (id: number, data: unknown) =>
    entry(id, "eevee.notice", { role: "user", content: "envelope" }, data);
  const worker = { workerId: "w-5", ticketId: "t-4" };
  const message = { ...worker, type: "ticket_message", body: "正在核对滚动位置。".repeat(160) };
  const reply = {
    ...worker,
    title: "阅读体验",
    workerTitle: "窗口检查",
    body: "已验证长会话。",
    editedPaths: [],
    answerEntryId: 91,
  };
  const batch = (id: number, status: string) =>
    notice(id, { type: "worker_replies", replies: [{ ...reply, status }] });
  const first = [user(1, "问"), notice(2, message)];
  const busy = [
    ...first,
    assistant(3, call("w", "worker")),
    entry(4, "eevee.router-dispatch", undefined, { ...worker, text: "复核", at: 4000 }),
    result(5, "w"),
    batch(6, "replied"),
    entry(7, TASK_NOTIFICATION_ENTRY_KIND, undefined, {
      taskId: "task-7",
      command: "test",
      status: "completed",
    }),
    assistant(8, thinking("确认结果")),
  ];
  const rows = chat([
    ...busy,
    batch(9, "failed"),
    batch(10, "stopped"),
    notice(11, {
      type: "question_answered",
      questionId: "q-11",
      questions: ["分支？"],
      answers: ["主线"],
    }),
    assistant(12, text("答")),
  ]);
  assert.deepEqual(
    rows.map((r) => (r.kind === "process" ? r.category : r.kind)),
    ["user", "work", "notice", "assistant"],
  );
  const process = rows[1];
  assert.ok(process?.kind === "process" && process.category === "work");
  assert.equal(process.key, chat(first)[1]?.key);
  for (let id = 2; id <= 10; id++) assert.equal(targetRow(rows, id), process);
  assert.deepEqual(
    process.steps.map((s) => s.kind),
    ["notice", "tool", "dispatch", "notice", "task", "thinking", "notice", "notice"],
  );
  const active = process.steps[0];
  assert.ok(active?.kind === "notice");
  assert.equal(active.text, message.body);
  const report = process.steps[3];
  assert.ok(report?.kind === "notice");
  assert.deepEqual(
    [report.workerId, report.ticketId, report.answerEntryId],
    [worker.workerId, worker.ticketId, 91],
  );
  assert.equal(process.steps[6]?.kind === "notice" && process.steps[6].status, "failed");
  assert.equal(process.steps[7]?.kind === "notice" && process.steps[7].status, "stopped");
  assert.equal(rows[2]?.kind === "notice" && rows[2].questionId, "q-11");
});

test("interim and final replies are always outside the process, even in the same message as thoughts and tools", () => {
  const rows = chat([
    user(1, "question"),
    assistant(2, thinking("plan"), call("a")),
    result(3, "a"),
    assistant(4, thinking("reason"), text(" interim "), call("b")),
    result(5, "b", true),
    assistant(6, text("answer")),
  ]);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["user", "process", "assistant", "process", "assistant"],
  );
  assert.deepEqual(
    rows.filter((r) => r.kind === "assistant").map((r) => r.text),
    ["interim", "answer"],
  );
  const process = rows[1];
  assert.ok(process?.kind === "process");
  assert.deepEqual(
    process.steps.map((step) => step.kind),
    ["thinking", "tool", "thinking"],
  );
  assert.equal(targetRow(rows, 3), process);
  assert.equal(targetRow(rows, 4), rows[2]);
  const fail = targetRow(rows, 5);
  assert.ok(fail?.kind === "process");
  assert.equal(fail.category, "work");
  const tool = fail.steps[0];
  assert.ok(tool?.kind === "tool");
  assert.deepEqual(
    [tool.status, tool.exitCode, tool.durationMs, tool.output],
    ["failed", 1, 41, [text("full evidence")]],
  );
});

test("live rows share committed identities; tool status updates never mutate the settled prefix", () => {
  const items = [user(1, "prompt"), assistant(2, thinking("plan"), call("a"))];
  const history = projectHistory(items);
  const running = timeline(
    history,
    state({ tools: [{ name: "read", callId: "a", status: "running", output: "chunk" }] }),
  );
  const original = history.rows.at(-1),
    active = running.at(-1);
  assert.ok(original?.kind === "process" && active?.kind === "process");
  assert.equal(original.steps.length, 2);
  assert.equal(original.key, active.key);
  assert.equal(active.steps[1]?.kind === "tool" && active.steps[1].status, "running");
  assert.equal(original.steps[1]?.kind === "tool" && original.steps[1].status, "unpaired");
  const partial = (content: string) =>
    state({
      run: { taskId: 104 },
      generation: {
        attempt: 1,
        message: {
          role: "assistant",
          timestamp: 4000,
          content: [thinking("ponder"), text(content)],
        },
      },
    });
  const base = [...items, result(3, "a")];
  const live = timeline(projectHistory(base), partial("hello"), 17).at(-1);
  assert.ok(live?.kind === "assistant");
  assert.deepEqual(messageOrigin(live), { conversationId: 17, taskId: 104, attempt: 1 });
  assert.deepEqual(messageOrigin({ entryId: 8, answerEntryId: 3 }), { entryId: 3 });
  const start = chat(base, partial("hello"));
  const grown = chat(base, partial("hello!"));
  const committed = chat([...base, assistant(4, thinking("ponder"), text("hello!"))]);
  assert.deepEqual(
    grown.map((r) => r.key),
    start.map((r) => r.key),
  );
  assert.deepEqual(
    grown.map((r) => r.key),
    committed.map((r) => r.key),
  );
  const missing = start.at(-1);
  const published = committed.at(-1);
  assert.ok(missing && published);
  assert.equal(messageOrigin(missing), undefined);
  assert.deepEqual(messageOrigin(published), { entryId: 4 });
  assert.notEqual(tailIdentity(start.at(-1)), tailIdentity(grown.at(-1)));
  assert.equal(
    chat([...base, assistant(4, text("hello!"))], partial("hello!")).filter(
      (row) => row.kind === "assistant",
    ).length,
    1,
  );
  assert.equal(chat([...items, result(3, "a"), assistant(4, call("b"))])[1]?.key, original.key);
});

test("background tasks join the surrounding work run in order while user and assistant speech split", () => {
  const task = (id: number, exitCode = 0) =>
    entry(
      id,
      TASK_NOTIFICATION_ENTRY_KIND,
      { role: "user", content: "system injection" },
      {
        taskId: `task-${id}`,
        command: `node s-${id}.js`,
        status: exitCode ? "failed" : "completed",
        exitCode,
      },
    );
  const single = chat([task(1)]);
  const rows = chat([
    task(1),
    task(2),
    task(3, 7),
    task(4),
    user(5, "ok"),
    task(6),
    assistant(7, text("done")),
    task(8),
  ]);
  assert.equal(rows[0]?.key, single[0]?.key);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["process", "user", "process", "assistant", "process"],
  );
  const first = rows[0];
  assert.ok(first?.kind === "process" && first.category === "work");
  assert.equal(targetRow(rows, 2), first);
  assert.equal(targetRow(rows, 3), first);
  const taskSteps = first.steps.filter((s) => s.kind === "task");
  assert.equal(taskSteps.length, 4);
  assert.ok(taskSteps[2]?.kind === "task" && taskSteps[2].task.exitCode === 7);
});

test("user inputs, Router delegation, Worker reports and notices keep distinct identities", () => {
  const injected = { role: "user", content: "not a user message" };
  const reply = {
    workerId: "w-8",
    ticketId: "t-4",
    body: "report",
    status: "replied",
    title: "ticket",
    editedPaths: [],
  };
  const rows = chat([
    entry(1, INPUT_ENTRY_KIND, injected, {
      text: "ask\n\npaste",
      pastes: [{ length: 5, name: "saved" }],
    }),
    entry(2, ROUTER_MESSAGE_ENTRY_KIND, injected, {
      text: "delegation",
      assignment: { ticketId: "t-4", title: "title" },
    }),
    entry(3, "eevee.notice", injected, {
      type: "ticket_message",
      workerId: "w-5",
      ticketId: "t-4",
      body: "note",
      replies: [reply],
    }),
    entry(4, "eevee.notice", injected, { type: "worker_replies", replies: [reply] }),
    entry(5, "eevee.notice", injected, { type: "unknown" }),
    entry(6, "pi.compaction", { role: "user", content: "<summary>recap</summary>" }),
    assistant(7, call("report", "message_router", { message: "delivered" })),
    result(8, "report"),
  ]);
  assert.deepEqual(
    rows.map((r) => (r.kind === "process" ? r.category : r.kind)),
    ["user", "notice", "work", "notice", "compaction", "work", "assistant"],
  );
  assert.equal(rows[0]?.kind === "user" && rows[0].bodyText, "ask");
  assert.equal(rows[1]?.kind === "notice" && rows[1].source, "router");
  const collaboration = rows[2];
  assert.ok(collaboration?.kind === "process");
  assert.deepEqual(
    collaboration.steps.map((step) => step.kind === "notice" && step.text),
    ["note", "report", "report"],
  );
  assert.equal(rows[4]?.kind === "compaction" && rows[4].summary.text, "recap");
  assert.equal(rows[6]?.kind === "assistant" && rows[6].text, "delivered");
});

test("automatic retries merge with their failures; stopped runs are never retried as errors", () => {
  const fail = (id: number) =>
    entry(id, "pi.assistant", {
      role: "assistant",
      stopReason: "error",
      errorMessage: "busy",
      content: [],
    });
  const retry = chat(
    [fail(1), fail(2)],
    state({ generation: { attempt: 2, retry: { error: "busy", at: 9000, from: 5000 } } }),
  );
  assert.equal(retry.length, 1);
  const row = retry[0];
  assert.ok(row?.kind === "failure");
  assert.equal(row.state, "retrying");
  assert.equal(row.attempts.length, 2);
  const failed = chat(
    [fail(1), fail(2)],
    state({ runFailure: { reason: "model_error", detail: "busy" } }),
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.kind === "failure" && failed[0].state, "failed");
  assert.equal(chat([], state({ runFailure: { reason: "aborted" } })).length, 0);
});
