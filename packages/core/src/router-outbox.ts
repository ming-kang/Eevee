import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { TicketId, WorkerReplyNoticeData } from "@eevee/protocol";

export type TicketUpdateDelivery = "passive" | "steer";

type RouterOutboxEntry = { id: number; at: number } & (
  | { urgent?: true; reply: WorkerReplyNoticeData }
  | {
      delivery: TicketUpdateDelivery;
      write?: true;
      barrierFlushed?: true;
      update: { ticketId: TicketId; body: string };
    }
);

export function isMergeableTicketUpdateBody(body: string): boolean {
  return body.startsWith("User edited Ticket ") || body.startsWith("User reopened Ticket ");
}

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
  delivery: TicketUpdateDelivery,
): Promise<void> {
  const doc = await tx.doc(RouterOutboxDoc);
  const last = doc.pending.at(-1);
  if (
    delivery === "passive" &&
    last &&
    "update" in last &&
    last.delivery === "passive" &&
    last.update.ticketId === ticketId
  ) {
    last.at = at;
    last.update.body = body;
    return;
  }
  doc.pending.push({ id: doc.nextId++, at, delivery, update: { ticketId, body } });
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
