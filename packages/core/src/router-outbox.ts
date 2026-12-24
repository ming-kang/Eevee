import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { TicketId, WorkerReplyNoticeData } from "@eevee/protocol";

type RouterOutboxEntry = { id: number; at: number } & (
  | { urgent?: true; reply: WorkerReplyNoticeData }
  | { update: { ticketId: TicketId; body: string } }
);

export const RouterOutboxDoc = defineDoc<{ nextId: number; pending: RouterOutboxEntry[] }>({
  kind: "eevee.router-outbox",
  version: 1,
  scope: "session",
  initial: () => ({ nextId: 1, pending: [] }),
  checkpointWhen: () => true,
});

export async function enqueueTicketUpdateInTx(
  tx: Tx,
  ticketId: TicketId,
  body: string,
  at = Date.now(),
): Promise<void> {
  const doc = await tx.doc(RouterOutboxDoc);
  doc.pending.push({ id: doc.nextId++, at, update: { ticketId, body } });
}

export async function enqueueReplyNoticeInTx(
  tx: Tx,
  reply: WorkerReplyNoticeData,
  at: number,
  urgent = reply.status !== "replied",
): Promise<void> {
  const doc = await tx.doc(RouterOutboxDoc);
  doc.pending.push({
    id: doc.nextId++,
    at,
    ...(urgent ? { urgent: true } : {}),
    reply,
  });
}
