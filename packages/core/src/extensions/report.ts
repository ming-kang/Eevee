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
  ReportDescriptionSchema,
  TicketId,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
  WorkerId,
} from "@eevee/protocol";
import { formatHistoricalResult, routerTicketReviewSummaryInTx } from "../router-tickets.ts";
import { formatReportIndex, requireWorkerTicketInTx } from "../ticket-ops.ts";
import { describeReportInTx, reportIndexInTx, ticketResultInTx } from "../ticket-results.ts";
import { requireTicketInTx } from "../ticket-store.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const reportWorkerId = {
  ...WorkerId.schema,
  description: "read, approve, reject, or describe: Worker ID, e.g. w-3.",
};

const readFields = {
  workerId: opt(reportWorkerId),
  before: opt({
    ...WorkerId.schema,
    description: "list: return reports earlier than this Worker ID (exclusive).",
  }),
};
const readResults = [TicketResultsResponseSchema, TicketResultResponseSchema] as const;
const workerParameters = obj({
  action: StringEnum(["list", "read"] as const, {
    description: "list earlier reports on this Ticket or read one original by workerId.",
  }),
  ...readFields,
});
const routerParameters = obj({
  action: StringEnum(["list", "read", "approve", "reject", "describe"] as const, {
    description:
      "list reports, read one original report, approve or reject a report, or describe without changing its verdict.",
  }),
  ticketId: {
    ...TicketId.schema,
    description: "Ticket containing the report, e.g. t-1.",
  },
  ...readFields,
  description: opt(ReportDescriptionSchema),
  expectedRevision: opt(
    int({
      minimum: 1,
      description: "approve, reject, or describe: optional current Ticket revision guard.",
    }),
  ),
});

async function executeReport(
  args: Static<typeof workerParameters> | Static<typeof routerParameters>,
  api: ToolExecutionApi,
  context: Context,
) {
  const { action, workerId, before } = args;
  const router = "ticketId" in args;
  if (router !== (api.conversationId === ROOT_CONVERSATION_ID))
    return toolErrorResult("Only the Router specifies a Ticket.");
  if (action === "list" ? workerId !== undefined : before !== undefined)
    return toolErrorResult(
      "Use list with optional before, or specify one workerId without before.",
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
        const page = await reportIndexInTx(tx, ticket, worker, before);
        return toolResult(formatReportIndex(page, ticket) || "No reports.", page);
      }
      if (!workerId) return toolErrorResult("Specify the workerId.");
      if (action === "read") {
        const result = await ticketResultInTx(tx, ticket.id, workerId, worker);
        if (!result?.entryRef || result.text === undefined)
          return toolErrorResult("Report unavailable.");
        return toolResult(formatHistoricalResult(ticket.id, result, ticket.specVersion), {
          result,
        });
      }
      if (!router || !args.description)
        return toolErrorResult("Supply a one-line report description.");
      await describeReportInTx(tx, ticket, workerId, {
        description: args.description,
        expectedRevision: args.expectedRevision,
        ...(action !== "describe" && { accepted: action === "approve" }),
      });
      const verdict =
        action === "describe" ? "" : action === "approve" ? " as approved" : " as rejected";
      const receipt = `Updated report for ${workerId} on ${ticket.id}${verdict} (revision ${ticket.revision}).`;
      const summary =
        action === "describe"
          ? undefined
          : await routerTicketReviewSummaryInTx(tx, ticket, workerId, action);
      return toolResult(summary ? `${receipt}\n\n${summary}` : receipt, {
        workerId,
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
      "List reports on a Ticket, read a Worker's original report, or record your review. Approve or reject with a one-line description; report approval does not accept the Ticket. Use describe to update only the description.",
    parameters: routerParameters,
    structuredOutputSchema: union([
      ...readResults,
      obj({ workerId: WorkerId.schema, revision: int(), summary: opt(str()) }),
    ]),
    execute: executeReport,
  }),
  { promptSnippet: "List, read, or review individual Worker reports" },
);

export const workerReportTool = withToolPromptMeta(
  defineTool({
    name: "report",
    description:
      'List earlier reports on your Ticket or read an original by workerId. Peer reports are unavailable when running with history="own".',
    parameters: workerParameters,
    structuredOutputSchema: union(readResults),
    execute: executeReport,
  }),
  { promptSnippet: "List or read earlier reports on this Ticket" },
);
