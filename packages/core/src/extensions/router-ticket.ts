import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import {
  isClosedTicket,
  type Ticket,
  TicketId,
  type TicketListDetails,
  type TicketTextEditRequest,
  ticketTitle,
  validateWithSchema,
} from "@eevee/protocol";
import { ticketLabel } from "../router-tickets.ts";
import { listStoredTickets } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = {
  ...TicketId.schema,
  description: "Ticket ID, e.g. t-1.",
};
const content = str({ minLength: 1, description: "open: Markdown for a new Ticket." });

const parameters = obj({
  action: StringEnum(["open", "edit", "close", "list"] as const, {
    description:
      "open: content to create or ticketId to reopen. edit/close: ticketId. list: open and up to 20 recently closed Tickets.",
  }),
  ticketId: opt(ticketId),
  content: opt(content),
  oldText: opt(
    str({
      minLength: 1,
      description: "edit: exact substring of current Ticket Markdown; must occur once.",
    }),
  ),
  newText: opt(str({ description: "edit: replacement Markdown." })),
  query: opt(str({ description: "list: case-insensitive filter on Ticket text or ID." })),
});

const inputSchema = union([
  obj({ action: lit("open"), content: str({ minLength: 1 }) }),
  obj({ action: lit("open"), ticketId }),
  obj({ action: lit("edit"), ticketId, oldText: str({ minLength: 1 }), newText: str() }),
  obj({ action: lit("close"), ticketId }),
  obj({ action: lit("list"), query: opt(str()) }),
]);

type TicketArgs = Static<typeof parameters>;

function describeTicketParameterError(args: TicketArgs): string {
  switch (args.action) {
    case "list":
      return "list takes only action and optional query.";
    case "open":
      if (args.content !== undefined && args.ticketId !== undefined)
        return "open rejects content together with ticketId: supply content for a new Ticket, or ticketId alone to reopen.";
      return args.content
        ? "Invalid fields for ticket open with content: supply content alone."
        : args.ticketId
          ? "Invalid fields for ticket open with ticketId: supply ticketId alone."
          : "open requires non-empty content for a new Ticket or ticketId to reopen one.";
    case "edit":
      return "edit requires ticketId, non-empty oldText, and newText (strings) without other fields.";
    case "close":
      return "close takes only ticketId.";
    default:
      return "Use open, edit, close, or list with the fields for that action.";
  }
}

export function createRouterTicketTool(
  deps: Pick<RouterTicketDeps, "create" | "open" | "edit" | "close">,
) {
  const ticketSummary = (ticket: Parameters<typeof ticketLabel>[0]) => ({
    ticketId: ticket.id,
    summary: ticketLabel(ticket),
  });
  const receipt = (action: string, ticket: Ticket) => ({
    ...toolResult(
      `${action} ${ticket.id} · ${singleLine(ticketTitle(ticket.content) || "Untitled")}`,
      ticketSummary(ticket),
    ),
    details: { ticketId: ticket.id, title: ticketTitle(ticket.content) },
  });
  return defineTool({
    name: "ticket",
    callers: ["model"],
    description:
      "Keep a plan or shared brief in Markdown. Edits do not notify Workers. Close a finished Ticket to close its idle Workers together and withdraw its pending questions. Reopening does not revive Workers.",
    parameters,
    structuredOutputSchema: union([
      obj({ ticketId, summary: str() }),
      obj({ tickets: arr(obj({ ticketId, summary: str() })) }),
    ]),
    execute: async (args, api, context) => {
      try {
        const parsed = validateWithSchema(inputSchema, args);
        if (!parsed.ok) return toolErrorResult(describeTicketParameterError(args));
        const input = parsed.value;
        if (input.action === "list") {
          const query = input.query?.trim().toLowerCase();
          const all = (await listStoredTickets(api, context)).filter((ticket) =>
            query
              ? ticket.content.toLowerCase().includes(query) || ticket.id.toLowerCase() === query
              : true,
          );
          const open = all.filter((ticket) => !isClosedTicket(ticket));
          const closed = all
            .filter((ticket) => isClosedTicket(ticket))
            .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt))
            .slice(0, 20);
          const shown = [...open, ...closed];
          const tickets = shown.map(ticketSummary);
          const details: TicketListDetails = {
            kind: "tickets",
            tickets: shown.slice(0, 100).map((ticket) => ({
              ticketId: ticket.id,
              title: ticketTitle(ticket.content),
              closed: isClosedTicket(ticket),
            })),
            ...(shown.length > 100 && { truncated: true }),
          };
          return {
            ...toolResult(tickets.map((item) => `- ${item.summary}`).join("\n") || "No tickets.", {
              tickets,
            }),
            details,
          };
        }
        if (input.action === "open") {
          const ticket =
            "content" in input
              ? await deps.create({ content: input.content }, context)
              : await deps.open(input.ticketId, "router", context);
          return receipt("Opened", ticket);
        }
        if (input.action === "close")
          return receipt("Closed", await deps.close(input.ticketId, "router", context));
        const edit: TicketTextEditRequest = { oldText: input.oldText, newText: input.newText };
        const ticket = await deps.edit(input.ticketId, edit, context);
        return receipt(edit.oldText === edit.newText ? "Unchanged" : "Updated", ticket);
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}
