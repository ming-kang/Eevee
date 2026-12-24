import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  formatEeveeRef,
  TicketId,
  validateWithSchema,
  WORKER_HISTORIES,
  WorkerId,
  WorkerTitleSchema,
} from "@eevee/protocol";
import { workerTextInTx } from "../router-tickets.ts";
import { ticketResultInTx } from "../ticket-results.ts";
import { workerForId, workerInTx } from "../ticket-store.ts";
import { awaitingFeedback } from "../ticket-workers.ts";
import { DEFAULT_TRACE_TURNS, MAX_TRACE_TURNS, workerTraceInTx } from "../worker-trace.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "stop", "read", "trace"] as const, {
    description: "start needs ticketId, title, and prompt; the others need workerId.",
  }),
  ticketId: opt({
    ...TicketId.schema,
    description: "start: Ticket to work on, e.g. t-1.",
  }),
  title: opt(WorkerTitleSchema),
  prompt: opt(
    str({
      minLength: 1,
      description:
        "start: self-contained assignment with scope boundaries and what a useful result looks like. Workers can't see this chat.",
    }),
  ),
  profile: opt(
    str({
      minLength: 1,
      description:
        "start: model profile ID (default: the Ticket's profile; one of them is required).",
    }),
  ),
  history: opt(
    StringEnum(WORKER_HISTORIES, {
      description:
        'start: "ticket" (default), or "own" for an independent check that hides peers\' reports, transcripts, and progress. Workspace files stay shared.',
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "read, trace, send, or stop: Worker ID from start, e.g. w-42.",
  }),
  message: opt(
    str({
      minLength: 1,
      description: "send: guidance, an answer, or feedback to continue with the same Worker.",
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
    history: opt(StringEnum(WORKER_HISTORIES)),
  }),
  obj({ action: lit("send"), workerId: WorkerId.schema, message: str({ minLength: 1 }) }),
  obj({ action: lit("stop"), workerId: WorkerId.schema }),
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
  summary: opt(str()),
  reported: opt(bool()),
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
      return "start requires ticketId, title, and prompt (optional history; profile may be omitted only if the Ticket has one) without workerId, message, turns, or offset.";
    case "read":
    case "stop":
      return `${args.action} requires only workerId.`;
    case "trace":
      return `trace requires workerId with optional turns (1-${MAX_TRACE_TURNS}) and offset (>= 0).`;
    case "send":
      return "send requires only workerId and message.";
    default:
      return "Use start with ticketId, title and prompt; read or stop with workerId; trace with workerId and optional turns/offset; or send with workerId and message. Do not mix parameters.";
  }
}

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "update">) {
  return withToolPromptMeta(
    defineTool({
      name: "worker",
      replay: "safe",
      description:
        "Manage Workers on a Ticket. start assigns work. send guides a running Worker, answers a question, or continues its latest reply. read shows status and the full pending reply. trace shows recent turns without waking the Worker. stop ends an assignment without saving a report.",
      parameters: workerParameters,
      structuredOutputSchema: workerResult,
      execute: async (args, api, context) => {
        try {
          const parsed = validateWithSchema(workerInput, args);
          if (!parsed.ok) {
            return toolErrorResult(describeWorkerParameterError(args));
          }
          const input = parsed.value;
          if (input.action === "start") {
            const { action, ticketId, prompt, ...worker } = input;
            const sent = await deps.send(
              ticketId,
              { kind: action, ...worker },
              prompt,
              api.callId,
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
              const summary = await workerTextInTx(tx, worker, ticket.specVersion);
              const result = awaitingFeedback(worker)
                ? await ticketResultInTx(tx, ticket.id, worker.id)
                : undefined;
              const reply = result?.entryRef && `${worker.id}:${result.entryRef.entryId}`;
              const details = reply ? `\nReply ${reply}:\n${result?.text ?? "(unavailable)"}` : "";
              return toolResult(`${ticket.id} · ${summary}${details}`, {
                workerId: worker.id,
                ticketId: ticket.id,
                summary,
                ...(reply && { reply }),
                ...(worker.status === "reported" && { reported: true }),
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
          const owner = await workerForId(api, input.workerId, context);
          if (!owner) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
          if (input.action === "send") {
            const sent = await deps.send(
              owner.ticket.id,
              { kind: "send", workerId: input.workerId },
              input.message,
              api.callId,
              api.taskId,
              context,
            );
            const receipt = {
              workerId: sent.workerId,
              ticketId: sent.ticket.id,
              ...(sent.reported === true && { reported: true }),
            };
            if (sent.reported === true) {
              const report = formatEeveeRef({
                kind: "worker",
                workerId: sent.workerId,
                view: "report",
              });
              return toolResult(
                `Worker ${sent.workerId} already has a saved report ${report}; the assignment ended. The message was not sent.`,
                receipt,
              );
            }
            return toolResult(`Sent to Worker ${sent.workerId} on ${sent.ticket.id}.`, receipt);
          }

          const ticket = await deps.update(
            owner.ticket.id,
            {
              status: "stopped",
              workerId: input.workerId,
            },
            context,
          );
          return toolResult(`Stop requested for Worker ${input.workerId} on ${ticket.id}.`, {
            workerId: input.workerId,
            ticketId: ticket.id,
          });
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Start, inspect, trace, guide, or stop a Worker on a Ticket" },
  );
}
