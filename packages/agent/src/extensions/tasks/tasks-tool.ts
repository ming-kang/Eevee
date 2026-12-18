import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  type ConversationDocFamilyToken,
  type ConversationId,
  type DocumentReader,
  defineTool,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type Tx,
} from "@earendil-works/pi-durable";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  BackgroundTaskRecordSchema,
  TASK_FILTER_MAX_CONTEXT_LINES,
  type TaskListStatusFilter,
  type TaskReadMode,
} from "@eevee/protocol";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { errorMessage } from "../../shared/guards.ts";
import { formatSize } from "../../shared/truncate.ts";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  describeTaskOutcome,
  durableTaskIdOf,
  getConversationTask,
  isOwnedBackgroundShellTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  listConversationTasks,
  TASKS_TOOL_NAME,
  TaskRecordDoc,
  TasksBoardDoc,
} from "./docs.ts";
import {
  MAX_FILTER_SCAN_BYTES,
  TASK_READ_DEFAULT_BYTES,
  TASK_READ_MAX_BYTES,
  TASK_READ_MIN_BYTES,
  TaskLogUnavailableError,
} from "./output.ts";
import type { TaskKillReason, TaskManager } from "./runner.ts";
import { endTaskInTx } from "./task-def.ts";

const DEFAULT_LIST_FINISHED_LIMIT = 5;
const MAX_LIST_FINISHED_LIMIT = 100;

type TasksToolArgs = {
  readonly action: "list" | "read" | "kill";
  readonly taskId?: string;
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
};

export type KillConversationTaskOperations = {
  readonly commit: <T>(change: (tx: Tx) => T | Promise<T>, context: Context) => Promise<T>;
  readonly snapshot: (
    token: ConversationDocFamilyToken<BackgroundTaskRecord, BackgroundTaskRecord | null>,
    conversationId: ConversationId,
    key: string,
    context: Context,
  ) => Promise<Readonly<BackgroundTaskRecord> | undefined>;
  readonly waitForTask: (id: TaskId, context: Context) => Promise<unknown>;
  readonly abortTask?: (id: TaskId, context: Context) => Promise<unknown>;
  readonly now: () => number;
};

type KillConversationTaskResult = {
  readonly status: BackgroundTaskStatus;
  readonly record: BackgroundTaskRecord | undefined;
};

export function textResult(text: string, isError = false): ToolExecutionResult {
  return {
    output: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function formatTaskSummaryLine(record: BackgroundTaskRecord): string {
  return `- ${record.id} [${describeTaskOutcome(record)}]: ${record.command}`;
}

export async function runningTasksNote(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<string | undefined> {
  const running = (await listConversationTasks(reader, conversationId, context)).filter((record) =>
    isTaskActiveStatus(record.status),
  );
  if (running.length === 0) return undefined;
  return [
    "Background tasks still running; do not restart them:",
    ...running.map(formatTaskSummaryLine),
  ].join("\n");
}

function clampFinishedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) {
    return DEFAULT_LIST_FINISHED_LIMIT;
  }
  return Math.min(MAX_LIST_FINISHED_LIMIT, Math.floor(limit));
}

function listTasksResult(
  records: readonly BackgroundTaskRecord[],
  statusFilter: "all" | "active" | "finished",
  rawLimit: number | undefined,
): ToolExecutionResult {
  const finishedLimit = clampFinishedLimit(rawLimit);
  const active = records.filter((record) => isTaskActiveStatus(record.status));
  const finished = records.filter((record) => isTaskTerminalStatus(record.status));
  const shownFinished = finishedLimit === 0 ? [] : finished.slice(-finishedLimit);
  const shown =
    statusFilter === "active"
      ? active
      : statusFilter === "finished"
        ? shownFinished
        : [...active, ...shownFinished];
  const omittedFinished = statusFilter === "active" ? 0 : finished.length - shownFinished.length;

  let text: string;
  if (shown.length === 0) {
    text =
      statusFilter === "active" && finished.length > 0
        ? `No active background tasks (${finished.length} finished).`
        : "No background tasks.";
  } else {
    const summary =
      omittedFinished > 0
        ? ` (${shown.length} shown; ${omittedFinished} older finished omitted)`
        : ` (${shown.length})`;
    text =
      `Background tasks${summary}:\n` +
      shown
        .map((record) => `${record.id}\t${describeTaskOutcome(record)}\t${record.command}`)
        .join("\n");
  }
  return {
    output: [{ type: "text", text }],
    structuredOutput: {
      tasks: shown,
      ...(omittedFinished > 0 ? { omittedFinished } : {}),
    },
  };
}

async function readTaskResult(
  manager: TaskManager,
  conversationId: ConversationId,
  record: BackgroundTaskRecord,
  args: TasksToolArgs,
): Promise<ToolExecutionResult> {
  let slice: Awaited<ReturnType<TaskManager["readOutput"]>>;
  try {
    slice = await manager.readOutput(conversationId, record.id, record, {
      ...(args.mode === undefined ? {} : { mode: args.mode }),
      ...(args.bytes === undefined ? {} : { bytes: args.bytes }),
      ...(args.sinceBytes === undefined ? {} : { sinceBytes: args.sinceBytes }),
      ...(args.endByte === undefined ? {} : { endByte: args.endByte }),
      ...(args.filter === undefined ? {} : { filter: args.filter }),
      ...(args.contextLines === undefined ? {} : { contextLines: args.contextLines }),
    });
  } catch (error) {
    if (error instanceof TaskLogUnavailableError) {
      return {
        output: [{ type: "text", text: error.message }],
        isError: true,
        diagnostics: [{ severity: "error", code: "log_unavailable", message: error.message }],
      };
    }
    return textResult(errorMessage(error), true);
  }

  const lines = [`task ${record.id} — ${describeTaskOutcome(record)}`];
  if (record.logError !== undefined) lines.push(`Log warning: ${record.logError}`);
  if (record.logTruncated === true) {
    lines.push("Note: full output log was truncated at the size limit.");
  }
  if (args.filter !== undefined && args.filter !== "") {
    lines.push(
      `matched ${slice.matchedLines ?? 0} of ${slice.totalMatchedLines ?? 0} lines in bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}` +
        (slice.scanTruncated ? ` (scan capped at ${formatSize(MAX_FILTER_SCAN_BYTES)})` : ""),
      slice.text === "" ? "(no matching lines)" : slice.text,
    );
  } else if (slice.totalBytes === 0) {
    lines.push("(no output recorded)");
  } else {
    lines.push(
      `bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}` +
        (slice.truncated ? " (truncated)" : ""),
      slice.text === "" ? "(empty)" : slice.text,
    );
  }
  lines.push(`next sinceBytes: ${slice.endByte}`);
  return {
    output: [{ type: "text", text: lines.join("\n") }],
    structuredOutput: {
      taskId: record.id,
      status: record.status,
      output: slice.text,
      fromByte: slice.fromByte,
      endByte: slice.endByte,
      totalBytes: slice.totalBytes,
      truncated: slice.truncated,
      sinceBytes: slice.endByte,
      ...(slice.matchedLines === undefined ? {} : { matchedLines: slice.matchedLines }),
      ...(slice.totalMatchedLines === undefined
        ? {}
        : { totalMatchedLines: slice.totalMatchedLines }),
      ...(slice.scanTruncated === undefined ? {} : { scanTruncated: slice.scanTruncated }),
      ...(record.logPath === undefined ? {} : { logPath: record.logPath }),
      ...(record.lastOutputAt === undefined ? {} : { lastOutputAt: record.lastOutputAt }),
    },
  };
}

export async function killConversationTask(
  manager: TaskManager,
  conversationId: ConversationId,
  record: BackgroundTaskRecord,
  reason: TaskKillReason,
  ops: KillConversationTaskOperations,
  context: Context,
): Promise<KillConversationTaskResult> {
  const taskId = record.id;
  const durableId = durableTaskIdOf(taskId);
  const active = await ops.commit(async (tx) => {
    const durable = await tx.task(durableId);
    if (!isOwnedBackgroundShellTask(durable, conversationId, durableId)) {
      throw new Error(`Task ${taskId} is not a background shell task of this conversation`);
    }
    const board = await tx.doc(TasksBoardDoc, conversationId);
    if (!board.order.includes(taskId)) {
      if (durable.state.status !== "terminal") {
        throw new Error(`Task ${taskId} is not visible on the conversation task board`);
      }
      return false;
    }
    const doc = await tx.doc(TaskRecordDoc, conversationId, taskId, null);
    if (doc.id !== taskId) throw new Error(`Mismatched record for task ${taskId}`);
    if (!isTaskActiveStatus(doc.status)) return false;
    doc.status = "stopping";
    return true;
  }, context);

  const acquired = active
    ? await manager.acquire(conversationId, taskId, { cancel: reason })
    : undefined;
  if (acquired?.kind === "missing") {
    if (ops.abortTask !== undefined) {
      await ops.abortTask(durableId, context);
    } else {
      const outcome = { status: "cancelled", cancelReason: reason } as const;
      await ops.commit(async (tx) => {
        await endTaskInTx(tx, manager, conversationId, taskId, { outcome }, ops.now());
      }, context);
    }
  }
  await ops.waitForTask(durableId, context);

  const after = await ops.snapshot(TaskRecordDoc, conversationId, taskId, context);
  const finalRecord =
    after === undefined ? undefined : manager.overlayLastOutputAt(conversationId, { ...after });
  return {
    status: finalRecord?.status ?? "cancelled",
    record: finalRecord,
  };
}

async function killTaskResult(
  manager: TaskManager,
  api: ToolExecutionApi,
  record: BackgroundTaskRecord,
  context: Context,
): Promise<ToolExecutionResult> {
  const taskId = record.id;
  if (!isTaskActiveStatus(record.status)) {
    return textResult(`task ${taskId} already ${describeTaskOutcome(record)}`, true);
  }
  const { status } = await killConversationTask(
    manager,
    api.conversationId,
    record,
    "tool",
    {
      commit: (change, ctx) => api.commit(change, ctx),
      snapshot: (token, conversationId, key, ctx) => api.snapshot(token, conversationId, key, ctx),
      waitForTask: (id, ctx) => api.waitForTask(id, ctx).catch(() => undefined),
      now: () => api.now(),
    },
    context,
  );
  return {
    output: [{ type: "text", text: `task ${taskId}: ${status}` }],
    structuredOutput: { taskId, status },
  };
}

export function createTasksTool(manager: TaskManager) {
  return withToolPromptMeta(
    defineTool({
      name: TASKS_TOOL_NAME,
      description: `Inspect and control background tasks by exact task-N ID. list shows active and recent finished background tasks; read returns a task's output (${TASK_READ_MIN_BYTES}..${TASK_READ_MAX_BYTES} bytes, default ${TASK_READ_DEFAULT_BYTES}, tail mode, with sinceBytes/endByte cursors and filter/contextLines search); kill stops an active task.`,
      parameters: obj(
        {
          action: StringEnum(["list", "read", "kill"] as const, {
            description: "list tasks, read a task's output, or kill an active task",
          }),
          taskId: opt({
            ...BackgroundTaskId.schema,
            description: "Exact background task ID, e.g. task-138 (required for read and kill)",
          }),
          status: opt(
            StringEnum(["all", "active", "finished"] as const, {
              description: "Filter listed tasks by state (list, default all)",
            }),
          ),
          limit: opt(
            num({
              description: `Maximum finished tasks to show (list, default ${DEFAULT_LIST_FINISHED_LIMIT}, max ${MAX_LIST_FINISHED_LIMIT})`,
            }),
          ),
          mode: opt(
            StringEnum(["head", "tail"] as const, {
              description: "Read from the start (head) or the end (tail, default)",
            }),
          ),
          bytes: opt(
            num({
              description: `Bytes of output to return (default ${TASK_READ_DEFAULT_BYTES}, clamped to ${TASK_READ_MIN_BYTES}..${TASK_READ_MAX_BYTES})`,
            }),
          ),
          sinceBytes: opt(
            num({
              description:
                "Incremental cursor: read output starting at this byte offset (a previous read's endByte)",
            }),
          ),
          endByte: opt(
            num({
              description:
                "Backward paging cursor: read output ending before this byte offset (a previous read's fromByte)",
            }),
          ),
          filter: opt(
            str({
              description:
                "Filter output to matching lines (case-insensitive substring or /regex/flags) (read)",
            }),
          ),
          contextLines: opt(
            num({
              description: `Context lines around each filtered match, 0..${TASK_FILTER_MAX_CONTEXT_LINES} (read, requires filter)`,
            }),
          ),
        },
        { open: true },
      ),
      structuredOutputSchema: obj(
        {
          tasks: opt(arr(BackgroundTaskRecordSchema)),
          omittedFinished: opt(num()),
          taskId: opt(BackgroundTaskId.schema),
          status: opt(str()),
          output: opt(str()),
          fromByte: opt(num()),
          endByte: opt(num()),
          totalBytes: opt(num()),
          truncated: opt(bool()),
          sinceBytes: opt(num()),
          matchedLines: opt(num()),
          totalMatchedLines: opt(num()),
          scanTruncated: opt(bool()),
          logPath: opt(str()),
          lastOutputAt: opt(num()),
        },
        { open: true },
      ),
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        const { conversationId } = api;
        if (args.action === "list") {
          const records = await listConversationTasks(api, conversationId, context);
          return listTasksResult(
            records.map((record) => manager.overlayLastOutputAt(conversationId, record)),
            args.status ?? "all",
            args.limit,
          );
        }
        if (!args.taskId) return textResult(`tasks ${args.action} requires a taskId`, true);
        const record = await getConversationTask(api, conversationId, args.taskId, context);
        if (!record)
          return textResult(
            `Unknown task ${args.taskId}. Use tasks list to see available tasks.`,
            true,
          );
        if (args.action === "kill") return killTaskResult(manager, api, record, context);
        return readTaskResult(
          manager,
          conversationId,
          manager.overlayLastOutputAt(conversationId, record),
          args,
        );
      },
    }),
    {
      promptSnippet: "List, read, or stop background tasks by exact task-N ID",
      promptGuidelines: [
        "Never poll tasks. Continue independent work or end the turn while waiting for completion notices.",
        "Read only the output you need with sinceBytes, endByte, or filter and contextLines.",
        "Always pass the full exact task-N ID from the shell result or tasks list; prefixes and numbers alone do not identify a task.",
      ],
    },
  );
}
