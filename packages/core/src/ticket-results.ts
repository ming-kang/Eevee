import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import {
  clipText,
  EVENT_TEXT_CHARS,
  plainText,
  type RunFailureSummary,
  type TicketId,
  ticketTitle,
  type WorkerId,
  type WorkerResult,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, WorkerRunDoc, type WorkerRunState } from "./docs.ts";
import type { EventDraft } from "./events.ts";
import { enqueueReplyNoticeInTx } from "./router-outbox.ts";
import { requireTicketInTx } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { readWorkerEdits } from "./worker-edits.ts";

const REPLY_SUMMARY_CHARS = 160;
const SUMMARY_SOURCE_CHARS = 4000;

function summarizeReply(text: string): string | undefined {
  const line = [...plainText(clipText(text, SUMMARY_SOURCE_CHARS))];
  if (line.length <= REPLY_SUMMARY_CHARS) return line.join("") || undefined;
  return `${line
    .slice(0, REPLY_SUMMARY_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

export type WorkerEnd =
  | { outcome: "replied"; text: string; entryId: number }
  | { outcome: "failed"; failure: RunFailureSummary };

export async function settleWorkerInTx(
  tx: Tx,
  ticket: StoredTicket,
  worker: StoredWorker,
  state: WorkerRunState,
  at: number,
  end: WorkerEnd,
): Promise<EventDraft> {
  if (end.outcome === "replied") {
    const summary = summarizeReply(end.text);
    worker.reply = { entryId: end.entryId, ...(summary ? { summary } : {}) };
    state.reportedAnswerEntryId = end.entryId as EntryId;
    delete worker.failure;
  } else {
    delete state.reportedAnswerEntryId;
    worker.failure = { ...end.failure };
    if (state.runStartedAt !== undefined || state.editedPaths === undefined) {
      const conversationId = workerConversationId(worker.id);
      state.editedPaths = await readWorkerEdits((cursor) =>
        tx.scanEntries({ conversationId, order: "ascending" }, 64, cursor),
      );
    }
  }
  const editedPaths = [...(state.editedPaths ?? [])];
  await enqueueReplyNoticeInTx(
    tx,
    {
      body: end.outcome === "replied" ? end.text : failureBody(end.failure),
      ticketId: ticket.id,
      status: end.outcome,
      workerId: worker.id,
      workerTitle: worker.title,
      title: ticketTitle(ticket.content) || "Untitled",
      ...(end.outcome === "replied" ? { answerEntryId: end.entryId } : {}),
      editedPaths,
    },
    at,
    end.outcome === "failed",
  );
  if (end.outcome === "replied") {
    delete state.queue;
  } else if (state.queue !== undefined) {
    const explicit = state.queue.inputs.filter((item) => item.explicit === true);
    if (explicit.length > 0) state.queue = { ...state.queue, inputs: explicit };
    else delete state.queue;
  }
  delete state.question;
  delete state.resumeTaskId;
  return {
    type: "run.ended",
    worker,
    data: {
      outcome: end.outcome,
      ...(end.outcome === "replied" && { entryId: end.entryId }),
      ...(end.outcome === "failed" && { reason: clipText(end.failure.reason, EVENT_TEXT_CHARS) }),
    },
  };
}

function failureBody({ reason, detail }: RunFailureSummary): string {
  const text = detail === undefined ? reason : `${reason} (${detail})`;
  return text.replace(/\s+/g, " ").slice(0, 500);
}

export async function workerResultInTx(tx: Tx, worker: StoredWorker): Promise<WorkerResult> {
  const conversationId = workerConversationId(worker.id);
  const { editedPaths = [] } = await tx.doc(WorkerRunDoc, conversationId);
  const entry = worker.reply && (await tx.entry(worker.reply.entryId as EntryId));
  const reply = entry?.model?.find((message) => message.role === "assistant");
  return {
    ...(entry?.conversationId === conversationId &&
      reply && { text: contentText(reply.content).trim() }),
    editedPaths: [...editedPaths],
  };
}

export function readWorkerResult(
  host: Pick<Harness, "commit">,
  ticketId: TicketId,
  workerId: WorkerId,
  context: Context,
): Promise<WorkerResult> {
  return host.commit(
    async (tx) =>
      workerResultInTx(tx, requireWorker(await requireTicketInTx(tx, ticketId), workerId)),
    context,
  );
}
