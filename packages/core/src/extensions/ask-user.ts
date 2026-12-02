import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  type AskUserToolDetails,
  EntryRefSchema,
  InboxItemSchema,
  InboxKindSchema,
  InboxStatusSchema,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { type CreateInboxItemInput, createInboxItem } from "../inbox-ops.ts";
import { toolErrorResult } from "./tool-result.ts";

export function createAskUserTool() {
  return withToolPromptMeta(
    defineTool({
      name: "ask_user",
      description:
        "Create a non-blocking Inbox item for the user: ask structured questions, request review of a Ticket, or escalate an execution failure. Returns immediately; the user's answer or dismissal arrives as a notice.",
      parameters: obj({
        kind: opt(
          oneOf(["question", "review", "failure"], {
            description: "Inbox item kind: 'question' (default), 'review', or 'failure'",
          }),
        ),
        ticketId: opt(
          str({
            minLength: 1,
            description:
              "Optional Ticket id (or unique prefix/suffix) tied to this Inbox item; marks an open Ticket as needs_you while pending",
          }),
        ),
        questions: opt(
          arr(
            obj({
              question: str({ minLength: 1, description: "Clear question for the user" }),
              options: opt(
                arr(str({ minLength: 1 }), {
                  minItems: 1,
                  description: "Optional suggested choices",
                }),
              ),
              recommended: opt(str({ minLength: 1, description: "Optional recommended choice" })),
            }),
            { minItems: 1, maxItems: 6, description: "Structured questions when kind='question'" },
          ),
        ),
        summary: opt(
          str({ minLength: 1, description: "Work summary for user review when kind='review'" }),
        ),
        answerRef: opt(EntryRefSchema),
        message: opt(
          str({ minLength: 1, description: "Failure message to escalate when kind='failure'" }),
        ),
        detail: opt(str({ description: "Optional failure detail when kind='failure'" })),
      }),
      structuredOutputSchema: obj(
        {
          inboxId: str(),
          kind: InboxKindSchema,
          status: InboxStatusSchema,
          ticketId: opt(str()),
          item: InboxItemSchema,
        },
        { open: true },
      ),
      execute: async (args, api, context): Promise<ToolExecutionResult<AskUserToolDetails>> => {
        const kind = args.kind ?? "question";
        let input: CreateInboxItemInput;
        if (kind === "question") {
          if (args.questions === undefined || args.questions.length === 0) {
            return toolErrorResult("questions array is required when kind='question'.");
          }
          input = {
            kind: "question",
            ...(args.ticketId === undefined ? {} : { ticketId: args.ticketId }),
            items: args.questions,
          };
        } else if (kind === "review") {
          if (args.summary === undefined || args.summary.trim() === "") {
            return toolErrorResult("summary is required when kind='review'.");
          }
          input = {
            kind: "review",
            ...(args.ticketId === undefined ? {} : { ticketId: args.ticketId }),
            summary: args.summary,
            ...(args.answerRef === undefined ? {} : { answerRef: args.answerRef }),
          };
        } else {
          if (args.message === undefined || args.message.trim() === "") {
            return toolErrorResult("message is required when kind='failure'.");
          }
          input = {
            kind: "failure",
            ...(args.ticketId === undefined ? {} : { ticketId: args.ticketId }),
            message: args.message,
            ...(args.detail === undefined ? {} : { detail: args.detail }),
          };
        }

        try {
          const item = await createInboxItem(api, input, context);
          const ticketSuffix = item.ticketId === undefined ? "" : ` for ${item.ticketId}`;
          const details: AskUserToolDetails = { kind: "ask_user", item };
          return {
            output: [
              {
                type: "text",
                text: `Created ${item.kind} inbox item ${item.id}${ticketSuffix}. You do not need to wait; the user's response will arrive automatically when submitted.`,
              },
            ],
            structuredOutput: {
              inboxId: item.id,
              kind: item.kind,
              status: item.status,
              ...(item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
              item,
            },
            details,
          };
        } catch (error) {
          if (error instanceof ProjectError) return toolErrorResult(error.message);
          throw error;
        }
      },
    }),
    {
      promptSnippet:
        "Create a non-blocking Inbox item (question, review, or failure escalation) for the user",
      promptGuidelines: [
        "Use ask_user only for decisions, review requests, or failure escalations you cannot resolve from the request, the code, or sensible defaults; otherwise pick a reasonable default and state it.",
        "Batch related questions into one ask_user call (1-6 questions) and pass ticketId when tied to an active Ticket; it returns immediately so you can keep coordinating until the response arrives.",
        "Treat ask_user answers as final decisions: act on them without re-litigating, and do not re-ask unless circumstances change.",
      ],
    },
  );
}
