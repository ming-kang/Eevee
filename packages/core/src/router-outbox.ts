import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { TicketId, WorkerId } from "@eevee/protocol";
import type { StoredTicket, StoredWorker, TicketCloser } from "./docs.ts";

type RouterOutboxEntry = {
  id: number;
  ticketId: TicketId;
  workerId: WorkerId;
  at: number;
  urgent?: true;
};

export const RouterOutboxDoc = defineDoc<{ nextId: number; pending: RouterOutboxEntry[] }>({
  kind: "eevee.router-outbox",
  version: 1,
  scope: "session",
  initial: () => ({ nextId: 1, pending: [] }),
  checkpointWhen: () => true,
});

export async function enqueueSettlementInTx(
  tx: Tx,
  ticket: Pick<StoredTicket, "id">,
  { id, status, reply }: Pick<StoredWorker, "id" | "status" | "reply">,
  at: number,
  stopBy?: TicketCloser,
): Promise<void> {
  if (status === "stopped" && stopBy !== "user") return;
  const doc = await tx.doc(RouterOutboxDoc);
  const urgent = status !== "replied" || reply?.blocked;
  doc.pending.push({
    id: doc.nextId++,
    ticketId: ticket.id,
    workerId: id,
    at,
    ...(urgent && { urgent: true }),
  });
}
