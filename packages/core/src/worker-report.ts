import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { pendingTasksInTx } from "@eevee/agent";
import { clipText, type RunFailureSummary, type TicketTodo } from "@eevee/protocol";
import type { StoredTicket, StoredWorker, WorkerRunState } from "./docs.ts";
import { appendEvents, ticketEvent } from "./events.ts";
import { bumpRevision } from "./revision.ts";
import { settleTicketRunInTx } from "./ticket-results.ts";
import { syncTicketActivity } from "./ticket-workers.ts";

export const MAX_REPORT_CHARS = 4000;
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

type ReplyEnd = {
  outcome: "reply";
  text: string;
  entryId: number;
  truncated: boolean;
};
type WorkerEnd =
  | ReplyEnd
  | { outcome: "failed"; failure: RunFailureSummary }
  | { outcome: "stopped" };
type WorkerResult =
  | { outcome: "review" | "blocked"; text: string; entryId: number }
  | Exclude<WorkerEnd, ReplyEnd>;

function classifyReply(input: ReplyEnd, outcome: WorkerRunState["outcome"]): WorkerResult {
  if (input.truncated) {
    return {
      outcome: "failed",
      failure: {
        reason: "truncated_reply",
        detail: "The Worker response reached its output limit.",
      },
    };
  }
  if (!input.text) {
    return {
      outcome: "failed",
      failure: { reason: "empty_reply", detail: "The Worker returned no report text." },
    };
  }
  return {
    outcome: outcome === "blocked" ? "blocked" : "review",
    text: input.text,
    entryId: input.entryId,
  };
}

function requireReadSpec(state: WorkerRunState): number {
  if (state.specVersionRead === undefined)
    throw new Error("A Worker cannot report before receiving a Ticket brief.");
  return state.specVersionRead;
}

export async function finishWorkerRunInTx(
  tx: Tx,
  ticket: StoredTicket,
  run: StoredWorker,
  state: WorkerRunState,
  end: WorkerEnd,
): Promise<void> {
  if (run.status !== "running" && !(run.status === "stopping" && end.outcome === "stopped")) return;
  const active =
    (ticket.activeTasks ?? 0) > 0
      ? await pendingTasksInTx(tx, run.conversationId as ConversationId)
      : [];
  if (active.length > 0 && state.outcome === undefined && end.outcome === "reply") return;
  for (const task of active) task.detached = true;
  const result = end.outcome === "reply" ? classifyReply(end, state.outcome) : end;
  const now = Date.now();
  const report =
    "text" in result
      ? {
          specVersion: requireReadSpec(state),
          text: result.text,
          editedPaths: [...(state.editedPaths ?? [])],
          entryRef: { conversationId: run.conversationId, entryId: result.entryId },
          at: now,
        }
      : undefined;
  if (result.outcome === "failed") {
    run.failure = { ...result.failure };
  }
  const ended = await settleTicketRunInTx(tx, ticket, run, state, now, result.outcome, report);
  const events = [...syncTicketActivity(ticket, run), ended];
  bumpRevision(ticket, now);
  await appendEvents(
    tx,
    events.map((event) => ticketEvent(ticket, event, { revised: true })),
  );
}
