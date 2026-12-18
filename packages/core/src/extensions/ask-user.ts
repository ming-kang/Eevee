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
  description: "Question: one or more questions with optional labelled choices.",
});
const inputSchema = obj({ ticketId, questions });

export function createAskUserTool() {
  return withToolPromptMeta(
    defineTool({
      name: "ask_user",
      description:
        "Ask the user a structured question. Returns immediately; the answer arrives as a notice.",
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
            { ticketId: parsed.value.ticketId, items: parsed.value.questions },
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
      promptSnippet: "Ask the user a structured question without waiting",
      promptGuidelines: [
        "Ask only when a decision needs the user. Batch related questions and link the Ticket when relevant.",
        "Explain deliveries and failures in a normal reply instead of asking. Ask only when the user's choice changes what happens next.",
        "The user sees the question in this conversation. Do not repeat the options or announce delivery. Treat answers as final decisions unless circumstances change.",
        "If a pending question is no longer needed, withdraw it with withdraw_question.",
      ],
    },
  );
}

export function createWithdrawQuestionTool() {
  return withToolPromptMeta(
    defineTool({
      name: "withdraw_question",
      description:
        "Withdraw a pending question that is no longer needed. This is not a user answer and sends no notice.",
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
      promptGuidelines: [
        "Withdraw a question only when it is no longer needed. Explain in a normal reply if the user needs to know.",
      ],
    },
  );
}
