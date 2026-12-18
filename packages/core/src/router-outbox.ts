import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { RunOutcome } from "@eevee/protocol";
import type { StoredTicket, StoredWorker, TicketCloser } from "./docs.ts";

export type RouterOutboxEntry = {
  id: number;
  ticketId: string;
  conversationId: number;
  run: number;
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
  worker: Pick<StoredWorker, "n" | "conversationId">,
  at: number,
  outcome: RunOutcome,
  stopBy?: TicketCloser,
): Promise<void> {
  if (outcome === "stopped" && stopBy !== "user") return;
  const doc = await tx.doc(RouterOutboxDoc);
  doc.pending.push({
    id: doc.nextId++,
    ticketId: ticket.id,
    conversationId: worker.conversationId,
    run: worker.n,
    at,
    outcome,
  });
}
