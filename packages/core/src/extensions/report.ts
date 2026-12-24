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
  formatEeveeRef,
  isReport,
  ReportDescriptionSchema,
  TicketId,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
  WorkerId,
} from "@eevee/protocol";
import { formatHistoricalResult, routerTicketSaveSummaryInTx } from "../router-tickets.ts";
import { formatReportIndex, requireWorkerTicketInTx } from "../ticket-ops.ts";
import {
  describeReportInTx,
  reportIndexInTx,
  saveReportInTx,
  ticketResultInTx,
} from "../ticket-results.ts";
import { requireTicketInTx, workerInTx } from "../ticket-store.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const before = opt({ ...WorkerId.schema, description: "list: page back before this Worker ID." });
const workerParameters = obj({
  action: StringEnum(["list", "read"] as const, { description: "read needs workerId." }),
  workerId: opt({ ...WorkerId.schema, description: "read: a saved report’s Worker ID." }),
  before,
});
const readResults = [TicketResultsResponseSchema, TicketResultResponseSchema] as const;
const routerParameters = obj({
  action: StringEnum(["list", "read", "save", "describe"] as const, {
    description: "save takes reply and description. Other actions need ticketId.",
  }),
  ticketId: opt({ ...TicketId.schema, description: "Required except for save." }),
  workerId: opt({ ...WorkerId.schema, description: "read or describe: saved report's Worker." }),
  reply: opt(
    str({
      description: "save: exact reply reference from a Worker notice or worker read, e.g. w-3:42.",
    }),
  ),
  description: opt({
    ...ReportDescriptionSchema,
    description: "save or describe: one-line guide for the next Worker.",
  }),
  before,
  expectedRevision: opt(
    int({ minimum: 1, description: "describe: optional Ticket revision guard." }),
  ),
});

async function executeReport(
  args: Static<typeof workerParameters> | Static<typeof routerParameters>,
  api: ToolExecutionApi,
  context: Context,
) {
  const { action, workerId, before } = args;
  const router = api.conversationId === ROOT_CONVERSATION_ID;
  try {
    if (action === "save") {
      const [id, entry] = args.reply?.split(":") ?? [];
      if (
        !router ||
        !WorkerId.is(id) ||
        !entry ||
        !/^[1-9]\d*$/.test(entry) ||
        args.reply !== `${id}:${entry}` ||
        !Number.isSafeInteger(Number(entry)) ||
        !args.description ||
        args.ticketId ||
        workerId ||
        before ||
        args.expectedRevision
      )
        return toolErrorResult("save takes only reply (e.g. w-3:42) and a one-line description.");
      const description = args.description;
      return await api.commit(async (tx) => {
        const owner = await workerInTx(tx, id);
        if (!owner) return toolErrorResult(`Unknown Worker ${id}.`);
        const { worker, ticket } = owner;
        await saveReportInTx(tx, ticket, worker, Number(entry), description);
        const report = formatEeveeRef({ kind: "worker", workerId: id, view: "report" });
        const summary = await routerTicketSaveSummaryInTx(tx, ticket, id);
        return toolResult(`Saved ${report}. Assignment ended.\n${summary}`, {
          ticketId: ticket.id,
          workerId: id,
          revision: ticket.revision,
        });
      }, context);
    }
    const ticketId = "ticketId" in args ? args.ticketId : undefined;
    if (router !== !!ticketId) return toolErrorResult("Only the Router must specify a Ticket ID.");
    if (action === "list" ? workerId !== undefined : !workerId || before !== undefined)
      return toolErrorResult("Use list with optional before, or read/describe with workerId.");
    if (
      action !== "describe" &&
      ("description" in args || "expectedRevision" in args || "reply" in args)
    )
      return toolErrorResult("Read reports without editing them.");
    return await api.commit(async (tx) => {
      const { ticket, worker } = ticketId
        ? { ticket: await requireTicketInTx(tx, ticketId), worker: undefined }
        : await requireWorkerTicketInTx(tx, api.conversationId);
      if (action === "list") {
        const page = await reportIndexInTx(tx, ticket, worker, before);
        return toolResult(formatReportIndex(page, ticket) || "No reports.", page);
      }
      if (!workerId) return toolErrorResult("Specify the workerId.");
      if (action === "read") {
        const result = await ticketResultInTx(tx, ticket.id, workerId, worker);
        if (!result || !isReport(result) || result.text === undefined)
          return toolErrorResult("Report unavailable.");
        return toolResult(formatHistoricalResult(ticket.id, result, ticket.specVersion), {
          result,
        });
      }
      if (!router || !("description" in args) || !args.description || args.reply)
        return toolErrorResult("describe needs ticketId, workerId and a one-line description.");
      await describeReportInTx(tx, ticket, workerId, {
        description: args.description,
        expectedRevision: args.expectedRevision,
      });
      return toolResult(
        `Updated report description for ${workerId} on ${ticket.id} (revision ${ticket.revision}).`,
        {
          ticketId: ticket.id,
          workerId,
          revision: ticket.revision,
        },
      );
    }, context);
  } catch (error) {
    return projectToolError(error, api, context);
  }
}

export const routerReportTool = withToolPromptMeta(
  defineTool({
    name: "report",
    replay: "safe",
    description:
      "Save a verified Worker reply verbatim with a short description. Saving ends that assignment, not the Ticket. For missing work, use worker send instead. List or read saved reports, or change only a description.",
    parameters: routerParameters,
    structuredOutputSchema: union([
      ...readResults,
      obj({ ticketId: TicketId.schema, workerId: WorkerId.schema, revision: int({ minimum: 1 }) }),
    ]),
    execute: executeReport,
  }),
  { promptSnippet: "Save Worker replies as reports, or list, read and describe reports" },
);

export const workerReportTool = withToolPromptMeta(
  defineTool({
    name: "report",
    description: "List saved reports on your Ticket or read one by workerId.",
    parameters: workerParameters,
    structuredOutputSchema: union(readResults),
    execute: executeReport,
  }),
  { promptSnippet: "List or read earlier reports on this Ticket" },
);
