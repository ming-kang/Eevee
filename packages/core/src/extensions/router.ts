import { basename, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  configure,
  defineExtension,
  defineTool,
  type EntryRecord,
  section,
  type ToolExecutionResult,
  UserEntry,
  wrapSection,
} from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type ModelChoice, TaskManager, withToolPromptMeta } from "@eevee/agent";
import {
  generateTicketId,
  generateWorkerId,
  ProjectBoardDoc,
  readBoard,
  readTickets,
  readWorker,
  readWorkers,
  resolveWorkerOrTicketTarget,
  TicketDoc,
  type TicketId,
  WorkerDoc,
  type WorkerId,
} from "../docs.ts";
import { ProjectError } from "../errors.ts";
import {
  buildWorkerAgent,
  DEFAULT_ROUTER_INSTRUCTIONS,
  type ModelProfileEntry,
  parseModelSpec,
  ROUTER_EXTENSION,
  ROUTER_PREAMBLE,
  type ToolPolicy,
} from "../roles.ts";
import { resolveWorkerStatus } from "../status.ts";
import {
  formatBoardOverview,
  formatTicketMarkdown,
  formatWorkerBriefing,
  readBoardView,
} from "../views.ts";
import {
  buildWorkerMessageSubmission,
  createProjectTicket,
  deleteProjectTicket,
  resolveTicketDoc,
  updateProjectTicket,
} from "../worker-ops.ts";
import { createAskUserTool } from "./ask-user.ts";
import {
  executeInspectWorker,
  MAX_TRANSCRIPT_LIMIT,
  TASK_FILTER_MAX_CONTEXT_LINES,
} from "./inspect-worker.ts";

export type RouterProjectInfo = {
  readonly title: string;
  readonly workspaces: readonly string[];
};

export type RouterExtensionDeps = {
  readonly cwd: string | (() => string);
  readonly workerModel?: ModelChoice | (() => ModelChoice | undefined);
  readonly routerInstructions?: string;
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

export type SpawnWorkerResult = {
  readonly workerId: WorkerId;
  readonly ticketId: TicketId;
  readonly conversationId: ConversationId;
  readonly name: string;
  readonly cwd: string;
  readonly profile?: string;
  readonly status: "queued";
};

function errorResult(message: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}

type ResolvedProfile =
  | { readonly profileId: string; readonly model: ModelChoice }
  | { readonly error: string };

async function resolveProfileChoice(
  deps: RouterExtensionDeps,
  rawProfile: string,
  models: Models,
): Promise<ResolvedProfile> {
  const trimmed = rawProfile.trim();
  if (trimmed === "") {
    return { error: "Model profile must not be empty." };
  }

  if (deps.resolveModelProfile !== undefined) {
    const resolved = await deps.resolveModelProfile(trimmed);
    if (resolved !== undefined) {
      if (models.getModel(resolved.provider, resolved.modelId) === undefined) {
        return {
          error: `Model profile "${trimmed}" references unknown model ${resolved.provider}/${resolved.modelId}.`,
        };
      }
      return { profileId: trimmed, model: resolved };
    }
  }

  if (deps.modelProfileList !== undefined) {
    const list = await deps.modelProfileList();
    const matched =
      list.find((entry) => entry.id === trimmed) ??
      list.find((entry) => entry.id.toLowerCase() === trimmed.toLowerCase());
    if (matched !== undefined) {
      if (models.getModel(matched.model.provider, matched.model.modelId) === undefined) {
        return {
          error: `Model profile "${matched.id}" references unknown model ${matched.model.provider}/${matched.model.modelId}.`,
        };
      }
      return { profileId: matched.id, model: matched.model };
    }
  }

  if (trimmed.includes("/")) {
    const parsed = parseModelSpec(trimmed, models);
    if (parsed !== undefined) {
      return { profileId: trimmed, model: parsed };
    }
  }

  if (deps.modelProfileList !== undefined) {
    const list = await deps.modelProfileList();
    const names = list.map((entry) => entry.id).join(", ");
    if (names.length > 0) {
      return {
        error: `Unknown model profile "${trimmed}". Available profiles: ${names}.`,
      };
    }
  }
  return { error: `Unknown model profile "${trimmed}".` };
}

export function createRouterExtension(deps: RouterExtensionDeps) {
  const resolveCwd = (): string => (typeof deps.cwd === "function" ? deps.cwd() : deps.cwd);
  const getToolPolicy = (): ToolPolicy | undefined =>
    typeof deps.toolPolicy === "function" ? deps.toolPolicy() : deps.toolPolicy;
  const inspectDeps = {
    tasks: deps.tasks ?? new TaskManager(),
    readEntries: deps.readEntries ?? (async () => []),
  };

  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Create, update, read, list, close, or delete project Tickets. Draft Tickets can be co-created and refined with the user before dispatching a Worker.",
      parameters: obj({
        action: oneOf(["create", "update", "read", "list", "close", "delete"], {
          description: "Ticket action to perform",
        }),
        ticketId: opt(
          str({
            minLength: 1,
            description:
              "Target Ticket id or unique prefix/suffix (required for update, read, close, delete)",
          }),
        ),
        title: opt(
          str({
            minLength: 1,
            description: "Ticket title (required for create; optional for update)",
          }),
        ),
        body: opt(
          str({
            description: "Markdown specification body for create or update",
          }),
        ),
        todos: opt(
          arr(
            obj({
              content: str({ minLength: 1, description: "Step description" }),
              status: oneOf(["pending", "in_progress", "completed"], {
                description: "Step status",
              }),
            }),
            { description: "Structured TODO checklist for create or update" },
          ),
        ),
        status: opt(
          oneOf(["all", "draft", "open", "closed", "done", "cancelled"], {
            description:
              "For close: 'done' or 'cancelled'. For list: filter by 'all' | 'draft' | 'open' | 'closed' | 'done' | 'cancelled'",
          }),
        ),
        note: opt(
          str({
            description: "Optional closing note when action='close' (or update)",
          }),
        ),
      }),
      structuredOutputSchema: obj(
        {
          action: oneOf(["create", "update", "read", "list", "close", "delete"]),
          ticket: opt(
            obj(
              {
                id: str(),
                title: str(),
                body: str(),
                status: oneOf(["draft", "open", "done", "cancelled"]),
                todos: arr(
                  obj({
                    content: str(),
                    status: oneOf(["pending", "in_progress", "completed"]),
                  }),
                ),
                workerId: opt(str()),
                note: opt(str()),
                createdAt: num(),
                updatedAt: num(),
                closedAt: opt(num()),
              },
              { open: true },
            ),
          ),
          tickets: opt(
            arr(
              obj(
                {
                  id: str(),
                  title: str(),
                  body: str(),
                  status: oneOf(["draft", "open", "done", "cancelled"]),
                  todos: arr(
                    obj({
                      content: str(),
                      status: oneOf(["pending", "in_progress", "completed"]),
                    }),
                  ),
                  workerId: opt(str()),
                  note: opt(str()),
                  createdAt: num(),
                  updatedAt: num(),
                  closedAt: opt(num()),
                },
                { open: true },
              ),
            ),
          ),
          workerClosed: opt(bool()),
          deletedTicketId: opt(str()),
        },
        { open: true },
      ),
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        try {
          if (args.action === "create") {
            if (args.title === undefined || args.title.trim() === "") {
              return errorResult("title is required when action='create'.");
            }
            const ticket = await createProjectTicket(
              api,
              {
                title: args.title,
                ...(args.body === undefined ? {} : { body: args.body }),
                ...(args.todos === undefined ? {} : { todos: args.todos }),
              },
              context,
            );
            return {
              output: [
                {
                  type: "text",
                  text: `Created draft ticket ${ticket.id} ("${ticket.title}").\n\n${formatTicketMarkdown(ticket)}`,
                },
              ],
              structuredOutput: { action: "create", ticket },
            };
          }

          if (args.action === "update") {
            if (args.ticketId === undefined || args.ticketId.trim() === "") {
              return errorResult("ticketId is required when action='update'.");
            }
            const { ticket } = await updateProjectTicket(
              api,
              args.ticketId,
              {
                ...(args.title === undefined ? {} : { title: args.title }),
                ...(args.body === undefined ? {} : { body: args.body }),
                ...(args.todos === undefined ? {} : { todos: args.todos }),
                ...(args.note === undefined ? {} : { note: args.note }),
              },
              context,
            );
            return {
              output: [
                {
                  type: "text",
                  text: `Updated ticket ${ticket.id} ("${ticket.title}").\n\n${formatTicketMarkdown(ticket)}`,
                },
              ],
              structuredOutput: { action: "update", ticket },
            };
          }

          if (args.action === "read") {
            if (args.ticketId === undefined || args.ticketId.trim() === "") {
              return errorResult("ticketId is required when action='read'.");
            }
            const ticket = await resolveTicketDoc(api, args.ticketId, context);
            return {
              output: [{ type: "text", text: formatTicketMarkdown(ticket) }],
              structuredOutput: { action: "read", ticket },
            };
          }

          if (args.action === "list") {
            const allTickets = await readTickets(api, context);
            const filter = args.status ?? "all";
            const filtered = allTickets.filter((ticket) => {
              if (filter === "all") return true;
              if (filter === "closed")
                return ticket.status === "done" || ticket.status === "cancelled";
              return ticket.status === filter;
            });
            if (filtered.length === 0) {
              return {
                output: [{ type: "text", text: "Tickets: none matching filter." }],
                structuredOutput: { action: "list", tickets: [] },
              };
            }
            const lines = filtered.map((ticket) => {
              const completed = ticket.todos.filter((t) => t.status === "completed").length;
              const todosSuffix =
                ticket.todos.length > 0 ? ` (${completed}/${ticket.todos.length} todos)` : "";
              const workerSuffix =
                ticket.workerId === undefined ? "" : ` [worker: ${ticket.workerId}]`;
              const noteSuffix = ticket.note === undefined ? "" : ` — ${ticket.note}`;
              return `- ${ticket.id} [${ticket.status}] "${ticket.title}"${workerSuffix}${todosSuffix}${noteSuffix}`;
            });
            return {
              output: [
                { type: "text", text: `Tickets (${filtered.length}):\n${lines.join("\n")}` },
              ],
              structuredOutput: { action: "list", tickets: filtered },
            };
          }

          if (args.action === "close") {
            if (args.ticketId === undefined || args.ticketId.trim() === "") {
              return errorResult("ticketId is required when action='close'.");
            }
            if (args.status !== "done" && args.status !== "cancelled") {
              return errorResult("status must be 'done' or 'cancelled' when action='close'.");
            }
            const { ticket, workerClosed } = await updateProjectTicket(
              api,
              args.ticketId,
              {
                status: args.status,
                ...(args.note === undefined ? {} : { note: args.note }),
              },
              context,
            );
            const workerSuffix =
              workerClosed && ticket.workerId !== undefined
                ? ` and closed worker ${ticket.workerId}`
                : "";
            return {
              output: [
                {
                  type: "text",
                  text: `Closed ticket ${ticket.id} as ${ticket.status}${workerSuffix}.`,
                },
              ],
              structuredOutput: { action: "close", ticket, workerClosed },
            };
          }

          if (args.ticketId === undefined || args.ticketId.trim() === "") {
            return errorResult("ticketId is required when action='delete'.");
          }
          const deletedTicketId = await deleteProjectTicket(api, args.ticketId, context);
          return {
            output: [{ type: "text", text: `Deleted draft ticket ${deletedTicketId}.` }],
            structuredOutput: { action: "delete", deletedTicketId },
          };
        } catch (error) {
          if (error instanceof ProjectError) return errorResult(error.message);
          throw error;
        }
      },
    }),
    {
      promptSnippet: "Create, update, read, list, close, or delete project Tickets",
      promptGuidelines: [
        'Use ticket({ action: "create" | "update" }) to draft and refine Markdown specifications and initial TODOs before spawning a Worker, or ticket({ action: "read" }) when the user references a Ticket ID.',
        'Use ticket({ action: "close", ticketId, status: "done" | "cancelled" }) when a Ticket finishes; closing a Ticket automatically closes its bound Worker and background tasks.',
      ],
    },
  );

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
          str({
            minLength: 1,
            description: "Alias for target: Worker id or unique prefix/suffix",
          }),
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
        body: opt(
          str({
            description: "Inline Ticket Markdown specification body when spawning",
          }),
        ),
        todos: opt(
          arr(
            obj({
              content: str({ minLength: 1, description: "Step description" }),
              status: oneOf(["pending", "in_progress", "completed"], {
                description: "Step status",
              }),
            }),
            { description: "Initial TODO checklist when spawning" },
          ),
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
        profile: opt(
          str({
            minLength: 1,
            description: "Model profile name for spawn or send",
          }),
        ),
        message: opt(
          str({
            minLength: 1,
            description: "Message text for the Worker when action='send'",
          }),
        ),
        mode: opt(
          oneOf(["head", "tail", "followUp", "steer"], {
            description:
              "For send: 'followUp' (default) or 'steer'. For inspect task output: 'head' or 'tail' (default)",
          }),
        ),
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
        if (args.action === "inspect") {
          const rawTarget = args.target ?? args.workerId ?? args.ticketId;
          const readMode = args.mode === "head" || args.mode === "tail" ? args.mode : undefined;
          return executeInspectWorker(
            inspectDeps,
            api,
            {
              ...(rawTarget === undefined ? {} : { target: rawTarget }),
              ...(args.include === undefined ? {} : { include: args.include }),
              ...(args.taskId === undefined ? {} : { taskId: args.taskId }),
              ...(readMode === undefined ? {} : { mode: readMode }),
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
          const defaultWorkerModel =
            typeof deps.workerModel === "function" ? deps.workerModel() : deps.workerModel;
          let effectiveModel: ModelChoice | undefined = defaultWorkerModel;
          let resolvedProfileId: string | undefined;

          if (args.profile !== undefined) {
            const resolved = await resolveProfileChoice(deps, args.profile, api.models);
            if ("error" in resolved) return errorResult(resolved.error);
            resolvedProfileId = resolved.profileId;
            effectiveModel = resolved.model;
          }

          let existingDraftId: TicketId | undefined;
          if (args.ticketId !== undefined && args.ticketId.trim() !== "") {
            try {
              const existingTicket = await resolveTicketDoc(api, args.ticketId, context);
              if (existingTicket.status !== "draft" || existingTicket.workerId !== undefined) {
                return errorResult(
                  `Ticket ${existingTicket.id} is already ${existingTicket.status}${existingTicket.workerId === undefined ? "" : ` (assigned to ${existingTicket.workerId})`}; each Ticket can only be assigned to one Worker.`,
                );
              }
              existingDraftId = existingTicket.id;
            } catch (error) {
              if (error instanceof ProjectError) return errorResult(error.message);
              throw error;
            }
          } else {
            const candidateTitle = (args.title ?? args.name)?.trim();
            if (candidateTitle === undefined || candidateTitle === "") {
              return errorResult(
                "spawn requires either ticketId (of a draft Ticket) or title (or name).",
              );
            }
          }

          const cwd = resolve(resolveCwd(), args.cwd ?? ".");
          const thinkingLevel: ModelThinkingLevel | undefined = effectiveModel?.thinkingLevel;

          type SpawnCommitOutcome =
            | { readonly error: string }
            | { readonly created: SpawnWorkerResult };

          const outcome = await api.commit(async (tx): Promise<SpawnCommitOutcome> => {
            const board = await tx.doc(ProjectBoardDoc);
            const now = api.now();
            const workerId = generateWorkerId(board.workerOrder);

            let ticketId: TicketId;
            let ticketTitle: string;
            let ticketBody: string;
            let ticketTodos: { content: string; status: "pending" | "in_progress" | "completed" }[];

            if (existingDraftId !== undefined) {
              if (!board.ticketOrder.includes(existingDraftId)) {
                return { error: `Unknown ticket ${existingDraftId}.` };
              }
              const ticket = await tx.doc(TicketDoc, existingDraftId, null);
              if (ticket.status !== "draft" || ticket.workerId !== undefined) {
                return {
                  error: `Ticket ${ticket.id} is already ${ticket.status}${ticket.workerId === undefined ? "" : ` (assigned to ${ticket.workerId})`}; each Ticket can only be assigned to one Worker.`,
                };
              }
              if (args.title !== undefined && args.title.trim() !== "") {
                ticket.title = args.title.trim();
              }
              if (args.body !== undefined) {
                ticket.body = args.body;
              }
              if (args.todos !== undefined) {
                ticket.todos = args.todos.map((item) => ({
                  content: item.content,
                  status: item.status,
                }));
              }
              ticket.status = "open";
              ticket.workerId = workerId;
              ticket.updatedAt = now;

              ticketId = ticket.id;
              ticketTitle = ticket.title;
              ticketBody = ticket.body;
              ticketTodos = ticket.todos;
            } else {
              ticketId = generateTicketId(board.ticketOrder);
              board.ticketOrder.push(ticketId);
              const inlineTitle = (args.title ?? args.name ?? "").trim();
              const ticket = await tx.doc(TicketDoc, ticketId, null);
              ticket.id = ticketId;
              ticket.title = inlineTitle;
              ticket.body = args.body ?? "";
              ticket.todos = (args.todos ?? []).map((item) => ({
                content: item.content,
                status: item.status,
              }));
              ticket.status = "open";
              ticket.workerId = workerId;
              ticket.createdAt = now;
              ticket.updatedAt = now;

              ticketTitle = ticket.title;
              ticketBody = ticket.body;
              ticketTodos = ticket.todos;
            }

            const workerName = (args.name ?? ticketTitle).trim();
            const briefing = formatWorkerBriefing({
              ticket: {
                id: ticketId,
                title: ticketTitle,
                body: ticketBody,
                todos: ticketTodos,
              },
              ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
            });

            const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
            const workerAgent = buildWorkerAgent({
              snapshot: api.registry,
              ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
              ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
              cwd,
              toolPolicy: getToolPolicy(),
            });
            await configure(tx, conversation.id, workerAgent);
            await tx.appendEntry(UserEntry, conversation.id, {
              model: [{ role: "user", content: briefing, timestamp: now }],
            });

            board.workerOrder.push(workerId);
            const worker = await tx.doc(WorkerDoc, workerId, null);
            worker.id = workerId;
            worker.ticketId = ticketId;
            worker.name = workerName;
            worker.cwd = cwd;
            worker.conversationId = conversation.id;
            if (resolvedProfileId !== undefined) worker.profile = resolvedProfileId;
            if (effectiveModel !== undefined) worker.model = effectiveModel;
            worker.createdAt = now;

            board.pendingStarts.push({
              workerId,
              requestId: `eevee.worker.start:${workerId}`,
            });

            return {
              created: {
                workerId,
                ticketId,
                conversationId: conversation.id,
                name: workerName,
                cwd,
                ...(resolvedProfileId === undefined ? {} : { profile: resolvedProfileId }),
                status: "queued" as const,
              },
            };
          }, context);

          if ("error" in outcome) return errorResult(outcome.error);
          const { created } = outcome;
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

        const boardSnapshot = await readBoard(api, context);
        const [workers, tickets] = await Promise.all([
          readWorkers(api, context, boardSnapshot),
          readTickets(api, context, boardSnapshot),
        ]);
        const targetRes = resolveWorkerOrTicketTarget(workers, tickets, rawTarget);
        if (targetRes.kind !== "match") {
          return errorResult(targetRes.message);
        }
        const existing = targetRes.worker;
        const workerId = existing.id;

        if (args.action === "interrupt") {
          if (existing.closedAt !== undefined) {
            return errorResult(`Worker ${workerId} is already closed.`);
          }
          const workerConv = await api.conversation(existing.conversationId, context);
          if (workerConv === undefined) {
            return errorResult(`Worker ${workerId} conversation is unavailable.`);
          }
          await workerConv.abort(context);
          const [board, refreshed] = await Promise.all([
            readBoard(api, context),
            readWorker(api, workerId, context),
          ]);
          const pendingIds = board?.pendingStarts.map((start) => start.workerId) ?? [];
          const status =
            refreshed === undefined
              ? "closed"
              : await resolveWorkerStatus(api, refreshed, pendingIds, context);
          return {
            output: [{ type: "text", text: `Interrupted worker ${workerId} (status: ${status}).` }],
            structuredOutput: {
              action: "interrupt",
              workerId,
              ticketId: existing.ticketId,
              status,
            },
          };
        }

        if (args.message === undefined || args.message.trim() === "") {
          return errorResult("message is required when action='send'.");
        }
        if (existing.closedAt !== undefined) {
          return errorResult(`Worker ${workerId} is closed.`);
        }
        if (
          targetRes.ticket !== undefined &&
          (targetRes.ticket.status === "done" || targetRes.ticket.status === "cancelled")
        ) {
          return errorResult(
            `Ticket ${targetRes.ticket.id} is already ${targetRes.ticket.status}.`,
          );
        }

        let resolvedProfile:
          | { readonly profileId: string; readonly model: ModelChoice }
          | undefined;
        if (args.profile !== undefined) {
          const res = await resolveProfileChoice(deps, args.profile, api.models);
          if ("error" in res) return errorResult(res.error);
          resolvedProfile = res;
        }

        const conversation = await api.conversation(existing.conversationId, context);
        if (conversation === undefined) {
          return errorResult(`Worker ${workerId} conversation is unavailable.`);
        }

        const sendMode = args.mode === "steer" ? "steer" : "followUp";

        type SendCommitOutcome =
          | { readonly error: string }
          | {
              readonly workerId: WorkerId;
              readonly ticketId: TicketId;
              readonly queued: boolean;
            };

        const outcome = await api.commit(async (tx): Promise<SendCommitOutcome> => {
          const board = await tx.doc(ProjectBoardDoc);
          if (!board.workerOrder.includes(workerId)) {
            return { error: `Unknown worker ${workerId}.` };
          }
          const worker = await tx.doc(WorkerDoc, workerId, null);
          if (worker.closedAt !== undefined) {
            return { error: `Worker ${workerId} is closed.` };
          }
          if (board.ticketOrder.includes(worker.ticketId)) {
            const ticket = await tx.doc(TicketDoc, worker.ticketId, null);
            if (ticket.status === "done" || ticket.status === "cancelled") {
              return { error: `Ticket ${ticket.id} is already ${ticket.status}.` };
            }
          }

          const queued = board.pendingStarts.some((start) => start.workerId === workerId);
          await conversation.admit(
            tx,
            buildWorkerMessageSubmission({
              queued,
              text: args.message ?? "",
              whenBusy: sendMode,
              onAbort: "keep",
              requestId: `eevee.worker-send:${api.taskId}`,
              timestamp: api.now(),
            }),
          );

          if (resolvedProfile !== undefined) {
            worker.profile = resolvedProfile.profileId;
            worker.model = resolvedProfile.model;
            await configure(tx, worker.conversationId, {
              model: {
                provider: resolvedProfile.model.provider,
                modelId: resolvedProfile.model.modelId,
              },
              thinkingLevel: resolvedProfile.model.thinkingLevel ?? null,
            });
          }

          return {
            workerId,
            ticketId: worker.ticketId,
            queued,
          };
        }, context);

        if ("error" in outcome) return errorResult(outcome.error);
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
      },
    }),
    {
      promptSnippet:
        "Spawn a Worker for a Ticket, send messages/steer, interrupt a run, or inspect Workers and task logs",
      promptGuidelines: [
        'Use worker({ action: "spawn" }) for substantial implementation, multi-step investigation, and verification; handle single known-path read-only lookups directly.',
        "Give each Ticket/Worker a self-contained briefing: the goal, prior findings or ruled-out options, relevant paths and constraints, whether to investigate or edit, and expected verification; for open investigations, hand over the question rather than a fragile step-by-step procedure, and state any report-length limit. The Worker cannot see this conversation.",
        'Use worker({ action: "send" }) to reply or steer a Worker within its Ticket, worker({ action: "interrupt" }) to pause an active turn while keeping background tasks alive, and worker({ action: "inspect" }) to check board state, transcripts, or task output.',
        "Keep ownership of synthesis: verify Worker edits and test evidence before closing a Ticket as done, and avoid concurrent Workers writing to the same files or shared state.",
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
    const text = (deps.routerInstructions ?? DEFAULT_ROUTER_INSTRUCTIONS).trim();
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
