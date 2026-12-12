import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { fitTokens, oneLine, type ToolFacts } from "@eevee/memory";
import { type AskUserToolDetails, InboxKindSchema, InboxStatusSchema } from "@eevee/protocol";
import { type CreateInboxItemInput, createInboxItem, formatInboxCreated } from "../inbox-ops.ts";
import { projectToolError, toolErrorResult } from "./tool-result.ts";

const AskUserOptionSchema = obj({
  label: str({ minLength: 1 }),
  description: opt(str()),
  preview: opt(str()),
});

const AskUserQuestionSchema = obj({
  question: str({ minLength: 1 }),
  options: opt(arr(AskUserOptionSchema)),
  recommended: opt(str()),
  multiSelect: opt(bool()),
});

const AskUserParameters = obj({
  kind: opt(
    StringEnum(["question", "review", "failure"] as const, {
      description:
        "Inbox item kind: 'question', 'review' (inferred from summary), or 'failure' (inferred from message)",
    }),
  ),
  ticketId: opt(
    str({
      minLength: 1,
      description: "Optional Ticket id tied to this Inbox item",
    }),
  ),
  questions: opt(
    arr(AskUserQuestionSchema, {
      minItems: 1,
      maxItems: 6,
      description: "Structured questions when kind='question'",
    }),
  ),
  summary: opt(
    str({ minLength: 1, description: "Work summary for user review when kind='review'" }),
  ),
  message: opt(
    str({ minLength: 1, description: "Failure message to escalate when kind='failure'" }),
  ),
  detail: opt(str({ description: "Optional failure detail when kind='failure'" })),
});

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function maybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function normalizeAskUserArgs(raw: unknown): Static<typeof AskUserParameters> {
  const root = asObject(raw);
  if (root?.kind === undefined && root !== undefined) {
    if (typeof root.summary === "string") return { ...root, kind: "review" };
    if (typeof root.message === "string") return { ...root, kind: "failure" };
  }
  if (!root || (root.kind !== undefined && root.kind !== "question")) {
    return raw as Static<typeof AskUserParameters>;
  }
  const { question, options, recommended, multiSelect, ...args } = root;
  const fields = { question, options, recommended, multiSelect };
  const flat = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
  const parsed = maybeJson(args.questions);
  const list =
    parsed === undefined && typeof question === "string"
      ? [flat]
      : asObject(parsed)
        ? [parsed]
        : parsed;
  if (list === undefined) return raw as Static<typeof AskUserParameters>;
  args.questions = Array.isArray(list)
    ? list.map((item, _, items) => {
        const entry = asObject(item) ?? (typeof item === "string" ? { question: item } : undefined);
        if (!entry) return item;
        const merged = items.length === 1 ? { ...flat, ...entry } : { ...entry };
        if (merged.options !== undefined) {
          const parsedOptions = maybeJson(merged.options);
          merged.options = Array.isArray(parsedOptions)
            ? parsedOptions.map((option) =>
                typeof option === "string" ? { label: option } : option,
              )
            : parsedOptions;
        }
        if (merged.multiSelect === "true" || merged.multiSelect === "false") {
          merged.multiSelect = merged.multiSelect === "true";
        }
        return merged;
      })
    : list;
  return args as Static<typeof AskUserParameters>;
}

const ASKED_TOKENS = 96;

const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);

function questionLine(item: unknown): string | undefined {
  const entry = asObject(item);
  const question = textOf(entry?.question);
  if (question === undefined) return undefined;
  const labels = Array.isArray(entry?.options)
    ? entry.options.flatMap((option) => textOf(asObject(option)?.label) ?? [])
    : [];
  return labels.length === 0 ? question : `${question} (${labels.join(" / ")})`;
}

export const askUserFacts: ToolFacts = (call, result) => {
  const args = asObject(normalizeAskUserArgs(call.arguments)) ?? {};
  const kind = textOf(args.kind) ?? "question";
  const subject =
    kind === "question"
      ? (Array.isArray(args.questions) ? args.questions : [])
          .flatMap((item) => questionLine(item) ?? [])
          .join("; ")
      : (textOf(kind === "review" ? args.summary : args.message) ?? "");
  const ticketId = textOf(args.ticketId);
  const asked = `ask_user ${kind}${ticketId === undefined ? "" : ` for ${ticketId}`}: ${fitTokens(oneLine(subject), ASKED_TOKENS)}`;
  return result !== undefined && !result.isError ? `${asked} (awaiting the user)` : asked;
};

export function createAskUserTool() {
  return withToolPromptMeta(
    defineTool({
      name: "ask_user",
      description:
        "Create a non-blocking Inbox item for the user: ask structured questions, request a review, or escalate an execution failure. Returns immediately; the user's answer or dismissal arrives as a notice.",
      parameters: AskUserParameters,
      prepareArguments: normalizeAskUserArgs,
      structuredOutputSchema: obj(
        {
          inboxId: str(),
          kind: InboxKindSchema,
          status: InboxStatusSchema,
          ticketId: opt(str()),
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
          const details: AskUserToolDetails = { kind: "ask_user", item };
          return {
            output: [{ type: "text", text: formatInboxCreated(item) }],
            structuredOutput: {
              inboxId: item.id,
              kind: item.kind,
              status: item.status,
              ...(item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
            },
            details,
          };
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    {
      promptSnippet:
        "Create a non-blocking Inbox item (question, review, or failure escalation) for the user",
      promptGuidelines: [
        "Ask only when a decision, review, or failure cannot be resolved with a sensible default. Batch related questions and link the Ticket when relevant.",
        "Keep coordinating while you wait. Treat answers as final decisions unless circumstances change.",
      ],
    },
  );
}
