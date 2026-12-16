import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import {
  formatReportId,
  parseReportId,
  ReportDescriptionSchema,
  summarizeWorkerProgress,
  TicketResultResponseSchema,
  TicketResultsResponseSchema,
  TicketTodoSchema,
  TicketWorkerProgressSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { formatHistoricalResult } from "../router-tickets.ts";
import {
  formatReportIndex,
  formatTicketBody,
  requireTicketInTx,
  requireWorkerTicketInTx,
} from "../ticket-ops.ts";
import { describeReportInTx, reportIndexInTx, ticketResultInTx } from "../ticket-results.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";

const section = StringEnum(["title", "body", "todos", "progress", "reports", "report"] as const, {
  description:
    "Read a section only. reports lists descriptions; report opens an original by reportId.",
});
const reportId = str({ description: "Report ID on this Ticket, e.g. R-00003 for run 3." });
export const ticketSectionFields = {
  section: opt(section),
  reportId: opt(reportId),
  before: opt(
    str({ description: "For reports only: page back before this report ID (exclusive)." }),
  ),
};

const readSection = obj({ action: lit("read"), ticketId: opt(str()), ...ticketSectionFields });
const reportFields = {
  ticketId: str({ minLength: 1 }),
  reportId,
  description: ReportDescriptionSchema,
};
export const reportEdits = [
  obj({
    ...reportFields,
    action: lit("update"),
    section: lit("report"),
    expectedRevision: opt(int({ minimum: 1 })),
  }),
  obj({ ...reportFields, action: lit("review"), accepted: bool() }),
] as const;
export const sectionResults = [
  obj({ title: str() }),
  obj({ body: str() }),
  obj({ todos: arr(TicketTodoSchema) }),
  obj({ workerProgress: arr(TicketWorkerProgressSchema) }),
  TicketResultsResponseSchema,
  TicketResultResponseSchema,
] as const;

function reportRun(id: string): number {
  const run = parseReportId(id);
  if (run === undefined)
    throw new ProjectError("invalid_message", "Use a report ID such as R-00003.");
  return run;
}

export async function readTicketSection(raw: unknown, api: ToolExecutionApi, context: Context) {
  const parsed = validateWithSchema(readSection, raw);
  if (!parsed.ok)
    return toolErrorResult("Read one section at a time without edits or a run number.");
  const { section, ticketId, reportId, before } = parsed.value;
  if ((section === "report") !== (reportId !== undefined))
    return toolErrorResult("Use section=report with reportId to read a report.");
  if (before !== undefined && section !== "reports")
    return toolErrorResult("before is only valid with section=reports.");
  if ((api.conversationId === ROOT_CONVERSATION_ID) !== (ticketId !== undefined))
    return toolErrorResult("Only the Router specifies ticketId when reading a section.");
  return api.commit(async (tx) => {
    const { ticket, worker } =
      ticketId === undefined
        ? await requireWorkerTicketInTx(tx, api.conversationId)
        : { ticket: await requireTicketInTx(tx, ticketId), worker: undefined };
    switch (section) {
      case "title":
        return toolResult(ticket.title, { title: ticket.title });
      case "body":
        return toolResult(ticket.body || "No body.", { body: ticket.body });
      case "todos": {
        const todos = ticket.todos.map((item) => ({ ...item }));
        return toolResult(
          formatTicketBody({ title: ticket.title, body: "", todos }) || "No to-dos.",
          { todos },
        );
      }
      case "progress": {
        const workers = worker?.history === "own" ? [worker] : ticket.workers;
        const workerProgress = summarizeWorkerProgress(workers) ?? [];
        return toolResult(
          workerProgress
            .map(
              (item) =>
                `Worker-${item.conversationId} · ${item.title}\n${item.progress ?? "In progress"}`,
            )
            .join("\n\n") || "No active Workers.",
          { workerProgress },
        );
      }
      case "reports": {
        const page = await reportIndexInTx(
          tx,
          ticket.id,
          worker,
          before === undefined ? undefined : reportRun(before),
        );
        return toolResult(formatReportIndex(page) || "No reports.", page);
      }
      case "report": {
        const result = await ticketResultInTx(tx, ticket.id, reportRun(reportId ?? ""), worker);
        if (!result?.entryRef || result.text === undefined)
          return toolErrorResult("Report unavailable.");
        return toolResult(formatHistoricalResult(ticket.id, result, ticket.specVersion), {
          result,
        });
      }
      default:
        return toolErrorResult("Choose a section to read.");
    }
  }, context);
}

export async function editReport(
  input: Static<(typeof reportEdits)[number]>,
  api: ToolExecutionApi,
  context: Context,
) {
  if (api.conversationId !== ROOT_CONVERSATION_ID)
    return toolErrorResult("Only the Router can review reports.");
  const { ticketId, reportId } = input;
  const run = reportRun(reportId);
  const revision = await api.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    await describeReportInTx(tx, ticket, run, input);
    return ticket.revision;
  }, context);
  const verdict = input.action === "update" ? "" : input.accepted ? " as accepted" : " as rejected";
  return toolResult(
    `Updated ${formatReportId(run)} on ${ticketId}${verdict} (revision ${revision}).`,
    { reportId, revision },
  );
}
