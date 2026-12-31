import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Storage,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type RunFailureSummary,
  ticketTitle,
  WorkerId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { runFailureOf } from "./agent-state.ts";
import { AgentScheduleDoc, WorkerRunDoc } from "./docs.ts";
import { admitNotice, workerReplyNotice } from "./notice.ts";
import { logOperation } from "./operational-log.ts";
import { settleDispatches } from "./reply-batches.ts";
import { summarizeReplyText } from "./ticket-results.ts";
import { touchWorker, workerInTx } from "./ticket-store.ts";
import { readWorkerEdits } from "./worker-edits.ts";

const NOTICE_BODY_CHARS = 16_000;

function clipWorkerReportBody(body: string): string {
  if (body.length <= NOTICE_BODY_CHARS) return body;
  const omitted = body.length - NOTICE_BODY_CHARS;
  return `${body.slice(0, NOTICE_BODY_CHARS)}\n\n[+${omitted} more characters omitted; open the reply link for the full text]`;
}

function failureNoticeBody({ reason, detail }: RunFailureSummary): string {
  const text = detail === undefined ? reason : `${reason} (${detail})`;
  return text.replace(/\s+/g, " ").slice(0, 800);
}

// Settled inputs survive even a cut afterRun. Several inputs can name the same answer.
async function settledAnswers(
  storage: Storage,
  conversationId: ConversationId,
  from: EntryId,
  before: EntryId | undefined,
  context: Context,
): Promise<EntryId[]> {
  const answers = new Set<EntryId>();
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanSubmissions(
      { conversationId, status: "done", order: "descending" },
      32,
      cursor,
      context,
    );
    for (const record of page.items) {
      if (record.type !== "input" || record.status !== "done") continue;
      if (record.answer <= from) return [...answers].reverse();
      if (before === undefined || record.answer < before) answers.add(record.answer);
    }
    cursor = page.next;
  } while (cursor);
  return [...answers].reverse();
}

type WorkerOutcome =
  | { status: "silent"; answer: EntryId }
  | { status: "replied"; answer: EntryId; text: string }
  | { status: "failed"; failure: RunFailureSummary; answer?: EntryId };

async function readAnswer(tx: Tx, id: ConversationId, answer: EntryId): Promise<WorkerOutcome> {
  const entry = await tx.entry(answer);
  const message = entry?.model?.find((m) => m.role === "assistant");
  if (entry?.conversationId !== id || !message) throw new Error(`Missing Worker answer ${answer}`);
  if (
    message.stopReason === "toolUse" &&
    message.content.some((part) => part.type === "toolCall" && part.name === "end_turn")
  )
    return { status: "silent", answer };
  const text = contentText(message.content).trim();
  if (message.stopReason !== "length" && text) return { status: "replied", answer, text };
  const failure =
    message.stopReason === "length"
      ? { reason: "truncated_reply", detail: "The Worker response reached its output limit." }
      : { reason: "empty_reply", detail: "The Worker returned no reply text." };
  return { status: "failed", answer, failure };
}

async function deliver(
  tx: Tx,
  root: ConversationHandle,
  id: ConversationId,
  from: EntryId | undefined,
  result: WorkerOutcome,
  final: boolean,
  requestId: string,
) {
  const owner = await workerInTx(tx, WorkerId.from(id));
  if (!owner || owner.worker.closedAt !== undefined) return;
  const { ticket, worker } = owner;
  const maxEntryId = result.answer ?? (from === undefined ? undefined : await tx.latestEntryId(id));
  const editedPaths =
    from === undefined
      ? []
      : await readWorkerEdits((cursor) =>
          tx.scanEntries(
            { conversationId: id, minEntryId: from, maxEntryId, order: "ascending" },
            64,
            cursor,
          ),
        );
  const answer = final ? undefined : result.answer;
  worker.editedPaths = [...new Set([...(worker.editedPaths ?? []), ...editedPaths])].sort();
  touchWorker(worker);
  if (result.status === "silent") {
    await settleDispatches(tx, worker.id, answer);
    return;
  }
  const body =
    result.status === "replied"
      ? clipWorkerReportBody(result.text)
      : failureNoticeBody(result.failure);
  const notice: WorkerReplyNoticeData = {
    ticketId: ticket.id,
    title: ticketTitle(ticket.content) || "Untitled",
    workerId: worker.id,
    workerTitle: worker.title,
    status: result.status,
    body,
    editedPaths,
    ...(result.status === "replied" && { answerEntryId: result.answer }),
  };
  const peers = await settleDispatches(tx, worker.id, answer, notice, from === undefined);
  if (result.status === "replied") {
    const summary = summarizeReplyText(result.text);
    worker.reply = { entryId: result.answer, ...(summary && { summary }) };
    delete worker.failure;
  } else {
    worker.failure = result.failure;
    await admitNotice(tx, root, {
      ...(await workerReplyNotice(tx, [...peers, notice])),
      requestId,
    });
  }
  return { ticketId: ticket.id, workerId: worker.id, outcome: result.status };
}

export async function failWorkerActivation(
  tx: Tx,
  root: ConversationHandle,
  id: ConversationId,
  detail: string,
  request: string,
) {
  await deliver(
    tx,
    root,
    id,
    undefined,
    { status: "failed", failure: { reason: "working_directory_unavailable", detail } },
    true,
    `eevee.worker-unavailable:${request}`,
  );
}

export async function stopWorkerForDirectory(
  harness: Harness,
  id: ConversationId,
  detail: string,
  context: Context,
) {
  const taskId = await harness.commit(async (tx) => {
    const { run } = await tx.doc(LiveDoc, id);
    if (!run || run.afterRun || run.yield) return;
    const state = await tx.doc(WorkerRunDoc, id);
    if (!state.worker || state.worker.closedAt !== undefined) return;
    state.directoryFailure = { taskId: run.taskId, detail };
    return run.taskId;
  }, context);
  // Pi continues generation after an env error unless the invocation itself is cancelled.
  if (taskId !== undefined) await harness.abortTask(taskId, context);
}

export async function settleWorker(
  harness: Harness,
  storage: Storage,
  id: ConversationId,
  from: EntryId,
  live: Readonly<LiveState> | undefined,
  context: Context,
): Promise<void> {
  const before = live?.run?.first;
  if (live?.run && (before === undefined || before <= from)) return;
  const answers = await settledAnswers(storage, id, from, before, context);
  const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
  if (!root) throw new Error("Router conversation is unavailable");
  for (const answer of answers) {
    const sent = await harness.commit(async (tx) => {
      const schedule = await tx.doc(AgentScheduleDoc);
      const start = schedule.deliveryFrom[id];
      if (start === undefined || answer <= start) return;
      const result = await readAnswer(tx, id, answer);
      const final = !live?.run && !live?.runFailure && answer === answers.at(-1);
      if (!final && result.status === "failed") return;
      if (final) delete schedule.deliveryFrom[id];
      else schedule.deliveryFrom[id] = answer;
      return deliver(tx, root, id, start, result, final, `eevee.worker-answer:${answer}`);
    }, context);
    if (sent) logOperation(`worker.${sent.outcome}`, sent);
  }
  if (live?.run || (answers.length && !live?.runFailure)) return;
  const sent = await harness.commit(async (tx) => {
    const schedule = await tx.doc(AgentScheduleDoc);
    const start = schedule.deliveryFrom[id];
    if (start === undefined) return;
    const current = await tx.doc(LiveDoc, id);
    if (current.run) return;
    delete schedule.deliveryFrom[id];
    const state = await tx.doc(WorkerRunDoc, id);
    const lost = state.directoryFailure;
    delete state.directoryFailure;
    const runFailure =
      lost && current.runFailure?.reason === "aborted" && current.runFailure.taskId === lost.taskId
        ? { ...lost, reason: "working_directory_unavailable" }
        : runFailureOf(current);
    if (!runFailure) {
      await settleDispatches(tx, WorkerId.from(id));
      return;
    }
    const { reason, detail, taskId } = runFailure;
    return deliver(
      tx,
      root,
      id,
      start,
      { status: "failed", failure: { reason, ...(detail !== undefined && { detail }) } },
      true,
      `eevee.worker-failed:${taskId}`,
    );
  }, context);
  if (sent) logOperation(`worker.${sent.outcome}`, sent);
}
