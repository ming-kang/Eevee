import {
  type ConversationHandle,
  type EntryId,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { TicketId, WorkerId, WorkerReplyNoticeData } from "@eevee/protocol";
import { type AgentSchedule, AgentScheduleDoc, type ReplyBatch } from "./docs.ts";
import { admitNotice, recordNotice, workerReplyNotice } from "./notice.ts";
import { workerConversationId } from "./ticket-workers.ts";

export async function expectReply(
  tx: Tx,
  ticketId: TicketId,
  workerId: WorkerId,
  requestId: string,
) {
  const turn = (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).run?.first;
  if (turn === undefined) return;
  const schedule = await tx.doc(AgentScheduleDoc);
  schedule.batches ??= [];
  const { batches } = schedule;
  const batch = batches.find((item) => item.ticketId === ticketId && item.turn === turn);
  const member = { workerId, requestId };
  if (batch) {
    delete batch.heldBy;
    batch.waiting.push(member);
  } else batches.push({ ticketId, turn, waiting: [member], replies: [] });
}

function holdReady(schedule: AgentSchedule, turn: EntryId | undefined) {
  if (turn === undefined) return;
  for (const batch of schedule.batches ?? []) {
    if (!batch.waiting.length && batch.heldBy !== turn) batch.heldBy = turn;
  }
}

function prune(schedule: AgentSchedule) {
  if (!schedule.batches) return;
  schedule.batches = schedule.batches.filter(
    (batch) => batch.waiting.length || batch.replies.length,
  );
  if (!schedule.batches.length) delete schedule.batches;
}

export function cancelReplies(schedule: AgentSchedule, workerId: WorkerId) {
  for (const batch of schedule.batches ?? []) {
    batch.waiting = batch.waiting.filter((item) => item.workerId !== workerId);
    batch.replies = batch.replies.filter((item) => item.workerId !== workerId);
  }
  prune(schedule);
}

// Several inputs can share an answer. Release all of them, but publish it only in the latest batch.
export async function settleDispatches(
  tx: Tx,
  workerId: WorkerId,
  answer?: EntryId,
  notice?: WorkerReplyNoticeData,
  includeQueued = false,
) {
  const schedule = await tx.doc(AgentScheduleDoc);
  let latest: ReplyBatch | undefined;
  for (const batch of schedule.batches ?? []) {
    for (let i = batch.waiting.length - 1; i >= 0; i--) {
      const member = batch.waiting[i];
      if (member?.workerId !== workerId) continue;
      if (!includeQueued) {
        const input = await tx.submissionByRequest(
          workerConversationId(workerId),
          member.requestId,
        );
        if (!input) continue;
        if (
          answer !== undefined &&
          (input.status !== "done" ||
            (input.type === "write" ? input.entry > answer : input.answer !== answer))
        )
          continue;
      }
      batch.waiting.splice(i, 1);
      latest = batch;
    }
  }
  if (notice?.status === "replied") {
    if (latest) latest.replies.push(notice);
    else {
      schedule.batches ??= [];
      schedule.batches.push({ ticketId: notice.ticketId, waiting: [], replies: [notice] });
    }
  }
  const peers = notice?.status === "failed" ? latest?.replies.splice(0) : undefined;
  prune(schedule);
  holdReady(schedule, (await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).run?.first);
  return peers ?? [];
}

export async function takePeerReplies(tx: Tx, workerId: WorkerId) {
  const { batches } = await tx.doc(AgentScheduleDoc);
  if (!batches) return [];
  const id = workerConversationId(workerId);
  const first = (await tx.doc(LiveDoc, id)).run?.first;
  for (const batch of batches.toReversed()) {
    for (const member of batch.waiting) {
      if (member.workerId !== workerId) continue;
      const input = await tx.submissionByRequest(id, member.requestId);
      if (
        input?.status === "placed" ||
        (input?.type === "write" &&
          input.status === "done" &&
          first !== undefined &&
          input.entry >= first)
      )
        return batch.replies.splice(0);
    }
  }
  return [];
}

export async function deliverReadyBatch(tx: Tx, root: ConversationHandle) {
  const schedule = await tx.doc(AgentScheduleDoc);
  const batch = schedule.batches?.find((item) => !item.waiting.length);
  if (!batch) return;
  const { run, runFailure } = await tx.doc(LiveDoc, root.id);
  if (run) return holdReady(schedule, run.first);
  const notice = await workerReplyNotice(tx, batch.replies);
  if (
    runFailure?.reason === "aborted" &&
    batch.heldBy !== undefined &&
    batch.heldBy === runFailure.first
  )
    await recordNotice(tx, root, notice);
  else
    await admitNotice(tx, root, {
      ...notice,
      requestId: `eevee.worker-answer:${batch.replies[0]?.answerEntryId}`,
    });
  batch.replies = [];
  prune(schedule);
}
