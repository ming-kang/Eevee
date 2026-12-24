import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  ArtifactInputsSchema,
  formatEeveeRef,
  MAX_ACCEPTANCE_REPORTS,
  type Ticket,
  TicketAssignmentSchema,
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
  description: "Ticket ID, e.g. t-1. Required except for list and create.",
};
const title = str({ minLength: 1, description: "create or edit: short Ticket title." });
const revision = int({
  minimum: 1,
  description:
    "Current revision from ticket read or report save. Required for accept, reopen, and replacing todos.",
});
const delivery = {
  revision: opt(
    int({
      minimum: 1,
      description: "read: delivery revision from an eevee:<ticket>/delivery/<revision> link.",
    }),
  ),
  item: opt(
    int({
      minimum: 1,
      description:
        "read: 1-based item from an eevee:<ticket>/delivery/<revision>/item/<item> link.",
    }),
  ),
};
const edits = {
  body: opt(str({ description: "create or edit: shared Markdown requirements." })),
  todos: opt(
    arr(TicketTodoInputSchema, {
      description:
        "create or edit: the full checklist. On edit it replaces the list (needs expectedRevision, no check/uncheck); include an existing to-do's id to keep it.",
    }),
  ),
  profile: opt(
    str({ description: 'create or edit: default Worker model profile. Edit with "" to clear.' }),
  ),
};
const checks = {
  check: opt(
    arr(TodoId.schema, { description: "edit: to-do IDs to mark done once verified, e.g. todo-1." }),
  ),
  uncheck: opt(arr(TodoId.schema, { description: "edit: to-do IDs to mark open." })),
};
const reportWorkers = arr(WorkerId.schema, {
  maxItems: MAX_ACCEPTANCE_REPORTS,
  description:
    "accept: cite saved reports that support the outcome. Omit when delivering your own work.",
});
const evidence = {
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
  rechecked: opt(
    bool({
      description:
        "accept: true only after checking older reports against the current requirements.",
    }),
  ),
};
const assignments = opt(
  arr(TicketAssignmentSchema, {
    minItems: 1,
    description:
      "create: first Workers to start atomically with the Ticket (omit for a draft-only Ticket). Each prompt states only that Worker's part; the Ticket body is shared. history is 'ticket' (default) or 'own' for an independent check. profile defaults to the Ticket profile.",
  }),
);
const parameters = obj({
  action: StringEnum(["list", "create", "read", "edit", "reopen", "accept", "stop"] as const, {
    description: "read with revision opens an earlier delivery.",
  }),
  ticketId: opt(ticketId),
  title: opt(title),
  ...edits,
  assignments,
  ...checks,
  expectedRevision: opt(revision),
  reportWorkers: opt(reportWorkers),
  ...evidence,
  ...delivery,
});
const inputSchema = union([
  obj({ action: lit("list") }),
  obj({ action: lit("create"), title, ...edits, assignments }),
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
    reportWorkers: opt(reportWorkers),
    ...evidence,
  }),
  obj({ action: lit("stop"), ticketId }),
]);
const receipt = obj({
  ticketId,
  revision,
  summary: str(),
  workerIds: opt(arr(WorkerId.schema)),
});
function ticketSummary(ticket: Ticket) {
  return { ticketId: ticket.id, revision: ticket.revision, summary: ticketLabel(ticket) };
}

function describeTicketParameterError(args: Static<typeof parameters>): string {
  switch (args.action) {
    case "list":
      return "list takes no parameters other than action.";
    case "create":
      return args.title
        ? "Invalid or mixed fields for ticket create. Supply title and optional body, todos, profile, or assignments (each with non-empty title and prompt, optional profile and history) only."
        : "title is required to create a Ticket.";
    case "read":
      return args.ticketId
        ? "Invalid or mixed fields for ticket read. Supply ticketId with optional revision and item only."
        : "read requires ticketId (e.g. t-1), with optional revision and item for an earlier delivery.";
    case "edit":
      return args.ticketId
        ? "Invalid or mixed fields for ticket edit. Supply ticketId with title, body, todos, profile, check, uncheck, or expectedRevision only."
        : "edit requires ticketId (e.g. t-1) and at least one field to change. Use create to start a new Ticket.";
    case "reopen":
      if (args.revision !== undefined && args.expectedRevision === undefined)
        return "revision selects an earlier delivery for read. Use expectedRevision (from ticket read) with ticketId to reopen.";
      return !args.ticketId || args.expectedRevision === undefined
        ? "reopen requires ticketId and expectedRevision (from ticket read)."
        : "Invalid or mixed fields for ticket reopen. Supply only ticketId and expectedRevision.";
    case "accept":
      if (args.revision !== undefined && args.expectedRevision === undefined)
        return "revision selects an earlier delivery for read. Use expectedRevision (from ticket read or report save) to accept the current Ticket.";
      return !args.ticketId || args.expectedRevision === undefined
        ? "To accept a Ticket, provide ticketId, expectedRevision (from ticket read or report save), and a conclusion or saved reports."
        : "Invalid or mixed fields for ticket accept. Supply ticketId, expectedRevision, and optional reportWorkers, artifacts, conclusion, or rechecked only.";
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
      replay: "safe",
      description:
        "Manage Tickets. A Ticket holds the shared requirements (body and checklist) for one verifiable outcome. Create one before starting Workers, or pass assignments on create to start its first Workers in one call; omit assignments to create a draft. Reopen a closed Ticket before resuming work. accept closes a verified outcome after all assignments end. Cite saved reports or explain your own work. stop ends all its Workers and services; use it only when the user asks.",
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
            const ticket = await deps.create(request, context, {
              callId: api.callId,
              taskId: api.taskId,
            });
            const workerIds = ticket.workers
              .slice(0, request.assignments?.length ?? 0)
              .map((worker) => worker.id);
            return toolResult(
              workerIds.length > 0
                ? `Created ${ticketLabel(ticket)} and started Workers ${workerIds.join(", ")}. Their replies arrive as notices; don't poll.`
                : `Created draft ${ticketLabel(ticket)}. Use worker start with ticketId, title and prompt to assign work.`,
              { ...ticketSummary(ticket), workerIds },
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
                    reportWorkers: workers ?? [],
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
    { promptSnippet: "Create, read, edit, reopen, accept, or stop Tickets" },
  );
}
