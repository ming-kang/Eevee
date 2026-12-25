import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import {
  clipText,
  plainText,
  type TicketId,
  type WorkerId,
  type WorkerResult,
} from "@eevee/protocol";
import type { StoredWorker } from "./docs.ts";
import { requireTicketInTx } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { readWorkerEdits } from "./worker-edits.ts";

export function summarizeReplyText(text: string): string | undefined {
  const characters = Array.from(plainText(clipText(text, 4000)));
  if (characters.length <= 160) return characters.join("") || undefined;
  return `${characters.slice(0, 159).join("").trimEnd()}…`;
}

async function resultEditedPaths(
  tx: Tx,
  conversationId: ConversationId,
  replyEntryId: EntryId | undefined,
): Promise<string[]> {
  const maxEntryId = replyEntryId ?? (await tx.latestEntryId(conversationId));
  if (maxEntryId === undefined) return [];
  return readWorkerEdits((cursor) =>
    tx.scanEntries({ conversationId, order: "ascending", maxEntryId }, 64, cursor),
  );
}

export async function workerResultInTx(tx: Tx, worker: StoredWorker): Promise<WorkerResult> {
  const conversationId = workerConversationId(worker.id);
  const entry = worker.reply && (await tx.entry(worker.reply.entryId as EntryId));
  const reply = entry?.model?.find((message) => message.role === "assistant");
  const editedPaths = await resultEditedPaths(
    tx,
    conversationId,
    worker.failure ? undefined : worker.reply ? (worker.reply.entryId as EntryId) : undefined,
  );
  return {
    ...(entry?.conversationId === conversationId &&
      reply && { text: contentText(reply.content).trim() }),
    editedPaths,
  };
}

export function readWorkerResult(
  host: Pick<Harness, "commit">,
  ticketId: TicketId,
  workerId: WorkerId,
  context: Context,
): Promise<WorkerResult> {
  return host.commit(
    async (tx) =>
      workerResultInTx(tx, requireWorker(await requireTicketInTx(tx, ticketId), workerId)),
    context,
  );
}
