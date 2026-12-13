import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  EntryId,
  EntryRecord,
  GenerationHooks,
  HookApi,
  TaskId,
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
import {
  conversationEntries,
  createTestHarness,
  makeRunningCommand,
  resultText,
  runTurn,
  type TestHarness,
  textMessage,
  toolMessage,
  toolResults,
  waitFor,
  withTempDir,
} from "./harness.ts";

function stripQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value.at(-1);
  return (first === '"' || first === "'") && last === first ? value.slice(1, -1) : value;
}

async function runNodeSnippet(
  code: string,
  emit: (text: string) => void,
  aborted: Promise<"aborted">,
): Promise<"done" | "aborted"> {
  let active = 0;
  let finish!: (value: "done" | "aborted") => void;
  const done = new Promise<"done" | "aborted">((resolve) => {
    finish = resolve;
  });
  const timers = new Map<unknown, "timeout" | "interval">();
  const setT = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    active += 1;
    const id = setTimeout(
      () => {
        timers.delete(id);
        active -= 1;
        callback(...args);
        if (active === 0) finish("done");
      },
      Math.min(Math.max(0, Number(ms ?? 0) || 0), 5000),
    );
    timers.set(id, "timeout");
    return id;
  };
  const setI = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    active += 1;
    const id = setInterval(() => callback(...args), Math.max(1, Number(ms ?? 0) || 0));
    timers.set(id, "interval");
    return id;
  };
  const clear = (id: unknown) => {
    const kind = timers.get(id);
    if (kind === undefined) return;
    timers.delete(id);
    active -= 1;
    if (kind === "timeout") clearTimeout(id as ReturnType<typeof setTimeout>);
    else clearInterval(id as ReturnType<typeof setInterval>);
    if (active === 0) finish("done");
  };
  void aborted.then(() => {
    for (const [id, kind] of timers) {
      if (kind === "timeout") clearTimeout(id as ReturnType<typeof setTimeout>);
      else clearInterval(id as ReturnType<typeof setInterval>);
    }
    timers.clear();
    finish("aborted");
  });
  try {
    new Function("console", "setTimeout", "setInterval", "clearTimeout", "clearInterval", code)(
      { log: (...args: unknown[]) => emit(`${args.map(String).join(" ")}\n`) },
      setT,
      setI,
      clear,
      clear,
    );
  } catch {
    return "done";
  }
  return active === 0 ? "done" : done;
}

function installFakeShell(env: NodeExecutionEnv): string[] {
  const spawned: string[] = [];
  env.exec = (command, opts, context) => {
    const text: string = Array.isArray(command) ? command.join(" ") : (command as string);
    spawned.push(text);
    const emit = (chunk: string) => opts?.onOutput?.(chunk, context, { stream: "stdout" });
    const signal = context.abortSignal;
    const aborted = new Promise<"aborted">((resolve) => {
      if (signal?.aborted) resolve("aborted");
      else signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    const abortedResult = (): Result<ShellExecResult, ExecutionError> =>
      err(new ExecutionError("aborted", "aborted"));
    const script = Array.isArray(command) ? command.slice(1).join(" ") : text;
    const run = async (): Promise<Result<ShellExecResult, ExecutionError>> => {
      if (signal?.aborted) return abortedResult();
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, 2)),
        aborted.then(() => "aborted"),
      ]);
      for (const raw of script.split("&&")) {
        const segment = raw.trim();
        if (segment === "") continue;
        const nodeMatch = segment.match(/^node\s+-e\s+([\s\S]+)$/);
        if (nodeMatch?.[1] !== undefined) {
          const outcome = await runNodeSnippet(stripQuotes(nodeMatch[1].trim()), emit, aborted);
          if (outcome === "aborted") return abortedResult();
          continue;
        }
        if (/^sleep\s+/.test(segment)) {
          await aborted;
          return abortedResult();
        }
        const echo = segment.match(/^echo(?:\s+([\s\S]*))?$/);
        if (echo) {
          emit(`${stripQuotes((echo[1] ?? "").trim())}\n`);
          continue;
        }
        const exit = segment.match(/^exit\s+(\d+)$/);
        if (exit) return ok({ exitCode: Number(exit[1]) });
        const log = segment.match(/console\.log\(('([^']*)'|"([^"]*)")\)/);
        if (log) {
          emit(`${log[2] ?? log[3] ?? ""}\n`);
          continue;
        }
        if (segment.includes("console.log(")) {
          const outcome = await runNodeSnippet(segment, emit, aborted);
          if (outcome === "aborted") return abortedResult();
        }
      }
      return ok({ exitCode: 0 });
    };
    return run();
  };
  return spawned;
}

function fakeEnv(dir: string): { env: NodeExecutionEnv; spawned: string[] } {
  const env = new NodeExecutionEnv({ cwd: dir });
  return { env, spawned: installFakeShell(env) };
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
  return (await conversationEntries(conversation)).some(
    (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
  );
}

async function notificationOf(conversation: Conversation): Promise<EntryRecord | undefined> {
  return (await conversationEntries(conversation)).find(
    (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
  );
}

test("TaskManager labels conversations through its labeler and falls back to the id", async () => {
  const manager = new TaskManager();
  try {
    assert.equal(await manager.describeConversation(3 as ConversationId), "conv 3");
    manager.setConversationLabeler((id) => (id === 1 ? "Router" : undefined));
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

test("clampReadBytes and sliceOutputText handle windows, cursors, retained ranges, and codepoints", () => {
  assert.equal(clampReadBytes(undefined), TASK_READ_DEFAULT_BYTES);
  assert.equal(clampReadBytes(Number.NaN), TASK_READ_DEFAULT_BYTES);
  assert.equal(clampReadBytes(5), TASK_READ_MIN_BYTES);
  assert.equal(clampReadBytes(100_000), TASK_READ_MAX_BYTES);
  assert.equal(clampReadBytes(1000), 1000);

  const text = "x".repeat(1000);
  assert.deepEqual(sliceOutputText(text), {
    text,
    totalBytes: 1000,
    truncated: false,
    fromByte: 0,
    endByte: 1000,
  });
  const head = sliceOutputText(text, { mode: "head", bytes: 300 });
  assert.deepEqual(
    [head.text, head.fromByte, head.endByte, head.truncated],
    ["x".repeat(300), 0, 300, true],
  );
  const tailSlice = sliceOutputText(text, { mode: "tail", bytes: 300 });
  assert.deepEqual([tailSlice.fromByte, tailSlice.endByte, tailSlice.truncated], [700, 1000, true]);

  const y = "y".repeat(600);
  const first = sliceOutputText(y, { mode: "head", bytes: 256 });
  const second = sliceOutputText(y, { mode: "tail", sinceBytes: first.endByte });
  assert.deepEqual(
    [second.fromByte, second.endByte, second.text, second.truncated],
    [256, 600, "y".repeat(344), false],
  );
  assert.deepEqual(sliceOutputText(y, { mode: "tail", sinceBytes: second.endByte }), {
    text: "",
    totalBytes: 600,
    truncated: false,
    fromByte: 600,
    endByte: 600,
  });
  assert.equal(
    sliceOutputText(y, { mode: "head", bytes: 256, sinceBytes: Number.NaN }).fromByte,
    0,
  );

  const uni = `${"a".repeat(300)}€${"b".repeat(300)}`;
  const uniTail = sliceOutputText(uni, { mode: "tail", bytes: 301 });
  assert.deepEqual([uniTail.fromByte, uniTail.endByte, uniTail.text], [303, 603, "b".repeat(300)]);
  const uniHead = sliceOutputText(uni, { mode: "head", bytes: 302 });
  assert.deepEqual([uniHead.fromByte, uniHead.endByte, uniHead.text], [0, 300, "a".repeat(300)]);

  const retained = sliceRetainedOutput(Buffer.from("r".repeat(100), "utf8"), 500, 600, {
    mode: "tail",
    bytes: 300,
  });
  assert.deepEqual([retained.fromByte, retained.endByte, retained.truncated], [500, 600, true]);
});

test("foreground bash under backgroundAfterMs completes inline and touches no board", async () => {
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ backgroundAfterMs: 60_000 })],
  });
  try {
    const conversation = await th.createConversation();
    const results = await runTurn(th, conversation, [
      toolMessage("bash", { command: "echo fg-output" }),
      textMessage("done"),
    ]);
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

test("bash background:true returns a taskId, then wakes the conversation on completion", async () => {
  const manager = new TaskManager();
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
  });
  try {
    const conversation = await th.createConversation();
    const results = await runTurn(th, conversation, [
      toolMessage("bash", { command: "echo bg-output", background: true }),
      textMessage("started"),
      textMessage("task noted"),
    ]);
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
    const modelText = JSON.stringify((await notificationOf(conversation))?.model ?? []);
    assert.ok(modelText.includes("bg-output"), modelText);
    assert.ok(modelText.includes("task-1"), modelText);
    assert.ok(
      (await manager.readOutput(conversation.id, "task-1", record, {})).text.includes("bg-output"),
    );
    assert.doesNotMatch(resultText(bash), /tasks\(/);
    assert.doesNotMatch(modelText, /tasks\(/);
    assert.equal(th.faux.state.callCount, 3);
  } finally {
    manager.killAll();
    await th.cleanup();
  }
});

test("shell-wrap emits typed details for foreground, nonzero, and background results", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ manager, backgroundAfterMs: 60_000 }),
      ],
    });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: "echo ok-details" }),
            fauxToolCall("bash", { command: "echo partial-out && exit 7" }),
            fauxToolCall("bash", { command: "echo bg-details", background: true }),
          ],
          { stopReason: "toolUse" },
        ),
        textMessage("all done"),
        textMessage("bg finished"),
      ]);
      await waitForRecord(th, conversation.id, "task-1", "completed");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const bashResults = (await toolResults(conversation)).filter(
        (entry) => entry.toolName === "bash",
      );
      assert.equal(bashResults.length, 3);
      assert.equal(
        bashResults.some((entry) => entry.isError),
        true,
      );
      const detailsList = bashResults.map((entry) => parseShellToolDetails(entry.details));
      const okDetails = detailsList.find((detail) => detail?.command === "echo ok-details");
      assert.ok(okDetails);
      assert.equal(okDetails.kind, "shell");
      assert.equal(okDetails.shell, "bash");
      assert.equal(okDetails.cwd, th.env.cwd);
      assert.equal(okDetails.exitCode, 0);
      const errEntry = bashResults.find((entry) => resultText(entry).includes("partial-out"));
      assert.ok(errEntry);
      assert.equal(errEntry.isError, true);
      assert.ok(resultText(errEntry).includes("code 7"), resultText(errEntry));
      const errDetails = detailsList.find((detail) => detail?.exitCode === 7);
      assert.equal(errDetails?.kind, "shell");
      const bgDetails = detailsList.find((detail) => detail?.command === "echo bg-details");
      assert.ok(bgDetails);
      assert.equal(bgDetails.backgrounded, true);
      assert.equal(bgDetails.taskId, "task-1");
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("foreground bash hands off to a background task after backgroundAfterMs", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ manager, backgroundAfterMs: 30 }),
      ],
    });
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", {
          command:
            'echo before-handoff && node -e "setTimeout(() => {}, 90)" && echo after-handoff',
        }),
        textMessage("moved"),
        textMessage("task done"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      assert.ok(resultText(bash).includes("before-handoff"), resultText(bash));
      assert.ok(resultText(bash).includes("task-1"), resultText(bash));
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
});

test("tasks tool lists, reads incrementally, filters by status and search, and kills by prefix", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      const conversation = await th.createConversation();
      const bg = (command: string, label: string, taskId: string) =>
        runTurn(
          th,
          conversation,
          [
            toolMessage("bash", { command, background: true }),
            textMessage(`started ${label}`),
            textMessage(`${label} done`),
          ],
          label,
          { append: true },
        ).then(async () => {
          const record = await waitForRecord(th, conversation.id, taskId, "completed");
          await conversation.waitForIdle(BACKGROUND_CONTEXT);
          return record;
        });
      await bg("echo alpha && echo BETA_HIT", "first", "task-1");
      await bg("echo two", "second", "task-2");

      const results = await runTurn(
        th,
        conversation,
        [
          toolMessage("bash", { command: "echo listed-output && sleep 60", background: true }),
          toolMessage("tasks", { action: "list" }),
          async () => {
            await waitFor(async () => {
              const rec = await th.harness.snapshot(
                TaskRecordDoc,
                conversation.id,
                "task-3",
                BACKGROUND_CONTEXT,
              );
              return (
                rec !== undefined &&
                (await manager.readOutput(conversation.id, "task-3", rec, {})).text.includes(
                  "listed-output",
                )
              );
            }, "task-3 stdout flush");
            return toolMessage("tasks", { action: "read", taskId: "task-3", mode: "head" });
          },
          toolMessage("tasks", { action: "list", status: "finished", limit: 1 }),
          toolMessage("tasks", { action: "list", status: "active" }),
          toolMessage("tasks", { action: "read", taskId: "1", filter: "beta", contextLines: 1 }),
          toolMessage("tasks", { action: "kill", taskId: "3" }),
          textMessage("wrapped up"),
        ],
        "third",
        { append: true },
      );

      const list = results.find(
        (entry) =>
          entry.toolName === "tasks" &&
          resultText(entry).includes("Background tasks") &&
          resultText(entry).includes("task-3"),
      );
      assert.ok(list);
      assert.equal(list.isError, false);
      assert.ok(resultText(list).includes("running"), resultText(list));

      const read = results.find(
        (entry) => entry.toolName === "tasks" && resultText(entry).includes("task task-3 \u2014"),
      );
      assert.ok(read);
      assert.ok(resultText(read).includes("next sinceBytes:"), resultText(read));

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

      const record = await waitForRecord(th, conversation.id, "task-3", "cancelled");
      assert.equal(record.cancelReason, "tool");
      assert.ok(record.endedAt !== undefined);
      assert.ok(
        (await manager.readOutput(conversation.id, "task-3", record, {})).text.includes(
          "listed-output",
        ),
      );
      const kill = results.find(
        (entry) => entry.toolName === "tasks" && resultText(entry).includes("cancelled"),
      );
      assert.ok(kill);
      assert.equal(kill.isError, false);
      const notifications = (await conversationEntries(conversation)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      );
      assert.equal(notifications.length, 2);
    } finally {
      manager.killAll();
      await th.cleanup();
    }
  });
});

test("tasks tool reports errors for missing, unknown, and already-ended taskIds", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", { command: "echo quick", background: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      await waitForRecord(th, conversation.id, "task-1", "completed");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const results = await runTurn(
        th,
        conversation,
        [
          toolMessage("tasks", { action: "read" }),
          toolMessage("tasks", { action: "kill", taskId: "task-99" }),
          toolMessage("tasks", { action: "kill", taskId: "task-1" }),
          textMessage("done"),
        ],
        "check",
        { append: true },
      );
      const tasksResults = results.filter((entry) => entry.toolName === "tasks");
      assert.equal(tasksResults.length, 3);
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
      assert.ok(
        texts.some((text) => text.includes("already")),
        texts.join("|"),
      );
    } finally {
      manager.killAll();
      await th.cleanup();
    }
  });
});

test("conversation.abort() spares background tasks; abort({background:true}) kills them", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", { command: "sleep 60", background: true }),
        textMessage("running it"),
      ]);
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
});

test("host restart recovers a running task as interrupted and reads finished logs from disk", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPathFn = (conversationId: ConversationId, taskId: string) =>
      join(dir, `${conversationId}-${taskId}.log`);
    const { env } = fakeEnv(dir);
    const manager1 = new TaskManager({ logPath: logPathFn });
    const th1 = await createTestHarness({
      storage,
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager1 })],
    });
    const first = await th1.createConversation();
    const conversationId = first.id;
    await runTurn(th1, first, [
      toolMessage("bash", {
        command: `node -e "for (let i = 1; i <= 40; i++) console.log('line-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(16))"`,
        background: true,
      }),
      textMessage("started"),
      textMessage("finished"),
    ]);
    const finishedRecord = await waitForRecord(th1, conversationId, "task-1", "completed");
    await first.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(finishedRecord.logPath && existsSync(finishedRecord.logPath));
    await runTurn(
      th1,
      first,
      [toolMessage("bash", { command: "sleep 600", background: true }), textMessage("running it")],
      "again",
      { append: true },
    );
    await waitForRecord(th1, conversationId, "task-2", "running");
    await th1.harness.commit(async (tx) => {
      const doc = await tx.doc(TaskRecordDoc, conversationId, "task-2", null);
      doc.pid = 12345;
    }, BACKGROUND_CONTEXT);
    await th1.harness.close(BACKGROUND_CONTEXT);
    manager1.killAll();
    const interruptedLogPath = logPathFn(conversationId, "task-2");
    await writeFile(interruptedLogPath, "partial log\n");

    const manager2 = new TaskManager({ logPath: logPathFn });
    const th2 = await createTestHarness({
      storage,
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager: manager2 })],
    });
    try {
      th2.faux.setResponses([textMessage("recovered")]);
      th2.harness.resume();
      const interrupted = await waitForRecord(th2, conversationId, "task-2", "interrupted");
      assert.match(interrupted.error ?? "", /restarted/);
      assert.equal(interrupted.logPath, interruptedLogPath);
      assert.equal(interrupted.pid, 12345);

      const head1 = await manager2.readOutput(conversationId, "task-1", finishedRecord, {
        mode: "head",
        bytes: 256,
      });
      assert.deepEqual([head1.fromByte, head1.endByte], [0, 256]);
      assert.ok(head1.text.startsWith("line-01-"), head1.text);
      const head2 = await manager2.readOutput(conversationId, "task-1", finishedRecord, {
        mode: "head",
        sinceBytes: head1.endByte,
        bytes: 256,
      });
      assert.deepEqual([head2.fromByte, head2.endByte], [256, 512]);
      assert.notEqual(head2.text, head1.text);
      const pagedBack = await manager2.readOutput(conversationId, "task-1", finishedRecord, {
        mode: "tail",
        bytes: 256,
        endByte: head2.endByte,
      });
      assert.deepEqual(
        [pagedBack.fromByte, pagedBack.endByte, pagedBack.text],
        [256, 512, head2.text],
      );
      const tail = await manager2.readOutput(conversationId, "task-1", finishedRecord, {
        mode: "tail",
        bytes: 256,
      });
      assert.equal(tail.endByte, tail.totalBytes);
      assert.ok(tail.text.includes("line-40-"), tail.text);

      const conversation = await th2.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(conversation);
      await waitFor(() => hasNotification(conversation), "interruption notification");
      const notification = await notificationOf(conversation);
      const data = notification?.data as { status?: string; taskId?: string } | undefined;
      assert.equal(data?.status, "interrupted");
      assert.equal(data?.taskId, "task-2");
      const notice = JSON.stringify(notification?.model ?? []);
      assert.ok(notice.includes(JSON.stringify(interruptedLogPath).slice(1, -1)), notice);
      assert.ok(notice.includes("12 bytes"), notice);
      assert.ok(notice.includes("12345"), notice);
      assert.equal(await readFile(interruptedLogPath, "utf8"), "partial log\n");
      assert.equal(manager2.get(conversationId, "task-2"), undefined);
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(th2.faux.state.callCount, 1);

      await rm(finishedRecord.logPath as string, { force: true });
      await assert.rejects(
        manager2.readOutput(conversationId, "task-1", finishedRecord, {}),
        (error) =>
          error instanceof TaskLogUnavailableError &&
          error.code === "log_unavailable" &&
          error.taskId === "task-1" &&
          error.logPath === finishedRecord.logPath,
      );
      const results = await runTurn(
        th2,
        conversation,
        [
          toolMessage("tasks", { action: "read", taskId: "task-1" }),
          textMessage("saw missing log"),
        ],
        "read again",
        { append: true },
      );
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
      await th1.cleanup();
    }
  });
});

test("disk log mode writes the task output to a file readable after completion", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager({
      logPath: (conversationId, taskId) => join(dir, `${conversationId}-${taskId}.log`),
    });
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", {
          command: "echo log-line-one && echo log-line-two",
          background: true,
        }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      const record = await waitForRecord(th, conversation.id, "task-1", "completed");
      assert.ok(record.logPath !== undefined);
      const onDisk = await readFile(record.logPath, "utf8");
      assert.ok(onDisk.includes("log-line-one"), onDisk);
      assert.ok(onDisk.includes("log-line-two"), onDisk);
      assert.ok(onDisk.includes("[exited with code 0]"), onDisk);
      assert.ok(
        (await manager.readOutput(conversation.id, "task-1", record, {})).text.includes(
          "log-line-one",
        ),
      );
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      manager.killAll();
      await th.cleanup();
    }
  });
});

test("powershell tool wraps background execution and fails preflight when unavailable", async () => {
  await withTempDir(async (dir) => {
    const unavailableTh = await createTestHarness({
      extensions: [
        createCodingToolsExtension({ powerShell: true }),
        createTasksExtension({ resolvePowerShell: async () => undefined }),
      ],
    });
    try {
      const conv = await unavailableTh.createConversation();
      const results = await runTurn(unavailableTh, conv, [
        toolMessage("powershell", { command: "Write-Output nope", background: true }),
        textMessage("ok"),
      ]);
      const ps = results.find((entry) => entry.toolName === "powershell");
      assert.ok(ps);
      assert.equal(ps.isError, true);
      assert.match(resultText(ps), /PowerShell.*unavailable/i);
      const board = await unavailableTh.harness.snapshot(
        TasksBoardDoc,
        conv.id,
        BACKGROUND_CONTEXT,
      );
      assert.equal(board === undefined || board.order.length === 0, true);
    } finally {
      await unavailableTh.cleanup();
    }

    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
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
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("powershell", { command: "console.log('ps-bg-hello')", background: true }),
        textMessage("started ps"),
        textMessage("noted ps"),
      ]);
      const record = await waitForRecord(th, conversation.id, "task-1", "completed");
      assert.equal(record.shell, "powershell");
      assert.equal(record.exitCode, 0);
      await waitFor(() => hasNotification(conversation), "ps notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok(
        (await manager.readOutput(conversation.id, "task-1", record, {})).text.includes(
          "ps-bg-hello",
        ),
      );
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("background:true preflight returns inline error when command fails immediately without phantom task", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
    env.exec = async () => err(new ExecutionError("spawn_error", "immediate spawn failure"));
    const manager = new TaskManager();
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", { command: "bad-cmd", background: true }),
        textMessage("handled"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, true);
      assert.match(resultText(bash), /immediate spawn failure/);
      assert.equal(
        (await listConversationTasks(th.harness, conversation.id, BACKGROUND_CONTEXT)).length,
        0,
      );
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("TaskManager enforces admission limits, promotes queued tasks, and killing queued tasks never spawns them", async () => {
  await withTempDir(async (dir) => {
    const { env, spawned } = fakeEnv(dir);
    const manager = new TaskManager({ maxActivePerConversation: 2, maxActiveTotal: 3 });
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    const longCmd = "sleep 60";
    try {
      const conv1 = await th.createConversation();
      const results1 = await runTurn(th, conv1, [
        toolMessage("bash", { command: longCmd, background: true }),
        toolMessage("bash", { command: longCmd, background: true }),
        toolMessage("bash", { command: "echo promoted-conv1", background: true }),
        textMessage("conv1 queued"),
      ]);
      const bashResults = results1.filter((entry) => entry.toolName === "bash").reverse();
      assert.equal(bashResults.length, 3);
      for (const result of bashResults) assert.equal(result?.isError, false);
      const queuedConv1 = bashResults[2];
      assert.ok(queuedConv1);
      assert.match(resultText(queuedConv1), /queued background task task-3/i);
      assert.equal(manager.activeCount(conv1.id), 2);
      assert.equal((await taskRecord(th, conv1.id, "task-3"))?.status, "queued");

      const conv2 = await th.createConversation();
      const results2 = await runTurn(
        th,
        conv2,
        [
          toolMessage("bash", { command: longCmd, background: true }),
          toolMessage("bash", { command: "echo promoted-conv2", background: true }),
          toolMessage("bash", { command: "echo NEVER_SPAWN_USER", background: true }),
          textMessage("conv2 queued"),
        ],
        "go2",
        { append: true },
      );
      const conv2Bash = results2.filter((entry) => entry.toolName === "bash").reverse();
      assert.equal(conv2Bash.length, 3);
      for (const result of conv2Bash) assert.equal(result?.isError, false);
      const queuedConv2 = conv2Bash[1];
      assert.ok(queuedConv2);
      assert.match(resultText(queuedConv2), /queued background task task-2/i);
      const queuedConv2Third = conv2Bash[2];
      assert.ok(queuedConv2Third);
      assert.match(resultText(queuedConv2Third), /queued background task task-3/i);
      assert.equal(manager.activeCount(), 3);
      assert.equal((await taskRecord(th, conv2.id, "task-2"))?.status, "queued");

      await runTurn(
        th,
        conv1,
        [
          toolMessage("tasks", { action: "kill", taskId: "task-3" }),
          textMessage("killed queued conv1"),
        ],
        "kill queued",
        { append: true },
      );
      const cancelledQueued = await waitForRecord(th, conv1.id, "task-3", "cancelled");
      assert.equal(cancelledQueued.cancelReason, "tool");
      assert.equal((await manager.readOutput(conv1.id, "task-3", cancelledQueued)).totalBytes, 0);

      th.faux.appendResponses([
        textMessage("noted user cancel"),
        textMessage("conv2 noted promoted"),
      ]);
      const queuedThird = await waitForRecord(th, conv2.id, "task-3", "queued");
      const killRes = await killConversationTask(
        manager,
        conv2.id,
        queuedThird,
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
      await waitFor(() => hasNotification(conv2), "user-cancelled queued task notification");

      assert.equal(manager.kill(conv1.id, "task-1", "tool"), true);
      await waitForRecord(th, conv1.id, "task-1", "cancelled");
      const promotedConv2 = await waitForRecord(th, conv2.id, "task-2", "completed");
      assert.equal(promotedConv2.exitCode, 0);
      assert.ok(
        (await manager.readOutput(conv2.id, "task-2", promotedConv2)).text.includes(
          "promoted-conv2",
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(
        spawned.some((c) => c.includes("promoted-conv1") || c.includes("NEVER_SPAWN_USER")),
        false,
        `queued cancelled tasks must never spawn: ${JSON.stringify(spawned)}`,
      );
      await conv1.waitForIdle(BACKGROUND_CONTEXT);
      await conv2.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("finished history eviction removes evicted logs and clears retained memory on evict and close", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager({
      maxFinishedPerConversation: 2,
      maxLogBytes: 32,
      logOverflowPolicy: "truncate",
      logPath: (conversationId, taskId) => join(dir, `${conversationId}-${taskId}.log`),
    });
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
    });
    try {
      const conv = await th.createConversation();
      const runEcho = async (command: string, label: string, taskId: string) => {
        await runTurn(
          th,
          conv,
          [
            toolMessage("bash", { command, background: true }),
            textMessage(`s${label}`),
            textMessage(`n${label}`),
          ],
          label,
          { append: true },
        );
        const record = await waitForRecord(th, conv.id, taskId, "completed");
        await conv.waitForIdle(BACKGROUND_CONTEXT);
        return record;
      };
      const rec1 = await runEcho(`echo first-${"a".repeat(80)}`, "1", "task-1");
      assert.equal(rec1.logTruncated, true);
      assert.ok(
        (await readFile(rec1.logPath as string, "utf8")).includes(
          "[output truncated at 32B limit]",
        ),
      );
      assert.equal(manager.logStatus(conv.id, "task-1").logTruncated, true);
      assert.ok(rec1.logPath && existsSync(rec1.logPath));
      const memBefore = await manager.readOutput(conv.id, "task-1", {
        ...rec1,
        logPath: undefined,
      });
      assert.ok(memBefore.text.includes("first-"));
      assert.ok(memBefore.totalBytes > 0);
      await runEcho("echo second-retained", "2", "task-2");
      const rec3 = await runEcho("echo third-retained", "3", "task-3");
      if (rec3.durableTaskId !== undefined) {
        await th.harness.waitForTask(rec3.durableTaskId as TaskId, BACKGROUND_CONTEXT);
      }
      const remaining = await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT);
      assert.deepEqual(
        remaining.map((r) => r.id),
        ["task-2", "task-3"],
      );
      assert.equal(existsSync(rec1.logPath), false, "evicted task log file should be deleted");
      assert.deepEqual(
        await manager.readOutput(conv.id, "task-1", { ...rec1, logPath: undefined }),
        {
          text: "",
          totalBytes: 0,
          truncated: false,
          fromByte: 0,
          endByte: 0,
        },
      );
      assert.deepEqual(manager.logStatus(conv.id, "task-1"), { logTruncated: false });
      const rec2 = remaining[0];
      assert.ok(rec2);
      assert.ok(
        (
          await manager.readOutput(conv.id, "task-2", { ...rec2, logPath: undefined })
        ).text.includes("second-retained"),
      );
      await manager.close();
      assert.deepEqual(
        await manager.readOutput(conv.id, "task-2", { ...rec2, logPath: undefined }),
        {
          text: "",
          totalBytes: 0,
          truncated: false,
          fromByte: 0,
          endByte: 0,
        },
      );
      assert.deepEqual(manager.logStatus(conv.id, "task-2"), { logTruncated: false });
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("log cap enforces fail policy and surfaces log errors", async () => {
  await withTempDir(async (dir) => {
    const runScenario = async (
      manager: TaskManager,
      command: string,
    ): Promise<{ th: TestHarness; conv: Conversation; record: BackgroundTaskRecord }> => {
      const { env } = fakeEnv(dir);
      const th = await createTestHarness({
        env,
        extensions: [createCodingToolsExtension(), createTasksExtension({ manager })],
      });
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command, background: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      return { th, conv, record: undefined as never };
    };

    const failMgr = new TaskManager({
      maxLogBytes: 64,
      logOverflowPolicy: "fail",
      logPath: (convId, taskId) => join(dir, `fail-${convId}-${taskId}.log`),
    });
    const fail = await runScenario(
      failMgr,
      `node -e "setInterval(() => console.log('overflow_chunk_line'), 5)"`,
    );
    try {
      const rec = await waitForRecord(fail.th, fail.conv.id, "task-1", "failed");
      assert.equal(rec.logError, "Output exceeded background log size limit");
      assert.equal(rec.error, "Output exceeded background log size limit");
      await waitFor(() => hasNotification(fail.conv), "overflow fail notification");
      await fail.conv.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await failMgr.close();
      await fail.th.cleanup();
    }

    const blockingFile = join(dir, "not-a-dir");
    await writeFile(blockingFile, "x");
    const errMgr = new TaskManager({
      logPath: (convId, taskId) => join(blockingFile, `${convId}-${taskId}.log`),
    });
    const errScenario = await runScenario(errMgr, "echo log-error-ok");
    try {
      const rec = await waitForRecord(errScenario.th, errScenario.conv.id, "task-1", "completed");
      assert.ok(rec.logError !== undefined && rec.logError.length > 0);
      await waitFor(() => hasNotification(errScenario.conv), "log error notification");
      await errScenario.conv.waitForIdle(BACKGROUND_CONTEXT);
      const note = await notificationOf(errScenario.conv);
      assert.ok(JSON.stringify(note?.model ?? []).includes("log write failed"));
    } finally {
      await errMgr.close();
      await errScenario.th.cleanup();
    }
  });
});

test("post-compaction active-task reminder is injected once per compaction and not persisted", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const captured: Array<{ messages: readonly unknown[] }> = [];
    const th = await createTestHarness({
      env,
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
      const capture =
        (make: () => ReturnType<typeof textMessage> | ReturnType<typeof toolMessage>) =>
        (ctx: { messages: readonly unknown[] }) => {
          captured.push(ctx);
          return make();
        };
      th.faux.setResponses([
        capture(() => textMessage("First turn response with plenty of tokens to compact later.")),
        capture(() => toolMessage("bash", { command: "sleep 60", background: true })),
        capture(() => textMessage("Background task started and running.")),
        () => textMessage("## Goal\nCompacted summary before reminder."),
        capture(() => textMessage("Turn after compaction acknowledging reminder.")),
        capture(() => textMessage("Second turn after compaction.")),
      ]);
      const conv = await th.createConversation();
      await runTurn(th, conv, undefined, "turn one");
      await runTurn(th, conv, undefined, "start bg");
      await waitForRecord(th, conv.id, "task-1", "running");
      const compactTaskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await th.harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await runTurn(th, conv, undefined, "continue after compact");
      await runTurn(th, conv, undefined, "second turn after compact");
      assert.equal(captured.length, 5);
      const hasReminder = (ctx: { messages: readonly unknown[] }) =>
        ctx.messages.some(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            (m as { role?: string }).role === "user" &&
            JSON.stringify(m).includes("Active background tasks from before compaction"),
        );
      const firstPostCompact = captured[3];
      const secondPostCompact = captured[4];
      assert.ok(firstPostCompact && secondPostCompact);
      assert.equal(hasReminder(firstPostCompact), true);
      assert.equal(hasReminder(secondPostCompact), false);
      assert.equal(
        (await conversationEntries(conv)).some((e) =>
          JSON.stringify(e.model ?? []).includes("Active background tasks from before compaction"),
        ),
        false,
      );
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("startCommand separates kill(reason) from detachCancel() and settles ready on immediate errors", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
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
    assert.deepEqual(await detached.done, { kind: "error", code: "aborted", message: "aborted" });
    assert.equal(detached.killed, false);
    const userKilled = startCommand(env, { command: "stay-open" });
    await userKilled.ready;
    userKilled.kill("user");
    assert.deepEqual(await userKilled.done, { kind: "error", code: "aborted", message: "aborted" });
    assert.equal(userKilled.killed, true);
    assert.equal(userKilled.killReason, "user");
  });
});

test("adoptCommand cleans up stale TaskManager attachments on commit retries, failures, and late settle", async () => {
  const manager = new TaskManager();
  const backgroundShellTask = createBackgroundShellTask(manager);
  const convId = 7 as ConversationId;
  let detachCount = 0;
  const settled = false;
  const running = makeRunningCommand({
    command: "sleep 60",
    get settled() {
      return settled;
    },
    detachCancel: () => {
      detachCount += 1;
    },
  });
  const boardApi = (commit: ToolExecutionApi["commit"]): ToolExecutionApi =>
    ({
      conversationId: convId,
      now: () => 1000,
      commit,
    }) as unknown as ToolExecutionApi;
  const txWith = (
    attempt: number,
    createTask: (taskId: string) => Promise<TaskId>,
    records?: Map<string, BackgroundTaskRecord>,
  ) => ({
    doc: async (token: unknown, _cid: ConversationId, key?: string) => {
      if (token === TasksBoardDoc) return { nextSeq: attempt, order: [] as string[] };
      assert.ok(key !== undefined);
      let rec = records?.get(key);
      if (rec === undefined) {
        rec = { id: "", command: "", status: "running", startedAt: 0 };
        records?.set(key, rec);
      }
      return rec;
    },
    createTask: async (_task: unknown, input: { taskId: string }) =>
      createTask(input.taskId as never),
  });

  let attempt = 0;
  const createdIds: string[] = [];
  const retryApi = boardApi(async (fn) => {
    for (;;) {
      attempt += 1;
      const current = attempt;
      const tx = txWith(
        current,
        async (taskId) => {
          createdIds.push(taskId);
          if (current === 1) throw new Error("simulated_conflict");
          return 42 as TaskId;
        },
        new Map(),
      );
      try {
        return await fn(tx as never);
      } catch (error) {
        if (current === 1 && error instanceof Error && error.message === "simulated_conflict")
          continue;
        throw error;
      }
    }
  });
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
  assert.equal(manager.get(convId, "task-1"), undefined);
  assert.equal(manager.get(convId, "task-2"), running);
  assert.equal(manager.activeCount(convId), 1);
  manager.delete(convId, "task-2", false);
  assert.equal(manager.activeCount(convId), 0);

  const failApi = boardApi(async (fn) =>
    fn(
      txWith(3, async () => {
        throw new Error("commit_failed");
      }) as never,
    ),
  );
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
});

test("foreground command settling during handoff checkAdmission or commit returns inline foreground result", async () => {
  for (const settleStage of ["snapshot", "commit"] as const) {
    await withTempDir(async (dir) => {
      const env = new NodeExecutionEnv({ cwd: dir });
      let resolveExec: ((result: Result<ShellExecResult, ExecutionError>) => void) | undefined;
      let emitOutput: ((text: string) => void) | undefined;
      let execSettledPromise: Promise<void> | undefined;
      env.exec = (_cmd, opts) => {
        emitOutput = (text: string) =>
          opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream: "stdout" });
        const promise = new Promise<Result<ShellExecResult, ExecutionError>>((resolve) => {
          resolveExec = resolve;
        });
        execSettledPromise = promise.then(() => undefined);
        return promise;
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
        const conv = await th.createConversation();
        const results = await runTurn(th, conv, [
          toolMessage("bash", { command: "echo ok" }),
          textMessage("done"),
        ]);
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
      }
    });
  }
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
        if (token === TaskRecordDoc) return list.find((t) => t.id === key);
        return undefined;
      },
      entries: async () => ({ items: [...(entriesByConv.get(conversationId) ?? [])].reverse() }),
    }) as unknown as HookApi;
  const compactionEntry = (id: number, cid: ConversationId): EntryRecord =>
    ({
      id: id as EntryId,
      conversationId: cid,
      kind: "pi.compaction",
      model: [{ role: "user", content: [], timestamp: 20 }],
    }) as EntryRecord;

  const c1 = 1 as ConversationId;
  tasksByConv.set(c1, [{ id: "task-1", command: "sleep 60", status: "running", startedAt: 10 }]);
  entriesByConv.set(c1, [compactionEntry(10, c1)]);
  assert.ok(await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT));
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
  entriesByConv.set(c1, [...(entriesByConv.get(c1) ?? []), compactionEntry(10, c1)]);
  assert.ok(await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT));
  await afterResponse(fauxAssistantMessage("done"), makeApi(c1), BACKGROUND_CONTEXT);
  for (let i = 2; i <= MAX_REMINDED_CONVERSATIONS + 5; i += 1) {
    const cid = i as ConversationId;
    tasksByConv.set(cid, [{ id: "task-1", command: "sleep 60", status: "running", startedAt: 10 }]);
    entriesByConv.set(cid, [compactionEntry(100 + i, cid)]);
    await beforeRequest({ messages: [] }, makeApi(cid), BACKGROUND_CONTEXT);
    await afterResponse(fauxAssistantMessage("done"), makeApi(cid), BACKGROUND_CONTEXT);
  }
  assert.ok(
    await beforeRequest({ messages: [] }, makeApi(c1), BACKGROUND_CONTEXT),
    "oldest conversation entry should be evicted once map exceeds MAX_REMINDED_CONVERSATIONS",
  );
});

test("startCommand retains UTF-8 bytes capped at RETAINED_OUTPUT_BYTES aligned to codepoint boundaries", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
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
    assert.deepEqual(
      [
        running.outputBytes().bytes.length,
        running.outputBytes().totalBytes,
        running.outputBytes().droppedBytes,
      ],
      [0, 0, 0],
    );
    const crab = "🦀";
    pushChunk?.("a".repeat(RETAINED_OUTPUT_BYTES - 2));
    pushChunk?.(crab);
    const afterCrab = running.outputBytes();
    assert.equal(afterCrab.totalBytes, RETAINED_OUTPUT_BYTES - 2 + 4);
    assert.equal(afterCrab.droppedBytes, 2);
    assert.equal(afterCrab.bytes.length, RETAINED_OUTPUT_BYTES);
    assert.equal(afterCrab.bytes.subarray(-4).toString("utf8"), crab);
    const suffix = "tail-ok\n";
    pushChunk?.(suffix);
    const afterSuffix = running.outputBytes();
    assert.equal(afterSuffix.totalBytes, afterCrab.totalBytes + Buffer.byteLength(suffix, "utf8"));
    assert.equal(afterSuffix.droppedBytes + afterSuffix.bytes.length, afterSuffix.totalBytes);
    assert.ok(afterSuffix.bytes.length <= RETAINED_OUTPUT_BYTES);
    const decoded = running.output();
    assert.equal(decoded.text.includes("\uFFFD"), false);
    assert.ok(decoded.text.endsWith(`${crab}${suffix}`));
    finishExec?.();
    await running.done;
  });
});

test("foreground command exceeding backgroundAfterMs when slots are full continues in foreground with warning diagnostic", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager({ maxActivePerConversation: 1, maxActiveTotal: 1 });
    const th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ manager, backgroundAfterMs: 25 }),
      ],
    });
    try {
      const conv = await th.createConversation();
      const results = await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", background: true }),
        toolMessage("bash", {
          command: `node -e "setTimeout(() => { console.log('fg-finished-ok'); }, 80)"`,
        }),
        textMessage("fg completed"),
      ]);
      const bashResults = results.filter((entry) => entry.toolName === "bash").reverse();
      assert.equal(bashResults.length, 2);
      const fg = bashResults[1];
      assert.ok(fg);
      assert.equal(fg.isError, false);
      assert.ok(resultText(fg).includes("fg-finished-ok"), resultText(fg));
      assert.ok(
        fg.diagnostics?.some(
          (d) => d.severity === "warn" && d.code === "background_handoff_skipped",
        ),
        JSON.stringify(fg.diagnostics),
      );
      assert.deepEqual(
        (await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT)).map((t) => t.id),
        ["task-1"],
      );
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("lastOutputAt is populated on RunningCommand, TaskRecordDoc, and overlaid live during execution", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
    let pushChunk: ((text: string) => void) | undefined;
    let finishExec: (() => void) | undefined;
    env.exec = (_cmd, opts) => {
      pushChunk = (text: string) =>
        opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream: "stdout" });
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
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "emit-stream", background: true }),
        textMessage("started"),
        toolMessage("tasks", { action: "list" }),
        textMessage("listed"),
        textMessage("completed notice"),
      ]);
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
    }
  });
});

test("adoptQueuedCommand never spawns a subprocess inside tx on commit retry or failure", async () => {
  await withTempDir(async (dir) => {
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
            const current = attempt;
            const board = { nextSeq: current, order: [] as string[] };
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
                if (current === 1) throw new Error("tx_conflict");
                return 101 as TaskId;
              },
            };
            insideTx = true;
            try {
              return await fn(tx);
            } catch (error) {
              if (current === 1 && error instanceof Error && error.message === "tx_conflict")
                continue;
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
      assert.equal(spawnedInsideTx, false);
      assert.equal(spawnCount, 1);
      assert.equal(manager.get(convId, "task-1"), undefined);
    } finally {
      await manager.close();
    }
  });
});

test("TaskManager.delete(..., false) clears retained memoryLog without leaking", async () => {
  const manager = new TaskManager();
  const convId = 23 as ConversationId;
  const output = Buffer.from("retained-output-bytes\n", "utf8");
  const running = makeRunningCommand({
    command: "echo hi",
    settled: true,
    lastOutputAt: 1234,
    done: Promise.resolve({ kind: "exit", exitCode: 0 }),
    output: () => ({ text: output.toString("utf8"), totalBytes: output.length, droppedBytes: 0 }),
    outputBytes: () => ({ bytes: output, totalBytes: output.length, droppedBytes: 0 }),
  });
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
