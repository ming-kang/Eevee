import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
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
  description: "Ticket ID, e.g. t-1, except for list and create.",
};
const title = str({ minLength: 1, description: "Title for create or edit." });
const revision = int({
  minimum: 1,
  description: "Version from read or review. Required for accept, reopen and replacing to-dos.",
});
const delivery = {
  revision: opt(
    int({
      minimum: 1,
      description:
        "Read: the revision in an eevee:<ticket>/delivery/<revision> link, to read that delivery.",
    }),
  ),
  item: opt(
    int({
      minimum: 1,
      description:
        "Read: 1-based position of one delivered item, from eevee:<ticket>/delivery/<revision>/item/<item>.",
    }),
  ),
};
const edits = {
  body: opt(str({ description: "Markdown requirements for create or edit." })),
  todos: opt(
    arr(TicketTodoInputSchema, {
      description:
        "Initial or replacement checklist. Replace with expectedRevision, without check/uncheck.",
    }),
  ),
  profile: opt(str({ description: 'Default model profile. Edit with "" to clear.' })),
};
const checks = {
  check: opt(arr(TodoId.schema, { description: "Edit: check these to-do IDs, e.g. todo-1." })),
  uncheck: opt(arr(TodoId.schema, { description: "Edit: uncheck these to-do IDs, e.g. todo-1." })),
};
const reportWorkers = arr(WorkerId.schema, {
  minItems: 1,
  maxItems: MAX_ACCEPTANCE_REPORTS,
  description: "Accept: Workers whose approved reports support this Ticket's completion.",
});
const evidence = {
  artifacts: opt(ArtifactInputsSchema),
  conclusion: opt(str({ maxLength: 500, description: "Accept: brief outcome for the user." })),
  rechecked: opt(
    bool({
      description: "Accept: true only after verifying older evidence against current requirements.",
    }),
  ),
};
const parameters = obj({
  action: StringEnum(["list", "create", "read", "edit", "reopen", "accept", "stop"] as const, {
    description:
      "Manage work, reopen a closed Ticket as a draft, accept the whole Ticket, or stop all its Workers and services.",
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

export function createRouterTicketTool(deps: Pick<RouterTicketDeps, "create" | "update">) {
  return withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Manage Tickets and their checklists. Create a draft before worker start. Review reports with report. Accept only after verifying all requirements. Read an earlier delivery with revision and optional 1-based item.",
      parameters,
      structuredOutputSchema: union([receipt, obj({ tickets: arr(receipt) })]),
      execute: async (args, api, context) => {
        try {
          if (args.action === "create" && !args.title)
            return toolErrorResult("title is required to create a Ticket.");
          const parsed = validateWithSchema(inputSchema, args);
          if (!parsed.ok)
            return toolErrorResult(
              `Invalid or mixed Ticket parameters for ${args.action}. Supply only the fields for this action.`,
            );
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
    { promptSnippet: "Manage, reopen, accept or stop whole Tickets" },
  );
}
