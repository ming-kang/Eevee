import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  isClosedTicket,
  type Ticket,
  TicketId,
  type TicketTextEditRequest,
  validateWithSchema,
} from "@eevee/protocol";
import { routerTicketViewInTx, ticketLabel } from "../router-tickets.ts";
import { listStoredTickets, requireTicketInTx } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = {
  ...TicketId.schema,
  description: "Ticket ID, e.g. t-1.",
};
const content = {
  ...str({
    minLength: 1,
    description:
      "open: non-empty Markdown content for a new Ticket. Plain Markdown of your choosing — ## Todos (- [ ]) and ## Reports (annotated eevee:w-N/m-M links) are optional conventions, not required headings.",
  }),
};
const profile = opt(
  str({
    minLength: 1,
    description: "open (new Ticket): default Worker model profile.",
  }),
);

const parameters = obj({
  action: StringEnum(["open", "edit", "close", "list", "read"] as const, {
    description:
      "open takes content (new) or ticketId (reopen); edit takes ticketId, oldText, newText; close/read take ticketId; list takes optional query.",
  }),
  ticketId: opt(ticketId),
  content: opt(content),
  profile,
  oldText: opt(
    str({
      minLength: 1,
      description: "edit: exact substring of Ticket Markdown that occurs exactly once.",
    }),
  ),
  newText: opt(str({ description: "edit: replacement Markdown for oldText." })),
  query: opt(str({ description: "list: optional case-insensitive filter on title and content." })),
});

const inputSchema = union([
  obj({ action: lit("open"), content: str({ minLength: 1 }), profile: opt(str({ minLength: 1 })) }),
  obj({ action: lit("open"), ticketId }),
  obj({ action: lit("edit"), ticketId, oldText: str({ minLength: 1 }), newText: str() }),
  obj({ action: lit("close"), ticketId }),
  obj({ action: lit("list"), query: opt(str()) }),
  obj({ action: lit("read"), ticketId }),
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
    case "read":
      return "read takes only ticketId.";
  }
}

export function createRouterTicketTool(
  deps: Pick<RouterTicketDeps, "create" | "open" | "edit" | "close">,
) {
  const ticketSummary = (ticket: Parameters<typeof ticketLabel>[0]) => ({
    ticketId: ticket.id,
    summary: ticketLabel(ticket),
  });
  return withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Manage Ticket Markdown documents. open creates a new Ticket from plain Markdown content (or reopens a closed Ticket by ticketId); no fixed headings are required. edit replaces oldText (unique match) in an open Ticket's Markdown, e.g. toggling - [ ] to - [x] under ## Todos or adding a bullet [label](eevee:w-2/m-5): one-line note under ## Reports to share a reply with future Workers. close closes a Ticket once all its Workers are closed. list shows open Tickets and recent closed ones. read returns the Markdown content and Worker states.",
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
          if (input.action === "read") {
            return await api.commit(async (tx) => {
              const ticket = await requireTicketInTx(tx, input.ticketId);
              const view = await routerTicketViewInTx(tx, ticket);
              return toolResult(view, { ticketId: ticket.id, summary: view });
            }, context);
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
    }),
    { promptSnippet: "Open, edit, close, list, or read Ticket Markdown documents" },
  );
}
