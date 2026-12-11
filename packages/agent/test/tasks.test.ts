import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  EntryId,
  EntryRecord,
  GenerationHooks,
  HookApi,
  TaskId,
  ToolDiagnostic,
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { defineExtension } from "@earendil-works/pi-durable";
import {
  ExecutionError,
  err,
  ok,
  type Result,
  type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { parseShellToolDetails } from "@eevee/protocol";
import { createCachedCompactionExtension } from "../src/extensions/cached-compaction/index.ts";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import {
  createCompactionReminderHook,
  MAX_REMINDED_CONVERSATIONS,
} from "../src/extensions/tasks/compaction-reminder.ts";
import {
  type BackgroundTaskRecord,
  clampReadBytes,
  createBackgroundShellTask,
  createTasksExtension,
  getConversationTask,
  killConversationTask,
  listConversationTasks,
  RETAINED_OUTPUT_BYTES,
  type RunningCommand,
  readOutputFileSlice,
  sliceOutputText,
  sliceRetainedOutput,
  startCommand,
  TASK_NOTIFICATION_ENTRY_KIND,
  TASK_READ_DEFAULT_BYTES,
  TASK_READ_MAX_BYTES,
  TASK_READ_MIN_BYTES,
  TaskLogUnavailableError,
  TaskManager,
  TaskRecordDoc,
  TasksBoardDoc,
} from "../src/extensions/tasks/index.ts";
import { adoptCommand, adoptQueuedCommand } from "../src/extensions/tasks/shell-wrap.ts";
import { createTestHarness, type TestHarness } from "./harness.ts";

type ToolResultEntry = {
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
  diagnostics?: ToolDiagnostic[];
};

async function toolResults(conversation: Conversation): Promise<ToolResultEntry[]> {
  const entries = await conversation.entries({}, 200, undefined, BACKGROUND_CONTEXT);
  const results: ToolResultEntry[] = [];
  for (const entry of entries.items) {
    if (entry.kind !== "pi.tool-result") continue;
    const model = (entry as { model?: unknown[] }).model;
    const data = (entry as { data?: { diagnostics?: ToolDiagnostic[] } }).data;
    const first = Array.isArray(model) ? (model[0] as ToolResultEntry) : undefined;
    if (first !== undefined) {
      results.push({
        ...first,
        ...(data?.diagnostics === undefined ? {} : { diagnostics: data.diagnostics }),
      });
    }
  }
  return results;
}

function resultText(result: ToolResultEntry): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("");
}

async function conversationEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const entries = await conversation.entries({}, 500, undefined, BACKGROUND_CONTEXT);
  return [...entries.items];
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function taskRecord(
  th: TestHarness,
  conversationId: ConversationId,
  taskId: string,
): Promise<BackgroundTaskRecord | undefined> {
  return getConversationTask(th.harness, conversationId, taskId, BACKGROUND_CONTEXT);
}

async function waitForRecord(
  th: TestHarness,
  conversationId: ConversationId,
  taskId: string,
  status: BackgroundTaskRecord["status"],
): Promise<BackgroundTaskRecord> {
  let record: BackgroundTaskRecord | undefined;
  await waitFor(async () => {
    record = await taskRecord(th, conversationId, taskId);
    return record?.status === status;
  }, `task ${taskId} to be ${status}`);
  assert.ok(record);
  return record;
}

async function hasNotification(conversation: Conversation): Promise<boolean> {
  const entries = await conversationEntries(conversation);
  return entries.some((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
}

test("TaskManager labels conversations through its labeler and falls back to the id", async () => {
  const manager = new TaskManager();
  try {
    assert.equal(await manager.describeConversation(3 as ConversationId), "conv 3");
    manager.setConversationLabeler((conversationId) =>
      conversationId === 1 ? "Router" : undefined,
    );
    assert.equal(await manager.describeConversation(1 as ConversationId), "Router");
    assert.equal(await manager.describeConversation(3 as ConversationId), "conv 3");
    manager.setConversationLabeler(async () => 'Ticket tk-aaaaaaaa "Ship"');
    assert.equal(
      await manager.describeConversation(3 as ConversationId),
      'Ticket tk-aaaaaaaa "Ship"',
    );
  } finally {
    await manager.close();
  }
});

test("clampReadBytes applies the read window bounds", () => {
  assert.equal(clampReadBytes(undefined), TASK_READ_DEFAULT_BYTES);
  assert.equal(clampReadBytes(Number.NaN), TASK_READ_DEFAULT_BYTES);
  assert.equal(clampReadBytes(5), TASK_READ_MIN_BYTES);
  assert.equal(clampReadBytes(100_000), TASK_READ_MAX_BYTES);
  assert.equal(clampReadBytes(1000), 1000);
});

test("sliceOutputText slices head and tail within the clamped window", () => {
  const text = "x".repeat(1000);
  const tail = sliceOutputText(text);
  assert.deepEqual(tail, {
    text,
    totalBytes: 1000,
    truncated: false,
    fromByte: 0,
    endByte: 1000,
  });
  const head = sliceOutputText(text, { mode: "head", bytes: 300 });
  assert.equal(head.text, "x".repeat(300));
  assert.equal(head.fromByte, 0);
  assert.equal(head.endByte, 300);
  assert.equal(head.truncated, true);
  const tailSlice = sliceOutputText(text, { mode: "tail", bytes: 300 });
  assert.equal(tailSlice.text, "x".repeat(300));
  assert.equal(tailSlice.fromByte, 700);
  assert.equal(tailSlice.endByte, 1000);
  assert.equal(tailSlice.truncated, true);
});

test("sliceOutputText reads incrementally with sinceBytes", () => {
  const text = "y".repeat(600);
  const first = sliceOutputText(text, { mode: "head", bytes: 256 });
  assert.equal(first.endByte, 256);
  const second = sliceOutputText(text, { mode: "tail", sinceBytes: first.endByte });
  assert.equal(second.fromByte, 256);
  assert.equal(second.endByte, 600);
  assert.equal(second.text, "y".repeat(344));
  assert.equal(second.truncated, false);
  const done = sliceOutputText(text, { mode: "tail", sinceBytes: second.endByte });
  assert.deepEqual(done, {
    text: "",
    totalBytes: 600,
    truncated: false,
    fromByte: 600,
    endByte: 600,
  });
  const invalidCursor = sliceOutputText(text, { mode: "head", bytes: 256, sinceBytes: Number.NaN });
  assert.equal(invalidCursor.fromByte, 0);
  assert.equal(invalidCursor.endByte, 256);
});

test("sliceOutputText never splits a multi-byte codepoint", () => {
  const text = `${"a".repeat(300)}€${"b".repeat(300)}`;
  const tail = sliceOutputText(text, { mode: "tail", bytes: 301 });
  assert.equal(tail.fromByte, 303);
  assert.equal(tail.endByte, 603);
  assert.equal(tail.text, "b".repeat(300));
  assert.equal(tail.truncated, true);
  const head = sliceOutputText(text, { mode: "head", bytes: 302 });
  assert.equal(head.fromByte, 0);
  assert.equal(head.endByte, 300);
  assert.equal(head.text, "a".repeat(300));
  assert.equal(head.truncated, true);
});

test("sliceRetainedOutput accounts for bytes dropped before the retained range", () => {
  const retained = Buffer.from("r".repeat(100), "utf8");
  const slice = sliceRetainedOutput(retained, 500, 600, { mode: "tail", bytes: 300 });
  assert.equal(slice.fromByte, 500);
  assert.equal(slice.endByte, 600);
  assert.equal(slice.text, "r".repeat(100));
  assert.equal(slice.truncated, true);
});

test("readOutputFileSlice reads windows and aligns boundaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-test-"));
  try {
    const file = join(dir, "out.log");
    await writeFile(file, `${"a".repeat(300)}€${"b".repeat(300)}`);
    const tail = await readOutputFileSlice(file, { mode: "tail", bytes: 301 });
    assert.equal(tail.fromByte, 303);
    assert.equal(tail.endByte, 603);
    assert.equal(tail.text, "b".repeat(300));
    assert.equal(tail.totalBytes, 603);
    const head = await readOutputFileSlice(file, { mode: "head", bytes: 302 });
    assert.equal(head.text, "a".repeat(300));
    assert.equal(head.endByte, 300);
    const empty = await readOutputFileSlice(file, { mode: "tail", sinceBytes: 603 });
    assert.deepEqual(empty, {
      text: "",
      totalBytes: 603,
      truncated: false,
      fromByte: 603,
      endByte: 603,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("foreground bash under backgroundAfterMs completes inline and touches no board", async () => {
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ backgroundAfterMs: 60_000 })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo fg-output" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, false);
    assert.ok(resultText(bash).includes("fg-output"));
    const board = await th.harness.snapshot(TasksBoardDoc, conversation.id, BACKGROUND_CONTEXT);
    assert.equal(board === undefined || board.order.length === 0, true);
  } finally {
    await th.cleanup();
  }
});

test("foreground bash nonzero exit is an error result with the exit code", async () => {
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ backgroundAfterMs: 60_000 })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo partial-out && exit 7" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, true);
    const text = resultText(bash);
    assert.ok(text.includes("partial-out"), text);
    assert.ok(text.includes("code 7"), text);
  } finally {
    await th.cleanup();
  }
});

test("bash background:true returns a taskId, then wakes the conversation on completion", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo bg-output", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("task noted"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, false);
    assert.match(resultText(bash), /task-1/);

    const record = await waitForRecord(th, conversation.id, "task-1", "completed");
    assert.equal(record.exitCode, 0);
    assert.equal(record.shell, "bash");
    assert.equal(record.command, "echo bg-output");
    await waitFor(() => hasNotification(conversation), "task notification entry");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);

    const entries = await conversationEntries(conversation);
    const notification = entries.find((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
    assert.ok(notification);
    const modelText = JSON.stringify(notification.model ?? []);
    assert.ok(modelText.includes("bg-output"), modelText);
    assert.ok(modelText.includes("task-1"), modelText);

    const read = await manager.readOutput(conversation.id, "task-1", record, {});
    assert.ok(read.text.includes("bg-output"));
    assert.equal(th.faux.state.callCount, 3);
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("foreground bash hands off to a background task after backgroundAfterMs", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createTasksExtension({ manager, backgroundAfterMs: 1500 }),
    ],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command:
              'echo before-handoff && node -e "setTimeout(() => {}, 3500)" && echo after-handoff',
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("moved"),
      fauxAssistantMessage("task done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, false);
    const text = resultText(bash);
    assert.ok(text.includes("before-handoff"), text);
    assert.ok(text.includes("task-1"), text);

    const record = await waitForRecord(th, conversation.id, "task-1", "completed");
    assert.equal(record.exitCode, 0);
    const read = await manager.readOutput(conversation.id, "task-1", record, {});
    assert.ok(read.text.includes("before-handoff"), read.text);
    assert.ok(read.text.includes("after-handoff"), read.text);
    await waitFor(() => hasNotification(conversation), "task notification entry");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("tasks tool lists, reads incrementally, and kills background tasks", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    const conversation = await th.createConversation();
    th.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo listed-output && sleep 60", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("tasks", { action: "list" })], { stopReason: "toolUse" }),
      async () => {
        await waitFor(async () => {
          const rec = await th.harness.snapshot(
            TaskRecordDoc,
            conversation.id,
            "task-1",
            BACKGROUND_CONTEXT,
          );
          if (!rec) return false;
          return (await manager.readOutput(conversation.id, "task-1", rec, {})).text.includes(
            "listed-output",
          );
        }, "task-1 stdout flush");
        return fauxAssistantMessage(
          [fauxToolCall("tasks", { action: "read", taskId: "task-1", mode: "head" })],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage([fauxToolCall("tasks", { action: "kill", taskId: "task-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("wrapped up"),
    ]);
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const list = results.find(
      (entry) => entry.toolName === "tasks" && resultText(entry).includes("Background tasks"),
    );
    assert.ok(list);
    assert.equal(list.isError, false);
    assert.ok(resultText(list).includes("task-1"), resultText(list));
    assert.ok(resultText(list).includes("running"), resultText(list));

    const read = results.find(
      (entry) => entry.toolName === "tasks" && resultText(entry).includes("task task-1 —"),
    );
    assert.ok(read);
    assert.ok(resultText(read).includes("next sinceBytes:"), resultText(read));

    const record = await waitForRecord(th, conversation.id, "task-1", "cancelled");
    assert.equal(record.cancelReason, "tool");
    assert.ok(record.endedAt !== undefined);
    const log = await manager.readOutput(conversation.id, "task-1", record, {});
    assert.ok(log.text.includes("listed-output"), log.text);
    const kill = results.find(
      (entry) => entry.toolName === "tasks" && resultText(entry).includes("cancelled"),
    );
    assert.ok(kill);
    assert.equal(kill.isError, false);
    assert.equal(await hasNotification(conversation), false);
    assert.equal(th.faux.state.callCount, 5);
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("tasks tool reports errors for missing, unknown, and ended taskIds", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tasks", { action: "read" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("tasks", { action: "kill", taskId: "task-99" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const tasksResults = results.filter((entry) => entry.toolName === "tasks");
    assert.equal(tasksResults.length, 2);
    for (const result of tasksResults) assert.equal(result.isError, true);
    const texts = tasksResults.map((result) => resultText(result));
    assert.ok(
      texts.some((text) => text.includes("taskId")),
      texts.join("|"),
    );
    assert.ok(
      texts.some((text) => text.includes("Unknown task")),
      texts.join("|"),
    );
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("killing an already-ended task is an error result", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo quick", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("noted"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    await waitForRecord(th, conversation.id, "task-1", "completed");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);

    th.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("tasks", { action: "kill", taskId: "task-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const second = await conversation.submit(
      { type: "input", content: "check" },
      BACKGROUND_CONTEXT,
    );
    await second.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const kill = results.find((entry) => entry.toolName === "tasks");
    assert.ok(kill);
    assert.equal(kill.isError, true);
    assert.ok(resultText(kill).includes("already"));
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("conversation.abort() spares background tasks; abort({background:true}) kills them", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 60", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("running it"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    await waitForRecord(th, conversation.id, "task-1", "running");

    await conversation.abort(BACKGROUND_CONTEXT);
    assert.ok(manager.get(conversation.id, "task-1") !== undefined);
    assert.equal((await taskRecord(th, conversation.id, "task-1"))?.status, "running");

    await conversation.abort(BACKGROUND_CONTEXT, { background: true });
    const record = await waitForRecord(th, conversation.id, "task-1", "cancelled");
    assert.equal(record.cancelReason, "abort");
    assert.ok(record.endedAt !== undefined);
    assert.equal(manager.get(conversation.id, "task-1"), undefined);
    assert.equal(await hasNotification(conversation), false);
    assert.equal(th.faux.state.callCount, 2);
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("a background task orphaned by a host restart recovers as interrupted", async () => {
  const storage = new MemoryStorage();
  // Harness.close() closes its storage; a reopened host would get a fresh handle
  // onto the same backend, so keep this shared instance open for the restart.
  storage.close = () => Promise.resolve();
  const logRoot = await mkdtemp(join(tmpdir(), "eevee-task-recovery-"));
  const logPath = join(logRoot, "task.log");
  const manager1 = new TaskManager({ logPath: () => logPath });
  const th1 = await createTestHarness({
    storage,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager1 })],
  });
  th1.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 600", background: true })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("running it"),
  ]);
  const first = await th1.createConversation();
  const conversationId = first.id;
  const submission = await first.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
  await submission.wait(BACKGROUND_CONTEXT);
  await waitForRecord(th1, conversationId, "task-1", "running");
  await th1.harness.commit(async (tx) => {
    const doc = await tx.doc(TaskRecordDoc, conversationId, "task-1", null);
    doc.pid = 12345;
  }, BACKGROUND_CONTEXT);

  await th1.harness.close(BACKGROUND_CONTEXT);
  manager1.killAll();
  await writeFile(logPath, "partial log\n");

  const manager2 = new TaskManager();
  const th2 = await createTestHarness({
    storage,
    env: th1.env,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager2 })],
  });
  try {
    th2.faux.setResponses([fauxAssistantMessage("recovered")]);
    th2.harness.resume();
    const record = await waitForRecord(th2, conversationId, "task-1", "interrupted");
    assert.match(record.error ?? "", /restarted.*lost.*handle.*Outcome unknown/);
    assert.equal(record.logPath, logPath);
    assert.equal(record.pid, 12345);

    const conversation = await th2.harness.conversation(conversationId, BACKGROUND_CONTEXT);
    assert.ok(conversation);
    await waitFor(() => hasNotification(conversation), "interruption notification");
    const entries = await conversationEntries(conversation);
    const notification = entries.find((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
    const data = notification?.data as { status?: string; taskId?: string } | undefined;
    assert.equal(data?.status, "interrupted");
    assert.equal(data?.taskId, "task-1");
    const notice = JSON.stringify(notification?.model ?? []);
    assert.match(
      notice,
      /process may still be running or may have partially modified external state/,
    );
    assert.match(notice, /Check logs\/state before re-running/);
    assert.ok(notice.includes(JSON.stringify(logPath).slice(1, -1)));
    assert.match(notice, /12 bytes at recovery/);
    assert.match(notice, /Last known PID: 12345/);
    assert.doesNotMatch(notice, /no longer running/i);
    assert.equal(await readFile(logPath, "utf8"), "partial log\n");
    assert.equal(manager2.get(conversationId, "task-1"), undefined);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    assert.equal(th2.faux.state.callCount, 1);
  } finally {
    manager2.killAll();
    await th2.cleanup();
    await th1.cleanup();
    await rm(logRoot, { recursive: true, force: true });
  }
});

test("disk log mode writes the task output to a file readable after completion", async () => {
  const logRoot = await mkdtemp(join(tmpdir(), "eevee-task-logs-"));
  const manager = new TaskManager({
    logPath: (conversationId, taskId) => join(logRoot, `${conversationId}-${taskId}.log`),
  });
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "echo log-line-one && echo log-line-two",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("noted"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const record = await waitForRecord(th, conversation.id, "task-1", "completed");
    assert.ok(record.logPath !== undefined);
    const onDisk = await readFile(record.logPath, "utf8");
    assert.ok(onDisk.includes("log-line-one"), onDisk);
    assert.ok(onDisk.includes("log-line-two"), onDisk);
    assert.ok(onDisk.includes("[exited with code 0]"), onDisk);
    const slice = await manager.readOutput(conversation.id, "task-1", record, {});
    assert.ok(slice.text.includes("log-line-one"));
    const readSlice = await readOutputFileSlice(record.logPath, { mode: "tail" });
    assert.ok(readSlice.text.includes("log-line-two"));
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    manager.killAll();
    await th.cleanup();
    await rm(logRoot, { recursive: true, force: true });
  }
});

test("powershell tool wraps foreground and background execution and fails preflight when unavailable", async () => {
  const unavailableTh = await createTestHarness({
    extensions: [
      createCodingToolsExtension({ powerShell: true }),
      createTasksExtension({ resolvePowerShell: async () => undefined }),
    ],
  });
  try {
    unavailableTh.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("powershell", { command: "Write-Output nope", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("ok"),
    ]);
    const conv = await unavailableTh.createConversation();
    const sub = await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
    await sub.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conv);
    const ps = results.find((entry) => entry.toolName === "powershell");
    assert.ok(ps);
    assert.equal(ps.isError, true);
    assert.match(resultText(ps), /PowerShell.*unavailable/i);
    const board = await unavailableTh.harness.snapshot(TasksBoardDoc, conv.id, BACKGROUND_CONTEXT);
    assert.equal(board === undefined || board.order.length === 0, true);
  } finally {
    await unavailableTh.cleanup();
  }

  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension({ powerShell: true }),
      createTasksExtension({
        manager,
        resolvePowerShell: async () => ({
          executable: process.execPath,
          kind: "pwsh",
          buildArgs: (cmd) => ["-e", cmd],
        }),
      }),
    ],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("powershell", {
            command: "console.log('ps-bg-hello')",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started ps"),
      fauxAssistantMessage("noted ps"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const record = await waitForRecord(th, conversation.id, "task-1", "completed");
    assert.equal(record.shell, "powershell");
    assert.equal(record.exitCode, 0);
    await waitFor(() => hasNotification(conversation), "ps notification");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    const output = await manager.readOutput(conversation.id, "task-1", record, {});
    assert.ok(output.text.includes("ps-bg-hello"), output.text);
  } finally {
    await manager.close();
    await th.cleanup();
  }
});

test("background:true preflight returns inline error when command fails immediately without phantom task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-preflight-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  env.exec = async () => err(new ExecutionError("spawn_error", "immediate spawn failure"));

  const manager = new TaskManager();
  const th = await createTestHarness({
    env,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "bad-cmd", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("handled"),
    ]);
    const conversation = await th.createConversation();
    const sub = await conversation.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
    await sub.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, true);
    assert.match(resultText(bash), /immediate spawn failure/);
    const tasks = await listConversationTasks(th.harness, conversation.id, BACKGROUND_CONTEXT);
    assert.equal(tasks.length, 0);
  } finally {
    await manager.close();
    await th.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("TaskManager enforces maxActivePerConversation and maxActiveTotal admission limits", async () => {
  const manager = new TaskManager({ maxActivePerConversation: 2, maxActiveTotal: 3 });
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  const longCmd = "sleep 60";
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: longCmd, background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("bash", { command: longCmd, background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"console.log('promoted-conv1')\"",
            background: true,
          }),
        ],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("conv1 queued"),
    ]);
    const conv1 = await th.createConversation();
    const sub1 = await conv1.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
    await sub1.wait(BACKGROUND_CONTEXT);
    const results1 = await toolResults(conv1);
    const bashResults = results1.filter((entry) => entry.toolName === "bash").reverse();
    assert.equal(bashResults.length, 3);
    assert.equal(bashResults[0]?.isError, false);
    assert.equal(bashResults[1]?.isError, false);
    assert.equal(bashResults[2]?.isError, false);
    assert.match(resultText(bashResults[2] as ToolResultEntry), /queued background task task-3/i);
    assert.equal(manager.activeCount(conv1.id), 2);
    assert.equal((await taskRecord(th, conv1.id, "task-3"))?.status, "queued");

    th.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: longCmd, background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"console.log('promoted-conv2')\"",
            background: true,
          }),
        ],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("conv2 queued"),
    ]);
    const conv2 = await th.createConversation();
    const sub2 = await conv2.submit({ type: "input", content: "go2" }, BACKGROUND_CONTEXT);
    await sub2.wait(BACKGROUND_CONTEXT);
    const results2 = await toolResults(conv2);
    const conv2Bash = results2.filter((entry) => entry.toolName === "bash").reverse();
    assert.equal(conv2Bash[0]?.isError, false);
    assert.equal(conv2Bash[1]?.isError, false);
    assert.match(resultText(conv2Bash[1] as ToolResultEntry), /queued background task task-2/i);
    assert.equal(manager.activeCount(), 3);
    assert.equal((await taskRecord(th, conv2.id, "task-2"))?.status, "queued");

    th.faux.appendResponses([
      fauxAssistantMessage("conv1 noted promoted"),
      fauxAssistantMessage("conv2 noted promoted"),
    ]);
    assert.equal(manager.kill(conv1.id, "task-1", "tool"), true);
    await waitForRecord(th, conv1.id, "task-1", "cancelled");

    const promotedConv1 = await waitForRecord(th, conv1.id, "task-3", "completed");
    assert.equal(promotedConv1.exitCode, 0);
    const conv1Out = await manager.readOutput(conv1.id, "task-3", promotedConv1);
    assert.ok(conv1Out.text.includes("promoted-conv1"), conv1Out.text);

    const promotedConv2 = await waitForRecord(th, conv2.id, "task-2", "completed");
    assert.equal(promotedConv2.exitCode, 0);
    const conv2Out = await manager.readOutput(conv2.id, "task-2", promotedConv2);
    assert.ok(conv2Out.text.includes("promoted-conv2"), conv2Out.text);

    await conv1.waitForIdle(BACKGROUND_CONTEXT);
    await conv2.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    await manager.close();
    await th.cleanup();
  }
});

test("finished history eviction keeps maxFinishedPerConversation and removes evicted log files", async () => {
  const logRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-evict-"));
  const manager = new TaskManager({
    maxFinishedPerConversation: 2,
    logPath: (conversationId, taskId) => join(logRoot, `${conversationId}-${taskId}.log`),
  });
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo one", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("s1"),
      fauxAssistantMessage("n1"),
    ]);
    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "1" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec1 = await waitForRecord(th, conv.id, "task-1", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(rec1.logPath && existsSync(rec1.logPath));

    th.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo two", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("s2"),
      fauxAssistantMessage("n2"),
    ]);
    await (await conv.submit({ type: "input", content: "2" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await waitForRecord(th, conv.id, "task-2", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    th.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo three", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("s3"),
      fauxAssistantMessage("n3"),
    ]);
    await (await conv.submit({ type: "input", content: "3" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec3 = await waitForRecord(th, conv.id, "task-3", "completed");
    if (rec3.durableTaskId !== undefined) {
      await th.harness.waitForTask(rec3.durableTaskId as TaskId, BACKGROUND_CONTEXT);
    }
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    const remaining = await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT);
    assert.deepEqual(
      remaining.map((r) => r.id),
      ["task-2", "task-3"],
    );
    assert.equal(existsSync(rec1.logPath), false, "evicted task log file should be deleted");
  } finally {
    await manager.close();
    await th.cleanup();
    await rm(logRoot, { recursive: true, force: true });
  }
});

test("log cap enforces truncate and fail policies and surfaces log errors", async () => {
  const truncRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-cap-trunc-"));
  const truncMgr = new TaskManager({
    maxLogBytes: 80,
    logOverflowPolicy: "truncate",
    logPath: (convId, taskId) => join(truncRoot, `${convId}-${taskId}.log`),
  });
  const truncTh = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: truncMgr })],
  });
  try {
    truncTh.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"console.log('x'.repeat(300))\"",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("noted"),
    ]);
    const conv = await truncTh.createConversation();
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec = await waitForRecord(truncTh, conv.id, "task-1", "completed");
    assert.equal(rec.logTruncated, true);
    assert.equal(rec.logError, undefined);
    assert.ok(rec.logPath);
    const disk = await readFile(rec.logPath, "utf8");
    assert.ok(disk.includes("[output truncated at 80B limit]"), disk);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    const entries = await conversationEntries(conv);
    const note = entries.find((e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND);
    assert.ok(JSON.stringify(note?.model ?? []).includes("truncated"));
  } finally {
    await truncMgr.close();
    await truncTh.cleanup();
    await rm(truncRoot, { recursive: true, force: true });
  }

  const failRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-cap-fail-"));
  const failMgr = new TaskManager({
    maxLogBytes: 64,
    logOverflowPolicy: "fail",
    logPath: (convId, taskId) => join(failRoot, `${convId}-${taskId}.log`),
  });
  const failTh = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: failMgr })],
  });
  try {
    failTh.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"setInterval(() => console.log('overflow_chunk_line'), 20)\"",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("saw overflow failure"),
    ]);
    const conv = await failTh.createConversation();
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec = await waitForRecord(failTh, conv.id, "task-1", "failed");
    assert.equal(rec.logError, "Output exceeded background log size limit");
    assert.equal(rec.error, "Output exceeded background log size limit");
    await waitFor(() => hasNotification(conv), "overflow fail notification");
    await conv.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    await failMgr.close();
    await failTh.cleanup();
    await rm(failRoot, { recursive: true, force: true });
  }

  const errRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-logerr-"));
  const blockingFile = join(errRoot, "not-a-dir");
  await writeFile(blockingFile, "x");
  const errMgr = new TaskManager({
    logPath: (convId, taskId) => join(blockingFile, `${convId}-${taskId}.log`),
  });
  const errTh = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: errMgr })],
  });
  try {
    errTh.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo log-error-ok", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("noted error"),
    ]);
    const conv = await errTh.createConversation();
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec = await waitForRecord(errTh, conv.id, "task-1", "completed");
    assert.ok(rec.logError !== undefined && rec.logError.length > 0);
    await waitFor(() => hasNotification(conv), "log error notification");
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    const entries = await conversationEntries(conv);
    const note = entries.find((e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND);
    assert.ok(JSON.stringify(note?.model ?? []).includes("log write failed"));
  } finally {
    await errMgr.close();
    await errTh.cleanup();
    await rm(errRoot, { recursive: true, force: true });
  }
});

test("tasks list filters by status/limit and tasks read/kill accept prefixes and search filters", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo alpha && echo BETA_HIT", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started first"),
      fauxAssistantMessage("first done"),
    ]);
    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "1" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await waitForRecord(th, conv.id, "task-1", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    th.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo two", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("started two"),
      fauxAssistantMessage("two done"),
    ]);
    await (await conv.submit({ type: "input", content: "2" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await waitForRecord(th, conv.id, "task-2", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    th.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 60", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("tasks", { action: "list", status: "finished", limit: 1 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("tasks", { action: "list", status: "active" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("tasks", { action: "read", taskId: "1", filter: "beta", contextLines: 1 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("tasks", { action: "kill", taskId: "3" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("all done"),
    ]);
    await (await conv.submit({ type: "input", content: "3" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const results = await toolResults(conv);
    const listFinished = results.find(
      (r) => r.toolName === "tasks" && resultText(r).includes("1 older finished omitted"),
    );
    assert.ok(listFinished);
    assert.ok(resultText(listFinished).includes("task-2"));
    assert.equal(resultText(listFinished).includes("task-1"), false);

    const listActive = results.find(
      (r) =>
        r.toolName === "tasks" &&
        resultText(r).includes("task-3") &&
        !resultText(r).includes("task-2"),
    );
    assert.ok(listActive);

    const filteredRead = results.find(
      (r) => r.toolName === "tasks" && resultText(r).includes("BETA_HIT"),
    );
    assert.ok(filteredRead);
    assert.ok(resultText(filteredRead).includes("1- alpha"), resultText(filteredRead));
    assert.ok(resultText(filteredRead).includes("2: BETA_HIT"), resultText(filteredRead));

    const killed3 = await waitForRecord(th, conv.id, "task-3", "cancelled");
    assert.equal(killed3.cancelReason, "tool");
  } finally {
    await manager.close();
    await th.cleanup();
  }
});

test("post-compaction active-task reminder is injected once per compaction and not persisted", async () => {
  const manager = new TaskManager();
  const capturedRequests: TranscriptContext[] = [];
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createTasksExtension({ manager }),
      createCachedCompactionExtension(),
    ],
    settings: {
      compaction: {
        enabled: true,
        keepRecentTokens: 15,
        reserveTokens: 1000,
        backgroundTokens: 0,
      },
    },
  });
  try {
    let stage = 0;
    th.faux.setResponses([
      (ctx) => {
        capturedRequests.push(ctx);
        stage += 1;
        return fauxAssistantMessage("First turn response with plenty of tokens to compact later.");
      },
      (ctx) => {
        capturedRequests.push(ctx);
        stage += 1;
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "sleep 60", background: true })],
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        capturedRequests.push(ctx);
        stage += 1;
        return fauxAssistantMessage("Background task started and running.");
      },
      () => fauxAssistantMessage("## Goal\nCompacted summary before reminder."),
      (ctx) => {
        capturedRequests.push(ctx);
        stage += 1;
        return fauxAssistantMessage("Turn after compaction acknowledging reminder.");
      },
      (ctx) => {
        capturedRequests.push(ctx);
        stage += 1;
        return fauxAssistantMessage("Second turn after compaction.");
      },
    ]);

    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "turn one" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await (await conv.submit({ type: "input", content: "start bg" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await waitForRecord(th, conv.id, "task-1", "running");

    const compactTaskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    await (
      await conv.submit({ type: "input", content: "continue after compact" }, BACKGROUND_CONTEXT)
    ).wait(BACKGROUND_CONTEXT);
    await (
      await conv.submit({ type: "input", content: "second turn after compact" }, BACKGROUND_CONTEXT)
    ).wait(BACKGROUND_CONTEXT);

    assert.equal(stage, 5);
    const firstPostCompact = capturedRequests[3];
    const secondPostCompact = capturedRequests[4];
    assert.ok(firstPostCompact);
    assert.ok(secondPostCompact);

    const hasReminder = (ctx: TranscriptContext) =>
      ctx.messages.some(
        (m) =>
          m.role === "user" &&
          JSON.stringify(m.content).includes("Active background tasks from before compaction"),
      );
    assert.equal(
      hasReminder(firstPostCompact),
      true,
      "first post-compaction request gets reminder",
    );
    assert.equal(
      hasReminder(secondPostCompact),
      false,
      "reminder is one-shot per compaction and not persisted in transcript",
    );

    const transcript = await conversationEntries(conv);
    assert.equal(
      transcript.some((e) =>
        JSON.stringify(e.model ?? []).includes("Active background tasks from before compaction"),
      ),
      false,
      "reminder must not be persisted to transcript",
    );
  } finally {
    await manager.close();
    await th.cleanup();
  }
});

test("TaskManager subscribeOutput streams live chunks and close() drains cleanly", async () => {
  const manager = new TaskManager();
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-sub-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  try {
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      th.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command: "node -e \"setTimeout(() => console.log('live-chunk-hello'), 100)\"",
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("started"),
        fauxAssistantMessage("done"),
      ]);
      const conv = await th.createConversation();
      await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
        BACKGROUND_CONTEXT,
      );

      let chunks = "";
      const unsub = manager.subscribeOutput(conv.id, "task-1", (chunk) => {
        chunks += chunk;
      });
      assert.ok(unsub !== undefined);
      await waitForRecord(th, conv.id, "task-1", "completed");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      unsub();
      assert.ok(chunks.includes("live-chunk-hello"), chunks);
      assert.equal(
        manager.subscribeOutput(conv.id, "task-1", () => {}),
        undefined,
      );
    } finally {
      await manager.close(500);
      await th.cleanup();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TaskManager eviction and close() clear #memoryLogs and #logStates", async () => {
  const logRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-memevict-"));
  const manager = new TaskManager({
    maxFinishedPerConversation: 2,
    maxLogBytes: 32,
    logOverflowPolicy: "truncate",
    logPath: (conversationId, taskId) => join(logRoot, `${conversationId}-${taskId}.log`),
  });
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"console.log('first-' + 'a'.repeat(80))\"",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("s1"),
      fauxAssistantMessage("n1"),
    ]);
    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "1" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec1 = await waitForRecord(th, conv.id, "task-1", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    assert.equal(rec1.logTruncated, true);
    assert.equal(manager.logStatus(conv.id, "task-1").logTruncated, true);
    const memBefore = await manager.readOutput(conv.id, "task-1", { ...rec1, logPath: undefined });
    assert.ok(memBefore.text.includes("first-"));
    assert.ok(memBefore.totalBytes > 0);

    th.faux.appendResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo second-retained", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("s2"),
      fauxAssistantMessage("n2"),
    ]);
    await (await conv.submit({ type: "input", content: "2" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec2 = await waitForRecord(th, conv.id, "task-2", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    th.faux.appendResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo third-retained", background: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("s3"),
      fauxAssistantMessage("n3"),
    ]);
    await (await conv.submit({ type: "input", content: "3" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec3 = await waitForRecord(th, conv.id, "task-3", "completed");
    if (rec3.durableTaskId !== undefined) {
      await th.harness.waitForTask(rec3.durableTaskId as TaskId, BACKGROUND_CONTEXT);
    }
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    const evictedSlice = await manager.readOutput(conv.id, "task-1", {
      ...rec1,
      logPath: undefined,
    });
    assert.deepEqual(evictedSlice, {
      text: "",
      totalBytes: 0,
      truncated: false,
      fromByte: 0,
      endByte: 0,
    });
    assert.deepEqual(manager.logStatus(conv.id, "task-1"), { logTruncated: false });

    const keptSlice = await manager.readOutput(conv.id, "task-2", { ...rec2, logPath: undefined });
    assert.ok(keptSlice.text.includes("second-retained"));

    await manager.close();
    const afterCloseSlice = await manager.readOutput(conv.id, "task-2", {
      ...rec2,
      logPath: undefined,
    });
    assert.deepEqual(afterCloseSlice, {
      text: "",
      totalBytes: 0,
      truncated: false,
      fromByte: 0,
      endByte: 0,
    });
    assert.deepEqual(manager.logStatus(conv.id, "task-2"), { logTruncated: false });
  } finally {
    await manager.close();
    await th.cleanup();
    await rm(logRoot, { recursive: true, force: true });
  }
});

test("TaskManager.readOutput reads pre-retained disk bytes when a running task has droppedBytes > 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-disk-fallback-"));
  const manager = new TaskManager();
  try {
    const convId = 1 as ConversationId;
    const taskId = "task-1";
    const logPath = join(dir, "running.log");
    const earlyPart = `early-line-1\nEARLY_FILTER_HIT\n${"m".repeat(800)}\n`;
    const retainedPart = "retained-tail-line\n";
    const fullText = `${earlyPart}${retainedPart}`;
    await writeFile(logPath, fullText, "utf8");

    const droppedBytes = Buffer.byteLength(earlyPart, "utf8");
    const totalBytes = Buffer.byteLength(fullText, "utf8");
    const retainedBytes = Buffer.from(retainedPart, "utf8");
    const running: RunningCommand = {
      shell: "bash",
      command: "stream-lots",
      rewrittenNul: false,
      settled: false,
      ready: Promise.resolve(),
      killed: false,
      done: new Promise(() => {}),
      output: () => ({ text: retainedPart, totalBytes, droppedBytes }),
      outputBytes: () => ({ bytes: retainedBytes, totalBytes, droppedBytes }),
      onOutput: () => () => {},
      kill: () => {},
      detachCancel: () => {},
    };
    manager.attach(convId, taskId, running);

    const record: BackgroundTaskRecord = {
      id: taskId,
      command: "stream-lots",
      status: "running",
      startedAt: 1,
      logPath,
    };

    const head = await manager.readOutput(convId, taskId, record, { mode: "head", bytes: 256 });
    assert.equal(head.fromByte, 0);
    assert.ok(head.text.startsWith("early-line-1\nEARLY_FILTER_HIT\n"), head.text);

    const filtered = await manager.readOutput(convId, taskId, record, {
      filter: "EARLY_FILTER_HIT",
    });
    assert.equal(filtered.matchedLines, 1);
    assert.ok(filtered.text.includes("2: EARLY_FILTER_HIT"), filtered.text);

    const pagedTail = await manager.readOutput(convId, taskId, record, {
      mode: "tail",
      bytes: 256,
      endByte: 300,
    });
    assert.ok(pagedTail.endByte <= 300);
    assert.ok(pagedTail.text.length > 0);

    const liveTail = await manager.readOutput(convId, taskId, record, {
      mode: "tail",
      sinceBytes: droppedBytes,
      bytes: 256,
    });
    assert.equal(liveTail.fromByte, droppedBytes);
    assert.equal(liveTail.text, retainedPart);

    await rm(logPath, { force: true });
    const fallbackHead = await manager.readOutput(convId, taskId, record, {
      mode: "head",
      bytes: 256,
    });
    assert.equal(fallbackHead.fromByte, droppedBytes);
    assert.equal(fallbackHead.text, "");
  } finally {
    manager.killAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("startCommand separates kill(reason) from detachCancel() and settles ready on immediate errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-kill-ready-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  try {
    env.exec = async () => err(new ExecutionError("spawn_error", "fast fail"));
    const immediate = startCommand(env, { command: "fast-fail" });
    await immediate.ready;
    assert.equal(immediate.settled, true);
    assert.deepEqual(await immediate.done, {
      kind: "error",
      code: "spawn_error",
      message: "fast fail",
    });

    env.exec = (_cmd, _opts, context) =>
      new Promise((resolve) => {
        context.abortSignal?.addEventListener(
          "abort",
          () => resolve(err(new ExecutionError("aborted", "aborted"))),
          { once: true },
        );
      });

    const detached = startCommand(env, { command: "stay-open" });
    await detached.ready;
    assert.equal(detached.settled, false);
    detached.detachCancel();
    assert.deepEqual(await detached.done, {
      kind: "error",
      code: "aborted",
      message: "aborted",
    });
    assert.equal(detached.killed, false);

    const userKilled = startCommand(env, { command: "stay-open" });
    await userKilled.ready;
    userKilled.kill("user");
    assert.deepEqual(await userKilled.done, {
      kind: "error",
      code: "aborted",
      message: "aborted",
    });
    assert.equal(userKilled.killed, true);
    assert.equal(userKilled.killReason, "user");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("adoptCommand cleans up stale TaskManager attachments on commit retries, failures, and late settle", async () => {
  const manager = new TaskManager();
  const backgroundShellTask = createBackgroundShellTask(manager);
  const convId = 7 as ConversationId;
  let detachCount = 0;
  let settled = false;

  const running: RunningCommand = {
    shell: "bash",
    command: "sleep 60",
    rewrittenNul: false,
    get settled() {
      return settled;
    },
    ready: Promise.resolve(),
    killed: false,
    done: new Promise(() => {}),
    output: () => ({ text: "", totalBytes: 0, droppedBytes: 0 }),
    outputBytes: () => ({ bytes: Buffer.alloc(0), totalBytes: 0, droppedBytes: 0 }),
    onOutput: () => () => {},
    kill: () => {},
    detachCancel: () => {
      detachCount += 1;
    },
  };

  let attempt = 0;
  const createdIds: string[] = [];
  const retryApi = {
    conversationId: convId,
    now: () => 1000,
    commit: async (fn: (tx: unknown) => Promise<unknown>) => {
      for (;;) {
        attempt += 1;
        const board = { nextSeq: attempt, order: [] as string[] };
        const records = new Map<string, BackgroundTaskRecord>();
        const tx = {
          doc: async (token: unknown, _cid: ConversationId, key?: string) => {
            if (token === TasksBoardDoc) return board;
            assert.ok(key !== undefined);
            let rec = records.get(key);
            if (rec === undefined) {
              rec = { id: "", command: "", status: "running", startedAt: 0 };
              records.set(key, rec);
            }
            return rec;
          },
          createTask: async (_task: unknown, input: { taskId: string }) => {
            createdIds.push(input.taskId);
            if (attempt === 1) {
              throw new Error("simulated_conflict");
            }
            return 42 as TaskId;
          },
        };
        try {
          return await fn(tx);
        } catch (error) {
          if (attempt === 1 && error instanceof Error && error.message === "simulated_conflict") {
            continue;
          }
          throw error;
        }
      }
    },
  } as unknown as ToolExecutionApi;

  const adopted = await adoptCommand({
    api: retryApi,
    manager,
    backgroundShellTask,
    running,
    shell: "bash",
    command: "sleep 60",
    context: BACKGROUND_CONTEXT,
  });

  assert.deepEqual(adopted, { taskId: "task-2", durableTaskId: 42 });
  assert.deepEqual(createdIds, ["task-1", "task-2"]);
  assert.equal(manager.get(convId, "task-1"), undefined, "retried task-1 must not remain");
  assert.equal(manager.get(convId, "task-2"), running);
  assert.equal(manager.activeCount(convId), 1);

  manager.delete(convId, "task-2", false);
  assert.equal(manager.activeCount(convId), 0);

  const failApi = {
    conversationId: convId,
    now: () => 1000,
    commit: async (fn: (tx: unknown) => Promise<unknown>) => {
      const board = { nextSeq: 3, order: [] as string[] };
      const tx = {
        doc: async () => board,
        createTask: async () => {
          throw new Error("commit_failed");
        },
      };
      return await fn(tx);
    },
  } as unknown as ToolExecutionApi;

  await assert.rejects(
    adoptCommand({
      api: failApi,
      manager,
      backgroundShellTask,
      running,
      shell: "bash",
      command: "sleep 60",
      context: BACKGROUND_CONTEXT,
    }),
    /commit_failed/,
  );
  assert.equal(manager.get(convId, "task-3"), undefined);
  assert.equal(manager.activeCount(convId), 0);
  assert.equal(detachCount, 1);

  attempt = 0;
  let createCallsOnAttempt2 = 0;
  const settleOnRetryApi = {
    conversationId: convId,
    now: () => 1000,
    commit: async (fn: (tx: unknown) => Promise<unknown>) => {
      for (;;) {
        attempt += 1;
        const board = { nextSeq: attempt, order: [] as string[] };
        const tx = {
          doc: async () => board,
          createTask: async () => {
            if (attempt === 1) throw new Error("conflict_before_settle");
            createCallsOnAttempt2 += 1;
            return 99 as TaskId;
          },
        };
        try {
          return await fn(tx);
        } catch (error) {
          if (attempt === 1) {
            settled = true;
            continue;
          }
          throw error;
        }
      }
    },
  } as unknown as ToolExecutionApi;

  const skipped = await adoptCommand({
    api: settleOnRetryApi,
    manager,
    backgroundShellTask,
    running,
    shell: "bash",
    command: "sleep 60",
    skipIfSettled: true,
    context: BACKGROUND_CONTEXT,
  });
  assert.equal(skipped, undefined);
  assert.equal(createCallsOnAttempt2, 0);
  assert.equal(manager.activeCount(convId), 0);
  assert.equal(manager.get(convId, "task-1"), undefined);
});

test("foreground command settling during handoff checkAdmission or commit returns inline foreground result", async () => {
  for (const settleStage of ["snapshot", "commit"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `eevee-tasks-handoff-settle-${settleStage}-`));
    const env = new NodeExecutionEnv({ cwd: dir });
    let resolveExec: ((result: Result<ShellExecResult, ExecutionError>) => void) | undefined;
    let emitOutput: ((text: string) => void) | undefined;
    let execSettledPromise: Promise<void> | undefined;

    env.exec = (_cmd, opts) => {
      emitOutput = (text: string) =>
        opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream: "stdout" });
      const p = new Promise<Result<ShellExecResult, ExecutionError>>((resolve) => {
        resolveExec = resolve;
      });
      execSettledPromise = p.then(() => undefined);
      return p;
    };

    const manager = new TaskManager();
    let triggered = false;
    const triggerSettle = async () => {
      if (triggered) return;
      triggered = true;
      emitOutput?.(`settled-in-${settleStage}\n`);
      resolveExec?.(ok({ exitCode: 0 }));
      await execSettledPromise;
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    const spyExtension = defineExtension<ToolRegistration>({
      name: "test.bash-handoff-spy",
      wraps: [
        {
          kind: "tool",
          tool: "bash",
          wrap: (base: ToolRegistration) => ({
            ...base,
            execute: (args: unknown, api: ToolExecutionApi, context: Context) => {
              const interceptedApi: ToolExecutionApi = {
                ...api,
                snapshot: (async (...snapshotArgs: unknown[]) => {
                  if (settleStage === "snapshot") await triggerSettle();
                  return (api.snapshot as (...a: unknown[]) => Promise<unknown>)(...snapshotArgs);
                }) as ToolExecutionApi["snapshot"],
                commit: (async (...commitArgs: Parameters<ToolExecutionApi["commit"]>) => {
                  if (settleStage === "commit") await triggerSettle();
                  return api.commit(...commitArgs);
                }) as ToolExecutionApi["commit"],
              };
              return base.execute(args, interceptedApi, context);
            },
          }),
        },
      ],
    });

    const th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ manager, backgroundAfterMs: 25 }),
        spyExtension,
      ],
    });

    try {
      th.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "echo ok" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("done"),
      ]);
      const conv = await th.createConversation();
      await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
        BACKGROUND_CONTEXT,
      );

      const results = await toolResults(conv);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      const text = resultText(bash);
      assert.ok(text.includes(`settled-in-${settleStage}`), text);
      assert.equal(text.includes("moved to background task"), false, text);
      assert.equal(
        (await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT)).length,
        0,
      );
      assert.equal(manager.activeCount(conv.id), 0);
      assert.equal(await hasNotification(conv), false);
    } finally {
      await manager.close();
      await th.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("evict checkpoint phase recovers across restart and deletes evicted log files", async () => {
  const logRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-evict-recover-"));
  const baseStorage = new MemoryStorage();
  baseStorage.close = () => Promise.resolve();

  let closeOnEvictCheckpoint: ((taskId: TaskId) => void) | undefined;
  let sawEvictCheckpoint = false;

  const interceptedStorage = new Proxy(baseStorage, {
    get(target, prop, receiver) {
      if (prop === "commit") {
        return async (
          batches: Parameters<MemoryStorage["commit"]>[0],
          receive: Parameters<MemoryStorage["commit"]>[1],
          context: Parameters<MemoryStorage["commit"]>[2],
        ) => {
          const result = await target.commit(batches, receive, context);
          for (const batch of batches) {
            for (const write of batch) {
              if (
                write.type === "task" &&
                write.value.state.status === "running" &&
                typeof write.value.state.checkpoint === "object" &&
                write.value.state.checkpoint !== null &&
                "phase" in write.value.state.checkpoint &&
                write.value.state.checkpoint.phase === "evict"
              ) {
                sawEvictCheckpoint = true;
                closeOnEvictCheckpoint?.(write.value.id);
              }
            }
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const manager1 = new TaskManager({
    maxFinishedPerConversation: 2,
    logPath: (conversationId, taskId) => join(logRoot, `${conversationId}-${taskId}.log`),
  });
  const th1 = await createTestHarness({
    storage: interceptedStorage,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager1 })],
  });

  let convId!: ConversationId;
  let rec1LogPath!: string;
  let task3DurableId!: TaskId;

  try {
    th1.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo first", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("s1"),
      fauxAssistantMessage("n1"),
    ]);
    const conv = await th1.createConversation();
    convId = conv.id;
    await (await conv.submit({ type: "input", content: "1" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const rec1 = await waitForRecord(th1, convId, "task-1", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(rec1.logPath && existsSync(rec1.logPath));
    rec1LogPath = rec1.logPath;

    th1.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo second", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("s2"),
      fauxAssistantMessage("n2"),
    ]);
    await (await conv.submit({ type: "input", content: "2" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await waitForRecord(th1, convId, "task-2", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    let closePromise: Promise<void> | undefined;
    closeOnEvictCheckpoint = (durableTaskId) => {
      task3DurableId = durableTaskId;
      closePromise ??= th1.harness.close(BACKGROUND_CONTEXT);
    };

    th1.faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo third", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("s3"),
      fauxAssistantMessage("n3"),
    ]);
    await (await conv.submit({ type: "input", content: "3" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );

    await waitFor(() => sawEvictCheckpoint, "evict checkpoint commit");
    assert.ok(closePromise !== undefined);
    await closePromise;
    assert.equal(
      existsSync(rec1LogPath),
      true,
      "evicted log file should still exist when closed before phases.evict ran",
    );
    const durableBefore = await baseStorage.task(task3DurableId, BACKGROUND_CONTEXT);
    assert.equal(durableBefore?.state.status, "pending");
  } finally {
    manager1.killAll();
    await th1.cleanup().catch(() => undefined);
  }

  const manager2 = new TaskManager({
    maxFinishedPerConversation: 2,
    logPath: (conversationId, taskId) => join(logRoot, `${conversationId}-${taskId}.log`),
  });
  const th2 = await createTestHarness({
    storage: baseStorage,
    env: th1.env,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager2 })],
  });
  try {
    th2.faux.setResponses([fauxAssistantMessage("recovered notice")]);
    th2.harness.resume();
    await th2.harness.waitForTask(task3DurableId, BACKGROUND_CONTEXT);

    assert.equal(
      existsSync(rec1LogPath),
      false,
      "phases.evict on recovery must delete the evicted log file",
    );
    const remaining = await listConversationTasks(th2.harness, convId, BACKGROUND_CONTEXT);
    assert.deepEqual(
      remaining.map((r) => r.id),
      ["task-2", "task-3"],
    );
    const conv2 = await th2.harness.conversation(convId, BACKGROUND_CONTEXT);
    await conv2?.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    await manager2.close();
    await th2.cleanup();
    await rm(logRoot, { recursive: true, force: true });
  }
});

test("killConversationTask handles missing live handles with and without abortTask", async () => {
  const manager = new TaskManager();
  const convId = 11 as ConversationId;
  const recordDoc: BackgroundTaskRecord = {
    id: "task-1",
    durableTaskId: 77,
    command: "sleep 60",
    status: "running",
    startedAt: 10,
  };

  let abortedTaskId: TaskId | undefined;
  let waitedTaskId: TaskId | undefined;
  const statusesSeen: string[] = [];

  const resultWithAbort = await killConversationTask(
    manager,
    convId,
    recordDoc,
    "user",
    {
      commit: async (fn) => {
        const tx = {
          doc: async () => recordDoc,
        };
        const res = await fn(tx as never);
        statusesSeen.push(recordDoc.status);
        return res;
      },
      snapshot: async () => ({ ...recordDoc }),
      abortTask: async (id) => {
        abortedTaskId = id;
        recordDoc.status = "cancelled";
        recordDoc.cancelReason = "user";
        recordDoc.endedAt = 20;
      },
      waitForTask: async (id) => {
        waitedTaskId = id;
      },
      now: () => 20,
    },
    BACKGROUND_CONTEXT,
  );

  assert.deepEqual(statusesSeen, ["stopping"]);
  assert.equal(abortedTaskId, 77);
  assert.equal(waitedTaskId, 77);
  assert.equal(resultWithAbort.status, "cancelled");
  assert.equal(resultWithAbort.record?.cancelReason, "user");

  const toolRecord: BackgroundTaskRecord = {
    id: "task-2",
    durableTaskId: 88,
    command: "sleep 60",
    status: "running",
    startedAt: 10,
  };
  let waitedToolTask: TaskId | undefined;
  const resultWithoutAbort = await killConversationTask(
    manager,
    convId,
    toolRecord,
    "tool",
    {
      commit: async (fn) => fn({ doc: async () => toolRecord } as never),
      snapshot: async () => ({ ...toolRecord }),
      waitForTask: async (id) => {
        waitedToolTask = id;
      },
      now: () => 55,
    },
    BACKGROUND_CONTEXT,
  );

  assert.equal(waitedToolTask, 88);
  assert.equal(resultWithoutAbort.status, "cancelled");
  assert.equal(resultWithoutAbort.record?.cancelReason, "tool");
  assert.equal(resultWithoutAbort.record?.endedAt, 55);
});

test("compaction reminder hook clears conversation state on ResetEntry and bounds tracked conversations", async () => {
  const hookReg = createCompactionReminderHook();
  const handlers = hookReg.handlers as Partial<GenerationHooks>;
  assert.ok(handlers.beforeRequest);
  assert.ok(handlers.afterResponse);
  const beforeRequest = handlers.beforeRequest;
  const afterResponse = handlers.afterResponse;

  const entriesByConv = new Map<ConversationId, EntryRecord[]>();
  const tasksByConv = new Map<ConversationId, BackgroundTaskRecord[]>();

  const makeApi = (conversationId: ConversationId): HookApi =>
    ({
      taskId: 1 as TaskId,
      conversationId,
      now: () => 500,
      snapshot: async (token: unknown, cid: ConversationId, key?: string) => {
        const list = tasksByConv.get(cid) ?? [];
        if (token === TasksBoardDoc) {
          return { nextSeq: list.length + 1, order: list.map((t) => t.id) };
        }
        if (token === TaskRecordDoc) {
          return list.find((t) => t.id === key);
        }
        return undefined;
      },
      entries: async () => ({
        items: [...(entriesByConv.get(conversationId) ?? [])].reverse(),
      }),
    }) as unknown as HookApi;

  const c1 = 1 as ConversationId;
  tasksByConv.set(c1, [{ id: "task-1", command: "sleep 60", status: "running", startedAt: 10 }]);
  entriesByConv.set(c1, [
    {
      id: 10 as EntryId,
      conversationId: c1,
      kind: "pi.compaction",
      model: [{ role: "user", content: [], timestamp: 20 }],
    },
  ]);

  const first = await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT);
  assert.ok(first !== undefined);
  await afterResponse(
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
    makeApi(c1),
    BACKGROUND_CONTEXT,
  );
  assert.ok(await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT));
  await afterResponse(fauxAssistantMessage("done"), makeApi(c1), BACKGROUND_CONTEXT);
  assert.equal(
    await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT),
    undefined,
    "same compaction should not remind twice",
  );

  entriesByConv.set(c1, [
    ...(entriesByConv.get(c1) ?? []),
    { id: 11 as EntryId, conversationId: c1, kind: "pi.reset" },
  ]);
  assert.equal(
    await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT),
    undefined,
    "reset hides older compaction",
  );

  entriesByConv.set(c1, [
    ...(entriesByConv.get(c1) ?? []),
    {
      id: 10 as EntryId,
      conversationId: c1,
      kind: "pi.compaction",
      model: [{ role: "user", content: [], timestamp: 20 }],
    },
  ]);
  assert.ok(
    (await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT)) !== undefined,
    "clearing on ResetEntry allows reminding again after reset",
  );
  await afterResponse(fauxAssistantMessage("done"), makeApi(c1), BACKGROUND_CONTEXT);

  for (let i = 2; i <= MAX_REMINDED_CONVERSATIONS + 5; i += 1) {
    const cid = i as ConversationId;
    tasksByConv.set(cid, [{ id: "task-1", command: "sleep 60", status: "running", startedAt: 10 }]);
    entriesByConv.set(cid, [
      {
        id: (100 + i) as EntryId,
        conversationId: cid,
        kind: "pi.compaction",
        model: [{ role: "user", content: [], timestamp: 20 }],
      },
    ]);
    await beforeRequest({ messages: [] }, makeApi(cid), BACKGROUND_CONTEXT);
    await afterResponse(fauxAssistantMessage("done"), makeApi(cid), BACKGROUND_CONTEXT);
  }

  assert.ok(
    (await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT)) !== undefined,
    "oldest conversation entry should be evicted once map exceeds MAX_REMINDED_CONVERSATIONS",
  );
});

test("startCommand retains UTF-8 bytes capped at RETAINED_OUTPUT_BYTES aligned to codepoint boundaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-byte-ring-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  try {
    let pushChunk: ((text: string) => void) | undefined;
    let finishExec: (() => void) | undefined;
    env.exec = (_cmd, opts) => {
      pushChunk = (text: string) =>
        opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream: "stdout" });
      return new Promise((resolve) => {
        finishExec = () => resolve(ok({ exitCode: 0 }));
      });
    };

    const running = startCommand(env, { command: "emit-utf8" });
    await running.ready;
    assert.equal(running.outputBytes().bytes.length, 0);
    assert.equal(running.outputBytes().totalBytes, 0);
    assert.equal(running.outputBytes().droppedBytes, 0);

    const prefix = "a".repeat(RETAINED_OUTPUT_BYTES - 2);
    const crab = "🦀";
    const suffix = "tail-ok\n";
    pushChunk?.(prefix);
    pushChunk?.(crab);
    const afterCrab = running.outputBytes();
    const expectedTotalAfterCrab = RETAINED_OUTPUT_BYTES - 2 + 4;
    assert.equal(afterCrab.totalBytes, expectedTotalAfterCrab);
    assert.equal(afterCrab.droppedBytes, 2);
    assert.equal(afterCrab.bytes.length, RETAINED_OUTPUT_BYTES);
    assert.equal(afterCrab.bytes.subarray(-4).toString("utf8"), crab);

    pushChunk?.(suffix);
    const afterSuffix = running.outputBytes();
    const suffixByteLen = Buffer.byteLength(suffix, "utf8");
    assert.equal(afterSuffix.totalBytes, expectedTotalAfterCrab + suffixByteLen);
    assert.equal(afterSuffix.droppedBytes + afterSuffix.bytes.length, afterSuffix.totalBytes);
    assert.ok(afterSuffix.bytes.length <= RETAINED_OUTPUT_BYTES);
    const decoded = running.output();
    assert.equal(decoded.totalBytes, afterSuffix.totalBytes);
    assert.equal(decoded.droppedBytes, afterSuffix.droppedBytes);
    assert.equal(decoded.text.includes("\uFFFD"), false);
    assert.ok(decoded.text.endsWith(`${crab}${suffix}`));

    finishExec?.();
    await running.done;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("foreground command exceeding backgroundAfterMs when slots are full continues in foreground with warning diagnostic", async () => {
  const manager = new TaskManager({ maxActivePerConversation: 1, maxActiveTotal: 1 });
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createTasksExtension({ manager, backgroundAfterMs: 50 }),
    ],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "sleep 60",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"setTimeout(() => { console.log('fg-finished-ok'); }, 220)\"",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("fg completed"),
    ]);
    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );

    const results = await toolResults(conv);
    const bashResults = results.filter((entry) => entry.toolName === "bash").reverse();
    assert.equal(bashResults.length, 2);
    const fg = bashResults[1];
    assert.ok(fg);
    assert.equal(fg.isError, false);
    assert.ok(resultText(fg).includes("fg-finished-ok"), resultText(fg));
    assert.ok(
      fg.diagnostics?.some((d) => d.severity === "warn" && d.code === "background_handoff_skipped"),
      JSON.stringify(fg.diagnostics),
    );
    const tasks = await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT);
    assert.deepEqual(
      tasks.map((t) => t.id),
      ["task-1"],
    );
  } finally {
    await manager.close();
    await th.cleanup();
  }
});

test("killing a queued task cancels it cleanly without ever spawning its process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-kill-queued-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  const spawned: string[] = [];
  const origExec = env.exec.bind(env);
  env.exec = (cmd, opts, ctx) => {
    spawned.push(typeof cmd === "string" ? cmd : cmd.join(" "));
    return origExec(cmd, opts, ctx);
  };

  const logRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-kill-queued-logs-"));
  const manager = new TaskManager({
    maxActivePerConversation: 1,
    maxActiveTotal: 1,
    logPath: (convId, taskId) => join(logRoot, `${convId}-${taskId}.log`),
  });
  const th = await createTestHarness({
    env,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "sleep 60",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"console.log('NEVER_SPAWN_TOOL')\"",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: "node -e \"console.log('NEVER_SPAWN_USER')\"",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("tasks", { action: "kill", taskId: "task-2" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("killed queued task"),
      fauxAssistantMessage("noted user cancel"),
    ]);

    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );

    const rec2 = await waitForRecord(th, conv.id, "task-2", "cancelled");
    assert.equal(rec2.cancelReason, "tool");
    assert.equal(rec2.logPath, undefined);
    const readRec2 = await manager.readOutput(conv.id, "task-2", rec2);
    assert.equal(readRec2.totalBytes, 0);

    const rec3Before = await waitForRecord(th, conv.id, "task-3", "queued");
    const killRes = await killConversationTask(
      manager,
      conv.id,
      rec3Before,
      "user",
      {
        commit: (change, ctx) => th.harness.commit(change, ctx),
        snapshot: (token, cid, key, ctx) => th.harness.snapshot(token, cid, key, ctx),
        waitForTask: (id, ctx) => th.harness.waitForTask(id, ctx),
        abortTask: (id, ctx) => th.harness.abortTask(id, ctx),
        now: () => Date.now(),
      },
      BACKGROUND_CONTEXT,
    );
    assert.equal(killRes.status, "cancelled");
    assert.equal(killRes.record?.cancelReason, "user");
    await waitFor(() => hasNotification(conv), "user-cancelled queued task notification");

    assert.equal(manager.kill(conv.id, "task-1", "tool"), true);
    await waitForRecord(th, conv.id, "task-1", "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(
      spawned.some((c) => c.includes("NEVER_SPAWN_TOOL") || c.includes("NEVER_SPAWN_USER")),
      false,
      `queued cancelled tasks must never spawn: ${JSON.stringify(spawned)}`,
    );
    await conv.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    await manager.close();
    await th.cleanup();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(logRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("lastOutputAt is populated on RunningCommand, TaskRecordDoc, and overlaid live during execution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-lastoutput-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  let pushChunk: ((text: string) => void) | undefined;
  let finishExec: (() => void) | undefined;
  env.exec = (_cmd, opts) => {
    pushChunk = (text: string) => opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream: "stdout" });
    return new Promise((resolve) => {
      finishExec = () => resolve(ok({ exitCode: 0 }));
    });
  };

  const manager = new TaskManager();
  const th = await createTestHarness({
    env,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "emit-stream", background: true })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("started"),
      fauxAssistantMessage([fauxToolCall("tasks", { action: "list" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("listed"),
      fauxAssistantMessage("completed notice"),
    ]);
    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "start" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );

    const running = manager.get(conv.id, "task-1");
    assert.ok(running);
    assert.equal(running.lastOutputAt, undefined);
    assert.equal(manager.lastOutputAtOf(conv.id, "task-1"), undefined);

    pushChunk?.("");
    assert.equal(running.lastOutputAt, undefined);

    pushChunk?.("first-chunk\n");
    const firstTs = running.lastOutputAt;
    assert.ok(typeof firstTs === "number" && firstTs > 0);
    assert.equal(manager.lastOutputAtOf(conv.id, "task-1"), firstTs);

    await waitFor(async () => {
      const rec = await taskRecord(th, conv.id, "task-1");
      return rec?.lastOutputAt === firstTs;
    }, "initial persisted lastOutputAt");

    await new Promise((resolve) => setTimeout(resolve, 40));
    pushChunk?.("second-chunk\n");
    const secondTs = running.lastOutputAt;
    assert.ok(typeof secondTs === "number" && secondTs > firstTs);
    assert.equal(manager.lastOutputAtOf(conv.id, "task-1"), secondTs);

    const durableDuringThrottle = await taskRecord(th, conv.id, "task-1");
    assert.equal(durableDuringThrottle?.lastOutputAt, firstTs);

    const stream = await manager.openStream({
      conversationId: conv.id,
      record: durableDuringThrottle as BackgroundTaskRecord,
      readTask: () => taskRecord(th, conv.id, "task-1"),
      observeTask: () => () => {},
    });
    assert.equal(stream.snapshot.task.lastOutputAt, secondTs);
    stream.close();

    const listTool = createTasksExtension({ manager }).tools?.[0];
    assert.ok(listTool);
    const listed = await listTool.execute(
      { action: "list" },
      {
        conversationId: conv.id,
        snapshot: (token: never, cid: ConversationId, key?: string) =>
          key === undefined
            ? th.harness.snapshot(token, cid, BACKGROUND_CONTEXT)
            : th.harness.snapshot(token, cid, key, BACKGROUND_CONTEXT),
      } as unknown as ToolExecutionApi,
      BACKGROUND_CONTEXT,
    );
    const listedTasks = (listed as { structuredOutput?: { tasks?: BackgroundTaskRecord[] } })
      .structuredOutput?.tasks;
    assert.equal(listedTasks?.[0]?.lastOutputAt, secondTs);

    finishExec?.();
    const completed = await waitForRecord(th, conv.id, "task-1", "completed");
    assert.equal(completed.lastOutputAt, secondTs);
    assert.equal(manager.lastOutputAtOf(conv.id, "task-1"), secondTs);

    await manager.evict(conv.id, "task-1");
    assert.equal(manager.lastOutputAtOf(conv.id, "task-1"), undefined);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
  } finally {
    await manager.close();
    await th.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("post-restart byte-range log reading works from disk and missing log raises log_unavailable", async () => {
  const logRoot = await mkdtemp(join(tmpdir(), "eevee-tasks-post-restart-"));
  const baseStorage = new MemoryStorage();
  baseStorage.close = () => Promise.resolve();
  const logPathFn = (conversationId: ConversationId, taskId: string) =>
    join(logRoot, `${conversationId}-${taskId}.log`);

  const manager1 = new TaskManager({ logPath: logPathFn });
  const th1 = await createTestHarness({
    storage: baseStorage,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager1 })],
  });

  let convId!: ConversationId;
  let finishedRecord!: BackgroundTaskRecord;
  try {
    th1.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command:
              "node -e \"for (let i = 1; i <= 40; i++) console.log('line-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(16))\"",
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("started"),
      fauxAssistantMessage("finished"),
    ]);
    const conv = await th1.createConversation();
    convId = conv.id;
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    finishedRecord = await waitForRecord(th1, convId, "task-1", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(finishedRecord.logPath && existsSync(finishedRecord.logPath));
  } finally {
    await manager1.close();
    await th1.cleanup();
  }

  const manager2 = new TaskManager({ logPath: logPathFn });
  const th2 = await createTestHarness({
    storage: baseStorage,
    env: th1.env,
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager2 })],
  });
  try {
    const head1 = await manager2.readOutput(convId, "task-1", finishedRecord, {
      mode: "head",
      bytes: 256,
    });
    assert.equal(head1.fromByte, 0);
    assert.equal(head1.endByte, 256);
    assert.ok(head1.text.startsWith("line-01-"), head1.text);

    const head2 = await manager2.readOutput(convId, "task-1", finishedRecord, {
      mode: "head",
      sinceBytes: head1.endByte,
      bytes: 256,
    });
    assert.equal(head2.fromByte, 256);
    assert.equal(head2.endByte, 512);
    assert.notEqual(head2.text, head1.text);

    const pagedBack = await manager2.readOutput(convId, "task-1", finishedRecord, {
      mode: "tail",
      bytes: 256,
      endByte: head2.endByte,
    });
    assert.equal(pagedBack.fromByte, 256);
    assert.equal(pagedBack.endByte, 512);
    assert.equal(pagedBack.text, head2.text);

    const tail = await manager2.readOutput(convId, "task-1", finishedRecord, {
      mode: "tail",
      bytes: 256,
    });
    assert.equal(tail.endByte, tail.totalBytes);
    assert.ok(tail.text.includes("line-40-"), tail.text);

    await rm(finishedRecord.logPath as string, { force: true });
    await assert.rejects(
      manager2.readOutput(convId, "task-1", finishedRecord, {}),
      (err) =>
        err instanceof TaskLogUnavailableError &&
        err.code === "log_unavailable" &&
        err.taskId === "task-1" &&
        err.logPath === finishedRecord.logPath,
    );

    th2.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tasks", { action: "read", taskId: "task-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("saw missing log"),
    ]);
    const conv2 = await th2.harness.conversation(convId, BACKGROUND_CONTEXT);
    assert.ok(conv2);
    await (await conv2.submit({ type: "input", content: "read again" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const results = await toolResults(conv2);
    const readRes = results.find((entry) => entry.toolName === "tasks");
    assert.ok(readRes);
    assert.equal(readRes.isError, true);
    assert.ok(
      readRes.diagnostics?.some((d) => d.severity === "error" && d.code === "log_unavailable"),
      JSON.stringify(readRes.diagnostics),
    );
  } finally {
    await manager2.close();
    await th2.cleanup();
    await rm(logRoot, { recursive: true, force: true });
  }
});

test("shell-wrap emits typed ShellToolDetails for foreground, error, and background results", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createTasksExtension({ manager, backgroundAfterMs: 60_000 }),
    ],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", { command: "echo ok-details" }),
          fauxToolCall("bash", { command: "exit 3" }),
          fauxToolCall("bash", { command: "echo bg-details", background: true }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("all done"),
      fauxAssistantMessage("bg finished"),
    ]);
    const conv = await th.createConversation();
    await (await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    await waitForRecord(th, conv.id, "task-1", "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    const detailsList = (await toolResults(conv))
      .filter((entry) => entry.toolName === "bash")
      .map((entry) => parseShellToolDetails(entry.details));
    assert.equal(detailsList.length, 3);

    const okDetails = detailsList.find((detail) => detail?.command === "echo ok-details");
    assert.ok(okDetails);
    assert.equal(okDetails.kind, "shell");
    assert.equal(okDetails.shell, "bash");
    assert.equal(okDetails.cwd, th.env.cwd);
    assert.equal(okDetails.exitCode, 0);

    const errDetails = detailsList.find((detail) => detail?.command === "exit 3");
    assert.ok(errDetails);
    assert.equal(errDetails.kind, "shell");
    assert.equal(errDetails.exitCode, 3);

    const bgDetails = detailsList.find((detail) => detail?.command === "echo bg-details");
    assert.ok(bgDetails);
    assert.equal(bgDetails.kind, "shell");
    assert.equal(bgDetails.backgrounded, true);
    assert.equal(bgDetails.taskId, "task-1");
  } finally {
    await manager.close();
    await th.cleanup();
  }
});

test("adoptQueuedCommand never spawns a subprocess inside tx on commit retry or failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-tasks-adopt-queued-"));
  const env = new NodeExecutionEnv({ cwd: dir });
  let spawnCount = 0;
  let insideTx = false;
  let spawnedInsideTx = false;
  env.exec = () => {
    spawnCount += 1;
    if (insideTx) spawnedInsideTx = true;
    return Promise.resolve(ok({ exitCode: 0 }));
  };

  const manager = new TaskManager();
  const backgroundShellTask = createBackgroundShellTask(manager);
  const convId = 19 as ConversationId;
  try {
    let attempt = 0;
    const retryApi = {
      conversationId: convId,
      now: () => 2000,
      commit: async (fn: (tx: unknown) => Promise<unknown>) => {
        for (;;) {
          attempt += 1;
          const board = { nextSeq: attempt, order: [] as string[] };
          const records = new Map<string, BackgroundTaskRecord>();
          const tx = {
            doc: async (token: unknown, _cid: ConversationId, key?: string) => {
              if (token === TasksBoardDoc) return board;
              assert.ok(key !== undefined);
              let rec = records.get(key);
              if (rec === undefined) {
                rec = { id: "", command: "", status: "queued", startedAt: 0 };
                records.set(key, rec);
              }
              return rec;
            },
            createTask: async () => {
              if (attempt === 1) throw new Error("tx_conflict");
              return 101 as TaskId;
            },
          };
          insideTx = true;
          try {
            return await fn(tx);
          } catch (error) {
            if (attempt === 1 && error instanceof Error && error.message === "tx_conflict") {
              continue;
            }
            throw error;
          } finally {
            insideTx = false;
          }
        }
      },
    } as unknown as ToolExecutionApi;

    const adopted = await adoptQueuedCommand({
      api: retryApi,
      manager,
      backgroundShellTask,
      env,
      startOpts: { shell: "bash", command: "echo hi", cwd: dir },
      shell: "bash",
      command: "echo hi",
      context: BACKGROUND_CONTEXT,
    });

    assert.deepEqual(adopted, { taskId: "task-2", durableTaskId: 101 });
    assert.equal(spawnedInsideTx, false, "subprocess must never spawn inside tx");
    assert.equal(spawnCount, 1, "subprocess spawns exactly once after commit resolves");
    assert.equal(manager.get(convId, "task-1"), undefined);
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("TaskManager.delete(..., false) clears retained memoryLog without leaking", async () => {
  const manager = new TaskManager();
  const convId = 23 as ConversationId;
  const output = Buffer.from("retained-output-bytes\n", "utf8");
  const running: RunningCommand = {
    shell: "bash",
    command: "echo hi",
    rewrittenNul: false,
    settled: true,
    ready: Promise.resolve(),
    killed: false,
    lastOutputAt: 1234,
    done: Promise.resolve({ kind: "exit", exitCode: 0 }),
    output: () => ({ text: output.toString("utf8"), totalBytes: output.length, droppedBytes: 0 }),
    outputBytes: () => ({ bytes: output, totalBytes: output.length, droppedBytes: 0 }),
    onOutput: () => () => {},
    kill: () => {},
    detachCancel: () => {},
  };
  manager.attach(convId, "task-1", running);
  manager.delete(convId, "task-1", true);

  const record: BackgroundTaskRecord = {
    id: "task-1",
    command: "echo hi",
    status: "completed",
    startedAt: 1,
  };
  assert.equal(
    (await manager.readOutput(convId, "task-1", record)).text,
    "retained-output-bytes\n",
  );
  assert.equal(manager.lastOutputAtOf(convId, "task-1"), 1234);

  manager.delete(convId, "task-1", false);
  assert.equal((await manager.readOutput(convId, "task-1", record)).text, "");
  assert.equal(manager.lastOutputAtOf(convId, "task-1"), undefined);
});
