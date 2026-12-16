import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, section, wrapSection } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  type CreateTicketRequest,
  ListTicketsResponseSchema,
  ReportDescriptionSchema,
  SearchTodayResponseSchema,
  type SendTicketResponse,
  type Ticket,
  TicketAcceptanceInputSchema,
  TicketResultsResponseSchema,
  TicketSchema,
  TicketTodoInputSchema,
  TodayPageResponseSchema,
  type UpdateTicketRequest,
  validateWithSchema,
  type WorkerTarget,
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
import { createRouterWorkerTool } from "./router-worker.ts";
import {
  editReport,
  readTicketSection,
  reportEdits,
  sectionResults,
  ticketSectionFields,
} from "./ticket-sections.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const CREATE_HINT = "Use worker start with ticketId, title and prompt to assign work.";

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
    action: StringEnum(["list", "create", "read", "update", "review"] as const, {
      description: "List, explicitly create, read, update or review a Ticket",
    }),
    ticketId: opt(str({ minLength: 1, description: "Ticket id (not used by list or create)" })),
    run: opt(int({ minimum: 1, description: "Read only: inspect this run's result" })),
    title: opt(str({ minLength: 1, description: "Create or update: Ticket title" })),
    body: opt(str({ description: "Create or update: Markdown specification" })),
    ...ticketSectionFields,
    description: opt(ReportDescriptionSchema),
    accepted: opt(bool({ description: "Review only: whether this report passed review" })),
    check: opt(
      arr(str({ minLength: 1 }), {
        description: "Update only: tick these to-do ids without replacing the list",
      }),
    ),
    uncheck: opt(
      arr(str({ minLength: 1 }), { description: "Update only: untick these to-do ids" }),
    ),
    expectedRevision: opt(
      int({
        minimum: 1,
        description:
          "Update only: guard against changes since read; required for done or replacing to-dos",
      }),
    ),
    todos: opt(
      arr(TicketTodoInputSchema, {
        description:
          "Create: initial to-do list. Update: replace it with expectedRevision, without check or uncheck",
      }),
    ),
    profile: opt(str({ description: 'Create or update: model profile; "" clears it on update' })),
    acceptance: opt(TicketAcceptanceInputSchema),
    status: opt(
      StringEnum(["stopped", "done"] as const, {
        description:
          "Update only: stopped requires allWorkers=true; done requires expectedRevision and acceptance",
      }),
    ),
    allWorkers: opt(
      bool({
        description: "Update only: true with status=stopped stops the Ticket and all its Workers",
      }),
    ),
  });

  const ticketId = str({ minLength: 1 });
  const read = { action: lit("read"), ticketId };
  const update = { action: lit("update"), ticketId };
  const edits = { ...update, title: opt(str({ minLength: 1 })), body: opt(str()) };
  const revision = int({ minimum: 1 });
  const ticketInput = union([
    obj({ action: lit("list") }),
    obj({
      action: lit("create"),
      title: str({ minLength: 1 }),
      body: opt(str()),
      todos: opt(arr(TicketTodoInputSchema)),
      profile: opt(str({ minLength: 1 })),
    }),
    obj({ ...read, ...ticketSectionFields }),
    obj({ ...read, run: int({ minimum: 1 }) }),
    obj({
      ...edits,
      expectedRevision: opt(revision),
      profile: opt(str()),
      check: opt(arr(str({ minLength: 1 }))),
      uncheck: opt(arr(str({ minLength: 1 }))),
    }),
    obj({ ...edits, expectedRevision: revision, todos: arr(TicketTodoInputSchema) }),
    ...reportEdits,
    obj({ ...update, status: lit("stopped"), allWorkers: lit(true) }),
    obj({
      ...update,
      status: lit("done"),
      expectedRevision: revision,
      acceptance: TicketAcceptanceInputSchema,
    }),
  ]);

  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "List, create, read or update Tickets, and review individual reports. Creating requires action=create. Use worker to start, message or stop one Worker. Review reports separately before accepting the whole Ticket with status=done.",
      parameters: ticketParameters,
      prepareArguments: (raw) => {
        const args = raw as Static<typeof ticketParameters>;
        return args?.profile === null ? { ...args, profile: "" } : args;
      },
      structuredOutputSchema: union([
        ListTicketsResponseSchema,
        obj({ ticket: TicketSchema, reportIndex: opt(TicketResultsResponseSchema) }),
        obj({ reportId: str(), revision: int() }),
        ...sectionResults,
      ]),
      execute: async (args, api, context) => {
        try {
          if (args.action === "create" && args.title === undefined) {
            return toolErrorResult("title is required to create a Ticket.");
          }
          if (args.action === "read" && args.ticketId === undefined) {
            return toolErrorResult("ticketId is required when action='read'.");
          }
          const parsed = validateWithSchema(ticketInput, args);
          if (!parsed.ok) {
            return toolErrorResult(
              "Invalid or mixed Ticket parameters. Use only the fields documented for list, create, read, update or review; use worker for Worker operations.",
            );
          }
          const input = parsed.value;
          switch (input.action) {
            case "list": {
              const tickets = await listTickets(api, context);
              for (const ticket of tickets) delete ticket.report;
              return toolResult(
                tickets.map((ticket) => `- ${ticketLabel(ticket)}`).join("\n") || "No tickets.",
                { tickets },
              );
            }
            case "create": {
              const { action: _, ...request } = input;
              const ticket = await deps.create(request, context);
              return toolResult(`Created draft ${ticketLabel(ticket)}. ${CREATE_HINT}`, { ticket });
            }
            case "read": {
              if ("run" in input) {
                const { result, currentSpecVersion } = await readTicketEvidence(
                  api,
                  input.ticketId,
                  input.run,
                  context,
                );
                return toolResult(
                  formatHistoricalResult(input.ticketId, result, currentSpecVersion),
                  { result },
                );
              }
              if (
                input.section !== undefined ||
                input.before !== undefined ||
                input.reportId !== undefined
              )
                return await readTicketSection(input, api, context);
              const ticketId = input.ticketId;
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
            case "review":
              return await editReport(input, api, context);
            case "update": {
              if ("section" in input) return await editReport(input, api, context);
              const { action: _, ticketId, ...request } = input;
              const ticket = await deps.update(ticketId, request, context);
              return toolResult(`Updated ${ticketLabel(ticket)}`, { ticket });
            }
          }
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "List, read, create, update or review Tickets" },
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
    tools: [ticketTool, createRouterWorkerTool(deps), todayTool, createAskUserTool()],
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
