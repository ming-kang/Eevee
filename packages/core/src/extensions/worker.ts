import {
  defineExtension,
  defineTool,
  ROOT_CONVERSATION_ID,
  section,
} from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { WorkerId } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { workerHistoryTool } from "../history/worker.ts";
import { admitNotice } from "../notice.ts";
import type { ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_WORKER_INSTRUCTIONS,
  rolePromptParts,
  WORKER_EXTENSION,
  WORKER_PREAMBLE,
} from "../roles.ts";
import { touchTicket, workerInTx } from "../ticket-store.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: { readonly config: () => ProjectConfig }) {
  const messageRouterTool = defineTool({
    name: "message_router",
    replay: "safe",
    callers: ["model", "tools"],
    description:
      "Send a message to the Router without pausing and return a delivery receipt immediately. Use only when you have independent work to continue; if completely blocked, reply normally and end your turn so that reply is delivered automatically. A later Router answer arrives as a Router message, never as this tool's result. Callable directly or from codemode.",
    parameters: obj({
      message: str({
        minLength: 1,
        description: "Message for the Router, with the context needed to act on it.",
      }),
    }),
    structuredOutputSchema: obj({ delivered: lit(true) }),
    execute: async ({ message }, api, context) => {
      const trimmed = message.trim();
      if (!trimmed) return toolErrorResult("Provide a non-empty message.");
      try {
        const root = await api.conversation(ROOT_CONVERSATION_ID, context);
        if (!root) throw new ProjectError("not_ready", "Router is not available.");
        const delivered = await api.commit(async (tx) => {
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
          touchTicket(ticket);
          return { ticketId: ticket.id, workerId: worker.id };
        }, context);
        return toolResult(
          `Delivered to the Router for ${delivered.ticketId} (${delivered.workerId}). This tool does not wait for a reply; continue independent work or end your turn with a normal reply.`,
          { delivered: true },
        );
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });

  return defineExtension({
    name: WORKER_EXTENSION,
    tools: [workerHistoryTool, messageRouterTool],
    ...rolePromptParts({
      config: deps.config,
      preamble: WORKER_PREAMBLE,
      roleSections: [
        section("worker-role", () =>
          composeRoleInstructions(DEFAULT_WORKER_INSTRUCTIONS, deps.config().workerInstructions),
        ),
      ],
    }),
  });
}
