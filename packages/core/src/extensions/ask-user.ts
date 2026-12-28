import {
  defineTool,
  ROOT_CONVERSATION_ID,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, obj, opt } from "@earendil-works/pi-schema";
import {
  type AskUserToolDetails,
  QuestionId,
  QuestionItemSchema,
  RouterQuestionStatusSchema,
  TicketId,
  validateWithSchema,
} from "@eevee/protocol";
import {
  createRouterQuestion,
  formatQuestionReceipt,
  withdrawRouterQuestion,
} from "../question-ops.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketId = opt({
  ...TicketId.schema,
  description: "Related Ticket ID, e.g. t-1.",
});
const questions = arr(QuestionItemSchema, {
  minItems: 1,
  maxItems: 6,
  description: "Up to 16 KB in total, including previews.",
});
const inputSchema = obj({ ticketId, questions });

export function createAskUserTool() {
  return defineTool({
    name: "ask_user",
    callers: ["model"],
    description:
      "Ask the user for decisions that affect what happens next. Group related questions. Answers arrive later.",
    parameters: inputSchema,
    structuredOutputSchema: obj({
      questionId: QuestionId.schema,
      status: RouterQuestionStatusSchema,
      ticketId,
    }),
    execute: async (args, api, context): Promise<ToolExecutionResult<AskUserToolDetails>> => {
      const parsed = validateWithSchema(inputSchema, args);
      if (!parsed.ok)
        return toolErrorResult(
          "Provide an array of questions with labelled options when applicable.",
        );
      try {
        const item = await createRouterQuestion(
          api,
          { ticketId: parsed.value.ticketId, items: parsed.value.questions, taskId: api.taskId },
          context,
        );
        return {
          output: [{ type: "text", text: formatQuestionReceipt(item) }],
          structuredOutput: {
            questionId: item.id,
            status: item.status,
            ...(item.ticketId && { ticketId: item.ticketId }),
          },
          details: { kind: "ask_user", item },
        };
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}

export function createWithdrawQuestionTool() {
  return defineTool({
    name: "withdraw_question",
    callers: ["model"],
    description: "Withdraw a pending question. This is not a user answer.",
    parameters: obj({
      questionId: {
        ...QuestionId.schema,
        description: "Pending question ID, e.g. q-1.",
      },
    }),
    structuredOutputSchema: obj({
      questionId: QuestionId.schema,
      status: RouterQuestionStatusSchema,
      ticketId,
    }),
    execute: async (args, api, context) => {
      if (api.conversationId !== ROOT_CONVERSATION_ID)
        return toolErrorResult("Only the Router can withdraw a question.");
      if (!QuestionId.is(args.questionId))
        return toolErrorResult(`Unknown question ${args.questionId}`);
      try {
        const item = await withdrawRouterQuestion(api, args.questionId, context);
        return toolResult(formatQuestionReceipt(item), {
          questionId: item.id,
          status: item.status,
          ...(item.ticketId && { ticketId: item.ticketId }),
        });
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}
