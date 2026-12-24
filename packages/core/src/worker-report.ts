import type { Tx } from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import type { StoredTicket, StoredWorker, WorkerRunState } from "./docs.ts";
import { nextRevision } from "./revision.ts";
import { settleWorkerInTx, type WorkerEnd } from "./ticket-results.ts";
import { recordTicketRevision } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";
const EDITED_PREFIX_BYTES = Buffer.byteLength(EDITED_PREFIX);

export function formatEditedPaths(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const included: string[] = [];
  let includedBytes = EDITED_PREFIX_BYTES;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i] as string;
    const singleLine = path.replace(/[\r\n]/g, (value) => JSON.stringify(value).slice(1, -1));
    const singleLineBytes = Buffer.byteLength(singleLine);
    const sepBytes = included.length > 0 ? 2 : 0;
    const count = paths.length - included.length - 1;
    const suffixBytes = count > 0 ? Buffer.byteLength(` (+${count} more)`) : 0;
    if (includedBytes + sepBytes + singleLineBytes + suffixBytes > MAX_EDITED_BYTES) break;
    included.push(singleLine);
    includedBytes += sepBytes + singleLineBytes;
  }
  const remaining = paths.length - included.length;
  const suffix = remaining === 0 ? "" : `${included.length === 0 ? "" : " "}(+${remaining} more)`;
  return EDITED_PREFIX + included.join(", ") + suffix;
}

export type RunEnd =
  | { outcome: "answered"; text: string; entryId: number; truncated: boolean }
  | { outcome: "failed"; failure: { reason: string; detail?: string } };

export async function finishWorkerRunInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  state: WorkerRunState,
  end: RunEnd,
): Promise<void> {
  if (worker.closedAt !== undefined || state.runStartedAt === undefined) return;
  const active =
    worker.activeTasks > 0 ? await pendingTasksInTx(tx, workerConversationId(worker.id)) : [];
  for (const task of active) task.detached = true;
  const next = nextRevision(ticket);
  const settledEnd: WorkerEnd =
    end.outcome === "answered"
      ? end.truncated
        ? {
            outcome: "failed",
            failure: {
              reason: "truncated_reply",
              detail: "The Worker response reached its output limit.",
            },
          }
        : !end.text
          ? {
              outcome: "failed",
              failure: { reason: "empty_reply", detail: "The Worker returned no reply text." },
            }
          : { outcome: "replied", text: end.text, entryId: end.entryId }
      : { outcome: "failed", failure: { ...end.failure } };
  const ended = await settleWorkerInTx(tx, ticket, worker, state, next.updatedAt, settledEnd);
  await recordTicketRevision(tx, ticket, [ended], next);
}
