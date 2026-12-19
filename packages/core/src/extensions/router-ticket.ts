import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  ArtifactInputsSchema,
  formatEeveeRef,
  MAX_ACCEPTANCE_REPORTS,
  type Ticket,
  TicketId,
  TicketTodoInputSchema,
  TodoId,
  validateWithSchema,
  WorkerId,
} from "@eevee/protocol";
import { routerDeliveryViewInTx, routerTicketViewInTx, ticketLabel } from "../router-tickets.ts";
import { listStoredTickets, requireTicketInTx } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = {
  ...TicketId.schema,
  description: "Ticket ID, e.g. t-1. Required for every action except list and create.",
};
const title = str({ minLength: 1, description: "create or edit: short Ticket title." });
const revision = int({
  minimum: 1,
  description:
    "Current Ticket revision from ticket read or report review. Required for accept, reopen, and replacing todos.",
});
const delivery = {
  revision: opt(
    int({
      minimum: 1,
      description:
        "read: revision from an eevee:<ticket>/delivery/<revision> link to inspect that historical delivery.",
    }),
  ),
  item: opt(
    int({
      minimum: 1,
      description:
        "read: 1-based item position from eevee:<ticket>/delivery/<revision>/item/<item> (requires revision).",
    }),
  ),
};
const edits = {
  body: opt(str({ description: "create or edit: shared Markdown requirements." })),
  todos: opt(
    arr(TicketTodoInputSchema, {
      description:
        "create or edit: initial or full replacement checklist. Replacing on edit requires expectedRevision without check/uncheck.",
    }),
  ),
  profile: opt(
    str({ description: 'create or edit: default Worker model profile. Edit with "" to clear.' }),
  ),
};
const checks = {
  check: opt(arr(TodoId.schema, { description: "edit: mark these to-do IDs done, e.g. todo-1." })),
  uncheck: opt(
    arr(TodoId.schema, { description: "edit: mark these to-do IDs open, e.g. todo-1." }),
  ),
};
const reportWorkers = arr(WorkerId.schema, {
  minItems: 1,
  maxItems: MAX_ACCEPTANCE_REPORTS,
  description:
    "accept: Worker IDs whose approved reports support this Ticket's completion. Include a new delivery after reopening.",
});
const evidence = {
  artifacts: opt(ArtifactInputsSchema),
  conclusion: opt(
    str({ maxLength: 500, description: "accept: optional brief outcome for the Board archive." }),
  ),
  rechecked: opt(
    bool({
      description:
        "accept: set true only after checking older approved evidence against current requirements.",
    }),
  ),
};
const parameters = obj({
  action: StringEnum(["list", "create", "read", "edit", "reopen", "accept", "stop"] as const, {
    description:
      "list, create, read (current Ticket or earlier delivery), edit, reopen a closed Ticket as draft, accept the whole Ticket, or stop all its Workers and services.",
  }),
  ticketId: opt(ticketId),
  title: opt(title),
  ...edits,
  ...checks,
  expectedRevision: opt(revision),
  reportWorkers: opt(reportWorkers),
  ...evidence,
  ...delivery,
});
const inputSchema = union([
  obj({ action: lit("list") }),
  obj({ action: lit("create"), title, ...edits }),
  obj({ action: lit("read"), ticketId, ...delivery }),
  obj({
    action: lit("edit"),
    ticketId,
    title: opt(title),
    ...edits,
    ...checks,
    expectedRevision: opt(revision),
  }),
  obj({ action: lit("reopen"), ticketId, expectedRevision: revision }),
  obj({
    action: lit("accept"),
    ticketId,
    expectedRevision: revision,
    reportWorkers,
    ...evidence,
  }),
  obj({ action: lit("stop"), ticketId }),
]);
const receipt = obj({ ticketId, revision, summary: str() });
function ticketSummary(ticket: Ticket) {
  return { ticketId: ticket.id, revision: ticket.revision, summary: ticketLabel(ticket) };
}

function describeTicketParameterError(args: Static<typeof parameters>): string {
  switch (args.action) {
    case "list":
      return "list takes no parameters other than action.";
    case "create":
      return !args.title
        ? "title is required to create a Ticket."
        : "Invalid or mixed fields for ticket create. Supply title and optional body, todos, or profile only.";
    case "read":
      if (!args.ticketId)
        return "read requires ticketId (e.g. t-1), with optional revision and 1-based item for an earlier delivery.";
      if (args.item !== undefined && (!Number.isInteger(args.item) || args.item < 1))
        return "item expected >= 1 alongside revision.";
      return "Invalid or mixed fields for ticket read. Supply ticketId with optional revision and item (>= 1) only.";
    case "edit":
      return !args.ticketId
        ? "edit requires ticketId (e.g. t-1) and at least one field to change. Use create to start a new Ticket."
        : "Invalid or mixed fields for ticket edit. Supply ticketId with title, body, todos, profile, check, uncheck, or expectedRevision only.";
    case "reopen":
      if (args.revision !== undefined && args.expectedRevision === undefined)
        return "revision selects an earlier delivery for read. Use expectedRevision (from ticket read) with ticketId to reopen.";
      return !args.ticketId || args.expectedRevision === undefined
        ? "reopen requires ticketId and expectedRevision (from ticket read)."
        : "Invalid or mixed fields for ticket reopen. Supply only ticketId and expectedRevision.";
    case "accept":
      if (args.revision !== undefined && args.expectedRevision === undefined)
        return "revision selects an earlier delivery for read. Use expectedRevision (from ticket read or report review) to accept the current Ticket.";
      return !args.ticketId || args.expectedRevision === undefined || !args.reportWorkers?.length
        ? "To accept a Ticket, provide ticketId, expectedRevision (from ticket read or report review), and non-empty reportWorkers."
        : "Invalid or mixed fields for ticket accept. Supply ticketId, expectedRevision, reportWorkers, and optional artifacts, conclusion, or rechecked only.";
    case "stop":
      return !args.ticketId
        ? "stop requires ticketId (e.g. t-1)."
        : "Invalid or mixed fields for ticket stop. Supply only ticketId.";
  }
}

export function createRouterTicketTool(deps: Pick<RouterTicketDeps, "create" | "update">) {
  return withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Create or update a Ticket for a verifiable outcome. Create a draft before starting Workers, keep shared requirements in the body and checklist, and reopen closed Tickets before resuming work. Accept only after verifying current requirements against approved reports; stop ends all Workers and services on the Ticket.",
      parameters,
      structuredOutputSchema: union([receipt, obj({ tickets: arr(receipt) })]),
      execute: async (args, api, context) => {
        try {
          if (args.action === "create" && !args.title)
            return toolErrorResult("title is required to create a Ticket.");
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
              `Created draft ${ticketLabel(ticket)}. Use worker start with ticketId, title and prompt to assign work.`,
              ticketSummary(ticket),
            );
          }
          const { ticketId } = input;
          if (input.action === "read") {
            const { revision, item } = input;
            if (item !== undefined && revision === undefined)
              return toolErrorResult(
                "Supply the revision with item, as in eevee:<ticket>/delivery/<revision>/item/<item>.",
              );
            return await api.commit(async (tx) => {
              const ticket = await requireTicketInTx(tx, ticketId);
              const summary =
                revision === undefined
                  ? await routerTicketViewInTx(tx, ticket)
                  : await routerDeliveryViewInTx(tx, ticket, revision, item);
              return toolResult(summary, {
                ticketId: ticket.id,
                revision: ticket.revision,
                summary,
              });
            }, context);
          }
          let ticket: Ticket;
          switch (input.action) {
            case "edit": {
              const { action: _, ticketId: id, ...request } = input;
              if (request.todos !== undefined && request.expectedRevision === undefined)
                return toolErrorResult(
                  "Read the Ticket and supply expectedRevision to replace the checklist.",
                );
              if (!Object.keys(request).some((key) => key !== "expectedRevision"))
                return toolErrorResult("Specify a field to edit.");
              ticket = await deps.update(id, request, context);
              break;
            }
            case "reopen":
              ticket = await deps.update(
                ticketId,
                { status: "draft", expectedRevision: input.expectedRevision },
                context,
              );
              break;
            case "accept": {
              const {
                reportWorkers: workers,
                conclusion,
                artifacts,
                rechecked,
                expectedRevision,
              } = input;
              ticket = await deps.update(
                ticketId,
                {
                  status: "done",
                  expectedRevision,
                  acceptance: {
                    reportWorkers: workers,
                    ...(artifacts?.length && { artifacts }),
                    ...(conclusion !== undefined && { conclusion }),
                    ...(rechecked !== undefined && { rechecked }),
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
          const accepted = input.action === "accept" ? ticket.acceptance : undefined;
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
          return toolResult(
            [`Updated ${ticketLabel(ticket)}`, ...links].join("\n"),
            ticketSummary(ticket),
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Create, read, update, reopen, accept, or stop Tickets" },
  );
}
