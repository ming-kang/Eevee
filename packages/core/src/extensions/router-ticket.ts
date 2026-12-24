import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  ArtifactInputsSchema,
  BlockedReasonSchema,
  currentAcceptance,
  formatEeveeRef,
  MAX_ACCEPTANCE_REPORTS,
  parseEeveeRef,
  reportSpecLabel,
  type Ticket,
  TicketId,
  TicketTitleSchema,
  TicketTodoInputSchema,
  validateWithSchema,
  WorkerId,
} from "@eevee/protocol";
import { routerDeliveryViewInTx, routerTicketViewInTx, ticketLabel } from "../router-tickets.ts";
import { listStoredTickets, requireTicketInTx } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = {
  ...TicketId.schema,
  description: "Ticket ID, e.g. t-1.",
};
const title = { ...TicketTitleSchema, description: "create, edit or reopen: short Ticket title." };
const edits = {
  body: opt(
    str({
      description:
        "create, edit or reopen: Markdown requirements that every Worker on the Ticket reads.",
    }),
  ),
  todos: opt(
    arr(TicketTodoInputSchema, {
      description:
        "create: up to 50 short checklist items with text. edit or reopen: only the items to change; text alone adds one, id with done or text updates one, id with remove deletes one.",
    }),
  ),
  profile: opt(
    str({
      description: 'create, edit or reopen: default Worker model profile. Use "" to clear it.',
    }),
  ),
};
const evidence = {
  reportWorkers: opt(
    arr(WorkerId.schema, {
      maxItems: MAX_ACCEPTANCE_REPORTS,
      description:
        "accept: cite saved reports that support the outcome. Omit when delivering your own work.",
    }),
  ),
  artifacts: opt({
    ...ArtifactInputsSchema,
    description:
      "accept: optional items to open from the delivery, each a title with a workspace path (and line), an http(s) href, or a detail. A workerId must be in reportWorkers.",
  }),
  conclusion: opt(
    str({
      maxLength: 500,
      description:
        "accept: state what you delivered and verified. Required when no saved reports are cited.",
    }),
  ),
};
const delivery = str({
  description:
    "read: open one delivery by its eevee:<ticket>/delivery/<n> link, or one of its items by the /item/<n> link.",
});
const reason = {
  ...BlockedReasonSchema,
  description:
    "block: one line in the user's language saying what stands in the way and what would clear it.",
};
const parameters = obj({
  action: StringEnum(
    ["list", "create", "read", "edit", "block", "reopen", "accept", "stop"] as const,
    {
      description:
        "create needs title; read needs ticketId or delivery; block needs ticketId and reason; edit, reopen, accept, and stop need ticketId.",
    },
  ),
  ticketId: opt(ticketId),
  title: opt(title),
  ...edits,
  ...evidence,
  delivery: opt(delivery),
  reason: opt(reason),
});
const inputSchema = union([
  obj({ action: lit("list") }),
  obj({ action: lit("create"), title, ...edits }),
  obj({ action: lit("read"), ticketId }),
  obj({ action: lit("read"), ticketId: opt(ticketId), delivery }),
  obj({ action: lit("edit"), ticketId, title: opt(title), ...edits }),
  obj({ action: lit("block"), ticketId, reason }),
  obj({ action: lit("reopen"), ticketId, title: opt(title), ...edits }),
  obj({ action: lit("accept"), ticketId, ...evidence }),
  obj({ action: lit("stop"), ticketId }),
]);
const receipt = obj({ ticketId, summary: str() });
function ticketSummary(ticket: Ticket) {
  return { ticketId: ticket.id, summary: ticketLabel(ticket) };
}

function describeTicketParameterError(args: Static<typeof parameters>): string {
  switch (args.action) {
    case "list":
      return "list takes no parameters other than action.";
    case "create":
      return args.title
        ? "Invalid or mixed fields for ticket create. Supply title and optional body, todos (each with text), or profile only."
        : "title is required to create a Ticket.";
    case "read":
      return args.ticketId || args.delivery
        ? "Invalid or mixed fields for ticket read. Supply only ticketId, or a delivery link."
        : "read requires ticketId (e.g. t-1), or a delivery link for an earlier delivery.";
    case "edit":
      return args.ticketId
        ? "Invalid or mixed fields for ticket edit. Supply ticketId with title, body, todos, or profile only."
        : "edit requires ticketId (e.g. t-1) and at least one field to change. Use create to start a new Ticket.";
    case "block":
      return "block takes only ticketId (e.g. t-1) and a one-line reason.";
    case "reopen":
      return args.ticketId
        ? "Invalid or mixed fields for ticket reopen. Supply ticketId, with title, body, todos, or profile if they change."
        : "reopen requires ticketId (e.g. t-1).";
    case "accept":
      return args.ticketId
        ? "Invalid or mixed fields for ticket accept. Supply ticketId with reportWorkers, artifacts, or conclusion only."
        : "accept requires ticketId (e.g. t-1), and a conclusion or saved reports.";
    case "stop":
      return args.ticketId
        ? "Invalid or mixed fields for ticket stop. Supply only ticketId."
        : "stop requires ticketId (e.g. t-1).";
  }
}

export function createRouterTicketTool(deps: Pick<RouterTicketDeps, "create" | "update">) {
  return withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Manage Tickets. A Ticket holds the shared requirements (body and checklist) for one verifiable outcome. Create one before starting Workers, and reopen a closed one before resuming work, with any changed requirements in the same call. block marks an open Ticket you can't move forward, with the reason the user reads on the Board; new Worker assignments and messages, reopen, or accept clear it. accept closes a verified outcome after all assignments end; cite saved reports or explain your own work. stop ends all its Workers and services; use it only when the user asks.",
      parameters,
      structuredOutputSchema: union([receipt, obj({ tickets: arr(receipt) })]),
      execute: async (args, api, context) => {
        try {
          const parsed = validateWithSchema(inputSchema, args);
          if (!parsed.ok) return toolErrorResult(describeTicketParameterError(args));
          const input = parsed.value;
          if (input.action === "list") {
            const tickets = (await listStoredTickets(api, context)).map(ticketSummary);
            return toolResult(
              tickets.map((item) => `- ${item.summary}`).join("\n") || "No tickets.",
              { tickets },
            );
          }
          if (input.action === "create") {
            const { action: _, ...request } = input;
            const ticket = await deps.create(request, context);
            return toolResult(
              `Created ${ticketLabel(ticket)}. Use worker start with ticketId, title and prompt to assign work.`,
              ticketSummary(ticket),
            );
          }
          if (input.action === "read") {
            const link = "delivery" in input ? parseEeveeRef(input.delivery) : undefined;
            if ("delivery" in input && (link?.kind !== "ticket" || link.revision === undefined))
              return toolErrorResult(
                "delivery takes a link such as eevee:t-1/delivery/5 or eevee:t-1/delivery/5/item/2.",
              );
            const target = link?.kind === "ticket" ? link : undefined;
            const id = target?.ticketId ?? input.ticketId;
            if (!id || (input.ticketId && input.ticketId !== id))
              return toolErrorResult("The delivery link belongs to another Ticket.");
            return await api.commit(async (tx) => {
              const ticket = await requireTicketInTx(tx, id);
              const summary =
                target?.revision === undefined
                  ? await routerTicketViewInTx(tx, ticket)
                  : await routerDeliveryViewInTx(tx, ticket, target.revision, target.item);
              return toolResult(summary, { ticketId: ticket.id, summary });
            }, context);
          }
          const { ticketId } = input;
          let ticket: Ticket;
          switch (input.action) {
            case "edit": {
              const { action: _, ticketId: id, ...request } = input;
              if (!Object.keys(request).length) return toolErrorResult("Specify a field to edit.");
              ticket = await deps.update(id, request, context);
              break;
            }
            case "block":
              ticket = await deps.update(
                ticketId,
                { status: "blocked", reason: input.reason },
                context,
              );
              break;
            case "reopen": {
              const { action: _, ticketId: id, ...request } = input;
              ticket = await deps.update(id, { status: "open", ...request }, context);
              break;
            }
            case "accept": {
              const { reportWorkers = [], conclusion, artifacts } = input;
              ticket = await deps.update(
                ticketId,
                {
                  status: "done",
                  acceptance: {
                    reportWorkers,
                    ...(artifacts?.length && { artifacts }),
                    ...(conclusion !== undefined && { conclusion }),
                  },
                },
                context,
              );
              break;
            }
            case "stop":
              ticket = await deps.update(
                ticketId,
                { status: "stopped", allWorkers: true },
                context,
              );
              break;
          }
          const accepted = input.action === "accept" ? currentAcceptance(ticket) : undefined;
          const links =
            accepted && (accepted.conclusion?.trim() || accepted.artifacts?.length)
              ? [
                  `Delivery: ${formatEeveeRef({ kind: "ticket", ticketId: ticket.id, revision: accepted.revision })}`,
                  ...(accepted.artifacts ?? []).map(
                    (item, index) =>
                      `${item.title}: ${formatEeveeRef({ kind: "ticket", ticketId: ticket.id, revision: accepted.revision, item: index + 1 })}`,
                  ),
                ]
              : [];
          const outdated = ticket.workers.flatMap(({ id, reply }) =>
            reply &&
            reply.specVersion !== ticket.specVersion &&
            accepted?.reportWorkers.includes(id)
              ? [
                  `Note: ${id} used ${reportSpecLabel(reply.specVersion, ticket.specVersion)}. Reopen the Ticket if its report no longer holds.`,
                ]
              : [],
          );
          return toolResult(
            [`Updated ${ticketLabel(ticket)}`, ...links, ...outdated].join("\n"),
            ticketSummary(ticket),
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Create, read, edit, block, reopen, accept, or stop Tickets" },
  );
}
