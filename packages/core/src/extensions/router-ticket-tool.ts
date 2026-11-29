import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { TicketRecordSchema } from "@eevee/protocol";
import { readTickets } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import {
  createProjectTicket,
  deleteProjectTicket,
  resolveTicketDoc,
  updateProjectTicket,
} from "../ticket-ops.ts";
import { formatTicketMarkdown } from "../views.ts";

export const TodoChecklistItemSchema = obj({
  content: str({ minLength: 1, description: "Step description" }),
  status: oneOf(["pending", "in_progress", "completed"], { description: "Step status" }),
});

function errorResult(message: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}

export function createRouterTicketTool() {
  return withToolPromptMeta(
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
        body: opt(str({ description: "Markdown specification body for create or update" })),
        todos: opt(
          arr(TodoChecklistItemSchema, {
            description: "Structured TODO checklist for create or update",
          }),
        ),
        status: opt(
          oneOf(["all", "draft", "open", "closed", "done", "cancelled"], {
            description:
              "For close: 'done' or 'cancelled'. For list: filter by 'all' | 'draft' | 'open' | 'closed' | 'done' | 'cancelled'",
          }),
        ),
        note: opt(str({ description: "Optional closing note when action='close' (or update)" })),
      }),
      structuredOutputSchema: obj(
        {
          action: oneOf(["create", "update", "read", "list", "close", "delete"]),
          ticket: opt(TicketRecordSchema),
          tickets: opt(arr(TicketRecordSchema)),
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
      promptSnippet: "Draft, read, update, list, close, or delete project Tickets",
      promptGuidelines: [
        "Co-create drafts with ticket(create/update) when requirements need shaping; read any @ticket-xxxxxx the user mentions with ticket(read); close finished or cancelled work with ticket(close), which also closes its bound Worker and background tasks.",
      ],
    },
  );
}
