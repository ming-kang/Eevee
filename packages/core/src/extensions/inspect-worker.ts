import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  DocumentReader,
  EntryRecord,
  ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  describeTaskOutcome,
  formatSize,
  listConversationTasks,
  MAX_FILTER_SCAN_BYTES,
  type TaskManager,
} from "@eevee/agent";
import { TASK_FILTER_MAX_CONTEXT_LINES } from "@eevee/protocol";
import {
  readBoard,
  readTickets,
  readWorkers,
  resolveWorkerOrTicketTarget,
  type WorkerDocState,
} from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { formatBoardOverview, formatTodoCheckbox, readBoardView } from "../views.ts";
import { resolveWorkerTask } from "../worker-task-ops.ts";

export type InspectWorkerDeps = {
  readonly tasks: TaskManager;
  readEntries(
    conversationId: ConversationId,
    limit: number,
    context: Context,
  ): Promise<readonly EntryRecord[]>;
};

export type InspectWorkerArgs = {
  readonly target?: string;
  readonly include?: "summary" | "transcript" | "tasks";
  readonly taskId?: string;
  readonly mode?: "head" | "tail";
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
  readonly limit?: number;
};

export const DEFAULT_TRANSCRIPT_LIMIT = 20;
export const MAX_TRANSCRIPT_LIMIT = 100;
export { TASK_FILTER_MAX_CONTEXT_LINES };

function errorResult(message: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}

function summarizeEntry(entry: EntryRecord): {
  readonly entryId: number;
  readonly kind: string;
  readonly role: string;
  readonly text: string;
} | null {
  const parts: string[] = [];
  let role = entry.kind;
  for (const message of entry.model ?? []) {
    if (message.role === "system") continue;
    role = message.role;
    if (message.role === "user") {
      const text = contentText(message.content).trim();
      if (text) parts.push(text);
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
        if (block.type === "toolCall") {
          parts.push(`[toolCall: ${block.name}(${JSON.stringify(block.arguments)})]`);
        }
      }
    } else if (message.role === "toolResult") {
      const text = contentText(message.content).trim();
      parts.push(`[${message.toolName}${message.isError ? " error" : ""}] ${text}`);
    }
  }
  if (parts.length === 0) return null;
  return {
    entryId: entry.id,
    kind: entry.kind,
    role,
    text: parts.join("\n"),
  };
}

export async function executeInspectWorker(
  deps: InspectWorkerDeps,
  reader: DocumentReader,
  args: InspectWorkerArgs,
  context: Context,
): Promise<ToolExecutionResult> {
  if (args.target === undefined || args.target.trim() === "") {
    const board = await readBoardView(reader, context);
    return {
      output: [{ type: "text", text: formatBoardOverview(board) }],
      structuredOutput: {
        action: "inspect",
        scope: "board",
        workers: board.workers.map((worker) => ({
          id: worker.id,
          ticketId: worker.ticketId,
          name: worker.name,
          cwd: worker.cwd,
          status: worker.status,
          ...(worker.profile === undefined ? {} : { profile: worker.profile }),
          activeTaskCount: worker.activeTaskCount,
        })),
        tickets: board.tickets.map((ticket) => ({
          id: ticket.id,
          title: ticket.title,
          status: ticket.status,
          ...(ticket.workerId === undefined ? {} : { workerId: ticket.workerId }),
          ...(ticket.note === undefined ? {} : { note: ticket.note }),
          todoCount: ticket.todos.length,
          completedTodoCount: ticket.todos.filter((t) => t.status === "completed").length,
        })),
        questions: board.questions.map((question) => ({
          id: question.id,
          answered: question.answeredAt !== undefined,
          count: question.items.length,
        })),
      },
    };
  }

  const boardState = await readBoard(reader, context);
  const [workers, tickets] = await Promise.all([
    readWorkers(reader, context, boardState),
    readTickets(reader, context, boardState),
  ]);
  const resolution = resolveWorkerOrTicketTarget(workers, tickets, args.target);
  if (resolution.kind !== "match") {
    return errorResult(resolution.message);
  }
  const worker: WorkerDocState = resolution.worker;
  const workerId = worker.id;

  const include = args.include ?? "summary";
  if (include === "transcript") {
    const limit = args.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
    const rawEntries = await deps.readEntries(worker.conversationId, limit, context);
    const formatted = rawEntries
      .map(summarizeEntry)
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const text =
      formatted.length === 0
        ? `Worker ${workerId} (${worker.name}) has no transcript entries yet.`
        : formatted.map((item) => `#${item.entryId} [${item.role}]\n${item.text}`).join("\n\n");
    return {
      output: [{ type: "text", text }],
      structuredOutput: {
        action: "inspect",
        scope: "transcript",
        workerId,
        ticketId: worker.ticketId,
        entries: formatted,
      },
    };
  }

  if (include === "tasks") {
    if (args.taskId !== undefined) {
      let record: BackgroundTaskRecord;
      try {
        ({ record } = await resolveWorkerTask(reader, workerId, args.taskId, context));
      } catch (error) {
        if (error instanceof ProjectError) return errorResult(error.message);
        throw error;
      }
      let slice: Awaited<ReturnType<TaskManager["readOutput"]>>;
      try {
        slice = await deps.tasks.readOutput(worker.conversationId, record.id, record, {
          ...(args.mode === undefined ? {} : { mode: args.mode }),
          ...(args.bytes === undefined ? {} : { bytes: args.bytes }),
          ...(args.sinceBytes === undefined ? {} : { sinceBytes: args.sinceBytes }),
          ...(args.endByte === undefined ? {} : { endByte: args.endByte }),
          ...(args.filter === undefined ? {} : { filter: args.filter }),
          ...(args.contextLines === undefined ? {} : { contextLines: args.contextLines }),
        });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
      const rangeSummary =
        args.filter !== undefined && args.filter !== ""
          ? `Matched ${slice.matchedLines ?? 0} of ${slice.totalMatchedLines ?? 0} lines in bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}${slice.scanTruncated ? ` (scan capped at ${formatSize(MAX_FILTER_SCAN_BYTES)})` : ""}`
          : `Bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}${slice.truncated ? " (truncated)" : ""}`;
      const header = `Worker ${workerId} task ${record.id} (${describeTaskOutcome(record)}) — ${record.command}\n${rangeSummary}`;
      return {
        output: [{ type: "text", text: slice.text === "" ? header : `${header}\n\n${slice.text}` }],
        structuredOutput: {
          action: "inspect",
          scope: "task_output",
          workerId,
          ticketId: worker.ticketId,
          taskId: record.id,
          command: record.command,
          status: record.status,
          output: slice.text,
          fromByte: slice.fromByte,
          endByte: slice.endByte,
          totalBytes: slice.totalBytes,
          truncated: slice.truncated,
          ...(slice.matchedLines === undefined ? {} : { matchedLines: slice.matchedLines }),
          ...(slice.totalMatchedLines === undefined
            ? {}
            : { totalMatchedLines: slice.totalMatchedLines }),
          ...(slice.scanTruncated === undefined ? {} : { scanTruncated: slice.scanTruncated }),
        },
      };
    }

    const tasks = await listConversationTasks(reader, worker.conversationId, context);
    const lines =
      tasks.length === 0
        ? [`Worker ${workerId} (${worker.name}) has no background tasks.`]
        : [
            `Background tasks on ${workerId} (${worker.name}):`,
            ...tasks.map((task) => `- ${task.id} [${describeTaskOutcome(task)}]: ${task.command}`),
          ];
    return {
      output: [{ type: "text", text: lines.join("\n") }],
      structuredOutput: {
        action: "inspect",
        scope: "tasks",
        workerId,
        ticketId: worker.ticketId,
        tasks: tasks.map((task) => ({
          id: task.id,
          command: task.command,
          status: task.status,
          ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
          ...(task.error === undefined ? {} : { error: task.error }),
        })),
      },
    };
  }

  const board = await readBoardView(reader, context);
  const item = board.workers.find((candidate) => candidate.id === workerId);
  if (item === undefined) return errorResult(`Unknown worker ${workerId}.`);
  const ticket = board.tickets.find((candidate) => candidate.id === item.ticketId);
  const lines = [
    `Worker ${item.id} "${item.name}" [${item.status}]`,
    `cwd: ${item.cwd}`,
    ...(item.profile === undefined ? [] : [`profile: ${item.profile}`]),
    ...(item.model === undefined
      ? []
      : [
          `model: ${item.model.provider}/${item.model.modelId}${item.model.thinkingLevel === undefined ? "" : ` (${item.model.thinkingLevel})`}`,
        ]),
    `active background tasks: ${item.activeTaskCount} (total ${item.tasks.length})`,
    ticket === undefined
      ? `ticket: ${item.ticketId}`
      : [
          `ticket: ${ticket.id} [${ticket.status}] ${ticket.title}${ticket.note === undefined ? "" : ` — ${ticket.note}`}`,
          ...(ticket.todos.length === 0
            ? []
            : [
                `todos (${ticket.todos.filter((t) => t.status === "completed").length}/${ticket.todos.length}):`,
                ...ticket.todos.map(
                  (todo) => `  - ${formatTodoCheckbox(todo.status)} ${todo.content}`,
                ),
              ]),
        ].join("\n"),
  ];
  return {
    output: [{ type: "text", text: lines.join("\n") }],
    structuredOutput: {
      action: "inspect",
      scope: "summary",
      workerId: item.id,
      ticketId: item.ticketId,
      status: item.status,
      ...(ticket === undefined
        ? {}
        : {
            tickets: [
              {
                id: ticket.id,
                workerId: item.id,
                title: ticket.title,
                status: ticket.status,
                ...(ticket.note === undefined ? {} : { note: ticket.note }),
                todos: ticket.todos,
              },
            ],
          }),
      tasks: item.tasks.map((task) => ({
        id: task.id,
        command: task.command,
        status: task.status,
        ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
        ...(task.error === undefined ? {} : { error: task.error }),
      })),
    },
  };
}
