import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import {
  ExecutionError,
  err,
  ok,
  type Result,
  type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { PowerShellToolOptions } from "@earendil-works/pi-durable/tools";
import { BackgroundTaskId, TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  createTasksExtension,
  getConversationTask,
  listConversationTasks,
  type TaskLogPath,
  type TasksExtensionOptions,
} from "../src/extensions/tasks/index.ts";
import type { CreateLogStream } from "../src/extensions/tasks/shell-run.ts";
import { conversationEntries, createTestHarness, type TestHarness, waitFor } from "./harness.ts";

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

export function fakeEnv(dir: string): { env: NodeExecutionEnv; spawned: string[] } {
  const env = new NodeExecutionEnv({ cwd: dir });
  return { env, spawned: installFakeShell(env) };
}

type TaskHarness = TestHarness & { readonly logPath?: TaskLogPath };

type TaskHarnessOptions = {
  readonly backgroundAfterMs?: number;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly maxLogBytes?: number;
  readonly powerShell?: boolean | PowerShellToolOptions;
  readonly shellEnvironment?: TasksExtensionOptions["shellEnvironment"];
  readonly logPath?: TaskLogPath;
  readonly env?: NodeExecutionEnv;
  readonly storage?: MemoryStorage;
  readonly closing?: AbortSignal;
  readonly createLogStream?: CreateLogStream;
};

export async function taskHarness(
  dir: string,
  options: TaskHarnessOptions = {},
): Promise<{
  th: TestHarness & { logPath: TaskLogPath };
  spawned: string[];
  logPath: TaskLogPath;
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
    ...(options.shellEnvironment === undefined
      ? {}
      : { shellEnvironment: options.shellEnvironment }),
    ...(options.closing === undefined ? {} : { closing: options.closing }),
    ...(options.createLogStream === undefined ? {} : { createLogStream: options.createLogStream }),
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
  return { th: { ...th, logPath }, spawned, logPath };
}

export async function taskRecord(
  th: TaskHarness,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
): Promise<BackgroundTaskRecord | undefined> {
  return getConversationTask(th.harness, conversationId, taskId, BACKGROUND_CONTEXT, th.logPath);
}

export async function waitForRecord(
  th: TaskHarness,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  status: BackgroundTaskRecord["status"],
  timeoutMs?: number,
): Promise<BackgroundTaskRecord> {
  let record: BackgroundTaskRecord | undefined;
  await waitFor(
    async () => {
      record = await taskRecord(th, conversationId, taskId);
      return record?.status === status;
    },
    `task ${taskId} to be ${status}`,
    ...(timeoutMs === undefined ? [] : [timeoutMs]),
  );
  assert.ok(record);
  return record;
}

export function taskIdFromText(text: string): BackgroundTaskId {
  const match = /task-[1-9][0-9]*/.exec(text);
  assert.ok(match, `expected a task ID in: ${text}`);
  return BackgroundTaskId.parse(match[0]);
}

export async function boardRecords(
  th: TaskHarness,
  conversationId: ConversationId,
): Promise<BackgroundTaskRecord[]> {
  return listConversationTasks(th.harness, conversationId, BACKGROUND_CONTEXT, false, th.logPath);
}

export async function boardTask(
  th: TaskHarness,
  conversationId: ConversationId,
  index = 0,
): Promise<BackgroundTaskRecord> {
  const records = await boardRecords(th, conversationId);
  const record = records[index];
  assert.ok(record, `expected task at index ${index} on conversation ${conversationId}`);
  return record;
}

export async function releaseCommand(dir: string, gate: string): Promise<void> {
  await writeFile(join(dir, gate), "");
}

export async function hasNotification(conversation: Conversation): Promise<boolean> {
  return (await conversationEntries(conversation)).some(
    (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
  );
}

export async function notificationOf(conversation: Conversation): Promise<EntryRecord | undefined> {
  return (await conversationEntries(conversation)).find(
    (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
  );
}

export async function rawShellTasks(th: TestHarness, conversationId: ConversationId) {
  return th.harness.commit(async (tx) => {
    const query = { conversationId, kind: BACKGROUND_SHELL_TASK_NAME };
    let page = await tx.scanTasks(query, 256);
    const tasks = [...page.items];
    while (page.next) {
      page = await tx.scanTasks(query, 256, page.next);
      tasks.push(...page.items);
    }
    return tasks;
  }, BACKGROUND_CONTEXT);
}
