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
  EntryRecord,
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
import {
  BackgroundTaskId,
  type ShellToolDetails,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import { createCachedCompactionExtension } from "../src/extensions/cached-compaction/index.ts";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import {
  type BackgroundTaskRecord,
  createBackgroundShellTask,
  createTasksExtension,
  durableTaskIdOf,
  getConversationTask,
  killConversationTask,
  listConversationTasks,
  RETAINED_OUTPUT_BYTES,
  runningTasksNote,
  startCommand,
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
  const timers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
  let active = 0;
  const { promise: done, resolve: finish } = Promise.withResolvers<"done" | "aborted">();
  const settleOne = () => {
    active -= 1;
    if (active === 0) finish("done");
  };
  const setT = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    active += 1;
    const id = setTimeout(
      () => {
        timers.delete(id);
        callback(...args);
        settleOne();
      },
      Math.min(Math.max(0, Number(ms ?? 0) || 0), 5000),
    );
    timers.add(id);
    return id;
  };
  const setI = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    active += 1;
    const id = setInterval(() => callback(...args), Math.max(1, Number(ms ?? 0) || 0));
    timers.add(id);
    return id;
  };
  const clear = (id: unknown) => {
    if (!timers.delete(id as ReturnType<typeof setTimeout>)) return;
    clearTimeout(id as ReturnType<typeof setTimeout>);
    clearInterval(id as ReturnType<typeof setInterval>);
    settleOne();
  };
  void aborted.then(() => {
    for (const id of timers) {
      clearTimeout(id);
      clearInterval(id);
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

async function taskHarness(
  dir: string,
  manager: TaskManager = new TaskManager(),
  backgroundAfterMs?: number,
): Promise<{ th: TestHarness; manager: TaskManager; spawned: string[] }> {
  const { env, spawned } = fakeEnv(dir);
  const th = await createTestHarness({
    env,
    extensions: [
      createCodingToolsExtension(),
      createTasksExtension({
        manager,
        ...(backgroundAfterMs === undefined ? {} : { backgroundAfterMs }),
      }),
    ],
  });
  return { th, manager, spawned };
}

async function taskRecord(
  th: TestHarness,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
): Promise<BackgroundTaskRecord | undefined> {
  return getConversationTask(th.harness, conversationId, taskId, BACKGROUND_CONTEXT);
}

async function waitForRecord(
  th: TestHarness,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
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

function taskIdFromText(text: string): BackgroundTaskId {
  const match = /task-[1-9][0-9]*/.exec(text);
  assert.ok(match, `expected a task ID in: ${text}`);
  return BackgroundTaskId.parse(match[0]);
}

async function boardRecords(
  th: TestHarness,
  conversationId: ConversationId,
): Promise<BackgroundTaskRecord[]> {
  return listConversationTasks(th.harness, conversationId, BACKGROUND_CONTEXT);
}

async function boardTask(
  th: TestHarness,
  conversationId: ConversationId,
  index = 0,
): Promise<BackgroundTaskRecord> {
  const records = await boardRecords(th, conversationId);
  const record = records[index];
  assert.ok(record, `expected task at index ${index} on conversation ${conversationId}`);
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
    const id = taskIdFromText(resultText(bash));
    const record = await waitForRecord(th, conversation.id, id, "completed");
    assert.equal(record.exitCode, 0);
    assert.equal(record.shell, "bash");
    assert.equal(record.command, "echo bg-output");
    await waitFor(() => hasNotification(conversation), "task notification entry");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    const modelText = JSON.stringify((await notificationOf(conversation))?.model ?? []);
    assert.ok(modelText.includes("bg-output"), modelText);
    assert.ok(modelText.includes(id), modelText);
    assert.ok(
      (await manager.readOutput(conversation.id, id, record, {})).text.includes("bg-output"),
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
    const { th, manager } = await taskHarness(dir, undefined, 60_000);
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
      await waitFor(() => hasNotification(conversation), "background task notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const bashResults = (await toolResults(conversation)).filter(
        (entry) => entry.toolName === "bash",
      );
      assert.equal(bashResults.length, 3);
      assert.equal(
        bashResults.some((entry) => entry.isError),
        true,
      );
      const detailsList = bashResults.map((entry) => entry.details as ShellToolDetails | undefined);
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
      assert.ok(bgDetails?.taskId);
      assert.equal(bgDetails.backgrounded, true);
      const bgRecord = await waitForRecord(th, conversation.id, bgDetails.taskId, "completed");
      assert.equal(bgRecord.exitCode, 0);
    } finally {
      await manager.close();
      await th.cleanup();
    }
  });
});

test("foreground bash hands off to a background task after backgroundAfterMs", async () => {
  await withTempDir(async (dir) => {
    const { th, manager } = await taskHarness(dir, undefined, 30);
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
      const id = taskIdFromText(resultText(bash));
      const record = await waitForRecord(th, conversation.id, id, "completed");
      assert.equal(record.exitCode, 0);
      const read = await manager.readOutput(conversation.id, id, record, {});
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

test("tasks tool lists, reads incrementally, filters by status and search, and kills by exact ID", async () => {
  await withTempDir(async (dir) => {
    const { th, manager } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const bg = async (command: string, label: string) => {
        const turn = await runTurn(
          th,
          conversation,
          [
            toolMessage("bash", { command, background: true }),
            textMessage(`started ${label}`),
            textMessage(`${label} done`),
          ],
          label,
          { append: true },
        );
        const bash = turn.find((entry) => entry.toolName === "bash");
        assert.ok(bash);
        const record = await waitForRecord(
          th,
          conversation.id,
          taskIdFromText(resultText(bash)),
          "completed",
        );
        await conversation.waitForIdle(BACKGROUND_CONTEXT);
        return record;
      };
      const first = await bg("echo alpha && echo BETA_HIT", "first");
      const second = await bg("echo two", "second");

      const results = await runTurn(
        th,
        conversation,
        [
          toolMessage("bash", { command: "echo listed-output && sleep 60", background: true }),
          toolMessage("tasks", { action: "list" }),
          async () => {
            const third = await boardTask(th, conversation.id, 2);
            await waitFor(async () => {
              const rec = await taskRecord(th, conversation.id, third.id);
              return (
                rec !== undefined &&
                (await manager.readOutput(conversation.id, third.id, rec, {})).text.includes(
                  "listed-output",
                )
              );
            }, `${third.id} stdout flush`);
            return toolMessage("tasks", { action: "read", taskId: third.id, mode: "head" });
          },
          toolMessage("tasks", { action: "list", status: "finished", limit: 1 }),
          toolMessage("tasks", { action: "list", status: "active" }),
          toolMessage("tasks", {
            action: "read",
            taskId: first.id,
            filter: "beta",
            contextLines: 1,
          }),
          async () =>
            toolMessage("tasks", {
              action: "kill",
              taskId: (await boardTask(th, conversation.id, 2)).id,
            }),
          textMessage("wrapped up"),
        ],
        "third",
        { append: true },
      );
      const third = await boardTask(th, conversation.id, 2);
      assert.notEqual(third.id, first.id);
      assert.notEqual(third.id, second.id);

      const list = results.find(
        (entry) =>
          entry.toolName === "tasks" &&
          resultText(entry).includes("Background tasks") &&
          resultText(entry).includes(third.id),
      );
      assert.ok(list);
      assert.equal(list.isError, false);
      assert.ok(resultText(list).includes("running"), resultText(list));

      const read = results.find(
        (entry) =>
          entry.toolName === "tasks" && resultText(entry).includes(`task ${third.id} \u2014`),
      );
      assert.ok(read);
      assert.ok(resultText(read).includes("next sinceBytes:"), resultText(read));

      const listFinished = results.find(
        (r) => r.toolName === "tasks" && resultText(r).includes("1 older finished omitted"),
      );
      assert.ok(listFinished);
      assert.ok(resultText(listFinished).includes(second.id));
      assert.equal(resultText(listFinished).includes(first.id), false);

      const listActive = results.find(
        (r) =>
          r.toolName === "tasks" &&
          resultText(r).includes(third.id) &&
          !resultText(r).includes(second.id),
      );
      assert.ok(listActive);

      const filteredRead = results.find(
        (r) => r.toolName === "tasks" && resultText(r).includes("BETA_HIT"),
      );
      assert.ok(filteredRead);
      assert.ok(resultText(filteredRead).includes("1- alpha"), resultText(filteredRead));
      assert.ok(resultText(filteredRead).includes("2: BETA_HIT"), resultText(filteredRead));

      const record = await waitForRecord(th, conversation.id, third.id, "cancelled");
      assert.equal(record.cancelReason, "tool");
      assert.ok(record.endedAt !== undefined);
      assert.ok(
        (await manager.readOutput(conversation.id, third.id, record, {})).text.includes(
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
    const { th, manager } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const started = await runTurn(th, conversation, [
        toolMessage("bash", { command: "echo quick", background: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      const bash = started.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      const id = taskIdFromText(resultText(bash));
      await waitForRecord(th, conversation.id, id, "completed");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const results = await runTurn(
        th,
        conversation,
        [
          toolMessage("tasks", { action: "read" }),
          toolMessage("tasks", { action: "kill", taskId: "task-99" }),
          toolMessage("tasks", { action: "kill", taskId: id }),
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
    const { th, manager } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const started = await runTurn(th, conversation, [
        toolMessage("bash", { command: "sleep 60", background: true }),
        textMessage("running it"),
      ]);
      const bash = started.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      const id = taskIdFromText(resultText(bash));
      await waitForRecord(th, conversation.id, id, "running");
      await conversation.abort(BACKGROUND_CONTEXT);
      assert.ok(manager.get(conversation.id, id) !== undefined);
      assert.equal((await taskRecord(th, conversation.id, id))?.status, "running");
      await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      const record = await waitForRecord(th, conversation.id, id, "cancelled");
      assert.equal(record.cancelReason, "abort");
      assert.ok(record.endedAt !== undefined);
      assert.equal(manager.get(conversation.id, id), undefined);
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
    const finishedId = (await boardTask(th1, conversationId, 0)).id;
    const finishedRecord = await waitForRecord(th1, conversationId, finishedId, "completed");
    await first.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(finishedRecord.logPath && existsSync(finishedRecord.logPath));
    await runTurn(
      th1,
      first,
      [toolMessage("bash", { command: "sleep 600", background: true }), textMessage("running it")],
      "again",
      { append: true },
    );
    const interruptedId = (await boardTask(th1, conversationId, 1)).id;
    assert.notEqual(interruptedId, finishedId);
    await waitForRecord(th1, conversationId, interruptedId, "running");
    await th1.harness.commit(async (tx) => {
      const doc = await tx.doc(TaskRecordDoc, conversationId, interruptedId, null);
      doc.pid = 12345;
    }, BACKGROUND_CONTEXT);
    await th1.harness.close(BACKGROUND_CONTEXT);
    manager1.killAll();
    const interruptedLogPath = logPathFn(conversationId, interruptedId);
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
      const interrupted = await waitForRecord(th2, conversationId, interruptedId, "interrupted");
      assert.match(interrupted.error ?? "", /restarted/);
      assert.equal(interrupted.logPath, interruptedLogPath);
      assert.equal(interrupted.pid, 12345);

      assert.ok(
        (await manager2.readOutput(conversationId, finishedId, finishedRecord, {})).text.includes(
          "line-40-",
        ),
      );

      const conversation = await th2.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(conversation);
      await waitFor(() => hasNotification(conversation), "interruption notification");
      const notification = await notificationOf(conversation);
      const data = notification?.data as { status?: string; taskId?: string } | undefined;
      assert.equal(data?.status, "interrupted");
      assert.equal(data?.taskId, interruptedId);
      const notice = JSON.stringify(notification?.model ?? []);
      assert.ok(notice.includes(JSON.stringify(interruptedLogPath).slice(1, -1)), notice);
      assert.ok(notice.includes("12 bytes"), notice);
      assert.ok(notice.includes("12345"), notice);
      assert.equal(await readFile(interruptedLogPath, "utf8"), "partial log\n");
      assert.equal(manager2.get(conversationId, interruptedId), undefined);
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(th2.faux.state.callCount, 1);

      await rm(finishedRecord.logPath as string, { force: true });
      await assert.rejects(
        manager2.readOutput(conversationId, finishedId, finishedRecord, {}),
        (error) =>
          error instanceof TaskLogUnavailableError &&
          error.code === "log_unavailable" &&
          error.taskId === finishedId &&
          error.logPath === finishedRecord.logPath,
      );
      const results = await runTurn(
        th2,
        conversation,
        [
          toolMessage("tasks", { action: "read", taskId: finishedId }),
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
      const record = await waitForRecord(
        th,
        conversation.id,
        (await boardTask(th, conversation.id)).id,
        "completed",
      );
      assert.ok(record.logPath !== undefined);
      const onDisk = await readFile(record.logPath, "utf8");
      assert.ok(onDisk.includes("log-line-one"), onDisk);
      assert.ok(onDisk.includes("log-line-two"), onDisk);
      assert.ok(onDisk.includes("[exited with code 0]"), onDisk);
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
      const record = await waitForRecord(
        th,
        conversation.id,
        (await boardTask(th, conversation.id)).id,
        "completed",
      );
      assert.equal(record.shell, "powershell");
      assert.equal(record.exitCode, 0);
      await waitFor(() => hasNotification(conversation), "ps notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok(
        (await manager.readOutput(conversation.id, record.id, record, {})).text.includes(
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
    const manager = new TaskManager({ maxActivePerConversation: 2, maxActiveTotal: 3 });
    const { th, spawned } = await taskHarness(dir, manager);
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
      const queuedConv1 = bashResults[2];
      assert.ok(queuedConv1);
      const [c1First, c1Second, c1Third] = await boardRecords(th, conv1.id);
      assert.ok(c1First && c1Second && c1Third);
      assert.equal(new Set([c1First.id, c1Second.id, c1Third.id]).size, 3);
      assert.match(
        resultText(queuedConv1),
        new RegExp(`queued background task ${c1Third.id}`, "i"),
      );
      assert.equal(manager.activeCount(conv1.id), 2);
      assert.equal((await taskRecord(th, conv1.id, c1Third.id))?.status, "queued");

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
      const queuedConv2 = conv2Bash[1];
      assert.ok(queuedConv2);
      const [c2First, c2Second, c2Third] = await boardRecords(th, conv2.id);
      assert.ok(c2First && c2Second && c2Third);
      assert.equal(new Set([c1First.id, c2First.id]).size, 2);
      assert.match(
        resultText(queuedConv2),
        new RegExp(`queued background task ${c2Second.id}`, "i"),
      );
      const queuedConv2Third = conv2Bash[2];
      assert.ok(queuedConv2Third);
      assert.match(
        resultText(queuedConv2Third),
        new RegExp(`queued background task ${c2Third.id}`, "i"),
      );
      assert.equal(manager.activeCount(), 3);
      assert.equal((await taskRecord(th, conv2.id, c2Second.id))?.status, "queued");

      await runTurn(
        th,
        conv1,
        [
          toolMessage("tasks", { action: "kill", taskId: c1Third.id }),
          textMessage("killed queued conv1"),
        ],
        "kill queued",
        { append: true },
      );
      const cancelledQueued = await waitForRecord(th, conv1.id, c1Third.id, "cancelled");
      assert.equal(cancelledQueued.cancelReason, "tool");
      assert.equal((await manager.readOutput(conv1.id, c1Third.id, cancelledQueued)).totalBytes, 0);

      th.faux.appendResponses([
        textMessage("noted user cancel"),
        textMessage("conv2 noted promoted"),
      ]);
      const queuedThird = await waitForRecord(th, conv2.id, c2Third.id, "queued");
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

      assert.equal(manager.kill(conv1.id, c1First.id, "tool"), true);
      await waitForRecord(th, conv1.id, c1First.id, "cancelled");
      const promotedConv2 = await waitForRecord(th, conv2.id, c2Second.id, "completed");
      assert.equal(promotedConv2.exitCode, 0);
      assert.ok(
        (await manager.readOutput(conv2.id, c2Second.id, promotedConv2)).text.includes(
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
      const runEcho = async (command: string, label: string) => {
        const turn = await runTurn(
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
        const bash = turn.find((entry) => entry.toolName === "bash");
        assert.ok(bash);
        const record = await waitForRecord(
          th,
          conv.id,
          taskIdFromText(resultText(bash)),
          "completed",
        );
        await conv.waitForIdle(BACKGROUND_CONTEXT);
        return record;
      };
      const rec1 = await runEcho(`echo first-${"a".repeat(80)}`, "1");
      assert.equal(rec1.logTruncated, true);
      assert.ok(
        (await readFile(rec1.logPath as string, "utf8")).includes(
          "[output truncated at 32B limit]",
        ),
      );
      assert.equal(manager.logStatus(conv.id, rec1.id).logTruncated, true);
      const memBefore = await manager.readOutput(conv.id, rec1.id, {
        ...rec1,
        logPath: undefined,
      });
      assert.ok(memBefore.text.includes("first-"));
      const rec2 = await runEcho("echo second-retained", "2");
      const rec3 = await runEcho("echo third-retained", "3");
      await th.harness.waitForTask(durableTaskIdOf(rec3.id), BACKGROUND_CONTEXT);
      const remaining = await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT);
      assert.deepEqual(
        remaining.map((r) => r.id),
        [rec2.id, rec3.id],
      );
      assert.equal(existsSync(rec1.logPath as string), false);
      const boardAfterEviction = await th.harness.snapshot(
        TasksBoardDoc,
        conv.id,
        BACKGROUND_CONTEXT,
      );
      assert.deepEqual(boardAfterEviction?.order, [rec2.id, rec3.id]);
      const lateKill = await killConversationTask(
        manager,
        conv.id,
        rec1,
        "tool",
        {
          commit: (change, ctx) => th.harness.commit(change, ctx),
          snapshot: (token, cid, key, ctx) => th.harness.snapshot(token, cid, key, ctx),
          waitForTask: (id, ctx) => th.harness.waitForTask(id, ctx),
          now: () => Date.now(),
        },
        BACKGROUND_CONTEXT,
      );
      assert.equal(lateKill.record?.status, "completed");
      assert.equal(
        (await th.harness.snapshot(TaskRecordDoc, conv.id, rec1.id, BACKGROUND_CONTEXT))?.status,
        "completed",
      );
      const missingId = BackgroundTaskId.from(999);
      await assert.rejects(
        th.harness.commit(
          (tx) => tx.doc(TaskRecordDoc, conv.id, missingId, null),
          BACKGROUND_CONTEXT,
        ),
        /Task record does not exist/,
      );
      assert.equal(
        await th.harness.snapshot(TaskRecordDoc, conv.id, missingId, BACKGROUND_CONTEXT),
        undefined,
      );
      assert.deepEqual(
        await manager.readOutput(conv.id, rec1.id, { ...rec1, logPath: undefined }),
        {
          text: "",
          totalBytes: 0,
          truncated: false,
          fromByte: 0,
          endByte: 0,
        },
      );
      assert.deepEqual(manager.logStatus(conv.id, rec1.id), { logTruncated: false });
      assert.ok(
        (await manager.readOutput(conv.id, rec2.id, { ...rec2, logPath: undefined })).text.includes(
          "second-retained",
        ),
      );
      await manager.close();
      assert.deepEqual(
        await manager.readOutput(conv.id, rec2.id, { ...rec2, logPath: undefined }),
        {
          text: "",
          totalBytes: 0,
          truncated: false,
          fromByte: 0,
          endByte: 0,
        },
      );
      assert.deepEqual(manager.logStatus(conv.id, rec2.id), { logTruncated: false });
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
    ): Promise<{ th: TestHarness; conv: Conversation }> => {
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
      return { th, conv };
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
      const rec = await waitForRecord(
        fail.th,
        fail.conv.id,
        (await boardTask(fail.th, fail.conv.id)).id,
        "failed",
      );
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
      const rec = await waitForRecord(
        errScenario.th,
        errScenario.conv.id,
        (await boardTask(errScenario.th, errScenario.conv.id)).id,
        "completed",
      );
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

test("a compaction checkpoint lists background tasks still running", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const manager = new TaskManager();
    const captured: Array<{ messages: readonly unknown[] }> = [];
    const th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ manager }),
        createCachedCompactionExtension({
          checkpoint: async (_compaction, api, context) => {
            const note = await runningTasksNote(api, api.conversationId, context);
            return {
              blocks:
                note === undefined ? [] : [`<background-tasks>\n${note}\n</background-tasks>`],
            };
          },
        }),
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
      th.faux.setResponses([
        () => textMessage("First turn response with plenty of tokens to compact later."),
        () => toolMessage("bash", { command: "sleep 60", background: true }),
        () => textMessage("Background task started and running."),
        () => textMessage("## Goal\nCompacted summary."),
        (ctx: { messages: readonly unknown[] }) => {
          captured.push(ctx);
          return textMessage("Turn after compaction.");
        },
      ]);
      const conv = await th.createConversation();
      await runTurn(th, conv, undefined, "turn one");
      await runTurn(th, conv, undefined, "start bg");
      const id = (await boardTask(th, conv.id)).id;
      await waitForRecord(th, conv.id, id, "running");
      const compactTaskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await th.harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await runTurn(th, conv, undefined, "continue after compact");
      const checkpoint = (await conversationEntries(conv)).find((e) => e.kind === "pi.compaction");
      const text = JSON.stringify(checkpoint?.model ?? []);
      assert.match(text, /<background-tasks>/);
      assert.ok(text.includes(`${id} [running]: sleep 60`), text);
      assert.ok(text.indexOf("<background-tasks>") < text.indexOf("## Goal"));
      assert.equal(captured.length, 1);
      assert.ok(JSON.stringify(captured[0]?.messages).includes(`${id} [running]: sleep 60`));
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
    durableId: number,
    failBoard: string | undefined,
    records?: Map<string, BackgroundTaskRecord>,
  ) => ({
    doc: async (
      token: unknown,
      _cid: ConversationId,
      key?: string,
      seed?: BackgroundTaskRecord | null,
    ) => {
      if (token === TasksBoardDoc) {
        if (failBoard !== undefined) throw new Error(failBoard);
        return { order: [] as BackgroundTaskId[] };
      }
      assert.ok(key !== undefined);
      let rec = records?.get(key);
      if (rec === undefined) {
        assert.ok(seed != null && seed.id === key);
        rec = { ...seed };
        records?.set(key, rec);
      }
      return rec;
    },
    createTask: async () => durableId as TaskId,
  });

  let attempt = 0;
  const retryApi = boardApi(async (fn) => {
    for (;;) {
      attempt += 1;
      const current = attempt;
      const tx = txWith(40 + current, current === 1 ? "simulated_conflict" : undefined, new Map());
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
  assert.deepEqual(adopted, { taskId: "task-42" });
  assert.equal(manager.get(convId, BackgroundTaskId.from(41)), undefined);
  assert.equal(manager.get(convId, BackgroundTaskId.from(42)), running);
  assert.equal(manager.activeCount(convId), 1);
  manager.delete(convId, BackgroundTaskId.from(42), false);
  assert.equal(manager.activeCount(convId), 0);

  const failApi = boardApi(async (fn) => fn(txWith(43, "commit_failed") as never));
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
  assert.equal(manager.get(convId, BackgroundTaskId.from(43)), undefined);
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
    const manager = new TaskManager({ maxActivePerConversation: 1, maxActiveTotal: 1 });
    const { th } = await taskHarness(dir, manager, 25);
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
      const firstBg = bashResults[0];
      assert.ok(firstBg);
      assert.deepEqual(
        (await listConversationTasks(th.harness, conv.id, BACKGROUND_CONTEXT)).map((t) => t.id),
        [taskIdFromText(resultText(firstBg))],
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
      const id = (await boardTask(th, conv.id)).id;
      const running = manager.get(conv.id, id);
      assert.ok(running);
      assert.equal(running.lastOutputAt, undefined);
      assert.equal(manager.lastOutputAtOf(conv.id, id), undefined);
      pushChunk?.("");
      assert.equal(running.lastOutputAt, undefined);
      pushChunk?.("first-chunk\n");
      const firstTs = running.lastOutputAt;
      assert.ok(typeof firstTs === "number" && firstTs > 0);
      assert.equal(manager.lastOutputAtOf(conv.id, id), firstTs);
      await waitFor(async () => {
        const rec = await taskRecord(th, conv.id, id);
        return rec?.lastOutputAt === firstTs;
      }, "initial persisted lastOutputAt");
      await new Promise((resolve) => setTimeout(resolve, 40));
      pushChunk?.("second-chunk\n");
      const secondTs = running.lastOutputAt;
      assert.ok(typeof secondTs === "number" && secondTs > firstTs);
      assert.equal(manager.lastOutputAtOf(conv.id, id), secondTs);
      const durableDuringThrottle = await taskRecord(th, conv.id, id);
      assert.equal(durableDuringThrottle?.lastOutputAt, firstTs);
      const stream = await manager.openStream({
        conversationId: conv.id,
        record: durableDuringThrottle as BackgroundTaskRecord,
        readTask: () => taskRecord(th, conv.id, id),
        observeTask: () => () => {},
      });
      assert.equal(stream.snapshot.task.lastOutputAt, secondTs);
      stream.close();
      finishExec?.();
      const completed = await waitForRecord(th, conv.id, id, "completed");
      assert.equal(completed.lastOutputAt, secondTs);
      assert.equal(manager.lastOutputAtOf(conv.id, id), secondTs);
      await manager.evict(conv.id, id);
      assert.equal(manager.lastOutputAtOf(conv.id, id), undefined);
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
            const board = { order: [] as BackgroundTaskId[] };
            const records = new Map<string, BackgroundTaskRecord>();
            const tx = {
              doc: async (
                token: unknown,
                _cid: ConversationId,
                key?: string,
                seed?: BackgroundTaskRecord | null,
              ) => {
                if (token === TasksBoardDoc) return board;
                assert.ok(key !== undefined);
                let rec = records.get(key);
                if (rec === undefined) {
                  assert.ok(seed != null && seed.id === key);
                  rec = { ...seed };
                  records.set(key, rec);
                }
                return rec;
              },
              createTask: async () => {
                if (current === 1) throw new Error("tx_conflict");
                return (100 + current) as TaskId;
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
      assert.deepEqual(adopted, { taskId: "task-102" });
      assert.equal(spawnedInsideTx, false);
      assert.equal(spawnCount, 1);
      assert.equal(manager.get(convId, BackgroundTaskId.from(101)), undefined);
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
  manager.attach(convId, BackgroundTaskId.from(1), running);
  manager.delete(convId, BackgroundTaskId.from(1), true);
  const record: BackgroundTaskRecord = {
    id: BackgroundTaskId.from(1),
    command: "echo hi",
    status: "completed",
    startedAt: 1,
  };
  assert.equal(
    (await manager.readOutput(convId, record.id, record)).text,
    "retained-output-bytes\n",
  );
  assert.equal(manager.lastOutputAtOf(convId, record.id), 1234);
  manager.delete(convId, record.id, false);
  assert.equal((await manager.readOutput(convId, record.id, record)).text, "");
  assert.equal(manager.lastOutputAtOf(convId, record.id), undefined);
});

test("a queued cancellation and durable wait share the pending adoption and its first reason", async () => {
  const manager = new TaskManager({ maxActiveTotal: 1 });
  const cid = 31 as ConversationId;
  const gate = Promise.withResolvers<void>();
  manager.attach(cid, BackgroundTaskId.from(1), makeRunningCommand());
  try {
    const adoption = manager.withAdoption(cid, async () => {
      await gate.promise;
      void manager.enqueueQueued(cid, BackgroundTaskId.from(2), () =>
        assert.fail("must not start"),
      );
    });
    const running = manager.acquire(cid, BackgroundTaskId.from(2), {
      signal: new AbortController().signal,
    });
    const cancelling = manager.acquire(cid, BackgroundTaskId.from(2), { cancel: "user" });
    gate.resolve();
    await adoption;
    const expected = { kind: "cancelled", reason: "user" };
    assert.deepEqual(await running, expected);
    assert.deepEqual(await cancelling, expected);
    assert.deepEqual(
      await manager.acquire(cid, BackgroundTaskId.from(2), { cancel: "tool" }),
      expected,
    );
    manager.delete(cid, BackgroundTaskId.from(1), false);
    assert.equal(manager.hasPendingWork(), false);
  } finally {
    manager.killAll();
  }
});

async function withQueuedTask(
  check: (th: TestHarness, manager: TaskManager, conv: Conversation) => Promise<void>,
) {
  await withTempDir(async (dir) => {
    const manager = new TaskManager({
      maxActiveTotal: 1,
      logPath: (_, id) => join(dir, `${id}.log`),
    });
    const { th } = await taskHarness(dir, manager);
    try {
      const conv = await th.createConversation();
      manager.attach(conv.id, BackgroundTaskId.from(1), makeRunningCommand());
      await check(th, manager, conv);
    } finally {
      manager.killAll();
      await th.cleanup();
    }
  });
}

async function queueShell(th: TestHarness, conv: Conversation) {
  await runTurn(th, conv, [
    toolMessage("bash", { command: "echo queued", background: true }),
    textMessage("queued"),
    textMessage("noted"),
  ]);
  const task = await boardTask(th, conv.id);
  return { id: task.id, durableId: durableTaskIdOf(task.id) };
}

for (const timing of ["before", "during"] as const) {
  test(`queued launch throwing ${timing} the durable wait reports the error once`, async () => {
    await withQueuedTask(async (th, manager, conv) => {
      const waiting = Promise.withResolvers<void>();
      const acquire = manager.acquire.bind(manager);
      manager.acquire = (...args) => {
        const pending = acquire(...args);
        waiting.resolve();
        return pending;
      };
      const enqueue = manager.enqueueQueued.bind(manager);
      manager.enqueueQueued = (cid, id) => {
        const pending = enqueue(cid, id, () => {
          throw new Error("injected launch error");
        });
        if (timing === "before") manager.delete(cid, BackgroundTaskId.from(1), false);
        return pending;
      };
      const ended: string[] = [];
      manager.setTransitionHook((_, event) => {
        if (event.kind === "ended") ended.push(event.status);
      });
      const { id, durableId } = await queueShell(th, conv);
      if (timing === "during") {
        await waiting.promise;
        manager.delete(conv.id, BackgroundTaskId.from(1), false);
      }
      await th.harness.waitForTask(durableId, BACKGROUND_CONTEXT);
      const record = await taskRecord(th, conv.id, id);
      assert.equal(record?.status, "failed", JSON.stringify(record));
      assert.equal(record.error, "injected launch error");
      assert.equal(record.cancelReason, undefined);
      assert.equal(record.logPath, undefined);
      assert.ok(record.endedAt !== undefined);
      assert.deepEqual(ended, ["failed"]);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const notices = (await conversationEntries(conv)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      );
      assert.equal(notices.length, 1);
      assert.deepEqual(notices[0]?.data, {
        taskId: id,
        command: "echo queued",
        status: "failed",
        error: "injected launch error",
      });
      assert.match(JSON.stringify(notices[0]?.model), /injected launch error/);
    });
  });
}

for (const [code, message, status] of [
  [7, undefined, "failed"],
  ["spawn_error", "cannot start", "failed"],
  ["timeout", "timeout:5", "timed_out"],
] as const) {
  test(`queued command reports ${status} for ${code} after promotion`, async () => {
    await withQueuedTask(async (th, manager, conv) => {
      th.env.exec = async () =>
        typeof code === "number" ? ok({ exitCode: code }) : err(new ExecutionError(code, message));
      const { id, durableId } = await queueShell(th, conv);
      manager.delete(conv.id, BackgroundTaskId.from(1), false);
      await th.harness.waitForTask(durableId, BACKGROUND_CONTEXT);
      const record = await taskRecord(th, conv.id, id);
      assert.equal(record?.status, status);
      assert.equal(record.error, message);
      assert.equal(record.exitCode, typeof code === "number" ? code : undefined);
      assert.equal(record.cancelReason, undefined);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok(await hasNotification(conv));
    });
  });
}

test("a late tool kill cannot replace a settled command while its log is closing", async () => {
  await withQueuedTask(async (th, manager, conv) => {
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finish = manager.finishLog.bind(manager);
    manager.finishLog = async (...args) => {
      closing.resolve();
      await release.promise;
      await finish(...args);
    };
    const ended: string[] = [];
    manager.setTransitionHook((_, event) => {
      if (event.kind === "ended") ended.push(event.status);
    });
    const { id } = await queueShell(th, conv);
    manager.delete(conv.id, BackgroundTaskId.from(1), false);
    await closing.promise;
    const task = await taskRecord(th, conv.id, id);
    assert.ok(task);
    const result = await killConversationTask(
      manager,
      conv.id,
      task,
      "tool",
      {
        commit: (change, ctx) => th.harness.commit(change, ctx),
        snapshot: (token, cid, key, ctx) => th.harness.snapshot(token, cid, key, ctx),
        waitForTask: (id, ctx) => {
          release.resolve();
          return th.harness.waitForTask(id, ctx);
        },
        now: Date.now,
      },
      BACKGROUND_CONTEXT,
    );
    assert.equal(result.status, "completed");
    assert.deepEqual(ended, ["completed"]);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(await hasNotification(conv));
  });
});

test("closing the host leaves a queued task for recovery without starting or cancelling it", async () => {
  await withQueuedTask(async (th, manager, conv) => {
    const ended: string[] = [];
    manager.setTransitionHook((_, event) => {
      if (event.kind === "ended") ended.push(event.status);
    });
    const { id } = await queueShell(th, conv);
    await th.harness.close(BACKGROUND_CONTEXT);
    manager.delete(conv.id, BackgroundTaskId.from(1), false);
    assert.equal(manager.get(conv.id, id), undefined);
    assert.equal(manager.hasPendingWork(), false);
    assert.deepEqual(ended, []);
  });
});

test("aborting a queued durable task discards its log reservation without starting it", async () => {
  await withQueuedTask(async (th, manager, conv) => {
    let started = false;
    th.env.exec = async () => {
      started = true;
      return ok({ exitCode: 0 });
    };
    const { id, durableId } = await queueShell(th, conv);
    await th.harness.abortTask(durableId, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(durableId, BACKGROUND_CONTEXT);
    manager.delete(conv.id, BackgroundTaskId.from(1), false);
    const record = await taskRecord(th, conv.id, id);
    assert.equal(record?.status, "cancelled");
    assert.equal(record.cancelReason, "abort");
    assert.equal(record.logPath, undefined);
    assert.equal(started, false);
    assert.equal(await hasNotification(conv), false);
  });
});
