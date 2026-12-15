import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, section, wrapSection } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  type CreateTicketRequest,
  ListTicketsResponseSchema,
  ReportDescriptionSchema,
  SearchTodayResponseSchema,
  type SendTicketResponse,
  SendTicketResponseSchema,
  type Ticket,
  TicketAcceptanceInputSchema,
  TicketResultsResponseSchema,
  TicketSchema,
  TodayPageResponseSchema,
  type UpdateTicketRequest,
  validateWithSchema,
  WORKER_HISTORIES,
  type WorkerTarget,
  WorkerTargetSchema,
  WorkerTitleSchema,
} from "@eevee/protocol";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_EXTENSION, ROUTER_PREAMBLE } from "../roles.ts";
import { formatHistoricalResult, formatTicketText, ticketLabel } from "../router-tickets.ts";
import { listTickets, requireTicketInTx, toTicket } from "../ticket-ops.ts";
import { listTicketAcceptances, readTicketEvidence, reportIndexInTx } from "../ticket-results.ts";
import {
  editToday,
  formatTodayOutline,
  markRouterTodayRead,
  readTodayPage,
  routerTodayLine,
  searchToday,
} from "../today-ops.ts";
import { createAskUserTool } from "./ask-user.ts";
import {
  describeReport,
  readTicketSection,
  sectionResults,
  ticketSectionFields,
} from "./ticket-sections.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const SEND_HINT =
  'Use action="send" with target={kind:"new",title:"...",assignment:"..."} and a message.';

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
  readonly create: (input: CreateTicketRequest, context: Context) => Promise<Ticket>;
  readonly update: (id: string, input: UpdateTicketRequest, context: Context) => Promise<Ticket>;
  readonly send: (
    id: string,
    target: WorkerTarget,
    content: string,
    callId: string,
    taskId: number,
    context: Context,
  ) => Promise<SendTicketResponse>;
};

export function createRouterExtension(deps: RouterTicketDeps) {
  const { config } = deps;
  const ticketParameters = obj({
    action: StringEnum(["list", "read", "update", "send"] as const, {
      description:
        "list Tickets, read one, update one (or create a draft when ticketId is omitted), or send a message to its Worker",
    }),
    ticketId: opt(
      str({
        minLength: 1,
        description: "Ticket id (required for read and send; omit on update to create)",
      }),
    ),
    target: opt(
      obj(
        {
          kind: StringEnum(["new", "continue"] as const),
          title: opt(WorkerTitleSchema),
          history: opt(
            StringEnum(WORKER_HISTORIES, {
              description:
                "New Worker only: read this Ticket's reports and progress (default) or only its own.",
            }),
          ),
          assignment: opt(
            str({ minLength: 1, description: "new only: self-contained assignment" }),
          ),
          profile: opt(str({ minLength: 1, description: "new only: model profile" })),
          conversationId: opt(
            int({
              minimum: 1,
              description: "continue only: Worker from ticket read or a send receipt",
            }),
          ),
        },
        { description: "send only: start a new Worker or continue one by conversationId" },
      ),
    ),
    conversationId: opt(
      int({ minimum: 1, description: "Worker to stop with update status=stopped" }),
    ),
    allWorkers: opt(
      bool({
        description:
          "Set true with status=stopped to stop the entire Ticket, including all Workers and services, instead of selecting one Worker.",
      }),
    ),
    run: opt(
      int({
        minimum: 1,
        description: "Run number to read, or to stop together with its conversationId",
      }),
    ),
    title: opt(str({ minLength: 1, description: "Ticket title (required when creating)" })),
    body: opt(str({ description: "Markdown specification" })),
    ...ticketSectionFields,
    description: opt(ReportDescriptionSchema),
    check: opt(
      arr(str({ minLength: 1 }), {
        description: "Tick these to-do ids without replacing the list.",
      }),
    ),
    uncheck: opt(arr(str({ minLength: 1 }), { description: "Untick these to-do ids." })),
    expectedRevision: opt(
      int({
        minimum: 1,
        description:
          "Update only: guard against changes since read. Required for done or replacing existing to-dos.",
      }),
    ),
    todos: opt(
      arr(
        obj({
          id: opt(str({ description: "Existing to-do id such as t1; omit to add a new to-do" })),
          text: str({ minLength: 1, description: "To-do text" }),
          done: opt(bool({ description: "Whether the to-do is done" })),
        }),
        {
          description:
            "The whole to-do list: items with an id are kept and edited, items without one are added, and missing items are removed",
        },
      ),
    ),
    profile: opt(
      str({ description: 'Model profile name for the Worker; pass "" on update to clear' }),
    ),
    acceptance: opt(TicketAcceptanceInputSchema),
    status: opt(
      StringEnum(["stopped", "done"] as const, {
        description:
          "stopped requires conversationId and run, or allWorkers=true. done requires expectedRevision and acceptance.runs after verifying idle work",
      }),
    ),
    message: opt(
      str({
        minLength: 1,
        description:
          "Message for the Worker (send only): starts a draft, steers a running Worker, or resumes a finished one",
      }),
    ),
  });

  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        'List, read or update Tickets. Update section=report with reportId and a one-line description. Send to {kind:"new",title,assignment,profile?,history?} or {kind:"continue",conversationId}. Set history="own" on a new Worker for independent review.',
      parameters: ticketParameters,
      prepareArguments: (raw): Static<typeof ticketParameters> => {
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          const record = raw as Record<string, unknown>;
          if (record.profile === null) {
            return { ...record, profile: "" } as Static<typeof ticketParameters>;
          }
        }
        return raw as Static<typeof ticketParameters>;
      },
      structuredOutputSchema: union([
        ListTicketsResponseSchema,
        obj({ ticket: TicketSchema, reportIndex: opt(TicketResultsResponseSchema) }),
        obj({ reportId: str(), revision: int() }),
        ...sectionResults,
        SendTicketResponseSchema,
      ]),
      execute: async (args, api, context) => {
        try {
          if (
            args.section !== undefined ||
            args.reportId !== undefined ||
            args.before !== undefined ||
            args.description !== undefined
          ) {
            if (args.action === "read") return await readTicketSection(args, api, context);
            if (args.action === "update") return await describeReport(args, api, context);
            return toolErrorResult("Use read or update for a Ticket section.");
          }
          if (args.target !== undefined && args.action !== "send")
            return toolErrorResult("target is only valid for send.");
          if (
            args.conversationId !== undefined &&
            !(args.action === "update" && args.status === "stopped")
          )
            return toolErrorResult(
              "conversationId is only valid for stopping. Use target to send.",
            );
          if (
            args.acceptance !== undefined &&
            (args.action !== "update" || args.status !== "done" || args.ticketId === undefined)
          )
            return toolErrorResult("acceptance requires update with ticketId and status=done.");
          const stopping = args.action === "update" && args.status === "stopped";
          if (args.allWorkers !== undefined && (!stopping || !args.allWorkers))
            return toolErrorResult("allWorkers must be true and is only valid for stopping.");
          if (args.run !== undefined && args.action !== "read" && !stopping)
            return toolErrorResult("run is only valid for reading or stopping a specific run.");
          if (
            (args.check !== undefined ||
              args.uncheck !== undefined ||
              args.expectedRevision !== undefined) &&
            (args.action !== "update" || args.ticketId === undefined)
          )
            return toolErrorResult(
              "check, uncheck and expectedRevision require update with a ticketId.",
            );
          switch (args.action) {
            case "list": {
              const tickets = await listTickets(api, context);
              for (const ticket of tickets) delete ticket.report;
              return toolResult(
                tickets.map((ticket) => `- ${ticketLabel(ticket)}`).join("\n") || "No tickets.",
                { tickets },
              );
            }
            case "read": {
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='read'.");
              }
              if (args.run !== undefined) {
                const { result, currentSpecVersion } = await readTicketEvidence(
                  api,
                  args.ticketId,
                  args.run,
                  context,
                );
                return toolResult(
                  formatHistoricalResult(args.ticketId, result, currentSpecVersion),
                  { result },
                );
              }
              const ticketId = args.ticketId;
              const { ticket, reportIndex } = await api.commit(async (tx) => {
                const ticket = toTicket(await requireTicketInTx(tx, ticketId));
                delete ticket.report;
                return { ticket, reportIndex: await reportIndexInTx(tx, ticket.id) };
              }, context);
              const previous =
                ticket.closedThrough === undefined
                  ? undefined
                  : (
                      await listTicketAcceptances(
                        api,
                        ticket.id,
                        { before: ticket.acceptance?.revision ?? ticket.revision + 1, limit: 1 },
                        context,
                      )
                    ).acceptances[0];
              return toolResult(formatTicketText(ticket, reportIndex, previous), {
                ticket,
                reportIndex,
              });
            }
            case "update": {
              const todos = args.todos?.map((todo) => ({
                ...(todo.id === undefined ? {} : { id: todo.id }),
                text: todo.text,
                ...(todo.done === undefined ? {} : { done: todo.done }),
              }));
              if (args.ticketId === undefined) {
                if (args.title === undefined) {
                  return toolErrorResult("title is required to create a Ticket.");
                }
                if (args.status !== undefined) {
                  return toolErrorResult(
                    "status needs a ticketId; a new Ticket starts as a draft.",
                  );
                }
                const profile = args.profile?.trim() || undefined;
                const ticket = await deps.create(
                  {
                    title: args.title,
                    ...(args.body === undefined ? {} : { body: args.body }),
                    ...(todos === undefined ? {} : { todos }),
                    ...(profile === undefined ? {} : { profile }),
                  },
                  context,
                );
                return toolResult(`Created draft ${ticketLabel(ticket)}. ${SEND_HINT}`, { ticket });
              }
              const ticket = await deps.update(
                args.ticketId,
                {
                  ...(args.title === undefined ? {} : { title: args.title }),
                  ...(args.body === undefined ? {} : { body: args.body }),
                  ...(todos === undefined ? {} : { todos }),
                  ...(args.profile === undefined ? {} : { profile: args.profile || null }),
                  ...(args.check !== undefined && { check: args.check }),
                  ...(args.uncheck !== undefined && { uncheck: args.uncheck }),
                  ...(args.expectedRevision !== undefined && {
                    expectedRevision: args.expectedRevision,
                  }),
                  ...(args.status === undefined ? {} : { status: args.status }),
                  ...(args.acceptance && { acceptance: args.acceptance }),
                  ...(args.conversationId !== undefined && { conversationId: args.conversationId }),
                  ...(args.run !== undefined && { run: args.run }),
                  ...(args.allWorkers && { allWorkers: true }),
                },
                context,
              );
              return toolResult(`Updated ${ticketLabel(ticket)}`, { ticket });
            }
            case "send": {
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='send'.");
              }
              if (args.message === undefined) {
                return toolErrorResult("message is required when action='send'.");
              }
              const target = validateWithSchema(WorkerTargetSchema, args.target);
              if (!target.ok)
                return toolErrorResult(
                  'Choose exactly one target: {kind:"new",title,assignment,profile?,history?} or {kind:"continue",conversationId}.',
                );
              if (args.profile !== undefined)
                return toolErrorResult("Select a profile inside the new Worker target.");
              const sent = await deps.send(
                args.ticketId,
                target.value,
                args.message,
                api.callId,
                api.taskId,
                context,
              );
              return toolResult(
                `Sent to Worker ${sent.conversationId} on ${args.ticketId} (run ${sent.run}).`,
                sent,
              );
            }
          }
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "List, read, create, update or send Tickets" },
  );

  const todayTool = withToolPromptMeta(
    defineTool({
      name: "today",
      description:
        "Read, search or edit Today, the daily outline shared with the user. Each line has a node id like n-1a2b3c4d.",
      parameters: obj({
        action: StringEnum(["read", "search", "edit"] as const, {
          description: "read one day or subtree, search all days, or edit one day",
        }),
        date: opt(str({ description: "Day as YYYY-MM-DD (default: today)" })),
        nodeId: opt(
          str({ description: "read: show this subtree; edit: line to change (omit to add)" }),
        ),
        expectedRevision: opt(
          int({
            minimum: 0,
            description: "edit: guard against changes since the page revision returned by read",
          }),
        ),
        depth: opt(int({ minimum: 0, description: "read: how many levels below the top to show" })),
        query: opt(str({ description: "search: text to find" })),
        todo: opt(
          StringEnum(["todo", "done", "none"] as const, {
            description:
              "search: filter by to-do state; edit: set to-do state (none removes it; applies to top-level added lines)",
          }),
        ),
        parentId: opt(str({ description: 'edit: parent node id, or "" for the top level' })),
        after: opt(str({ description: 'edit: sibling node id to place after, or "" for first' })),
        text: opt(
          str({
            description:
              "edit: node text; when adding, several indented lines add a subtree, and '- [ ] ' marks a to-do",
          }),
        ),
        remove: opt(bool({ description: "edit: remove the node" })),
        recursive: opt(
          bool({
            description: "edit with remove: also remove its children (default lifts them up)",
          }),
        ),
      }),
      structuredOutputSchema: union([TodayPageResponseSchema, SearchTodayResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "read": {
              const page = await readTodayPage(api, args.date, context);
              const outline = formatTodayOutline(page, {
                ...(args.nodeId === undefined ? {} : { nodeId: args.nodeId }),
                ...(args.depth === undefined ? {} : { depth: args.depth }),
              });
              await markRouterTodayRead(api, page, context);
              return toolResult(
                `Today ${page.date} (revision ${page.revision}):\n${outline || "(empty)"}`,
                { page },
              );
            }
            case "search": {
              if (args.todo === "none") {
                return toolErrorResult("todo can be 'todo' or 'done' when searching.");
              }
              const matches = await searchToday(
                api,
                {
                  ...(args.query === undefined ? {} : { query: args.query }),
                  ...(args.todo === undefined ? {} : { todo: args.todo }),
                },
                context,
              );
              return toolResult(
                matches
                  .map(
                    (match) =>
                      `- ${match.date} ${match.node.todo === undefined ? "" : match.node.todo === "done" ? "[x] " : "[ ] "}${singleLine(match.node.text)} {${match.node.id}}`,
                  )
                  .join("\n") || "No matching notes.",
                { matches },
              );
            }
            case "edit": {
              const { page, nodeIds } = await editToday(
                api,
                args.date,
                {
                  ...(args.nodeId === undefined ? {} : { nodeId: args.nodeId }),
                  ...(args.expectedRevision === undefined
                    ? {}
                    : { expectedRevision: args.expectedRevision }),
                  ...(args.parentId === undefined ? {} : { parentId: args.parentId || null }),
                  ...(args.after === undefined ? {} : { after: args.after || null }),
                  ...(args.text === undefined ? {} : { text: args.text }),
                  ...(args.todo === undefined
                    ? {}
                    : { todo: args.todo === "none" ? null : args.todo }),
                  ...(args.remove === undefined ? {} : { remove: args.remove }),
                  ...(args.recursive === undefined ? {} : { recursive: args.recursive }),
                },
                context,
                "router",
              );
              await markRouterTodayRead(api, page, context);
              return toolResult(
                `${args.remove === true ? "Removed" : args.nodeId === undefined ? "Added" : "Updated"} ${nodeIds.join(", ")} on ${page.date} (revision ${page.revision}).`,
                { page },
              );
            }
          }
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Read, search or edit the shared Today outline" },
  );

  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [ticketTool, todayTool, createAskUserTool()],
    sections: [
      section("project", () => {
        const { title, workspaces } = config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      section(
        "router-role",
        () => (config().routerInstructions ?? DEFAULT_ROUTER_INSTRUCTIONS).trim() || undefined,
      ),
      section("model-profiles", () => formatModelProfiles(config().modelProfiles)),
      section("project-memory", () => config().memory?.trim() || undefined),
      section("today", (input, context) => routerTodayLine(input.read, context)),
    ],
    wraps: [wrapSection("preamble", (base) => ({ ...base, render: () => ROUTER_PREAMBLE }))],
  });
}
