import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { bool, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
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
import { workerForId } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "stop", "read"] as const, {
    description: "Start a new delegation, message, stop or inspect a Worker",
  }),
  ticketId: opt({
    ...TicketId.schema,
    description: "Ticket to delegate on, e.g. t-1 (start only)",
  }),
  title: opt(WorkerTitleSchema),
  prompt: opt(
    str({ minLength: 1, description: "Start only: the complete assignment and first instruction" }),
  ),
  profile: opt(str({ minLength: 1, description: "Start only: model profile" })),
  history: opt(
    StringEnum(WORKER_HISTORIES, {
      description: "Start only: Ticket history (default) or only the Worker's own history",
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "Worker ID returned by start, e.g. w-42. Use it for read, send or stop.",
  }),
  message: opt(str({ minLength: 1, description: "Send only: message for this Worker" })),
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
]);

const workerResult = obj({
  workerId: WorkerId.schema,
  ticketId: TicketId.schema,
  summary: opt(str()),
  reported: opt(bool()),
});

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "update">) {
  return withToolPromptMeta(
    defineTool({
      name: "worker",
      replay: "safe",
      description:
        "Start one Worker per delegation, send a message to an existing Worker by id, inspect progress or failures, or stop one. A submitted report ends that delegation; start another Worker for follow-up work.",
      parameters: workerParameters,
      structuredOutputSchema: workerResult,
      execute: async (args, api, context) => {
        try {
          const parsed = validateWithSchema(workerInput, args);
          if (!parsed.ok) {
            return toolErrorResult(
              "Use start with ticketId, title and prompt; send with workerId and message; or read or stop with workerId. Do not mix parameters.",
            );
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
              `Started Worker ${sent.workerId} on ${sent.ticket.id}. Use workerId=${sent.workerId} to inspect, message or stop it.`,
              { workerId: sent.workerId, ticketId: sent.ticket.id },
            );
          }

          if (input.action === "read") {
            const owner = await workerForId(api, input.workerId, context);
            if (!owner) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
            const { ticket, worker } = owner;
            const summary = await api.commit(
              (tx) => workerTextInTx(tx, worker, ticket.specVersion),
              context,
            );
            return toolResult(`${ticket.id} · ${summary}`, {
              workerId: input.workerId,
              ticketId: ticket.id,
              summary,
              ...(worker.reportSpecVersion !== undefined && { reported: true }),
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
                `Worker ${sent.workerId} already submitted ${report}; the message was not sent. Review the report and start another Worker for follow-up work.`,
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
    { promptSnippet: "Start, message, stop or inspect a Ticket Worker" },
  );
}
