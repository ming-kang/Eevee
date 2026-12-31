import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import {
  isClosedTicket,
  TicketEditsSchema,
  TicketGuidanceSchema,
  TicketId,
  type TicketListDetails,
  TicketRevisionSchema,
  ticketTitle,
  validateWithSchema,
} from "@eevee/protocol";
import type { TicketChange } from "../docs.ts";
import { ticketLabel } from "../router-tickets.ts";
import { listStoredTickets } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = {
  ...TicketId.schema,
  description: "Ticket ID (omit when creating with content).",
};
const content = str({ minLength: 1, description: "Markdown for a new Ticket." });
const revision = {
  ...TicketRevisionSchema,
  description: "Base revision for reopen, edit, or close.",
};
const edits = { ...TicketEditsSchema };
const guidance = { ...TicketGuidanceSchema };

const parameters = obj({
  action: StringEnum(["open", "edit", "close", "list"] as const, {
    description:
      "open: content or ticketId+revision. edit: ticketId+revision+edits. close: ticketId+revision (+edits). list: query.",
  }),
  ticketId: opt(ticketId),
  content: opt(content),
  revision: opt(revision),
  edits: opt(edits),
  guidance: opt(guidance),
  query: opt(str({ description: "Case-insensitive text or ID filter for list." })),
});

const inputSchema = union([
  obj({ action: lit("open"), content: str({ minLength: 1 }) }),
  obj({ action: lit("open"), ticketId, revision: TicketRevisionSchema }),
  obj({
    action: lit("edit"),
    ticketId,
    revision: TicketRevisionSchema,
    edits: TicketEditsSchema,
    guidance: opt(TicketGuidanceSchema),
  }),
  obj({
    action: lit("close"),
    ticketId,
    revision: TicketRevisionSchema,
    edits: opt(TicketEditsSchema),
  }),
  obj({ action: lit("list"), query: opt(str()) }),
]);

type TicketArgs = Static<typeof parameters>;

function describeTicketParameterError(args: TicketArgs): string {
  switch (args.action) {
    case "list":
      return "list takes only action and optional query.";
    case "open":
      if (args.content !== undefined && args.ticketId !== undefined)
        return "open rejects content together with ticketId: supply content alone for a new Ticket, or ticketId with revision to reopen.";
      if (args.content !== undefined)
        return "open with content takes only action and non-empty content; revision is only for reopen.";
      if (args.ticketId)
        return args.revision === undefined
          ? "open with ticketId to reopen requires revision of the current Ticket."
          : "open with ticketId and revision takes no other fields.";
      return "open requires non-empty content for a new Ticket, or ticketId and revision to reopen one.";
    case "edit":
      return "edit requires ticketId, revision, and a non-empty edits array of { oldText, newText } (each oldText non-empty), with optional guidance, and no other fields; pass single replacements in edits instead of top-level oldText/newText.";
    case "close":
      return "close takes ticketId, revision, and optional edits, with no other fields.";
    default:
      return "Use open, edit, close, or list with the fields for that action.";
  }
}

const toolDescription = [
  "Create, list, edit, close or reopen Tickets. Changes require the current revision.",
  "Edits don't broadcast or interrupt Workers. Only a changed brief queues guidance for the named Workers.",
  "Closing applies final edits, closes idle Workers and withdraws pending questions together. If blocked, nothing changes.",
  "Reopening neither revives Workers nor authorizes work.",
].join(" ");

export function createRouterTicketTool(deps: Pick<RouterTicketDeps, "mutate">) {
  const ticketSummary = (ticket: Parameters<typeof ticketLabel>[0] & { revision: number }) => ({
    ticketId: ticket.id,
    revision: ticket.revision,
    summary: `${ticketLabel(ticket)} | revision ${ticket.revision}`,
  });
  const receipt = (action: string, change: TicketChange, recipients?: string[]) => {
    const summary = `${change.id} · ${singleLine(change.title || "Untitled")}`;
    const lines = [`${action} ${summary} · revision ${change.revision}`];
    if (recipients)
      lines.push(
        change.changed ? `Guidance queued for ${recipients.join(", ")}.` : "No guidance queued.",
      );
    return {
      ...toolResult(lines.join("\n"), {
        ticketId: change.id,
        revision: change.revision,
        summary,
      }),
      details: {
        ticketId: change.id,
        title: change.title,
        revision: change.revision,
        changed: change.changed,
      },
    };
  };
  return defineTool({
    name: "ticket",
    replay: "safe",
    callers: ["model"],
    description: toolDescription,
    parameters,
    structuredOutputSchema: union([
      obj({ ticketId, revision: TicketRevisionSchema, summary: str() }),
      obj({
        tickets: arr(obj({ ticketId, revision: TicketRevisionSchema, summary: str() })),
      }),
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
            .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
          const recent = closed.slice(0, 20);
          const shown = [...open, ...recent];
          const tickets = shown.map(ticketSummary);
          const details: TicketListDetails = {
            kind: "tickets",
            tickets: shown.slice(0, 100).map((ticket) => ({
              ticketId: ticket.id,
              title: ticketTitle(ticket.content),
              closed: isClosedTicket(ticket),
            })),
            ...((shown.length > 100 || shown.length < all.length) && { truncated: true }),
          };
          const lines = tickets.map((item) => `- ${item.summary}`);
          if (recent.length < closed.length)
            lines.push(
              `Showing the ${recent.length} most recently closed of ${closed.length} matching closed Tickets.`,
            );
          return {
            ...toolResult(lines.join("\n") || "No tickets.", { tickets }),
            details,
          };
        }
        const change = await deps.mutate(input, api.taskId, context);
        const label =
          input.action === "edit"
            ? change.changed
              ? "Updated"
              : "Unchanged"
            : input.action === "close"
              ? "Closed"
              : "Opened";
        return receipt(
          label,
          change,
          input.action === "edit" ? input.guidance?.map((item) => item.workerId) : undefined,
        );
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}
