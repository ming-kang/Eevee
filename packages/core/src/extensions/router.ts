import type { Context } from "@earendil-works/chord/context";
import { StringEnum, type ToolResultMessage } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, section, wrapSection } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { fitTokens, oneLine, type ToolFacts } from "@eevee/memory";
import {
  type CreateTicketRequest,
  ListTicketsResponseSchema,
  SearchTodayResponseSchema,
  type Ticket,
  TicketResponseSchema,
  TodayPageResponseSchema,
  type UpdateTicketRequest,
} from "@eevee/protocol";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_EXTENSION, ROUTER_PREAMBLE } from "../roles.ts";
import { listTickets, readTicket } from "../ticket-ops.ts";
import {
  editToday,
  formatTodayOutline,
  markRouterTodayRead,
  readTodayPage,
  routerTodayLine,
  searchToday,
} from "../today-ops.ts";
import { askUserFacts, createAskUserTool } from "./ask-user.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";
import { formatTicketText } from "./worker.ts";

const ticketLabel = (ticket: Ticket) => {
  const open = ticket.todos.filter((todo) => !todo.done).length;
  const todos =
    ticket.todos.length === 0
      ? ""
      : ` | to-dos ${ticket.todos.length - open}/${ticket.todos.length}`;
  const tasks =
    ticket.activeTasks > 0
      ? ` | ${ticket.activeTasks} task${ticket.activeTasks === 1 ? "" : "s"} running`
      : "";
  return `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)}${todos}${tasks}`;
};

const SEND_HINT = "Send it with action='send' to start its Worker.";
const EXCERPT_TOKENS = 48;
const TICKET_STATE = /tk-[a-z0-9]{8} \| \[[a-z]+\] /;
const NOTE_EDITED = /^(Added|Updated|Removed) (.+) on (\d{4}-\d{2}-\d{2})/;

const excerpt = (text: string) => `"${fitTokens(oneLine(text), EXCERPT_TOKENS)}"`;

function succeededText(result: ToolResultMessage | undefined): string | undefined {
  if (result === undefined || result.isError) return undefined;
  return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

const listedCount = (text: string, noun: string) => {
  const count = text.split("\n").filter((line) => line.startsWith("- ")).length;
  return count === 0 ? "none" : `${count} ${noun}${count === 1 ? "" : "s"}`;
};

function ticketState(text: string | undefined): string | undefined {
  const line = text?.split("\n", 1)[0] ?? "";
  const at = line.search(TICKET_STATE);
  if (at < 0) return undefined;
  const state = line.slice(at);
  return state.endsWith(`. ${SEND_HINT}`) ? state.slice(0, -SEND_HINT.length - 2) : state;
}

const ticketFacts: ToolFacts = (call, result) => {
  const args = call.arguments;
  const text = (key: string) =>
    typeof args[key] === "string" && args[key] !== "" ? (args[key] as string) : undefined;
  const output = succeededText(result);
  const target = ticketState(output) ?? text("ticketId");
  switch (args.action) {
    case "list":
      return output === undefined ? "ticket list" : `ticket list: ${listedCount(output, "ticket")}`;
    case "read":
      return `ticket read ${target ?? "?"}`;
    case "send": {
      const message = text("message");
      return `ticket send ${target ?? "?"}${message === undefined ? "" : `: ${excerpt(message)}`}`;
    }
    case "update": {
      const title = text("title");
      if (text("ticketId") === undefined)
        return `ticket create ${target ?? (title === undefined ? "?" : excerpt(title))}`;
      const changed = ["title", "body", "todos", "profile"].filter(
        (key) => args[key] !== undefined,
      );
      if (text("status") !== undefined) changed.push(`status=${text("status")}`);
      return `ticket update ${target}${changed.length === 0 ? "" : ` (${changed.join(", ")})`}`;
    }
    default:
      return undefined;
  }
};

const noteFacts: ToolFacts = (call, result) => {
  const args = call.arguments;
  const text = (key: string) =>
    typeof args[key] === "string" && args[key] !== "" ? (args[key] as string) : undefined;
  const output = succeededText(result);
  const day = text("date") ?? "today";
  const todo = text("todo") === undefined ? "" : ` todo=${text("todo")}`;
  switch (args.action) {
    case "read":
      return `note read ${day}${text("nodeId") === undefined ? "" : ` ${text("nodeId")}`}`;
    case "search": {
      const query = text("query");
      const found = output === undefined ? "" : `: ${listedCount(output, "match")}`;
      return `note search${query === undefined ? "" : ` ${excerpt(query)}`}${todo}${found}`;
    }
    case "edit": {
      const edited = NOTE_EDITED.exec(output ?? "");
      const nodeId = text("nodeId");
      const change =
        edited !== null
          ? `${edited[3]}: ${edited[1]?.toLowerCase()} ${edited[2]}`
          : `${day}: ${args.remove === true ? "remove" : nodeId === undefined ? "add" : "update"}${nodeId === undefined ? "" : ` ${nodeId}`}`;
      const words = text("text");
      return `note edit ${change}${words === undefined ? "" : ` ${excerpt(words)}`}${todo}`;
    }
    default:
      return undefined;
  }
};

const ROUTER_TOOL_FACTS: Readonly<Record<string, ToolFacts>> = {
  ticket: ticketFacts,
  note: noteFacts,
  ask_user: askUserFacts,
};

export const routerToolFacts: ToolFacts = (call, result) =>
  Object.hasOwn(ROUTER_TOOL_FACTS, call.name)
    ? ROUTER_TOOL_FACTS[call.name]?.(call, result)
    : undefined;

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
  readonly create: (input: CreateTicketRequest, context: Context) => Promise<Ticket>;
  readonly update: (id: string, input: UpdateTicketRequest, context: Context) => Promise<Ticket>;
  readonly send: (id: string, content: string, context: Context) => Promise<Ticket>;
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
    title: opt(str({ minLength: 1, description: "Ticket title (required when creating)" })),
    body: opt(str({ description: "Markdown specification" })),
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
    status: opt(
      StringEnum(["stopped", "done"] as const, {
        description: "Close the Ticket: stopped to halt its Worker, done to accept the work",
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
        "List, read, create or update Tickets, and send a Ticket to its Worker. Each Ticket has one Worker conversation; its final reply comes back as a report.",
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
      structuredOutputSchema: union([ListTicketsResponseSchema, TicketResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "list": {
              const tickets = await listTickets(api, context);
              return toolResult(
                tickets.map((ticket) => `- ${ticketLabel(ticket)}`).join("\n") || "No tickets.",
                { tickets },
              );
            }
            case "read": {
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='read'.");
              }
              const ticket = await readTicket(api, args.ticketId, context);
              return toolResult(formatTicketText(ticket), { ticket });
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
                  ...(args.status === undefined ? {} : { status: args.status }),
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
              const ticket = await deps.send(args.ticketId, args.message, context);
              return toolResult(`Sent to ${ticketLabel(ticket)}`, { ticket });
            }
          }
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "List, read, create, update or send Tickets" },
  );

  const noteTool = withToolPromptMeta(
    defineTool({
      name: "note",
      description:
        "Read, search or edit the day's outline notes shared with the user. Each node has an id like n-1a2b3c4d.",
      parameters: obj({
        action: StringEnum(["read", "search", "edit"] as const, {
          description: "read a day's notes, search all days, or edit one day's notes",
        }),
        date: opt(str({ description: "Day as YYYY-MM-DD (default: today)" })),
        nodeId: opt(
          str({
            description:
              "read: show only this node's subtree; edit: the node to change (omit to add)",
          }),
        ),
        depth: opt(int({ minimum: 0, description: "read: how many levels below the top to show" })),
        query: opt(str({ description: "search: text to find" })),
        todo: opt(
          StringEnum(["todo", "done", "none"] as const, {
            description: "search: filter by to-do state; edit: set to-do state (none removes it)",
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
              await markRouterTodayRead(api, page, context);
              const outline = formatTodayOutline(page, {
                ...(args.nodeId === undefined ? {} : { nodeId: args.nodeId }),
                ...(args.depth === undefined ? {} : { depth: args.depth }),
              });
              return toolResult(
                `Notes for ${page.date} (revision ${page.revision}):\n${outline || "(empty)"}`,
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
    { promptSnippet: "Read, search or edit the day's notes shared with the user" },
  );

  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [ticketTool, noteTool, createAskUserTool()],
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
