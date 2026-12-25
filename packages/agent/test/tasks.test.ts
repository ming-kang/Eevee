import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  type EntryRecord,
  LiveDoc,
} from "@earendil-works/pi-durable";
import {
  ExecutionError,
  err,
  ok,
  type Result,
  type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { PowerShellToolOptions } from "@earendil-works/pi-durable/tools";
import {
  BackgroundTaskId,
  type ShellToolDetails,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import { createCachedCompactionExtension } from "../src/extensions/cached-compaction/index.ts";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import {
  abortActiveBackgroundTasks,
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  backgroundTaskRecordFromTask,
  createTasksExtension,
  durableTaskIdOf,
  getConversationTask,
  killConversationTask,
  listConversationTasks,
  readTaskOutput,
  runningTasksNote,
  ShellTaskCountsDoc,
  TaskLogUnavailableError,
  type TasksExtensionOptions,
} from "../src/extensions/tasks/index.ts";
import {
  conversationEntries,
  createTestHarness,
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
    const joined = Array.isArray(command) ? command.join(" ") : (command as string);
    spawned.push(joined);
    const emit = (chunk: string) => opts?.onOutput?.(chunk, context, { stream: "stdout" });
    const signal = context.abortSignal;
    const aborted = new Promise<"aborted">((resolve) => {
      if (signal?.aborted) resolve("aborted");
      else signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    const abortedResult = (): Result<ShellExecResult, ExecutionError> =>
      err(new ExecutionError("aborted", "aborted"));
    let script: string;
    if (Array.isArray(command)) {
      const commandIndex = command.indexOf("-Command");
      if (commandIndex >= 0) {
        const program = command[0] ?? "";
        const lower = program.toLowerCase();
        if (lower.includes("pwsh") || lower.includes("powershell")) {
          return Promise.resolve(err(new ExecutionError("spawn_error", "PowerShell unavailable")));
        }
        let full = command[commandIndex + 1] ?? "";
        if (full.startsWith("try {")) full = full.slice(full.indexOf("\n") + 1);
        script = full;
      } else {
        script = command.slice(1).join(" ");
      }
    } else {
      script = joined;
    }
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
        const gate = segment.match(/^wait-for\s+(\S+)$/)?.[1];
        if (gate !== undefined) {
          while (!existsSync(join(env.cwd, gate))) {
            if (signal?.aborted) return abortedResult();
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
          continue;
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

type TaskHarnessOptions = {
  readonly backgroundAfterMs?: number;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly maxLogBytes?: number;
  readonly powerShell?: boolean | PowerShellToolOptions;
  readonly extraEnv?: () => Record<string, string> | undefined;
  readonly logPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly env?: NodeExecutionEnv;
  readonly storage?: MemoryStorage;
};

async function taskHarness(
  dir: string,
  options: TaskHarnessOptions = {},
): Promise<{
  th: TestHarness;
  spawned: string[];
  logPath: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
}> {
  const { env, spawned } =
    options.env === undefined ? fakeEnv(dir) : { env: options.env, spawned: [] };
  const logPath =
    options.logPath ?? ((conversationId, taskId) => join(dir, `${conversationId}-${taskId}.log`));
  let th!: TestHarness;
  const extensionOptions: TasksExtensionOptions = {
    backgroundAfterMs: options.backgroundAfterMs ?? 30_000,
    logPath,
    getHarness: () => th.harness,
    ...(options.maxActivePerConversation === undefined
      ? {}
      : { maxActivePerConversation: options.maxActivePerConversation }),
    ...(options.maxActiveTotal === undefined ? {} : { maxActiveTotal: options.maxActiveTotal }),
    ...(options.maxLogBytes === undefined ? {} : { maxLogBytes: options.maxLogBytes }),
    ...(options.powerShell === undefined ? {} : { powerShell: options.powerShell }),
    ...(options.extraEnv === undefined ? {} : { env: options.extraEnv }),
  };
  th = await createTestHarness({
    env,
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    extensions: [
      createCodingToolsExtension(
        options.powerShell === undefined ? {} : { powerShell: options.powerShell },
      ),
      createTasksExtension(extensionOptions),
    ],
  });
  return { th, spawned, logPath };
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

async function releaseCommand(dir: string, gate: string): Promise<void> {
  await writeFile(join(dir, gate), "");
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

test("foreground bash under backgroundAfterMs completes inline without a notification", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 60_000 });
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
      assert.equal(await hasNotification(conversation), false);
      assert.equal(th.faux.state.callCount, 2);
    } finally {
      await th.cleanup();
    }
  });
});

test("pure foreground bash without backgroundAfterMs delegates to the base shell tool", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 0 });
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", { command: "echo base-output" }),
        textMessage("done"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      assert.ok(resultText(bash).includes("base-output"));
      assert.equal(
        (await listConversationTasks(th.harness, conversation.id, BACKGROUND_CONTEXT)).length,
        0,
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("bash background:true returns a taskId, then wakes the conversation on completion", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", { command: "wait-for gate && echo bg-output", background: true }),
        textMessage("started"),
        textMessage("task noted"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      const id = taskIdFromText(resultText(bash));
      await releaseCommand(dir, "gate");
      const record = await waitForRecord(th, conversation.id, id, "completed");
      assert.equal(record.exitCode, 0);
      assert.equal(record.shell, "bash");
      assert.equal(record.command, "wait-for gate && echo bg-output");
      await waitFor(() => hasNotification(conversation), "task notification entry");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const modelText = JSON.stringify((await notificationOf(conversation))?.model ?? []);
      assert.ok(modelText.includes("bg-output"), modelText);
      assert.ok(modelText.includes(id), modelText);
      assert.ok((await readTaskOutput(record, {})).text.includes("bg-output"));
      assert.doesNotMatch(resultText(bash), /tasks\(/);
      assert.doesNotMatch(modelText, /tasks\(/);
      await waitFor(() => th.faux.state.callCount === 3, "notification wake turn");
      assert.equal(th.faux.state.callCount, 3);
    } finally {
      await th.cleanup();
    }
  });
});

test("shell tool emits typed details for foreground, nonzero, and background results", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 60_000 });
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
      await th.cleanup();
    }
  });
});

test("foreground bash hands off to a background task after backgroundAfterMs", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 30 });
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
      const read = await readTaskOutput(record, {});
      assert.ok(read.text.includes("before-handoff"), read.text);
      assert.ok(read.text.includes("after-handoff"), read.text);
      await waitFor(() => hasNotification(conversation), "task notification entry");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("tasks tool lists, reads incrementally, filters by status and search, and kills by exact ID", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const bg = async (command: string, label: string) => {
        const turn = await runTurn(
          th,
          conversation,
          [
            toolMessage("bash", {
              command: `wait-for ${label} && ${command}`,
              background: true,
            }),
            textMessage(`started ${label}`),
            textMessage(`${label} done`),
          ],
          label,
          { append: true },
        );
        const bash = turn.find((entry) => entry.toolName === "bash");
        assert.ok(bash);
        const calls = th.faux.state.callCount;
        await releaseCommand(dir, label);
        const record = await waitForRecord(
          th,
          conversation.id,
          taskIdFromText(resultText(bash)),
          "completed",
        );
        await waitFor(() => th.faux.state.callCount === calls + 1, `${label} wake turn`);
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
                rec !== undefined && (await readTaskOutput(rec, {})).text.includes("listed-output")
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
      assert.ok((await readTaskOutput(record, {})).text.includes("listed-output"));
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
      await th.cleanup();
    }
  });
});

test("tasks tool reports errors for missing, unknown, and already-ended taskIds", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const started = await runTurn(th, conversation, [
        toolMessage("bash", { command: "wait-for gate && echo quick", background: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      const bash = started.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      const id = taskIdFromText(resultText(bash));
      await releaseCommand(dir, "gate");
      await waitForRecord(th, conversation.id, id, "completed");
      await waitFor(() => hasNotification(conversation), "notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => th.faux.state.callCount === 3, "notification wake turn");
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
      await th.cleanup();
    }
  });
});

test("conversation.abort() spares background tasks; abort({background:true}) kills them", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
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
      assert.equal((await taskRecord(th, conversation.id, id))?.status, "running");
      await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      const record = await waitForRecord(th, conversation.id, id, "cancelled");
      assert.equal(record.cancelReason, "abort");
      assert.ok(record.endedAt !== undefined);
      assert.equal(await hasNotification(conversation), false);
      assert.equal(th.faux.state.callCount, 2);
    } finally {
      await th.cleanup();
    }
  });
});

test("host restart recovers a running task as interrupted and reads finished logs from disk", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPathFn = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    const { env } = fakeEnv(dir);
    const first = await taskHarness(dir, { env, storage, logPath: logPathFn });
    const th1 = first.th;
    const conversation = await th1.createConversation();
    const conversationId = conversation.id;
    await runTurn(th1, conversation, [
      toolMessage("bash", {
        command: `node -e "for (let i = 1; i <= 40; i++) console.log('line-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(16))"`,
        background: true,
      }),
      textMessage("started"),
      textMessage("finished"),
    ]);
    const finishedId = (await boardTask(th1, conversationId, 0)).id;
    const finishedRecord = await waitForRecord(th1, conversationId, finishedId, "completed");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(finishedRecord.logPath && existsSync(finishedRecord.logPath));
    await runTurn(
      th1,
      conversation,
      [toolMessage("bash", { command: "sleep 600", background: true }), textMessage("running it")],
      "again",
      { append: true },
    );
    const interruptedId = (await boardTask(th1, conversationId, 1)).id;
    assert.notEqual(interruptedId, finishedId);
    await waitForRecord(th1, conversationId, interruptedId, "running");
    await th1.harness.close(BACKGROUND_CONTEXT);
    const interruptedLogPath = logPathFn(conversationId, interruptedId);
    await writeFile(interruptedLogPath, "partial log\n");

    const second = await taskHarness(dir, { env, storage, logPath: logPathFn });
    const th2 = second.th;
    try {
      th2.faux.setResponses([textMessage("recovered")]);
      th2.harness.resume();
      const interrupted = await waitForRecord(th2, conversationId, interruptedId, "interrupted");
      assert.match(interrupted.error ?? "", /restarted/);
      assert.equal(interrupted.logPath, interruptedLogPath);

      assert.ok((await readTaskOutput(finishedRecord, {})).text.includes("line-40-"));

      const reopened = await th2.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(reopened);
      await waitFor(() => hasNotification(reopened), "interruption notification");
      const notification = await notificationOf(reopened);
      const data = notification?.data as { status?: string; taskId?: string } | undefined;
      assert.equal(data?.status, "interrupted");
      assert.equal(data?.taskId, interruptedId);
      const notice = JSON.stringify(notification?.model ?? []);
      assert.ok(notice.includes(JSON.stringify(interruptedLogPath).slice(1, -1)), notice);
      assert.ok(notice.includes("12 bytes"), notice);
      assert.equal(await readFile(interruptedLogPath, "utf8"), "partial log\n");
      await reopened.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(th2.faux.state.callCount, 1);

      await rm(finishedRecord.logPath as string, { force: true });
      await assert.rejects(
        readTaskOutput(finishedRecord, {}),
        (error) =>
          error instanceof TaskLogUnavailableError &&
          error.code === "log_unavailable" &&
          error.taskId === finishedId &&
          error.logPath === finishedRecord.logPath,
      );
      const results = await runTurn(
        th2,
        reopened,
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
      await th2.cleanup();
      await th1.cleanup();
    }
  });
});

test("disk log mode writes the task output to a file readable after completion", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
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
      assert.equal(onDisk, "log-line-one\nlog-line-two\n");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("powershell tool runs background tasks and foreground failures surface as errors", async () => {
  await withTempDir(async (dir) => {
    const unavailable = fakeEnv(dir);
    unavailable.env.exec = async () =>
      err(new ExecutionError("spawn_error", "PowerShell unavailable"));
    const failing = await taskHarness(dir, {
      backgroundAfterMs: 60_000,
      powerShell: true,
      env: unavailable.env,
    });
    try {
      const conv = await failing.th.createConversation();
      const results = await runTurn(failing.th, conv, [
        toolMessage("powershell", { command: "Write-Output nope" }),
        textMessage("ok"),
      ]);
      const ps = results.find((entry) => entry.toolName === "powershell");
      assert.ok(ps);
      assert.equal(ps.isError, true);
      assert.match(resultText(ps), /PowerShell unavailable/i);
    } finally {
      await failing.th.cleanup();
    }

    const { env } = fakeEnv(dir);
    const okHarness = await taskHarness(dir, {
      powerShell: { programs: [process.execPath] },
      env,
    });
    try {
      const conversation = await okHarness.th.createConversation();
      await runTurn(okHarness.th, conversation, [
        toolMessage("powershell", { command: "console.log('ps-bg-hello')", background: true }),
        textMessage("started ps"),
        textMessage("noted ps"),
      ]);
      const record = await waitForRecord(
        okHarness.th,
        conversation.id,
        (await boardTask(okHarness.th, conversation.id)).id,
        "completed",
      );
      assert.equal(record.shell, "powershell");
      assert.equal(record.exitCode, 0);
      await waitFor(() => hasNotification(conversation), "ps notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok((await readTaskOutput(record, {})).text.includes("ps-bg-hello"));
    } finally {
      await okHarness.th.cleanup();
    }
  });
});

test("background:true immediate spawn failure surfaces as a failed task with error notification", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
    env.exec = async () => err(new ExecutionError("spawn_error", "immediate spawn failure"));
    const { th } = await taskHarness(dir, { env });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", { command: "bad-cmd", background: true }),
        textMessage("handled"),
      ]);
      const record = await waitForRecord(
        th,
        conversation.id,
        (await boardTask(th, conversation.id)).id,
        "failed",
      );
      assert.match(record.error ?? "", /immediate spawn failure/);
      await waitFor(() => hasNotification(conversation), "failure notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("slots enforce admission limits, queued tasks promote, and killing queued tasks never spawns them", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, {
      maxActivePerConversation: 2,
      maxActiveTotal: 3,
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
      const queuedConv1 = bashResults[2];
      assert.ok(queuedConv1);
      const [c1First, c1Second, c1Third] = await boardRecords(th, conv1.id);
      assert.ok(c1First && c1Second && c1Third);
      assert.equal(new Set([c1First.id, c1Second.id, c1Third.id]).size, 3);
      assert.match(
        resultText(queuedConv1),
        new RegExp(`queued background task ${c1Third.id}`, "i"),
      );
      await waitForRecord(th, conv1.id, c1First.id, "running");
      await waitForRecord(th, conv1.id, c1Second.id, "running");
      await waitForRecord(th, conv1.id, c1Third.id, "queued");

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
      await waitForRecord(th, conv2.id, c2First.id, "running");
      await waitForRecord(th, conv2.id, c2Second.id, "queued");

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
      assert.equal((await readTaskOutput(cancelledQueued, {})).totalBytes, 0);
      assert.equal(cancelledQueued.logPath, undefined);

      th.faux.appendResponses([
        textMessage("noted user cancel"),
        textMessage("conv2 noted promoted"),
      ]);
      const queuedThird = await waitForRecord(th, conv2.id, c2Third.id, "queued");
      const killRes = await killConversationTask(
        th.harness,
        conv2.id,
        queuedThird.id,
        "user",
        BACKGROUND_CONTEXT,
      );
      assert.equal(killRes.status, "cancelled");
      assert.equal(killRes.record?.cancelReason, "user");
      await waitFor(() => hasNotification(conv2), "user-cancelled queued task notification");

      const firstKill = await killConversationTask(
        th.harness,
        conv1.id,
        c1First.id,
        "tool",
        BACKGROUND_CONTEXT,
      );
      assert.equal(firstKill.status, "cancelled");
      const promotedConv2 = await waitForRecord(th, conv2.id, c2Second.id, "completed");
      assert.equal(promotedConv2.exitCode, 0);
      assert.ok((await readTaskOutput(promotedConv2, {})).text.includes("promoted-conv2"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        spawned.some((c) => c.includes("promoted-conv1") || c.includes("NEVER_SPAWN_USER")),
        false,
        `queued cancelled tasks must never spawn: ${JSON.stringify(spawned)}`,
      );
      await conv1.waitForIdle(BACKGROUND_CONTEXT);
      await conv2.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("log truncation caps raw bytes and log write failures surface in the notice", async () => {
  await withTempDir(async (dir) => {
    const truncated = await taskHarness(dir, { maxLogBytes: 32 });
    try {
      const conv = await truncated.th.createConversation();
      await runTurn(truncated.th, conv, [
        toolMessage("bash", { command: `echo first-${"a".repeat(80)}`, background: true }),
        textMessage("s"),
        textMessage("n"),
      ]);
      const rec = await waitForRecord(
        truncated.th,
        conv.id,
        (await boardTask(truncated.th, conv.id)).id,
        "completed",
      );
      assert.equal(rec.logTruncated, true);
      const bytes = await readFile(rec.logPath as string);
      assert.ok(bytes.length <= 32, `log length ${bytes.length}`);
      assert.ok(!bytes.toString("utf8").includes("[output truncated"));
      assert.ok((await readTaskOutput(rec, {})).text.includes("first-"));
      await conv.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await truncated.th.cleanup();
    }

    const blockingFile = join(dir, "not-a-dir");
    await writeFile(blockingFile, "x");
    const failing = await taskHarness(dir, {
      logPath: (convId, taskId) => join(blockingFile, `${convId}-${taskId}.log`),
    });
    try {
      const conv = await failing.th.createConversation();
      await runTurn(failing.th, conv, [
        toolMessage("bash", { command: "echo log-error-ok", background: true }),
        textMessage("s"),
        textMessage("n"),
      ]);
      const rec = await waitForRecord(
        failing.th,
        conv.id,
        (await boardTask(failing.th, conv.id)).id,
        "completed",
      );
      assert.ok(rec.logError !== undefined && rec.logError.length > 0);
      await waitFor(() => hasNotification(conv), "log error notification");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const note = await notificationOf(conv);
      assert.ok(JSON.stringify(note?.model ?? []).includes("log write failed"));
    } finally {
      await failing.th.cleanup();
    }
  });
});

test("a compaction checkpoint lists background tasks still running", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const captured: Array<{ messages: readonly unknown[] }> = [];
    const logPath = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    let th!: TestHarness;
    th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ logPath, getHarness: () => th.harness }),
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
      const started = await runTurn(th, conv, undefined, "start bg");
      const id = taskIdFromText(resultText(started.find((e) => e.toolName === "bash") as never));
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
      await th.cleanup();
    }
  });
});

test("aborting a queued durable task cancels it without starting the command", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, { maxActiveTotal: 1 });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", background: true }),
        textMessage("blocker"),
      ]);
      await waitForRecord(th, conv.id, (await boardTask(th, conv.id, 0)).id, "running");
      await runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "echo queued-never", background: true }),
          textMessage("queued"),
        ],
        "queue",
        { append: true },
      );
      const queued = await boardTask(th, conv.id, 1);
      await waitForRecord(th, conv.id, queued.id, "queued");
      await th.harness.abortTask(durableTaskIdOf(queued.id), BACKGROUND_CONTEXT);
      const record = await waitForRecord(th, conv.id, queued.id, "cancelled");
      assert.equal(record.cancelReason, "abort");
      assert.equal(record.logPath, undefined);
      assert.equal(
        spawned.some((command) => command.includes("echo queued-never")),
        false,
      );
      assert.equal(await hasNotification(conv), false);
    } finally {
      await th.cleanup();
    }
  });
});

test("restart keeps a queued task queued and runs it after the interrupted holder is settled", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPath = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    const { env } = fakeEnv(dir);
    const first = await taskHarness(dir, { env, storage, logPath, maxActiveTotal: 1 });
    const conv = await first.th.createConversation();
    const conversationId = conv.id;
    await runTurn(first.th, conv, [
      toolMessage("bash", { command: "sleep 60", background: true }),
      textMessage("blocker"),
    ]);
    const holder = await boardTask(first.th, conversationId, 0);
    await waitForRecord(first.th, conversationId, holder.id, "running");
    await runTurn(
      first.th,
      conv,
      [
        toolMessage("bash", { command: "echo queued-after-restart", background: true }),
        textMessage("queued"),
      ],
      "queue",
      { append: true },
    );
    const queued = await boardTask(first.th, conversationId, 1);
    await waitForRecord(first.th, conversationId, queued.id, "queued");
    await first.th.harness.close(BACKGROUND_CONTEXT);

    const second = await taskHarness(dir, { env, storage, logPath, maxActiveTotal: 1 });
    try {
      second.th.faux.setResponses([textMessage("note1"), textMessage("note2")]);
      second.th.harness.resume();
      await waitForRecord(second.th, conversationId, holder.id, "interrupted");
      const completed = await waitForRecord(second.th, conversationId, queued.id, "completed");
      assert.equal(completed.exitCode, 0);
      assert.ok((await readTaskOutput(completed, {})).text.includes("queued-after-restart"));
    } finally {
      await second.th.cleanup();
      await first.th.cleanup();
    }
  });
});

test("a foreground command keeps running in the foreground when no background slot is free", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, {
      backgroundAfterMs: 25,
      maxActivePerConversation: 1,
      maxActiveTotal: 1,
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
      const fg = results.find((entry) => resultText(entry).includes("fg-finished-ok"));
      assert.ok(fg, JSON.stringify(results.map(resultText)));
      assert.equal(fg.isError, false);
      assert.ok(fg.diagnostics?.some((d) => d.code === "background_handoff_skipped"));
      const records = await boardRecords(th, conv.id);
      assert.deepEqual(
        records.map((record) => record.command),
        ["sleep 60"],
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("stopping the conversation aborts a running foreground command", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      th.faux.setResponses([toolMessage("bash", { command: "sleep 60" })]);
      await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
      await waitFor(() => spawned.length === 1, "foreground spawn");
      assert.deepEqual(await boardRecords(th, conv.id), []);
      await conv.abort(BACKGROUND_CONTEXT);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const bash = (await toolResults(conv)).find((entry) => entry.toolName === "bash");
      assert.equal(bash?.isError, true);
      assert.deepEqual(await boardRecords(th, conv.id), []);
    } finally {
      await th.cleanup();
    }
  });
});

test("a failing foreground command is not a background task and counts no failure", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "exit 3" }),
        textMessage("saw the failure"),
      ]);
      assert.deepEqual(await boardRecords(th, conv.id), []);
      const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(counts?.failedTasks ?? 0, 0);
    } finally {
      await th.cleanup();
    }
  });
});

test("commands finishing around the handoff deadline always report success exactly once", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 30 });
    try {
      for (let round = 0; round < 40; round += 1) {
        const conv = await th.createConversation();
        const marker = `edge-${round}`;
        const results = await runTurn(
          th,
          conv,
          [
            toolMessage("bash", {
              command: `node -e "setTimeout(() => console.log('${marker}'), ${15 + (round % 20)})"`,
            }),
            textMessage("turn"),
            textMessage("noted"),
          ],
          "go",
        );
        const bash = results.find((entry) => entry.toolName === "bash");
        assert.ok(bash);
        assert.equal(bash.isError, false, resultText(bash));
        const [record] = await boardRecords(th, conv.id);
        if (record === undefined) {
          assert.ok(resultText(bash).includes(marker), resultText(bash));
          assert.equal(await hasNotification(conv), false);
          continue;
        }
        const finished = await waitForRecord(th, conv.id, record.id, "completed");
        assert.equal((await readTaskOutput(finished, {})).text, `${marker}\n`);
        await waitFor(() => hasNotification(conv), "handoff notification");
        await conv.waitForIdle(BACKGROUND_CONTEXT);
      }
    } finally {
      await th.cleanup();
    }
  });
});

test("truncated foreground output keeps a complete log and small output leaves none", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      const results = await runTurn(th, conv, [
        toolMessage("bash", {
          command: `node -e "for (let i = 0; i < 3000; i++) console.log('row-' + i)"`,
        }),
        toolMessage("bash", { command: "echo small" }),
        textMessage("done"),
      ]);
      const large = results.find((entry) => resultText(entry).includes("row-2999"));
      const path = (large?.details as ShellToolDetails | undefined)?.spillPath;
      assert.ok(path, JSON.stringify(large?.details));
      assert.ok(resultText(large as never).includes(path));
      const log = await readFile(path, "utf8");
      assert.ok(log.startsWith("row-0\n") && log.endsWith("row-2999\n"));
      assert.deepEqual(
        (await readdir(dir)).filter((name) => name.endsWith(".log")),
        [basename(path)],
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("foreground output streams while the command is still running", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      th.faux.setResponses([toolMessage("bash", { command: "echo live-line && sleep 60" })]);
      await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
      await waitFor(
        async () =>
          JSON.stringify(
            (await th.harness.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT)) ?? {},
          ).includes("live-line\\n"),
        "live output",
      );
      await conv.abort(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("a handed-off command survives stopping the turn and can be killed with its reason", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 25 });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo early && sleep 60" }),
        textMessage("moved"),
      ]);
      const { id } = await boardTask(th, conv.id);
      await conv.abort(BACKGROUND_CONTEXT);
      assert.equal((await taskRecord(th, conv.id, id))?.status, "running");
      const { record } = await killConversationTask(
        th.harness,
        conv.id,
        id,
        "tool",
        BACKGROUND_CONTEXT,
      );
      assert.equal(record?.cancelReason, "tool");
      assert.equal(await readFile(record?.logPath as string, "utf8"), "early\n");
    } finally {
      await th.cleanup();
    }
  });
});

test("a handed-off command reports interrupted after a restart instead of running again", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const { env, spawned } = fakeEnv(dir);
    const first = await taskHarness(dir, { env, storage, backgroundAfterMs: 25 });
    const conv = await first.th.createConversation();
    await runTurn(first.th, conv, [
      toolMessage("bash", { command: "echo early && sleep 60" }),
      textMessage("moved"),
    ]);
    const { id } = await boardTask(first.th, conv.id);
    await first.th.harness.close(BACKGROUND_CONTEXT);
    const second = await taskHarness(dir, { env, storage, backgroundAfterMs: 25 });
    try {
      second.th.faux.setResponses([textMessage("noted")]);
      second.th.harness.resume();
      await waitForRecord(second.th, conv.id, id, "interrupted");
      assert.equal(spawned.length, 1);
    } finally {
      await second.th.cleanup();
      await first.th.cleanup();
    }
  });
});

test("projects shutting down together keep their own cancel reasons", async () => {
  await withTempDir(async (dir) => {
    const harnesses = await Promise.all(
      ["a", "b"].map((name) =>
        taskHarness(dir, { logPath: (conv, task) => join(dir, name, `${conv}-${task}.log`) }),
      ),
    );
    try {
      const started = await Promise.all(
        harnesses.map(async ({ th }) => {
          const conv = await th.createConversation();
          await runTurn(th, conv, [
            toolMessage("bash", { command: "sleep 60", background: true }),
            textMessage("started"),
          ]);
          const { id } = await boardTask(th, conv.id);
          await waitForRecord(th, conv.id, id, "running");
          th.faux.setResponses([textMessage("noted")]);
          return { th, conv, id };
        }),
      );
      assert.equal(started[0]?.id, started[1]?.id);
      await Promise.all(
        started.map(({ th }) =>
          abortActiveBackgroundTasks(th.harness, "shutdown", BACKGROUND_CONTEXT),
        ),
      );
      for (const { th, conv, id } of started) {
        const record = await taskRecord(th, conv.id, id);
        assert.equal(record?.cancelReason, "shutdown");
      }
    } finally {
      for (const { th } of harnesses) await th.cleanup();
    }
  });
});

test("a task that reports its log path already has a readable log", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      const missing: string[] = [];
      const observation = th.harness.observeCommits({
        advance: ({ changes }) => {
          for (const change of changes) {
            if (change.type !== "task" || change.value.kind !== BACKGROUND_SHELL_TASK_NAME)
              continue;
            const { logPath } = backgroundTaskRecordFromTask(change.value);
            if (logPath !== undefined && !existsSync(logPath)) missing.push(logPath);
          }
        },
        end: () => {},
      });
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo ready", background: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      await waitForRecord(th, conv.id, (await boardTask(th, conv.id)).id, "completed");
      observation.detach();
      assert.deepEqual(missing, []);
    } finally {
      await th.cleanup();
    }
  });
});
