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
    description:
      "start a new Worker, read its status or progress, send guidance to a running Worker, or stop it.",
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
        "start: self-contained assignment, scope boundaries, and what counts as a useful result. Workers cannot see this chat or Today.",
    }),
  ),
  profile: opt(
    str({ minLength: 1, description: "start: model profile from configured profiles." }),
  ),
  history: opt(
    StringEnum(WORKER_HISTORIES, {
      description:
        'start: "ticket" (default) or "own" for an independent check without peers\' reports, transcripts, or progress. Workspace files are still shared.',
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "read, send, or stop: Worker ID returned by start, e.g. w-42.",
  }),
  message: opt(
    str({ minLength: 1, description: "send: guidance or answer for this running Worker." }),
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
        "Start a Worker on an existing Ticket, inspect its progress or failure, send guidance, or stop it. Each Worker handles one assignment and submits one final report; start a new Worker for follow-up work.",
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
    { promptSnippet: "Start, inspect, guide, or stop a Worker on a Ticket" },
  );
}
