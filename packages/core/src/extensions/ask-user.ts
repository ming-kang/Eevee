import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  type AskUserToolDetails,
  InboxKindSchema,
  InboxStatusSchema,
  QuestionItemSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { type CreateInboxItemInput, createInboxItem, formatInboxCreated } from "../inbox-ops.ts";
import { reportIdSchema, reportRun } from "./report.ts";
import { projectToolError, toolErrorResult } from "./tool-result.ts";

const ticketId = opt(str({ minLength: 1, description: "Related Ticket. Required with reportId." }));
const reportId = opt(reportIdSchema);
const questions = arr(QuestionItemSchema, {
  minItems: 1,
  maxItems: 6,
  description: "Question: one or more questions with optional labelled choices.",
});
const summary = str({ minLength: 1, description: "Review: work for the user to assess." });
const message = str({ minLength: 1, description: "Failure: what went wrong." });
const detail = opt(str({ description: "Failure: additional context." }));
const inputSchema = union([
  obj({ kind: lit("question"), ticketId, questions }),
  obj({ kind: lit("review"), ticketId, summary, reportId }),
  obj({ kind: lit("failure"), ticketId, message, detail }),
]);

export function createAskUserTool() {
  return withToolPromptMeta(
    defineTool({
      name: "ask_user",
      description:
        "Ask the user for a decision, request a review or report a failure. Returns immediately; the answer or dismissal arrives as a notice.",
      parameters: obj({
        kind: StringEnum(["question", "review", "failure"] as const, {
          description: "Use questions for question, summary for review or message for failure.",
        }),
        ticketId,
        reportId,
        questions: opt(questions),
        summary: opt(summary),
        message: opt(message),
        detail,
      }),
      structuredOutputSchema: obj({
        inboxId: str(),
        kind: InboxKindSchema,
        status: InboxStatusSchema,
        ticketId,
        reportId,
      }),
      execute: async (args, api, context): Promise<ToolExecutionResult<AskUserToolDetails>> => {
        if (args.reportId !== undefined && args.kind !== "review")
          return toolErrorResult("reportId is only valid for review.");
        if (args.reportId !== undefined && !args.ticketId)
          return toolErrorResult("Specify the ticketId of the report to review.");
        const parsed = validateWithSchema(inputSchema, args);
        if (!parsed.ok)
          return toolErrorResult(
            "Use questions for a question, summary for a review, or message and optional detail for a failure. Do not mix them.",
          );
        const request = parsed.value;
        try {
          let input: CreateInboxItemInput;
          switch (request.kind) {
            case "question":
              input = { kind: request.kind, ticketId: request.ticketId, items: request.questions };
              break;
            case "review":
              input = {
                kind: request.kind,
                ticketId: request.ticketId,
                summary: request.summary,
                ...(request.reportId && { reportRun: reportRun(request.reportId) }),
              };
              break;
            case "failure":
              input = request;
              break;
          }
          const item = await createInboxItem(api, input, context);
          return {
            output: [{ type: "text", text: formatInboxCreated(item) }],
            structuredOutput: {
              inboxId: item.id,
              kind: item.kind,
              status: item.status,
              ...(item.ticketId && { ticketId: item.ticketId }),
              ...(args.reportId && { reportId: args.reportId }),
            },
            details: { kind: "ask_user", item },
          };
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    {
      promptSnippet:
        "Ask the user a question, request a review or report a failure without waiting",
      promptGuidelines: [
        "Ask only when a decision, review or failure needs the user. Batch related questions and link the Ticket when relevant.",
        "For review of one report, pass ticketId and reportId. Omit reportId for the whole Ticket.",
        "The user sees the request in context. Do not repeat the options or announce delivery. Treat answers as final decisions unless circumstances change.",
      ],
    },
  );
}
