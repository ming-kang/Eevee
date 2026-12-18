import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  defineTool,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { int, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  parseReportId,
  ReportDescriptionSchema,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { formatHistoricalResult, routerTicketViewInTx } from "../router-tickets.ts";
import { formatReportIndex, requireWorkerTicketInTx } from "../ticket-ops.ts";
import { describeReportInTx, reportIndexInTx, ticketResultInTx } from "../ticket-results.ts";
import { requireTicketInTx } from "../ticket-store.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export const reportIdSchema = str({
  pattern: "^R-[0-9]{5,}$",
  description: "Report ID on this Ticket, e.g. R-00003.",
});

export function reportRun(id: string): number {
  const run = parseReportId(id);
  if (run === undefined)
    throw new ProjectError("invalid_message", "Use a report ID such as R-00003.");
  return run;
}

const readFields = {
  reportId: opt(reportIdSchema),
  before: opt(str({ description: "List earlier reports before this report ID (exclusive)." })),
};
const readResults = [TicketResultsResponseSchema, TicketResultResponseSchema] as const;
const workerParameters = obj({
  action: StringEnum(["list", "read"] as const, { description: "List reports or read one by ID." }),
  ...readFields,
});
const routerParameters = obj({
  action: StringEnum(["list", "read", "approve", "reject", "describe"] as const, {
    description: "List reports, read an original, review a report or edit just its description.",
  }),
  ticketId: str({ minLength: 1, description: "Ticket containing the report." }),
  ...readFields,
  description: opt(ReportDescriptionSchema),
  expectedRevision: opt(
    int({ minimum: 1, description: "Guard a change against a stale Ticket revision." }),
  ),
});

async function executeReport(
  args: Static<typeof workerParameters> | Static<typeof routerParameters>,
  api: ToolExecutionApi,
  context: Context,
) {
  const { action, reportId, before } = args;
  const router = "ticketId" in args;
  if (router !== (api.conversationId === ROOT_CONVERSATION_ID))
    return toolErrorResult("Only the Router specifies a Ticket.");
  if (action === "list" ? reportId !== undefined : before !== undefined)
    return toolErrorResult(
      "Use list with optional before, or specify one reportId without before.",
    );
  if (
    router &&
    (action === "read" || action === "list") &&
    (args.description !== undefined || args.expectedRevision !== undefined)
  )
    return toolErrorResult("Read reports without editing them.");
  try {
    return await api.commit(async (tx) => {
      const { ticket, worker } = router
        ? { ticket: await requireTicketInTx(tx, args.ticketId), worker: undefined }
        : await requireWorkerTicketInTx(tx, api.conversationId);
      if (action === "list") {
        const page = await reportIndexInTx(
          tx,
          ticket.id,
          worker,
          before === undefined ? undefined : reportRun(before),
        );
        return toolResult(formatReportIndex(page, ticket) || "No reports.", page);
      }
      if (!reportId) return toolErrorResult("Specify the reportId.");
      const run = reportRun(reportId);
      if (action === "read") {
        const result = await ticketResultInTx(tx, ticket.id, run, worker);
        if (!result?.entryRef || result.text === undefined)
          return toolErrorResult("Report unavailable.");
        return toolResult(formatHistoricalResult(ticket.id, result, ticket.specVersion), {
          result,
        });
      }
      if (!router || !args.description)
        return toolErrorResult("Supply a one-line report description.");
      await describeReportInTx(tx, ticket, run, {
        description: args.description,
        expectedRevision: args.expectedRevision,
        ...(action !== "describe" && { accepted: action === "approve" }),
      });
      const verdict =
        action === "describe" ? "" : action === "approve" ? " as approved" : " as rejected";
      const receipt = `Updated ${reportId} on ${ticket.id}${verdict} (revision ${ticket.revision}).`;
      const summary = action === "describe" ? undefined : await routerTicketViewInTx(tx, ticket);
      return toolResult(summary ? `${receipt}\n\n${summary}` : receipt, {
        reportId,
        revision: ticket.revision,
        ...(summary && { summary }),
      });
    }, context);
  } catch (error) {
    return projectToolError(error, api, context);
  }
}

export const routerReportTool = withToolPromptMeta(
  defineTool({
    name: "report",
    description:
      "Read or review a report on a Ticket. Approve and reject require a one-line description and return the current Ticket for verification. Describe preserves the verdict.",
    parameters: routerParameters,
    structuredOutputSchema: union([
      ...readResults,
      obj({ reportId: reportIdSchema, revision: int(), summary: opt(str()) }),
    ]),
    execute: executeReport,
  }),
  { promptSnippet: "Read and review individual reports on a Ticket" },
);

export const workerReportTool = withToolPromptMeta(
  defineTool({
    name: "report",
    description: "List previous reports on your Ticket or read an original by reportId.",
    parameters: workerParameters,
    structuredOutputSchema: union(readResults),
    execute: executeReport,
  }),
  { promptSnippet: "List or read reports on this Ticket" },
);
