import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineTool,
  type Harness,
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
import { errorMessage } from "../../shared/guards.ts";
import { truncateLine } from "../../shared/truncate.ts";
import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  describeTaskOutcome,
  durableTaskIdOf,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  listConversationTasks,
  TASKS_TOOL_NAME,
  type TaskLogPath,
} from "./docs.ts";
import {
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

export type KillConversationTaskOperations = Pick<
  Harness,
  "getTask" | "abortTask" | "waitForTask" | "commit"
>;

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
  const command = truncateLine(record.command.replace(/\s+/g, " ").trim(), 120);
  return `- ${record.id} [${describeTaskOutcome(record)}]: ${command.text}`;
}

export async function runningTasksNote(
  reader: Pick<Harness, "commit">,
  conversationId: ConversationId,
  context: Context,
): Promise<string | undefined> {
  const running = await listConversationTasks(reader, conversationId, context, true);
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
    text = statusFilter === "active" ? "No active background tasks." : "No background tasks.";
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
    const shown = slice.matchedLines ?? 0;
    const found = slice.totalMatchedLines ?? 0;
    const omitted = found - shown;
    const noun = found === 1 ? "line" : "lines";
    const summary =
      omitted > 0
        ? `Showing ${(args.mode ?? "tail") === "head" ? "the first" : "the last"} ${shown} of ${found} matching ${noun}.`
        : `Showing all ${found} matching ${noun}.`;
    const outsideNote =
      slice.fromByte > 0 || slice.endByte < slice.totalBytes
        ? " Bytes outside this range were not scanned."
        : "";
    const scanNote = slice.scanTruncated
      ? " Partial scan (scan limit or unavailable log bytes); match counts cover scanned bytes only."
      : outsideNote;
    lines.push(
      `${summary} Scanned bytes [${slice.fromByte}, ${slice.endByte}) of ${slice.totalBytes}.${scanNote}`,
      slice.text === "" ? "(no matching lines)" : slice.text,
      `next sinceBytes: ${slice.endByte} (later output${omitted ? `, not the ${omitted} omitted matching lines` : ""})`,
    );
  } else if (slice.totalBytes === 0) {
    lines.push("(no output recorded)", `next sinceBytes: ${slice.endByte}`);
  } else {
    const notShown: string[] = [];
    if (slice.fromByte > 0) notShown.push(`0..${slice.fromByte}`);
    if (slice.endByte < slice.totalBytes) notShown.push(`${slice.endByte}..${slice.totalBytes}`);
    lines.push(
      `bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}` +
        (notShown.length > 0 ? ` (log bytes ${notShown.join(" and ")} not shown)` : ""),
      slice.text === "" ? "(empty)" : slice.text,
      `next sinceBytes: ${slice.endByte} (byte lower bound for later output)`,
      ...(slice.fromByte > 0 ? [`Earlier output: mode "tail", endByte: ${slice.fromByte}`] : []),
    );
  }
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
  harness: KillConversationTaskOperations,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  reason: TaskCancelReason,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<KillConversationTaskResult> {
  const durableId = durableTaskIdOf(taskId);
  const current = await getConversationTask(harness, conversationId, taskId, context, resolveLog);
  if (!current) {
    throw new Error(`Task ${taskId} is not a background shell task of this conversation`);
  }
  if (isTaskTerminalStatus(current.status)) {
    return { status: current.status, record: current };
  }
  await abortBackgroundTask(harness, durableId, reason, context);
  await harness.waitForTask(durableId, context);
  const record = await getConversationTask(harness, conversationId, taskId, context, resolveLog);
  return { status: record?.status ?? "cancelled", record };
}

async function killTaskResult(
  api: ToolExecutionApi,
  record: BackgroundTaskRecord,
  context: Context,
  harness: KillConversationTaskOperations | undefined,
): Promise<ToolExecutionResult> {
  const taskId = record.id;
  if (!isTaskActiveStatus(record.status)) {
    return textResult(`task ${taskId} already ${describeTaskOutcome(record)}`, true);
  }
  if (harness === undefined) {
    return textResult("Killing tasks is unavailable in this context.", true);
  }
  try {
    const { status } = await killConversationTask(
      harness,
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
  deps: {
    readonly getHarness?: () => KillConversationTaskOperations;
    readonly logPath?: TaskLogPath;
  } = {},
) {
  return defineTool({
    name: TASKS_TOOL_NAME,
    description:
      "List background tasks, read their output or stop one by its task-N ID. Completion notices arrive automatically, even after your turn ends. Never poll tasks. Continue independent work or end the turn while waiting.",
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
              "Inclusive byte lower bound. Tail may start later. With a filter, this advances the scan, not the list of matches.",
          }),
        ),
        endByte: opt(
          num({
            description:
              "Exclusive byte limit. For earlier output use tail with the previous fromByte as endByte.",
          }),
        ),
        filter: opt(
          str({
            description:
              "Search a bounded byte range for a case-insensitive substring or /regex/flags. Output is capped by bytes.",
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
        fromByte: opt(
          num({
            description: "Start of shown output, or of the scanned range with a filter.",
          }),
        ),
        endByte: opt(
          num({
            description: "Exclusive end of shown output, or of the scanned range with a filter.",
          }),
        ),
        totalBytes: opt(num({ description: "Current task log size in bytes" })),
        truncated: opt(
          bool({
            description: "Output or scan was limited. Some matches may be omitted.",
          }),
        ),
        sinceBytes: opt(
          num({
            description: "Same as endByte. For new output, not omitted matches.",
          }),
        ),
        matchedLines: opt(
          num({ description: "Matching lines shown in output (excludes context lines)" }),
        ),
        totalMatchedLines: opt(
          num({
            description: "Matching lines in the scanned range only.",
          }),
        ),
        scanTruncated: opt(
          bool({
            description: "Only part of the requested range was scanned.",
          }),
        ),
        logPath: opt(str()),
        lastOutputAt: opt(num()),
      },
      { open: true },
    ),
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      const { conversationId } = api;
      if (args.action === "list") {
        const records = await listConversationTasks(
          api,
          conversationId,
          context,
          args.status === "active",
          deps.logPath,
        );
        return listTasksResult(records, args.status ?? "all", args.limit);
      }
      if (!args.taskId) return textResult(`tasks ${args.action} requires a taskId`, true);
      const record = await getConversationTask(
        api,
        conversationId,
        args.taskId,
        context,
        deps.logPath,
      );
      if (!record)
        return textResult(
          `Unknown task ${args.taskId}. Use tasks list to see available tasks.`,
          true,
        );
      if (args.action === "kill") return killTaskResult(api, record, context, deps.getHarness?.());
      return readTaskResult(record, args);
    },
  });
}
