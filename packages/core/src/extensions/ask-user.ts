import {
  defineTool,
  ROOT_CONVERSATION_ID,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, obj, opt } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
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
  formatQuestionCreated,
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
  description:
    "One or more questions, each with optional labelled options. Up to 16 KB in total, previews included.",
});
const inputSchema = obj({ ticketId, questions });

export function createAskUserTool() {
  return withToolPromptMeta(
    defineTool({
      name: "ask_user",
      description:
        "Ask the user for a decision that changes what happens next. Returns immediately; the answer arrives later as a notice.",
      parameters: obj({ ticketId, questions }),
      structuredOutputSchema: obj({
        questionId: QuestionId.schema,
        status: RouterQuestionStatusSchema,
        ticketId,
      }),
      execute: async (args, api, context): Promise<ToolExecutionResult<AskUserToolDetails>> => {
        const parsed = validateWithSchema(inputSchema, args);
        if (!parsed.ok)
          return toolErrorResult("Provide questions as structured items. Do not mix them.");
        try {
          const item = await createRouterQuestion(
            api,
            { ticketId: parsed.value.ticketId, items: parsed.value.questions, taskId: api.taskId },
            context,
          );
          return {
            output: [{ type: "text", text: formatQuestionCreated(item) }],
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
    }),
    {
      promptSnippet: "Ask the user a structured decision question without waiting",
      promptGuidelines: [
        "Batch related ask_user questions, link the Ticket when relevant, and keep working meanwhile. Explain deliveries and failures instead of asking about them. Treat answers as final decisions unless circumstances change.",
      ],
    },
  );
}

export function createWithdrawQuestionTool() {
  return withToolPromptMeta(
    defineTool({
      name: "withdraw_question",
      description:
        "Withdraw a pending question that no longer needs an answer. Withdrawal is not a user decision and sends no notice.",
      parameters: obj({
        questionId: {
          ...QuestionId.schema,
          description: "Pending question to withdraw, e.g. q-1, returned by ask_user.",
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
          return toolResult(
            `Question ${item.id} withdrawn. It is no longer awaiting the user and this is not a user answer.`,
            {
              questionId: item.id,
              status: item.status,
              ...(item.ticketId && { ticketId: item.ticketId }),
            },
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    {
      promptSnippet: "Withdraw a stale pending question",
    },
  );
}
