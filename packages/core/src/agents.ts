import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  type ConversationWindow,
  type Cursor,
  type EntryQuery,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Storage,
  type Tx,
} from "@earendil-works/pi-durable";
import type { AgentRef } from "@eevee/protocol";
import { compactionFiles } from "./compaction-files.ts";
import { ProjectError } from "./errors.ts";
import { requireWorkerInTx } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { workerMessages } from "./worker-message-window.ts";

export async function resolveWorkerIdInTx(
  tx: Tx,
  ref: Extract<AgentRef, { kind: "worker" }>,
): Promise<ConversationId> {
  await requireWorkerInTx(tx, ref.workerId, ref.ticketId);
  return workerConversationId(ref.workerId);
}

export async function resolveAgentId(
  harness: Pick<Harness, "commit">,
  ref: AgentRef,
  context: Context,
): Promise<ConversationId> {
  if (ref.kind === "router") return ROOT_CONVERSATION_ID;
  return harness.commit((tx) => resolveWorkerIdInTx(tx, ref), context);
}

export function agentOperations(
  harness: Harness,
  root: Conversation,
  storage: Storage,
  context: Context,
) {
  async function conversation(ref: AgentRef) {
    const id = await resolveAgentId(harness, ref, context);
    if (id === root.id) return root;
    const target = await harness.conversation(id, context);
    if (!target) throw new ProjectError("ticket_not_found", "Worker conversation is unavailable.");
    return target;
  }
  return {
    messages: workerMessages(harness, storage, context, resolveWorkerIdInTx),
    entries: async (
      ref: AgentRef,
      query: Omit<EntryQuery, "conversationId">,
      limit: number,
      cursor?: Cursor,
    ) => (await conversation(ref)).entries(query, limit, cursor, context),
    compactionFiles: async (ref: AgentRef, entryId: number) =>
      compactionFiles(storage, (await conversation(ref)).id, entryId, context),
    watch: async (ref: AgentRef, window?: ConversationWindow) =>
      (await conversation(ref)).watch(context, window),
  };
}
