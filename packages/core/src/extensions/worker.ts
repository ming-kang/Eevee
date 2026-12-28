import { defineExtension, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { WorkerId } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { workerHistoryTool } from "../history/worker.ts";
import { admitNotice } from "../notice.ts";
import type { ProjectConfig } from "../project-config.ts";
import { rolePromptParts, WORKER_EXTENSION } from "../roles.ts";
import { touchWorker, workerInTx } from "../ticket-store.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: { readonly config: () => ProjectConfig }) {
  const messageRouterTool = defineTool({
    name: "message_router",
    replay: "safe",
    callers: ["model"],
    description: "Send the Router a mid-turn note without waiting for an answer.",
    parameters: obj({
      message: str({ minLength: 1, description: "Note for the Router." }),
    }),
    structuredOutputSchema: obj({ delivered: lit(true) }),
    execute: async ({ message }, api, context) => {
      const trimmed = message.trim();
      if (!trimmed) return toolErrorResult("Provide a non-empty message.");
      try {
        const root = await api.conversation(ROOT_CONVERSATION_ID, context);
        if (!root) throw new ProjectError("not_ready", "Router is not available.");
        await api.commit(async (tx) => {
          const owner = await workerInTx(tx, WorkerId.from(api.conversationId));
          if (!owner || owner.worker.closedAt !== undefined)
            throw new ProjectError(
              "invalid_request",
              "This Worker is closed or not bound to a Ticket.",
            );
          const { ticket, worker } = owner;
          await admitNotice(tx, root, {
            requestId: `eevee.ticket.message:${api.taskId}`,
            content: `[Worker message: ${worker.id} on ${ticket.id}] ${worker.title}\n\n${trimmed}`,
            data: {
              type: "ticket_message" as const,
              body: trimmed,
              ticketId: ticket.id,
              workerId: worker.id,
            },
          });
          touchWorker(worker);
        }, context);
        return toolResult("Sent to Router.", { delivered: true });
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });

  return defineExtension({
    name: WORKER_EXTENSION,
    tools: [workerHistoryTool, messageRouterTool],
    ...rolePromptParts({ config: deps.config, role: "worker" }),
  });
}
