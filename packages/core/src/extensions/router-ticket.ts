import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  ArtifactInputsSchema,
  MAX_ACCEPTANCE_RUNS,
  type Ticket,
  TicketTodoInputSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { routerDeliveryViewInTx, routerTicketViewInTx, ticketLabel } from "../router-tickets.ts";
import { listStoredTickets, requireTicketInTx } from "../ticket-store.ts";
import { reportIdSchema, reportRun } from "./report.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = str({ minLength: 1, description: "Ticket ID, except for list and create." });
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
        "Read: the revision in an eevee:<ticket>/<revision> link, to read that delivery.",
    }),
  ),
  artifactId: opt(
    str({
      pattern: "^[a-f0-9]{16}$",
      description: "Read: one delivered item, from eevee:<ticket>/<revision>/<artifactId>.",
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
  check: opt(arr(str({ minLength: 1 }), { description: "Edit: check these to-do IDs." })),
  uncheck: opt(arr(str({ minLength: 1 }), { description: "Edit: uncheck these to-do IDs." })),
};
const reports = arr(reportIdSchema, {
  minItems: 1,
  maxItems: MAX_ACCEPTANCE_RUNS,
  description: "Accept: approved report IDs supporting this Ticket's completion.",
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
  reports: opt(reports),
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
  obj({ action: lit("accept"), ticketId, expectedRevision: revision, reports, ...evidence }),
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
        "Manage Tickets and their checklists. Create a draft before worker start. Review reports with report. Accept only after verifying all requirements. Read an earlier delivery with revision and optional artifactId.",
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
            const { revision, artifactId } = input;
            if (artifactId !== undefined && revision === undefined)
              return toolErrorResult(
                "Supply the revision with artifactId, as in eevee:<ticket>/<revision>/<artifactId>.",
              );
            return await api.commit(async (tx) => {
              const ticket = await requireTicketInTx(tx, ticketId);
              const summary =
                revision === undefined
                  ? await routerTicketViewInTx(tx, ticket)
                  : await routerDeliveryViewInTx(tx, ticket, revision, artifactId);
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
              const { reports, conclusion, artifacts, rechecked, expectedRevision } = input;
              ticket = await deps.update(
                ticketId,
                {
                  status: "done",
                  expectedRevision,
                  acceptance: {
                    runs: reports.map(reportRun),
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
          const links =
            ticket.acceptance &&
            input.action === "accept" &&
            (ticket.acceptance.conclusion?.trim() || ticket.acceptance.artifacts?.length)
              ? [
                  `Delivery: eevee:${ticket.id}/${ticket.acceptance.revision}`,
                  ...(ticket.acceptance.artifacts ?? []).map(
                    (item) =>
                      `${item.title}: eevee:${ticket.id}/${ticket.acceptance?.revision}/${item.id}`,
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
