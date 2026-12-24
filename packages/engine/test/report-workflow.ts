import assert from "node:assert/strict";
import type { TicketResult } from "@eevee/protocol";

export function replyReference(result: Pick<TicketResult, "entryRef" | "workerId">): string {
  assert.ok(result.entryRef, `Expected a reply entry for ${result.workerId}`);
  return `${result.workerId}:${result.entryRef.entryId}`;
}

export function saveReportArgs(
  result: Pick<TicketResult, "entryRef" | "workerId">,
  description: string,
): { action: "save"; reply: string; description: string } {
  return { action: "save", reply: replyReference(result), description };
}
