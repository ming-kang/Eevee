import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type CompactionSettings,
  type ConversationId,
  defineExtension,
  defineTool,
  type EntryRecord,
  section,
  type ToolExecutionResult,
  wrapSection,
} from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, oneOf, opt, type Schema, str } from "@earendil-works/pi-schema";
import { type ModelChoice, TaskManager, withToolPromptMeta } from "@eevee/agent";
import { type TaskReadMode, TaskReadModeSchema } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import {
  DEFAULT_ROUTER_INSTRUCTIONS,
  type ModelProfileEntry,
  ROUTER_EXTENSION,
  ROUTER_PREAMBLE,
  type ToolPolicy,
} from "../roles.ts";
import { formatBoardOverview, readBoardView } from "../views.ts";
import {
  interruptProjectWorker,
  type SpawnWorkerResult,
  sendWorkerMessage,
  spawnProjectWorker,
} from "../worker-ops.ts";
import { createAskUserTool } from "./ask-user.ts";
import {
  executeInspectWorker,
  MAX_TRANSCRIPT_LIMIT,
  TASK_FILTER_MAX_CONTEXT_LINES,
} from "./inspect-worker.ts";
import { createRouterTicketTool, TodoChecklistItemSchema } from "./router-ticket-tool.ts";

export type { SpawnWorkerResult };

export type RouterProjectInfo = {
  readonly title: string;
  readonly workspaces: readonly string[];
};

export type RouterExtensionDeps = {
  readonly cwd: string | (() => string);
  readonly workerModel?: ModelChoice | (() => ModelChoice | undefined);
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
  readonly routerInstructions?: string | (() => string | undefined);
  readonly toolPolicy?: ToolPolicy | (() => ToolPolicy | undefined);
  readonly project?: () => RouterProjectInfo;
  readonly projectMemory?: () => string | undefined;
  readonly modelProfiles?: () => string | undefined | Promise<string | undefined>;
  readonly modelProfileList?: () =>
    | readonly ModelProfileEntry[]
    | Promise<readonly ModelProfileEntry[]>;
  readonly resolveModelProfile?: (
    profileId: string,
  ) => ModelChoice | undefined | Promise<ModelChoice | undefined>;
  readonly tasks?: TaskManager;
  readonly readEntries?: (
    conversationId: ConversationId,
    limit: number,
    context: Context,
  ) => Promise<readonly EntryRecord[]>;
};

const InspectTaskModeSchema: Schema<TaskReadMode> = {
  ...TaskReadModeSchema,
  description: "For inspect task output: 'head' or 'tail' (default)",
};

function errorResult(message: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}

export function createRouterExtension(deps: RouterExtensionDeps) {
  const resolveCwd = (): string => (typeof deps.cwd === "function" ? deps.cwd() : deps.cwd);
  const getToolPolicy = (): ToolPolicy | undefined =>
    typeof deps.toolPolicy === "function" ? deps.toolPolicy() : deps.toolPolicy;
  const profileResolver = {
    ...(deps.modelProfileList === undefined ? {} : { modelProfileList: deps.modelProfileList }),
    ...(deps.resolveModelProfile === undefined
      ? {}
      : { resolveModelProfile: deps.resolveModelProfile }),
  };
  const inspectDeps = {
    tasks: deps.tasks ?? new TaskManager(),
    readEntries: deps.readEntries ?? (async () => []),
  };

  const ticketTool = createRouterTicketTool();

  const workerTool = withToolPromptMeta(
    defineTool({
      name: "worker",
      description:
        "Spawn a Worker for a Ticket, send messages or steer an active Worker, interrupt a Worker's current turn, or inspect Workers, transcripts, and background task logs.",
      parameters: obj({
        action: oneOf(["spawn", "send", "interrupt", "inspect"], {
          description: "Worker action to perform",
        }),
        target: opt(
          str({
            minLength: 1,
            description:
              "Target Worker id or Ticket id (or unique prefix/suffix) for send, interrupt, or inspect",
          }),
        ),
        workerId: opt(
          str({ minLength: 1, description: "Alias for target: Worker id or unique prefix/suffix" }),
        ),
        ticketId: opt(
          str({
            minLength: 1,
            description:
              "For spawn: existing draft Ticket id to start. For send/interrupt/inspect: target Ticket id",
          }),
        ),
        title: opt(
          str({
            minLength: 1,
            description: "Inline Ticket title when spawning without an existing ticketId",
          }),
        ),
        body: opt(str({ description: "Inline Ticket Markdown specification body when spawning" })),
        todos: opt(
          arr(TodoChecklistItemSchema, { description: "Initial TODO checklist when spawning" }),
        ),
        name: opt(
          str({
            minLength: 1,
            description: "Short human-readable Worker name (defaults to Ticket title)",
          }),
        ),
        prompt: opt(
          str({
            description:
              "Additional dispatch instructions appended to the Ticket briefing on spawn",
          }),
        ),
        cwd: opt(
          str({
            minLength: 1,
            description: "Worker workspace directory; relative paths resolve from the project root",
          }),
        ),
        profile: opt(str({ minLength: 1, description: "Model profile name for spawn or send" })),
        message: opt(
          str({ minLength: 1, description: "Message text for the Worker when action='send'" }),
        ),
        whenBusy: opt(
          oneOf(["followUp", "steer"], {
            description: "For send: 'followUp' (default) or 'steer'",
          }),
        ),
        mode: opt(InspectTaskModeSchema),
        include: opt(
          oneOf(["summary", "transcript", "tasks"], {
            description: "What to inspect for the Worker when action='inspect' (default summary)",
          }),
        ),
        taskId: opt(
          str({
            minLength: 1,
            description: "Background task id or prefix when action='inspect' and include='tasks'",
          }),
        ),
        bytes: opt(num({ description: "Max bytes of task output to read" })),
        sinceBytes: opt(num({ description: "Incremental byte cursor for task output" })),
        endByte: opt(
          num({ description: "Backward paging upper bound byte offset for task output" }),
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
            description: `Context lines around each filtered match, 0–${TASK_FILTER_MAX_CONTEXT_LINES} (requires filter)`,
          }),
        ),
        limit: opt(
          int({
            minimum: 1,
            maximum: MAX_TRANSCRIPT_LIMIT,
            description:
              "Number of recent transcript entries when action='inspect' and include='transcript' (default 20)",
          }),
        ),
      }),
      structuredOutputSchema: obj(
        {
          action: oneOf(["spawn", "send", "interrupt", "inspect"]),
          workerId: opt(str()),
          ticketId: opt(str()),
          conversationId: opt(num()),
          name: opt(str()),
          cwd: opt(str()),
          profile: opt(str()),
          status: opt(str()),
          delivered: opt(bool()),
          queued: opt(bool()),
          scope: opt(oneOf(["board", "summary", "transcript", "tasks", "task_output"])),
          workers: opt(arr(obj({}, { open: true }))),
          tickets: opt(arr(obj({}, { open: true }))),
          questions: opt(arr(obj({}, { open: true }))),
          entries: opt(arr(obj({}, { open: true }))),
          tasks: opt(arr(obj({}, { open: true }))),
          taskId: opt(str()),
          command: opt(str()),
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
      ),
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        if (args.whenBusy !== undefined && args.action !== "send") {
          return errorResult(
            `whenBusy is only valid when action='send' (received action='${args.action}').`,
          );
        }
        if (args.mode !== undefined) {
          if (args.action === "send") {
            return errorResult(
              "mode is not valid when action='send'; use whenBusy ('followUp' or 'steer') instead.",
            );
          }
          const inspectTarget = args.target ?? args.workerId ?? args.ticketId;
          if (
            args.action !== "inspect" ||
            inspectTarget === undefined ||
            inspectTarget.trim() === "" ||
            args.include !== "tasks" ||
            args.taskId === undefined ||
            args.taskId.trim() === ""
          ) {
            return errorResult(
              "mode is only valid when action='inspect' with target, include='tasks', and taskId.",
            );
          }
        }

        try {
          if (args.action === "inspect") {
            const rawTarget = args.target ?? args.workerId ?? args.ticketId;
            return executeInspectWorker(
              inspectDeps,
              api,
              {
                ...(rawTarget === undefined ? {} : { target: rawTarget }),
                ...(args.include === undefined ? {} : { include: args.include }),
                ...(args.taskId === undefined ? {} : { taskId: args.taskId }),
                ...(args.mode === undefined ? {} : { mode: args.mode }),
                ...(args.bytes === undefined ? {} : { bytes: args.bytes }),
                ...(args.sinceBytes === undefined ? {} : { sinceBytes: args.sinceBytes }),
                ...(args.endByte === undefined ? {} : { endByte: args.endByte }),
                ...(args.filter === undefined ? {} : { filter: args.filter }),
                ...(args.contextLines === undefined ? {} : { contextLines: args.contextLines }),
                ...(args.limit === undefined ? {} : { limit: args.limit }),
              },
              context,
            );
          }

          if (args.action === "spawn") {
            const defaultModel =
              typeof deps.workerModel === "function" ? deps.workerModel() : deps.workerModel;
            const created = await spawnProjectWorker(
              api,
              {
                ...profileResolver,
                cwd: resolveCwd(),
                models: api.models,
                registry: api.registry,
                ...(defaultModel === undefined ? {} : { defaultModel }),
                ...(deps.workerCompaction === undefined
                  ? {}
                  : { workerCompaction: deps.workerCompaction }),
                toolPolicy: getToolPolicy(),
              },
              {
                ...(args.ticketId === undefined ? {} : { ticketId: args.ticketId }),
                ...(args.title === undefined ? {} : { title: args.title }),
                ...(args.body === undefined ? {} : { body: args.body }),
                ...(args.todos === undefined ? {} : { todos: args.todos }),
                ...(args.name === undefined ? {} : { name: args.name }),
                ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
                ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
                ...(args.profile === undefined ? {} : { profile: args.profile }),
              },
              context,
            );
            return {
              output: [
                {
                  type: "text",
                  text: `Queued ${created.workerId} (${created.name}) with ticket ${created.ticketId}. It will start when a Worker slot is free.`,
                },
              ],
              structuredOutput: {
                action: "spawn",
                ...created,
              },
            };
          }

          const rawTarget = args.target ?? args.workerId ?? args.ticketId;
          if (rawTarget === undefined || rawTarget.trim() === "") {
            return errorResult(
              `target (workerId or ticketId) is required when action='${args.action}'.`,
            );
          }

          if (args.action === "interrupt") {
            const interrupted = await interruptProjectWorker(api, rawTarget, context);
            return {
              output: [
                {
                  type: "text",
                  text: `Interrupted worker ${interrupted.workerId} (status: ${interrupted.status}).`,
                },
              ],
              structuredOutput: {
                action: "interrupt",
                workerId: interrupted.workerId,
                ticketId: interrupted.ticketId,
                status: interrupted.status,
              },
            };
          }

          if (args.message === undefined || args.message.trim() === "") {
            return errorResult("message is required when action='send'.");
          }
          const outcome = await sendWorkerMessage(
            api,
            {
              target: rawTarget,
              message: args.message,
              ...(args.whenBusy === undefined ? {} : { whenBusy: args.whenBusy }),
              ...(args.profile === undefined ? {} : { profile: args.profile }),
              requestId: `eevee.worker-send:${api.taskId}`,
            },
            {
              ...profileResolver,
              models: api.models,
              ...(deps.workerCompaction === undefined
                ? {}
                : { workerCompaction: deps.workerCompaction }),
            },
            context,
          );
          const delivery = outcome.queued
            ? `Appended message to queued worker ${outcome.workerId} (ticket ${outcome.ticketId}).`
            : `Delivered message to worker ${outcome.workerId} (ticket ${outcome.ticketId}).`;
          return {
            output: [{ type: "text", text: delivery }],
            structuredOutput: {
              action: "send",
              workerId: outcome.workerId,
              ticketId: outcome.ticketId,
              delivered: true,
              queued: outcome.queued,
            },
          };
        } catch (error) {
          if (error instanceof ProjectError) return errorResult(error.message);
          throw error;
        }
      },
    }),
    {
      promptSnippet:
        "Spawn a Worker for a Ticket, send/steer messages, interrupt, or inspect runs and task logs",
      promptGuidelines: [
        "Use worker(spawn) for implementation, multi-step investigation, and verification; handle single known-path read-only lookups directly.",
        "Give each Ticket/Worker a self-contained briefing: the goal, prior findings or ruled-out options, relevant paths and constraints, whether to investigate or edit, and expected verification; for open investigations, hand over the question rather than a fragile step-by-step procedure, and state any report-length limit. The Worker cannot see this conversation.",
        "Use worker(send) (with whenBusy='steer' to redirect an active run or default 'followUp') to reply or steer a Worker within its Ticket, worker(interrupt) to pause an active turn while keeping background tasks alive, and worker(inspect) to check board state, transcripts, or task output.",
      ],
    },
  );

  const askUser = createAskUserTool();

  const projectSection = section("project", () => {
    const cwd = resolveCwd();
    const info = deps.project?.() ?? {
      title: basename(cwd) || cwd,
      workspaces: [cwd],
    };
    const dirs = info.workspaces.length > 0 ? info.workspaces : [cwd];
    return [`Project: ${info.title}`, "Workspaces:", ...dirs.map((dir) => `- ${dir}`)].join("\n");
  });

  const routerRoleSection = section("router-role", () => {
    const raw =
      typeof deps.routerInstructions === "function"
        ? deps.routerInstructions()
        : deps.routerInstructions;
    const text = (raw ?? DEFAULT_ROUTER_INSTRUCTIONS).trim();
    return text ? text : undefined;
  });

  const boardOverviewSection = section("board-overview", async (input, context) => {
    const view = await readBoardView(input.read, context);
    return formatBoardOverview(view);
  });

  const modelProfilesSection = section("model-profiles", async () => {
    const text = (await deps.modelProfiles?.())?.trim();
    return text ? text : undefined;
  });

  const projectMemorySection = section("project-memory", () => {
    const text = deps.projectMemory?.()?.trim();
    return text ? text : undefined;
  });

  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [ticketTool, workerTool, askUser],
    sections: [
      projectSection,
      routerRoleSection,
      modelProfilesSection,
      projectMemorySection,
      boardOverviewSection,
    ],
    wraps: [
      wrapSection("preamble", (base) => ({
        ...base,
        render: () => ROUTER_PREAMBLE,
      })),
    ],
  });
}
