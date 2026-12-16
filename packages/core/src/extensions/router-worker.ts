import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  TicketSchema,
  validateWithSchema,
  WORKER_HISTORIES,
  WorkerTitleSchema,
} from "@eevee/protocol";
import { ticketForConversation } from "../ticket-ops.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "stop"] as const, {
    description: "Start a new delegation, message its Worker, or stop that Worker",
  }),
  ticketId: opt(str({ minLength: 1, description: "Ticket to delegate on (start only)" })),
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
  id: opt(int({ minimum: 1, description: "Worker conversation id returned by start" })),
  message: opt(str({ minLength: 1, description: "Send only: message for this Worker" })),
});

const workerInput = union([
  obj({
    action: lit("start"),
    ticketId: str({ minLength: 1 }),
    title: WorkerTitleSchema,
    prompt: str({ minLength: 1 }),
    profile: opt(str({ minLength: 1 })),
    history: opt(StringEnum(WORKER_HISTORIES)),
  }),
  obj({ action: lit("send"), id: int({ minimum: 1 }), message: str({ minLength: 1 }) }),
  obj({ action: lit("stop"), id: int({ minimum: 1 }) }),
]);

const workerResult = obj({
  id: int({ minimum: 1 }),
  ticket: TicketSchema,
  conversationId: int({ minimum: 1 }),
  run: int({ minimum: 1 }),
  reportId: opt(str({ pattern: "^R-[0-9]{5,}$" })),
});

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "update">) {
  return withToolPromptMeta(
    defineTool({
      name: "worker",
      replay: "safe",
      description:
        "Start one Worker per delegation, send a message to an existing Worker by id, or stop one. A submitted report ends that delegation; start another Worker for follow-up work.",
      parameters: workerParameters,
      structuredOutputSchema: workerResult,
      execute: async (args, api, context) => {
        try {
          const parsed = validateWithSchema(workerInput, args);
          if (!parsed.ok) {
            return toolErrorResult(
              "Use start with ticketId, title and prompt; send with id and message; or stop with id. Do not mix parameters.",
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
              `Started Worker ${sent.conversationId} on ${sent.ticket.id} (run ${sent.run}). Use id=${sent.conversationId} to message or stop it.`,
              { id: sent.conversationId, ...sent },
            );
          }

          const owner = await ticketForConversation(api, input.id, context);
          if (!owner) return toolErrorResult(`Unknown Worker ${input.id}.`);
          if (input.action === "send") {
            const sent = await deps.send(
              owner.ticket.id,
              { kind: "send", conversationId: input.id },
              input.message,
              api.callId,
              api.taskId,
              context,
            );
            const receipt = { id: sent.conversationId, ...sent };
            if (sent.reportId !== undefined) {
              return toolResult(
                `Worker ${sent.conversationId} already submitted ${sent.reportId} for run ${sent.run}; the message was not sent. Review the report and start another Worker for follow-up work.`,
                receipt,
              );
            }
            return toolResult(
              `Sent to Worker ${sent.conversationId} on ${sent.ticket.id} (run ${sent.run}).`,
              receipt,
            );
          }

          const ticket = await deps.update(
            owner.ticket.id,
            {
              status: "stopped",
              conversationId: input.id,
              run: owner.worker.n,
            },
            context,
          );
          return toolResult(
            `Stop requested for Worker ${input.id} on ${ticket.id} (run ${owner.worker.n}).`,
            { id: input.id, ticket, conversationId: input.id, run: owner.worker.n },
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Start, message or stop a Ticket Worker" },
  );
}
