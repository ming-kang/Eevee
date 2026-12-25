import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type DocumentReader,
  defineTool,
  type TaskId,
  type TaskRecord,
  type ToolExecutionApi,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  BackgroundTaskRecordSchema,
  TASK_FILTER_MAX_CONTEXT_LINES,
  type TaskCancelReason,
  type TaskListStatusFilter,
} from "@eevee/protocol";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { errorMessage } from "../../shared/guards.ts";
import { formatSize } from "../../shared/truncate.ts";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  backgroundTaskRecordFromTask,
  describeTaskOutcome,
  durableTaskIdOf,
  getConversationTask,
  isOwnedBackgroundShellTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  listConversationTasks,
  TASKS_TOOL_NAME,
} from "./docs.ts";
import {
  MAX_FILTER_SCAN_BYTES,
  type OutputReadOptions,
  readTaskOutput,
  TASK_READ_DEFAULT_BYTES,
  TASK_READ_MAX_BYTES,
  TASK_READ_MIN_BYTES,
  TaskLogUnavailableError,
} from "./output.ts";
import { abortBackgroundTask } from "./shell-task.ts";

const DEFAULT_LIST_FINISHED_LIMIT = 5;
const MAX_LIST_FINISHED_LIMIT = 100;

type TasksToolArgs = {
  readonly action: "list" | "read" | "kill";
  readonly taskId?: string;
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
} & Omit<OutputReadOptions, "maxFilterScanBytes">;

export type KillConversationTaskOperations = {
  getTask(
    id: TaskId,
    context: Context,
  ): Promise<TaskRecord<JsonValue, JsonValue, unknown> | undefined>;
  abortTask(id: TaskId, context: Context): Promise<unknown>;
  waitForTask?(id: TaskId, context: Context): Promise<unknown>;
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
  record: BackgroundTaskRecord,
  args: TasksToolArgs,
): Promise<ToolExecutionResult> {
  let slice: Awaited<ReturnType<typeof readTaskOutput>>;
  try {
    slice = await readTaskOutput(record, {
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
  source: KillConversationTaskOperations,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  reason: TaskCancelReason,
  context: Context,
): Promise<KillConversationTaskResult> {
  const durableId = durableTaskIdOf(taskId);
  const task = await source.getTask(durableId, context);
  if (!isOwnedBackgroundShellTask(task, conversationId, durableId)) {
    throw new Error(`Task ${taskId} is not a background shell task of this conversation`);
  }
  if (task.state.status === "terminal") {
    const record = backgroundTaskRecordFromTask(task as never);
    return { status: record.status, record };
  }
  await abortBackgroundTask(source, durableId, reason, context);
  await source.waitForTask?.(durableId, context);
  const after = await source.getTask(durableId, context);
  const record = after === undefined ? undefined : backgroundTaskRecordFromTask(after as never);
  return { status: record?.status ?? "cancelled", record };
}

async function killTaskResult(
  api: ToolExecutionApi,
  record: BackgroundTaskRecord,
  context: Context,
  abortTask: ((id: TaskId, context: Context) => Promise<unknown>) | undefined,
): Promise<ToolExecutionResult> {
  const taskId = record.id;
  if (!isTaskActiveStatus(record.status)) {
    return textResult(`task ${taskId} already ${describeTaskOutcome(record)}`, true);
  }
  if (abortTask === undefined) {
    return textResult("Killing tasks is unavailable in this context.", true);
  }
  try {
    const { status } = await killConversationTask(
      {
        getTask: (id, ctx) =>
          api.getTask(id, ctx) as Promise<TaskRecord<JsonValue, JsonValue, unknown> | undefined>,
        abortTask: (id, ctx) => abortTask(id, ctx),
        waitForTask: (id, ctx) => api.waitForTask(id, ctx).then(() => undefined),
      },
      api.conversationId,
      taskId,
      "tool",
      context,
    );
    return {
      output: [{ type: "text", text: `task ${taskId}: ${status}` }],
      structuredOutput: { taskId, status },
    };
  } catch (error) {
    return textResult(errorMessage(error), true);
  }
}

export function createTasksTool(
  deps: { readonly abortTask?: (id: TaskId, context: Context) => Promise<unknown> } = {},
) {
  return withToolPromptMeta(
    defineTool({
      name: TASKS_TOOL_NAME,
      description:
        "Inspect or stop background shell tasks by exact task-N ID. list shows active and recent finished tasks; read returns bounded output (tail by default; page with sinceBytes/endByte or search with filter); kill stops an active task.",
      parameters: obj(
        {
          action: StringEnum(["list", "read", "kill"] as const, {
            description: "list tasks, read a task's output, or kill an active task",
          }),
          taskId: opt({
            ...BackgroundTaskId.schema,
            description:
              "read or kill: exact task-N ID from shell output or tasks list, e.g. task-138. Prefixes and bare numbers don't match.",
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
          return listTasksResult(records, args.status ?? "all", args.limit);
        }
        if (!args.taskId) return textResult(`tasks ${args.action} requires a taskId`, true);
        const record = await getConversationTask(api, conversationId, args.taskId, context);
        if (!record)
          return textResult(
            `Unknown task ${args.taskId}. Use tasks list to see available tasks.`,
            true,
          );
        if (args.action === "kill") return killTaskResult(api, record, context, deps.abortTask);
        return readTaskResult(record, args);
      },
    }),
    {
      promptSnippet: "List, read, or stop background tasks",
      promptGuidelines: [
        "Never poll tasks. Continue independent work or end the turn while waiting for completion notices.",
      ],
    },
  );
}
