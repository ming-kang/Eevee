import { contentText } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineTask,
  type EntryId,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SettledSubmissionRecord,
  SubmissionSettled,
  type TaskId,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { ticketTitle, WorkerId, type WorkerReplyNoticeData } from "@eevee/protocol";
import { NoticeEntry } from "./docs.ts";
import { workerReplyNotice } from "./notice.ts";
import { logOperation } from "./operational-log.ts";
import { summarizeReplyText } from "./ticket-results.ts";
import { touchTicket, workerInTx } from "./ticket-store.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { readWorkerEdits } from "./worker-edits.ts";

export const WORKER_REPORT_SIGNAL_KEY = "settled";

const REPORT_TIMEOUT_MS = 60_000;
const REPORT_PRECHECK_MS = 250;

const COMPLETED = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;

type WorkerReportCheckpoint = { phase: "wait"; fromEntryId?: EntryId };

export function workerReportTaskInput(conversationId: ConversationId, requestId: string) {
  return { workerConversationId: conversationId, requestId, until: Date.now() + REPORT_TIMEOUT_MS };
}

function answerOfOutcome(
  task: TaskRecord<unknown, unknown, unknown> | undefined,
): EntryId | undefined {
  if (task?.state.status !== "terminal" || task.state.outcome.status !== "completed")
    return undefined;
  const result: unknown = task.state.outcome.result;
  if (typeof result === "object" && result !== null && "entryId" in result) {
    const entryId = (result as { entryId?: unknown }).entryId;
    if (typeof entryId === "number") return entryId as EntryId;
  }
  return undefined;
}

async function segmentEdits(
  tx: Tx,
  conversationId: ConversationId,
  minEntryId: EntryId | undefined,
  maxEntryId: EntryId | undefined,
): Promise<string[]> {
  if (minEntryId === undefined || maxEntryId === undefined || minEntryId > maxEntryId) return [];
  return readWorkerEdits((cursor) =>
    tx.scanEntries({ conversationId, minEntryId, maxEntryId, order: "ascending" }, 64, cursor),
  );
}

export const WorkerReportTask = defineTask<
  ReturnType<typeof workerReportTaskInput>,
  WorkerReportCheckpoint,
  null
>({
  name: "eevee.worker-report",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: async (task, runtime, context) => {
      const fromCheckpoint = task.state.checkpoint.fromEntryId;
      let record: SettledSubmissionRecord | undefined;
      let followAnswerId: EntryId | undefined;
      let endedTaskId: TaskId | undefined;

      if (task.state.wake?.reason === "tasks") {
        endedTaskId = task.state.wake.ended[0];
        if (endedTaskId !== undefined) {
          const genTask = await runtime.getTask(endedTaskId, context);
          followAnswerId = answerOfOutcome(genTask);
        }
      } else {
        const signal = await runtime.readSignal(
          SubmissionSettled,
          WORKER_REPORT_SIGNAL_KEY,
          context,
        );
        if (signal?.kind !== "value") {
          await runtime.commit(async (tx) => {
            const submission = await tx.submissionByRequest(
              task.input.workerConversationId,
              task.input.requestId,
            );
            if (submission) {
              return {
                status: "sleeping" as const,
                checkpoint: { phase: "wait" as const },
                signals: [SubmissionSettled.key(WORKER_REPORT_SIGNAL_KEY)],
              };
            }
            const now = runtime.now();
            if (now >= task.input.until) return COMPLETED;
            return {
              status: "sleeping" as const,
              checkpoint: { phase: "wait" as const },
              until: now + REPORT_PRECHECK_MS,
            };
          }, context);
          return;
        }
        if (signal.value.type !== "input") {
          await runtime.commit(() => COMPLETED, context);
          return;
        }
        record = signal.value;
      }

      const root = await runtime.conversation(ROOT_CONVERSATION_ID, context);
      if (!root) throw new Error("Router conversation is unavailable");
      const logged: { ticketId: string; workerId: string; outcome: "replied" | "failed" }[] = [];
      await runtime.commit(async (tx) => {
        const workerConvId = task.input.workerConversationId;
        const owner = await workerInTx(tx, WorkerId.from(workerConvId));
        if (!owner || owner.worker.closedAt !== undefined) return COMPLETED;
        const { ticket, worker } = owner;
        const live = await tx.doc(LiveDoc, workerConvId);
        const fromEntryId =
          fromCheckpoint ??
          (record?.type === "input" && record.entry !== undefined ? record.entry : undefined);

        const answerId =
          record?.type === "input" && record.status === "done" ? record.answer : followAnswerId;

        if (answerId !== undefined) {
          const entry = await tx.entry(answerId);
          const message =
            entry?.conversationId === workerConvId
              ? entry.model?.find((item) => item.role === "assistant")
              : undefined;
          const report = message?.role === "assistant" ? contentText(message.content).trim() : "";
          const failed =
            message?.stopReason === "length"
              ? {
                  reason: "truncated_reply",
                  detail: "The Worker response reached its output limit.",
                }
              : !report
                ? { reason: "empty_reply", detail: "The Worker returned no reply text." }
                : undefined;
          if (failed && live.run !== undefined)
            return {
              status: "waiting" as const,
              checkpoint: { phase: "wait" as const, fromEntryId: fromEntryId ?? answerId },
              on: [live.run.taskId],
              policy: "allSettled" as const,
            };

          const editedPaths = await segmentEdits(
            tx,
            workerConvId,
            fromEntryId ?? answerId,
            answerId,
          );
          const requestId = `eevee.worker-answer:${answerId}`;
          const followNext = () =>
            live.run !== undefined
              ? ({
                  status: "waiting" as const,
                  checkpoint: { phase: "wait" as const, fromEntryId: fromEntryId ?? answerId },
                  on: [live.run.taskId],
                  policy: "allSettled" as const,
                } as const)
              : COMPLETED;

          if (failed) {
            if (await tx.submissionByRequest(root.id, requestId)) return followNext();
            const noticeData: WorkerReplyNoticeData = {
              body: clipWorkerReportBody(failureNoticeBody(failed.reason, failed.detail)),
              ticketId: ticket.id,
              status: "failed",
              workerId: worker.id,
              workerTitle: worker.title,
              title: ticketTitle(ticket.content) || "Untitled",
              editedPaths,
            };
            const notice = workerReplyNotice([noticeData]);
            await root.admit(tx, {
              type: "input",
              whenBusy: "followUp",
              onAbort: "keep",
              requestId,
              content: notice.content,
              entry: { kind: NoticeEntry.kind, data: notice.data },
            });
            worker.editedPaths = [
              ...new Set([...(worker.editedPaths ?? []), ...editedPaths]),
            ].sort();
            worker.failure = { ...failed };
            touchTicket(ticket);
            logged.push({ ticketId: ticket.id, workerId: worker.id, outcome: "failed" });
            return followNext();
          }

          if (
            worker.reply?.entryId === answerId ||
            (await tx.submissionByRequest(root.id, requestId))
          )
            return followNext();
          const noticeData: WorkerReplyNoticeData = {
            body: clipWorkerReportBody(report),
            ticketId: ticket.id,
            status: "replied",
            workerId: worker.id,
            workerTitle: worker.title,
            title: ticketTitle(ticket.content) || "Untitled",
            answerEntryId: answerId,
            editedPaths,
          };
          const notice = workerReplyNotice([noticeData]);
          await root.admit(tx, {
            type: "input",
            whenBusy: "followUp",
            onAbort: "keep",
            requestId,
            content: notice.content,
            entry: { kind: NoticeEntry.kind, data: notice.data },
          });
          const summary = summarizeReplyText(report);
          worker.editedPaths = [...new Set([...(worker.editedPaths ?? []), ...editedPaths])].sort();
          worker.reply = {
            entryId: answerId,
            ...(summary ? { summary } : {}),
          };
          delete worker.failure;
          touchTicket(ticket);
          logged.push({ ticketId: ticket.id, workerId: worker.id, outcome: "replied" });
          return followNext();
        }

        const liveFailure = live.runFailure;
        const fallbackReason =
          record?.type === "input" && record.status === "unanswered" ? record.reason : undefined;
        const failureReason = liveFailure?.reason ?? fallbackReason;
        if (!failureReason || DELIBERATE_FAILURE_REASONS.has(failureReason)) return COMPLETED;
        const minEntryId = fromEntryId ?? liveFailure?.first;
        const maxEntryId = await tx.latestEntryId(workerConvId);
        const editedPaths = await segmentEdits(tx, workerConvId, minEntryId, maxEntryId);
        if (editedPaths.length > 0)
          worker.editedPaths = [...new Set([...(worker.editedPaths ?? []), ...editedPaths])].sort();
        if (live.run !== undefined) return COMPLETED;

        const detail =
          liveFailure?.detail ??
          (record?.status === "unanswered" && typeof record.detail === "string"
            ? record.detail
            : undefined);
        const requestId = `eevee.worker-failed:${liveFailure?.taskId ?? endedTaskId ?? record?.id}`;
        if (await tx.submissionByRequest(root.id, requestId)) return COMPLETED;
        const noticeData: WorkerReplyNoticeData = {
          body: `Worker ${worker.id} on ${ticket.id} failed: ${failureNoticeBody(failureReason, detail)}. Use worker read to inspect or worker send to retry.`,
          ticketId: ticket.id,
          status: "failed",
          workerId: worker.id,
          workerTitle: worker.title,
          title: ticketTitle(ticket.content) || "Untitled",
          editedPaths: [],
        };
        const notice = workerReplyNotice([noticeData]);
        await root.admit(tx, {
          type: "input",
          whenBusy: "followUp",
          onAbort: "keep",
          requestId,
          content: notice.content,
          entry: { kind: NoticeEntry.kind, data: notice.data },
        });
        worker.failure = { reason: failureReason, ...(detail === undefined ? {} : { detail }) };
        touchTicket(ticket);
        logged.push({ ticketId: ticket.id, workerId: worker.id, outcome: "failed" });
        return COMPLETED;
      }, context);
      for (const entry of logged) {
        logOperation(`worker.${entry.outcome}`, {
          ticketId: entry.ticketId,
          workerId: entry.workerId,
        });
      }
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }) as const,
      context,
    );
  },
});

const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";
const EDITED_PREFIX_BYTES = Buffer.byteLength(EDITED_PREFIX);
const NOTICE_BODY_CHARS = 16_000;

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

export function clipWorkerReportBody(body: string): string {
  if (body.length <= NOTICE_BODY_CHARS) return body;
  const omitted = body.length - NOTICE_BODY_CHARS;
  return `${body.slice(0, NOTICE_BODY_CHARS)}\n\n[+${omitted} more characters omitted; open the reply link for the full text]`;
}

export function failureNoticeBody(reason: string, detail?: string): string {
  const text = detail === undefined ? reason : `${reason} (${detail})`;
  return text.replace(/\s+/g, " ").slice(0, 800);
}
