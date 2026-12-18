import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { RunOutcome, TicketId, WorkerId } from "@eevee/protocol";
import type { StoredTicket, StoredWorker, TicketCloser } from "./docs.ts";

type RouterOutboxEntry = {
  id: number;
  ticketId: TicketId;
  workerId: WorkerId;
  dispatchNo: number;
  at: number;
  outcome: RunOutcome;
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
  worker: Pick<StoredWorker, "id" | "dispatchNo">,
  at: number,
  outcome: RunOutcome,
  stopBy?: TicketCloser,
): Promise<void> {
  if (outcome === "stopped" && stopBy !== "user") return;
  const doc = await tx.doc(RouterOutboxDoc);
  doc.pending.push({
    id: doc.nextId++,
    ticketId: ticket.id,
    workerId: worker.id,
    dispatchNo: worker.dispatchNo,
    at,
    outcome,
  });
}
