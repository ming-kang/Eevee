import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import {
  isClosedTicket,
  type Ticket,
  TicketId,
  type TicketTextEditRequest,
  validateWithSchema,
} from "@eevee/protocol";
import { ticketLabel } from "../router-tickets.ts";
import { listStoredTickets } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = {
  ...TicketId.schema,
  description: "Ticket ID (e.g. t-1). Used by open to reopen, edit, and close.",
};
const content = {
  ...str({
    minLength: 1,
    description:
      "open (new): Markdown body. Free structure; ## Todos and ## Reports are optional conventions.",
  }),
};
const profile = opt(
  str({
    minLength: 1,
    description: "open (new): default model profile ID for Workers on this Ticket.",
  }),
);

const parameters = obj({
  action: StringEnum(["open", "edit", "close", "list"] as const, {
    description: "open: create or reopen. edit: replace text. close: close. list: list Tickets.",
  }),
  ticketId: opt(ticketId),
  content: opt(content),
  profile,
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
  obj({ action: lit("open"), content: str({ minLength: 1 }), profile: opt(str({ minLength: 1 })) }),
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
        return "open rejects content together with ticketId: supply content (and optional profile) for a new Ticket, or ticketId alone to reopen.";
      return args.content
        ? "Invalid fields for ticket open with content: only content and optional profile."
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
  return defineTool({
    name: "ticket",
    description:
      'Manage a Ticket, the Markdown document shared with its Workers. open creates a Ticket from content or reopens a closed Ticket by ticketId (closed Workers stay closed). edit replaces oldText (unique match) in an open Ticket; editing does not notify Workers, so tell affected Workers with worker send when a change matters to their work. close closes the Ticket and its idle Workers together; it is refused while any Worker is running or queued, has undelivered messages or active background tasks, or is still cleaning up — handle those first rather than closing idle Workers one by one. list shows open Tickets and up to 20 recent closed ones. Read a Ticket\'s content and live Worker state with read({ path: "eevee:t-N" }).',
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
          return toolResult(
            tickets.map((item) => `- ${item.summary}`).join("\n") || "No tickets.",
            { tickets },
          );
        }
        if (input.action === "open") {
          const ticket =
            "content" in input
              ? await deps.create(
                  {
                    content: input.content,
                    ...(input.profile ? { profile: input.profile } : {}),
                  },
                  context,
                )
              : await deps.open(input.ticketId, "router", context);
          const summary = ticketSummary(ticket);
          return toolResult(`Opened ${summary.summary}. Start work with worker start.`, summary);
        }
        let ticket: Ticket;
        if (input.action === "edit") {
          const edit: TicketTextEditRequest = {
            oldText: input.oldText,
            newText: input.newText,
          };
          ticket = await deps.edit(input.ticketId, edit, context);
        } else {
          ticket = await deps.close(input.ticketId, "router", context);
        }
        return toolResult(`Updated ${ticketLabel(ticket)}`, ticketSummary(ticket));
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}
