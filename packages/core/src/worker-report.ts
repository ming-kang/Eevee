import type { Tx } from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import { clipText, isWorking, type TicketTodo } from "@eevee/protocol";
import type { StoredTicket, StoredWorker, WorkerRunState } from "./docs.ts";
import { nextRevision } from "./revision.ts";
import { settleWorkerInTx, type WorkerEnd } from "./ticket-results.ts";
import { recordTicketRevision } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";
const EDITED_PREFIX_BYTES = Buffer.byteLength(EDITED_PREFIX);

export function formatOpenTodos(todos: readonly TicketTodo[]): string {
  const open = todos.filter((todo) => !todo.done);
  if (open.length === 0) return "";
  const items = open
    .slice(0, 3)
    .map((todo) => `${todo.id} ${clipText(todo.text.replace(/\s+/g, " ").trim(), 100)}`);
  if (open.length > items.length) items.push(`+${open.length - items.length} more`);
  return `Open to-dos (${open.length}/${todos.length}): ${items.join("; ")}`;
}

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
  | Exclude<WorkerEnd, { outcome: "replied" }>;

function classify(end: RunEnd, state: WorkerRunState): WorkerEnd {
  if (end.outcome !== "answered") return end;
  const { text, entryId, truncated } = end;
  if (truncated)
    return {
      outcome: "failed",
      failure: {
        reason: "truncated_reply",
        detail: "The Worker response reached its output limit.",
      },
    };
  if (!text)
    return {
      outcome: "failed",
      failure: { reason: "empty_reply", detail: "The Worker returned no reply text." },
    };
  return {
    outcome: "replied",
    text,
    entryId,
    ...(state.outcome === "blocked" && { blocked: true }),
  };
}

export async function finishWorkerRunInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  state: WorkerRunState,
  end: RunEnd,
): Promise<void> {
  if (!isWorking(worker) && !(worker.status === "stopping" && end.outcome === "stopped")) return;
  const active =
    worker.activeTasks > 0 ? await pendingTasksInTx(tx, workerConversationId(worker.id)) : [];
  if (active.length > 0 && state.outcome === undefined && end.outcome === "answered") return;
  for (const task of active) task.detached = true;
  const next = nextRevision(ticket);
  const ended = await settleWorkerInTx(
    tx,
    ticket,
    worker,
    state,
    next.updatedAt,
    classify(end, state),
  );
  await recordTicketRevision(tx, ticket, [ended], next);
}
