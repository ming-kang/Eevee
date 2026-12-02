import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  type CompactionSettings,
  type ConversationId,
  defineTool,
  type EntryRecord,
  type ToolExecutionApi,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  arr,
  bool,
  int,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Schema,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import {
  describeTaskOutcome,
  formatSize,
  listConversationTasks,
  MAX_FILTER_SCAN_BYTES,
  type ModelChoice,
  type TaskManager,
  withToolPromptMeta,
} from "@eevee/agent";
import {
  CreateTicketTodoItemSchema,
  ModelChoiceSchema,
  type ProjectId,
  TASK_FILTER_MAX_CONTEXT_LINES,
  type TaskReadMode,
  TaskReadModeSchema,
  type TicketLogEntryDetail,
  type TicketLogTaskDetail,
  TicketTodoOpSchema,
  type TicketToolDetails,
  type TicketView,
  TicketViewSchema,
} from "@eevee/protocol";
import { resolveTicketDoc } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { formatTicketMarkdown } from "../format.ts";
import type { ToolPolicy } from "../roles.ts";
import { readTicketTaskOutput } from "../task-ops.ts";
import {
  type AssertReadyFn,
  acceptProjectTicket,
  cancelProjectTicket,
  pauseProjectTicket,
  retryProjectTicket,
  sendTicketMessage,
  startProjectTicket,
} from "../ticket-execution.ts";
import {
  createProjectTicket,
  deleteProjectTicket,
  editProjectTicket,
  readTicketViewByRawId,
} from "../ticket-ops.ts";
import type { ModelProfileResolver } from "../ticket-profile.ts";
import { readProjectState } from "../views.ts";
import { toolErrorResult } from "./tool-result.ts";

export const DEFAULT_TRANSCRIPT_LIMIT = 20;
export const MAX_TRANSCRIPT_LIMIT = 100;

const ROUTER_TICKET_ACTIONS = [
  "create",
  "edit",
  "read",
  "list",
  "start",
  "send",
  "pause",
  "retry",
  "accept",
  "cancel",
  "delete",
  "logs",
] as const;

export type RouterTicketAction = (typeof ROUTER_TICKET_ACTIONS)[number];

type TicketViewAction = Exclude<RouterTicketAction, "list" | "delete" | "logs">;

export type RouterTicketToolDeps = {
  readonly projectId: ProjectId;
  readonly resolveCwd: () => string;
  readonly workerModel?: ModelChoice | (() => ModelChoice | undefined);
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
  readonly getToolPolicy: () => ToolPolicy | undefined;
  readonly profileResolver: ModelProfileResolver;
  readonly assertReady?: AssertReadyFn;
  readonly requestPump?: () => void;
  readonly taskManager: TaskManager;
  readonly readEntries: (
    conversationId: ConversationId,
    limit: number,
    context: Context,
  ) => Promise<readonly EntryRecord[]>;
};

const LogTaskModeSchema: Schema<TaskReadMode> = {
  ...TaskReadModeSchema,
  description: "For task logs: 'head' or 'tail' (default)",
};

const RouterTicketParametersSchema = obj({
  action: oneOf(ROUTER_TICKET_ACTIONS, { description: "Ticket action to perform" }),
  ticketId: opt(
    str({
      minLength: 1,
      description:
        "Target Ticket id or unique prefix/suffix (required for all actions except create and list)",
    }),
  ),
  title: opt(
    str({
      minLength: 1,
      description: "Ticket title (required for create; optional for edit)",
    }),
  ),
  body: opt(str({ description: "Markdown specification body for create or edit" })),
  todos: opt(
    arr(CreateTicketTodoItemSchema, {
      description: "Initial TODO checklist items when action='create'",
    }),
  ),
  expectedRevision: opt(
    int({
      minimum: 1,
      description: "Current Ticket revision required when action='edit'",
    }),
  ),
  todoOps: opt(
    arr(TicketTodoOpSchema, {
      minItems: 1,
      description: "Item-level TODO operations (add, update, remove, move) for edit",
    }),
  ),
  note: opt(
    nullable(
      str({
        description: "Optional note when action='edit' (null clears) or 'accept'/'cancel'",
      }),
    ),
  ),
  status: opt(
    oneOf(["all", "draft", "open", "active", "needs_you", "closed", "done", "cancelled"], {
      description: "Filter when action='list'",
    }),
  ),
  prompt: opt(
    str({
      description: "Additional dispatch instructions appended to the briefing on start",
    }),
  ),
  cwd: opt(
    str({
      minLength: 1,
      description: "Workspace directory for start; relative paths resolve from project root",
    }),
  ),
  profile: opt(
    str({ minLength: 1, description: "Model profile name when action='start' or 'send'" }),
  ),
  model: opt(ModelChoiceSchema),
  message: opt(str({ minLength: 1, description: "Message text to send when action='send'" })),
  limit: opt(
    int({
      minimum: 1,
      maximum: MAX_TRANSCRIPT_LIMIT,
      description:
        "Number of recent transcript entries when action='logs' without taskId (default 20)",
    }),
  ),
  taskId: opt(
    str({
      minLength: 1,
      description: "Background task id or prefix when action='logs'",
    }),
  ),
  mode: opt(LogTaskModeSchema),
  bytes: opt(num({ description: "Max bytes of task output to read when action='logs'" })),
  sinceBytes: opt(
    num({ description: "Incremental byte cursor for task output when action='logs'" }),
  ),
  endByte: opt(
    num({
      description: "Backward paging upper bound byte offset for task output when action='logs'",
    }),
  ),
  filter: opt(
    str({
      description:
        "Filter task output to matching lines (case-insensitive substring or /regex/flags)",
    }),
  ),
  contextLines: opt(
    int({
      minimum: 0,
      maximum: TASK_FILTER_MAX_CONTEXT_LINES,
      description: `Context lines around each filtered match, 0-${TASK_FILTER_MAX_CONTEXT_LINES} (requires filter)`,
    }),
  ),
});

const RouterTicketStructuredOutputSchema = obj(
  {
    action: oneOf(ROUTER_TICKET_ACTIONS),
    ticket: opt(TicketViewSchema),
    tickets: opt(arr(TicketViewSchema)),
    deletedTicketId: opt(str()),
    scope: opt(oneOf(["transcript", "task_output"])),
    ticketId: opt(str()),
    entries: opt(arr(obj({}, { open: true }))),
    tasks: opt(arr(obj({}, { open: true }))),
    taskId: opt(str()),
    command: opt(str()),
    status: opt(str()),
    output: opt(str()),
    fromByte: opt(num()),
    endByte: opt(num()),
    totalBytes: opt(num()),
    truncated: opt(bool()),
    matchedLines: opt(num()),
    totalMatchedLines: opt(num()),
    scanTruncated: opt(bool()),
  },
  { open: true },
);

type RouterTicketArgs = Static<typeof RouterTicketParametersSchema>;

type ActionHandler = (
  args: RouterTicketArgs,
  api: ToolExecutionApi<TicketToolDetails>,
  context: Context,
) => Promise<ToolExecutionResult<TicketToolDetails>>;

function summarizeEntry(entry: EntryRecord): TicketLogEntryDetail | null {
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

function formatTicketViewSummary(view: TicketView): string {
  const { ticket } = view;
  const sections = [formatTicketMarkdown(ticket)];
  const metaLines = [`Display status: ${view.displayStatus}`];
  if (view.activity !== undefined) metaLines.push(`Activity: ${view.activity}`);
  if (ticket.execution !== undefined) {
    metaLines.push(`Workspace: ${ticket.execution.cwd}`);
    metaLines.push(`Epoch: ${ticket.execution.epoch}`);
    if (ticket.execution.profile !== undefined) {
      metaLines.push(`Profile: ${ticket.execution.profile}`);
    }
    if (ticket.execution.model !== undefined) {
      const m = ticket.execution.model;
      metaLines.push(
        `Model: ${m.provider}/${m.modelId}${m.thinkingLevel === undefined ? "" : ` (${m.thinkingLevel})`}`,
      );
    }
  }
  if (view.pendingInboxCount > 0) {
    metaLines.push(`Pending inbox items: ${view.pendingInboxCount}`);
  }
  if (view.runFailure !== undefined) {
    metaLines.push(
      `Run failure: ${view.runFailure.reason}${view.runFailure.detail === undefined ? "" : ` — ${view.runFailure.detail}`}`,
    );
  }
  if (view.tasks.length > 0) {
    metaLines.push(
      `Background tasks (${view.activeTaskCount} active / ${view.tasks.length} total):`,
      ...view.tasks.map((task) => `- ${task.id} [${describeTaskOutcome(task)}]: ${task.command}`),
    );
  }
  sections.push(metaLines.join("\n"));
  return sections.join("\n\n");
}

function ticketViewResult(
  action: TicketViewAction,
  view: TicketView,
  text: string,
): ToolExecutionResult<TicketToolDetails> {
  const details: TicketToolDetails = {
    kind: "ticket",
    action,
    view,
    ticket: view.ticket,
  };
  return {
    output: [{ type: "text", text }],
    structuredOutput: { action, ticket: view },
    details,
  };
}

function requireTicketId(args: RouterTicketArgs): string {
  if (args.ticketId === undefined || args.ticketId.trim() === "") {
    throw new ProjectError("invalid_action", `ticketId is required when action='${args.action}'.`);
  }
  return args.ticketId;
}

export function createRouterTicketTool(deps: RouterTicketToolDeps) {
  const closeDeps = deps.requestPump === undefined ? {} : { requestPump: deps.requestPump };

  const handlers: Record<RouterTicketAction, ActionHandler> = {
    create: async (args, api, context) => {
      if (args.title === undefined || args.title.trim() === "") {
        return toolErrorResult("title is required when action='create'.");
      }
      const view = await createProjectTicket(
        api,
        {
          title: args.title,
          ...(args.body === undefined ? {} : { body: args.body }),
          ...(args.todos === undefined ? {} : { todos: args.todos }),
        },
        context,
      );
      return ticketViewResult(
        "create",
        view,
        `Created draft ticket ${view.ticket.id} ("${view.ticket.title}", rev ${view.ticket.revision}).\n\n${formatTicketMarkdown(view.ticket)}`,
      );
    },

    list: async (args, api, context) => {
      const state = await readProjectState(api, deps.projectId, 0, context, deps.taskManager);
      const filter = args.status ?? "all";
      const filtered = state.tickets.filter((view) => {
        if (filter === "all") return true;
        if (filter === "closed") {
          return view.ticket.status === "done" || view.ticket.status === "cancelled";
        }
        if (filter === "active" || filter === "needs_you") {
          return view.displayStatus === filter;
        }
        return view.ticket.status === filter;
      });
      const details: TicketToolDetails = { kind: "ticket", action: "list", tickets: filtered };
      if (filtered.length === 0) {
        return {
          output: [{ type: "text", text: "Tickets: none matching filter." }],
          structuredOutput: { action: "list", tickets: [] },
          details,
        };
      }
      const lines = filtered.map((view) => {
        const { ticket } = view;
        const completed = ticket.todos.filter((t) => t.status === "completed").length;
        const todosSuffix =
          ticket.todos.length > 0 ? ` (${completed}/${ticket.todos.length} todos)` : "";
        const activitySuffix = view.activity === undefined ? "" : `/${view.activity}`;
        const noteSuffix = ticket.note === undefined ? "" : ` — ${ticket.note}`;
        return `- ${ticket.id} [${view.displayStatus}${activitySuffix}] (rev ${ticket.revision}) "${ticket.title}"${todosSuffix}${noteSuffix}`;
      });
      return {
        output: [{ type: "text", text: `Tickets (${filtered.length}):\n${lines.join("\n")}` }],
        structuredOutput: { action: "list", tickets: filtered },
        details,
      };
    },

    read: async (args, api, context) => {
      const view = await readTicketViewByRawId(
        api,
        requireTicketId(args),
        context,
        deps.taskManager,
      );
      return ticketViewResult("read", view, formatTicketViewSummary(view));
    },

    edit: async (args, api, context) => {
      const rawTicketId = requireTicketId(args);
      if (args.expectedRevision === undefined) {
        return toolErrorResult(
          "expectedRevision is required when action='edit' (read the ticket first to get its current revision).",
        );
      }
      const view = await editProjectTicket(
        api,
        rawTicketId,
        {
          expectedRevision: args.expectedRevision,
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.body === undefined ? {} : { body: args.body }),
          ...(args.todoOps === undefined ? {} : { todoOps: args.todoOps }),
          ...(args.note === undefined ? {} : { note: args.note }),
        },
        context,
      );
      return ticketViewResult(
        "edit",
        view,
        `Updated ticket ${view.ticket.id} ("${view.ticket.title}", rev ${view.ticket.revision}).\n\n${formatTicketMarkdown(view.ticket)}`,
      );
    },

    delete: async (args, api, context) => {
      const deletedTicketId = await deleteProjectTicket(api, requireTicketId(args), context);
      const details: TicketToolDetails = { kind: "ticket", action: "delete", deletedTicketId };
      return {
        output: [{ type: "text", text: `Deleted draft ticket ${deletedTicketId}.` }],
        structuredOutput: { action: "delete", deletedTicketId },
        details,
      };
    },

    start: async (args, api, context) => {
      const rawTicketId = requireTicketId(args);
      const defaultModel =
        typeof deps.workerModel === "function" ? deps.workerModel() : deps.workerModel;
      const view = await startProjectTicket(
        api,
        {
          ...deps.profileResolver,
          cwd: deps.resolveCwd(),
          models: api.models,
          registry: api.registry,
          ...(defaultModel === undefined ? {} : { defaultModel }),
          ...(deps.workerCompaction === undefined
            ? {}
            : { workerCompaction: deps.workerCompaction }),
          toolPolicy: deps.getToolPolicy(),
          ...(deps.assertReady === undefined ? {} : { assertReady: deps.assertReady }),
          ...closeDeps,
        },
        rawTicketId,
        {
          ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(args.profile === undefined ? {} : { profile: args.profile }),
          ...(args.model === undefined ? {} : { model: args.model }),
        },
        context,
      );
      return ticketViewResult(
        "start",
        view,
        `Started ticket ${view.ticket.id} ("${view.ticket.title}", activity: ${view.activity ?? "queued"}).`,
      );
    },

    send: async (args, api, context) => {
      const rawTicketId = requireTicketId(args);
      if (args.message === undefined || args.message.trim() === "") {
        return toolErrorResult("message is required when action='send'.");
      }
      const view = await sendTicketMessage(
        api,
        {
          ...deps.profileResolver,
          models: api.models,
          ...(deps.workerCompaction === undefined
            ? {}
            : { workerCompaction: deps.workerCompaction }),
        },
        rawTicketId,
        {
          content: args.message,
          ...(args.profile === undefined ? {} : { profile: args.profile }),
          ...(args.model === undefined ? {} : { model: args.model }),
          requestId: `eevee.ticket-send:${api.taskId}`,
          onAbort: "keep",
        },
        context,
      );
      const verb =
        view.activity === "queued" ? "Appended message to queued" : "Delivered message to";
      return ticketViewResult(
        "send",
        view,
        `${verb} ticket ${view.ticket.id} (activity: ${view.activity ?? "idle"}).`,
      );
    },

    pause: async (args, api, context) => {
      const view = await pauseProjectTicket(api, requireTicketId(args), context);
      return ticketViewResult(
        "pause",
        view,
        `Paused ticket ${view.ticket.id} (activity: ${view.activity ?? "idle"}).`,
      );
    },

    retry: async (args, api, context) => {
      const view = await retryProjectTicket(api, requireTicketId(args), context);
      return ticketViewResult(
        "retry",
        view,
        `Retrying ticket ${view.ticket.id} (epoch ${view.ticket.execution?.epoch ?? 1}, activity: ${view.activity ?? "running"}).`,
      );
    },

    accept: async (args, api, context) => {
      const view = await acceptProjectTicket(
        api,
        requireTicketId(args),
        args.note == null ? {} : { note: args.note },
        closeDeps,
        context,
      );
      return ticketViewResult("accept", view, `Accepted ticket ${view.ticket.id} as done.`);
    },

    cancel: async (args, api, context) => {
      const view = await cancelProjectTicket(
        api,
        requireTicketId(args),
        args.note == null ? {} : { note: args.note },
        closeDeps,
        context,
      );
      return ticketViewResult("cancel", view, `Cancelled ticket ${view.ticket.id}.`);
    },

    logs: async (args, api, context) => {
      const ticket = await resolveTicketDoc(api, requireTicketId(args), context);
      if (ticket.execution === undefined) {
        return toolErrorResult(`Ticket ${ticket.id} is a draft and has no execution logs yet.`);
      }
      const convId = ticket.execution.conversationId as ConversationId;

      if (args.taskId !== undefined) {
        let taskResult: Awaited<ReturnType<typeof readTicketTaskOutput>>;
        try {
          taskResult = await readTicketTaskOutput(
            api,
            deps.taskManager,
            ticket.id,
            args.taskId,
            {
              ...(args.mode === undefined ? {} : { mode: args.mode }),
              ...(args.bytes === undefined ? {} : { bytes: args.bytes }),
              ...(args.sinceBytes === undefined ? {} : { sinceBytes: args.sinceBytes }),
              ...(args.endByte === undefined ? {} : { endByte: args.endByte }),
              ...(args.filter === undefined ? {} : { filter: args.filter }),
              ...(args.contextLines === undefined ? {} : { contextLines: args.contextLines }),
            },
            context,
          );
        } catch (error) {
          if (error instanceof ProjectError) return toolErrorResult(error.message);
          return toolErrorResult(error instanceof Error ? error.message : String(error));
        }
        const { task: record, output: slice } = taskResult;
        const rangeSummary =
          args.filter !== undefined && args.filter !== ""
            ? `Matched ${slice.matchedLines ?? 0} of ${slice.totalMatchedLines ?? 0} lines in bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}${slice.scanTruncated ? ` (scan capped at ${formatSize(MAX_FILTER_SCAN_BYTES)})` : ""}`
            : `Bytes ${slice.fromByte}..${slice.endByte} of ${slice.totalBytes}${slice.truncated ? " (truncated)" : ""}`;
        const header = `Ticket ${ticket.id} task ${record.id} (${describeTaskOutcome(record)}) — ${record.command}\n${rangeSummary}`;
        const payload = {
          action: "logs" as const,
          scope: "task_output" as const,
          ticketId: ticket.id,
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
        };
        const details: TicketToolDetails = { kind: "ticket", ...payload };
        return {
          output: [
            { type: "text", text: slice.text === "" ? header : `${header}\n\n${slice.text}` },
          ],
          structuredOutput: payload,
          details,
        };
      }

      if (
        args.mode !== undefined ||
        args.bytes !== undefined ||
        args.sinceBytes !== undefined ||
        args.endByte !== undefined ||
        args.filter !== undefined ||
        args.contextLines !== undefined
      ) {
        return toolErrorResult(
          "taskId is required when passing task output options (mode, bytes, sinceBytes, endByte, filter, contextLines).",
        );
      }

      const limit = args.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
      const [rawEntries, tasks] = await Promise.all([
        deps.readEntries(convId, limit, context),
        listConversationTasks(api, convId, context),
      ]);
      const formatted = rawEntries
        .map(summarizeEntry)
        .filter((item): item is TicketLogEntryDetail => item !== null);
      const mappedTasks: TicketLogTaskDetail[] = tasks.map((t) => ({
        id: t.id,
        command: t.command,
        status: t.status,
        ...(t.exitCode === undefined ? {} : { exitCode: t.exitCode }),
        ...(t.error === undefined ? {} : { error: t.error }),
      }));
      const transcriptText =
        formatted.length === 0
          ? `Ticket ${ticket.id} ("${ticket.title}") has no transcript entries yet.`
          : formatted.map((item) => `#${item.entryId} [${item.role}]\n${item.text}`).join("\n\n");
      const taskSection =
        tasks.length === 0
          ? ""
          : `\n\nBackground tasks:\n${tasks.map((t) => `- ${t.id} [${describeTaskOutcome(t)}]: ${t.command}`).join("\n")}`;
      const payload = {
        action: "logs" as const,
        scope: "transcript" as const,
        ticketId: ticket.id,
        entries: formatted,
        tasks: mappedTasks,
      };
      const details: TicketToolDetails = { kind: "ticket", ...payload };
      return {
        output: [{ type: "text", text: `${transcriptText}${taskSection}` }],
        structuredOutput: payload,
        details,
      };
    },
  };

  return withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Create, edit, read, list, start, message, pause, retry, accept, cancel, delete, or inspect logs for project Tickets.",
      parameters: RouterTicketParametersSchema,
      structuredOutputSchema: RouterTicketStructuredOutputSchema,
      execute: async (args, api, context): Promise<ToolExecutionResult<TicketToolDetails>> => {
        try {
          return await handlers[args.action](args, api, context);
        } catch (error) {
          if (error instanceof ProjectError) return toolErrorResult(error.message);
          throw error;
        }
      },
    }),
    {
      promptSnippet:
        "Manage Tickets end-to-end: create/edit drafts, start execution, send messages, pause/retry, inspect logs, accept/cancel, or delete",
      promptGuidelines: [
        "Shape requirements in a draft Ticket with ticket(create/edit), then launch execution with ticket(start); handle single known-path read-only lookups directly.",
        "Give each Ticket a self-contained briefing: the goal, prior findings or ruled-out options, relevant paths and constraints, whether to investigate or edit, and expected verification; for open investigations, hand over the question rather than a fragile step-by-step procedure, and state any report-length limit. The Worker cannot see this conversation.",
        "Use ticket(send) to steer or continue an open Ticket, ticket(pause) to pause an active turn while keeping background tasks alive, ticket(retry) only when activity is failed, ticket(logs) to read transcripts or task output, and ticket(accept/cancel) to close finished or cancelled work.",
      ],
    },
  );
}
