import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  TicketId,
  TicketWorkerActivitySchema,
  validateWithSchema,
  WorkerId,
  WorkerTitleSchema,
} from "@eevee/protocol";
import { WorkerRunDoc } from "../docs.ts";
import { workerReplyLink, workerTextInTx } from "../router-tickets.ts";
import { workerResultInTx } from "../ticket-results.ts";
import { workerForId, workerInTx } from "../ticket-store.ts";
import { workerConversationId } from "../ticket-workers.ts";
import { workerActivityFromState } from "../views.ts";
import { DEFAULT_TRACE_TURNS, MAX_TRACE_TURNS, workerTraceInTx } from "../worker-trace.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "close", "read", "trace"] as const, {
    description: "start needs ticketId, title, and prompt; close/read/send need workerId.",
  }),
  ticketId: opt({
    ...TicketId.schema,
    description: "start: Ticket to work on, e.g. t-1 (must be open).",
  }),
  title: opt(WorkerTitleSchema),
  prompt: opt(
    str({
      minLength: 1,
      description:
        "start: this Worker's part and boundaries. Workers get the Ticket Markdown and not this chat.",
    }),
  ),
  profile: opt(
    str({
      minLength: 1,
      description:
        "start: model profile ID (default: the Ticket's profile; one of them is required).",
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "send, close, read, trace: Worker ID, e.g. w-42.",
  }),
  message: opt(
    str({
      minLength: 1,
      description:
        "send: guidance, an answer to its question, or follow-up for an idle or failed open Worker.",
    }),
  ),
  turns: opt(
    int({
      minimum: 1,
      maximum: MAX_TRACE_TURNS,
      description: `trace: number of recent turns (default ${DEFAULT_TRACE_TURNS}).`,
    }),
  ),
  offset: opt(
    int({
      minimum: 0,
      description: "trace: newest turns to skip when paging back.",
    }),
  ),
});

const workerInput = union([
  obj({
    action: lit("start"),
    ticketId: TicketId.schema,
    title: WorkerTitleSchema,
    prompt: str({ minLength: 1 }),
    profile: opt(str({ minLength: 1 })),
  }),
  obj({ action: lit("send"), workerId: WorkerId.schema, message: str({ minLength: 1 }) }),
  obj({ action: lit("close"), workerId: WorkerId.schema }),
  obj({ action: lit("read"), workerId: WorkerId.schema }),
  obj({
    action: lit("trace"),
    workerId: WorkerId.schema,
    turns: opt(int({ minimum: 1, maximum: MAX_TRACE_TURNS })),
    offset: opt(int({ minimum: 0 })),
  }),
]);

const workerResult = obj({
  workerId: WorkerId.schema,
  ticketId: TicketId.schema,
  activity: opt(TicketWorkerActivitySchema),
  summary: opt(str()),
  reply: opt(str()),
  trace: opt(
    obj({
      totalTurns: int(),
      offset: int(),
      returned: int(),
      hasMore: bool(),
    }),
  ),
});

function describeWorkerParameterError(args: Record<string, unknown>): string {
  switch (args.action) {
    case "start":
      return "start requires ticketId, title, and prompt (optional profile) without workerId, message, turns, or offset.";
    case "read":
    case "close":
      return `${args.action} requires only workerId.`;
    case "trace":
      return `trace requires workerId with optional turns (1-${MAX_TRACE_TURNS}) and offset (>= 0).`;
    case "send":
      return "send requires only workerId and message.";
    default:
      return "Use start with ticketId, title and prompt; send with workerId and message; close or read with workerId; or trace with workerId and optional turns/offset.";
  }
}

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "closeWorker">) {
  return withToolPromptMeta(
    defineTool({
      name: "worker",
      replay: "safe",
      description:
        "Manage Workers on a Ticket. start assigns a new Worker on an open Ticket. send steers a running Worker, answers its question, or resumes an idle/failed open Worker in the same conversation. Workers stay open after replying or failing until closed. close permanently closes a Worker (it never reopens). read shows activity, failure, and full latest reply text with its eevee:w-N/m-M link, even when closed. trace shows recent turns without waking it.",
      parameters: workerParameters,
      structuredOutputSchema: workerResult,
      execute: async (args, api, context) => {
        try {
          const parsed = validateWithSchema(workerInput, args);
          if (!parsed.ok) return toolErrorResult(describeWorkerParameterError(args));
          const input = parsed.value;
          if (input.action === "start") {
            const { action, ticketId, prompt, ...worker } = input;
            const sent = await deps.send(
              ticketId,
              { kind: action, ...worker },
              prompt,
              api.taskId,
              context,
            );
            return toolResult(
              `Started Worker ${sent.workerId} on ${sent.ticket.id}. Its reply arrives as a notice; don't poll.`,
              { workerId: sent.workerId, ticketId: sent.ticket.id },
            );
          }
          if (input.action === "read") {
            return await api.commit(async (tx) => {
              const current = await workerInTx(tx, input.workerId);
              if (!current) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
              const { ticket, worker } = current;
              const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
              const activity = workerActivityFromState(worker, state);
              const result = await workerResultInTx(tx, worker);
              const link = workerReplyLink(worker);
              const summary = await workerTextInTx(tx, worker);
              const replyText = result.text;
              const text = [
                summary,
                `Link: ${link ?? "none"}`,
                replyText !== undefined ? `Latest reply:\n${replyText}` : "Latest reply: (none)",
              ].join("\n");
              return toolResult(text, {
                workerId: worker.id,
                ticketId: ticket.id,
                activity,
                summary,
                ...(replyText !== undefined ? { reply: replyText } : {}),
              });
            }, context);
          }
          if (input.action === "trace") {
            const owner = await workerForId(api, input.workerId, context);
            if (!owner) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
            const { ticket, worker } = owner;
            const trace = await api.commit(
              (tx) =>
                workerTraceInTx(tx, ticket.id, worker, {
                  turns: input.turns,
                  offset: input.offset,
                }),
              context,
            );
            return toolResult(trace.text, {
              workerId: input.workerId,
              ticketId: ticket.id,
              trace: trace.meta,
            });
          }
          if (input.action === "close") {
            const ticket = await deps.closeWorker(input.workerId, "router", context);
            return toolResult(`Closed Worker ${input.workerId} on ${ticket.id}.`, {
              workerId: input.workerId,
              ticketId: ticket.id,
            });
          }
          const owner = await workerForId(api, input.workerId, context);
          if (!owner) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
          const sent = await deps.send(
            owner.ticket.id,
            { kind: "send", workerId: input.workerId },
            input.message,
            api.taskId,
            context,
          );
          return toolResult(`Sent to Worker ${sent.workerId} on ${sent.ticket.id}.`, {
            workerId: sent.workerId,
            ticketId: sent.ticket.id,
          });
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Start, inspect, trace, guide, or close a Worker on a Ticket" },
  );
}
