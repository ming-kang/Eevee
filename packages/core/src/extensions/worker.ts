import { defineExtension, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { WorkerId } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { workerHistoryTool } from "../history/worker.ts";
import { admitNotice, workerReplyNotice } from "../notice.ts";
import { takePeerReplies } from "../reply-batches.ts";
import { type RoleDeps, rolePromptParts, WORKER_EXTENSION } from "../roles.ts";
import { fileHints, type ProjectFiles, saveInputTargets } from "../router-files.ts";
import { touchWorker, workerInTx } from "../ticket-store.ts";
import { endTurnTool } from "./end-turn.ts";
import { createLocalPathTool } from "./local-path.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: RoleDeps & { prepareFiles?: ProjectFiles["prepare"] }) {
  const messageRouterTool = defineTool({
    name: "message_router",
    replay: "safe",
    callers: ["model"],
    description: "Get the Router's attention while you work.",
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
        const targets = await deps.prepareFiles?.(trimmed);
        await api.commit(async (tx) => {
          const owner = await workerInTx(tx, WorkerId.from(api.conversationId));
          if (!owner || owner.worker.closedAt !== undefined)
            throw new ProjectError(
              "invalid_request",
              "This Worker is closed or not bound to a Ticket.",
            );
          const { ticket, worker } = owner;
          const requestId = `eevee.ticket.message:${api.taskId}`;
          if (await tx.submissionByRequest(root.id, requestId)) return;
          const replies = await takePeerReplies(tx, worker.id);
          const content = `[Worker message: ${worker.id} on ${ticket.id}] ${worker.title}\n\n${trimmed}${fileHints(targets)}`;
          const id = await admitNotice(tx, root, {
            requestId,
            content: replies.length
              ? `${content}\n\n---\n\n${(await workerReplyNotice(tx, replies)).content}`
              : content,
            data: {
              type: "ticket_message" as const,
              body: trimmed,
              ...(replies.length && { replies }),
              ticketId: ticket.id,
              workerId: worker.id,
            },
          });
          await saveInputTargets(tx, id, targets);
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
    tools: [workerHistoryTool, messageRouterTool, endTurnTool, createLocalPathTool(deps)],
    ...rolePromptParts({ ...deps, role: "worker" }),
  });
}
