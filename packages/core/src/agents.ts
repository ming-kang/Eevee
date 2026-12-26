import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  type ConversationWindow,
  type Cursor,
  type EntryQuery,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { AgentRef } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { requireTicketInTx } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";

export async function resolveWorkerIdInTx(
  tx: Tx,
  ref: Extract<AgentRef, { kind: "worker" }>,
): Promise<ConversationId> {
  const ticket = await requireTicketInTx(tx, ref.ticketId);
  const id = workerConversationId(requireWorker(ticket, ref.workerId).id);
  const conversation = await tx.conversation(id);
  if (conversation?.owner?.taskId !== ticket.anchorTaskId)
    throw new ProjectError("ticket_not_found", `Worker ${ref.workerId} is unavailable.`);
  return id;
}

export async function resolveAgentId(
  harness: Pick<Harness, "commit">,
  ref: AgentRef,
  context: Context,
): Promise<ConversationId> {
  if (ref.kind === "router") return ROOT_CONVERSATION_ID;
  return harness.commit((tx) => resolveWorkerIdInTx(tx, ref), context);
}

export function agentOperations(harness: Harness, root: Conversation, context: Context) {
  async function conversation(ref: AgentRef) {
    const id = await resolveAgentId(harness, ref, context);
    if (id === root.id) return root;
    const target = await harness.conversation(id, context);
    if (!target) throw new ProjectError("ticket_not_found", "Worker conversation is unavailable.");
    return target;
  }
  return {
    entries: async (
      ref: AgentRef,
      query: Omit<EntryQuery, "conversationId">,
      limit: number,
      cursor?: Cursor,
    ) => (await conversation(ref)).entries(query, limit, cursor, context),
    watch: async (ref: AgentRef, window?: ConversationWindow) =>
      (await conversation(ref)).watch(context, window),
  };
}
