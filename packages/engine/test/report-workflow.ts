import assert from "node:assert/strict";
import type { TicketWorker } from "@eevee/protocol";

export function replyReference({ id, reply }: Pick<TicketWorker, "id" | "reply">): string {
  assert.ok(reply, `Expected a reply from ${id}`);
  return `${id}:${reply.entryId}`;
}

export function saveReportArgs(
  worker: Pick<TicketWorker, "id" | "reply">,
  description: string,
): { action: "save"; reply: string; description: string } {
  return { action: "save", reply: replyReference(worker), description };
}
