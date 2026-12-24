import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  hasActiveRun,
  progressSummary,
  type RunOutcome,
  type WorkerReplyNoticeData,
  type WorkerResult,
} from "@eevee/protocol";
import { type StoredTicket, type StoredWorker, TicketDoc, WorkQueueDoc } from "./docs.ts";
import { admitNotice, workerReplyNotice } from "./notice.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { workerResultInTx } from "./ticket-results.ts";
import { formatOpenTodos } from "./worker-report.ts";

const REPLY_WINDOW_MS = 350;
const MAX_REPLIES_PER_NOTICE = 8;
const MAX_NOTICE_REPLY_CHARS = 16_000;

const WATCHED_KINDS = new Set([RouterOutboxDoc.definition.kind, WorkQueueDoc.definition.kind]);

function shareReplyChars(lengths: readonly number[]): number[] {
  const shares = lengths.map(() => 0);
  let left = MAX_NOTICE_REPLY_CHARS;
  const shortestFirst = lengths.map((length, index) => ({ length, index }));
  shortestFirst.sort((a, b) => a.length - b.length);
  shortestFirst.forEach(({ length, index }, position) => {
    const share = Math.min(length, Math.floor(left / (lengths.length - position)));
    shares[index] = share;
    left -= share;
  });
  return shares;
}

type EndedWorker = {
  readonly ticket: StoredTicket;
  readonly worker: StoredWorker & { status: RunOutcome };
  readonly result: WorkerResult;
};

function hasEnded(worker: StoredWorker): worker is EndedWorker["worker"] {
  const { status } = worker;
  return status === "replied" || status === "failed" || status === "stopped";
}

function replyBody({ ticket, worker, result }: EndedWorker, limit: number): string {
  if (worker.status === "failed") {
    const { reason = "failed", detail } = worker.failure ?? {};
    const message = detail === undefined ? reason : `${reason} (${detail})`;
    return message.replace(/\s+/g, " ").slice(0, 500);
  }
  if (worker.status === "stopped") return "";
  const reply = result.text;
  const text = reply === undefined ? "(Original reply unavailable.)" : reply.slice(0, limit);
  const suffix =
    reply !== undefined && reply.length > limit
      ? `\n\n[+${reply.length - limit} characters; worker read ${worker.id} shows the full reply]`
      : "";
  const current = worker.reply?.specVersion === ticket.specVersion;
  const open = current ? formatOpenTodos(ticket.todos) : "";
  const progress =
    current && worker.reply?.blocked
      ? progressSummary(worker.progress?.replace(/\s+/g, " ").trim())
      : undefined;
  const activeWorkers = ticket.workers.filter(hasActiveRun).length;
  const ticketState =
    activeWorkers > 0
      ? `${activeWorkers} other Worker${activeWorkers === 1 ? "" : "s"} still running on ${ticket.id}.`
      : "";
  const parts = [text + suffix, open, ticketState];
  if (progress !== undefined && !text.replace(/\s+/g, " ").includes(progress)) {
    parts.push(`Progress: ${progress}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

export class RouterFeed extends DocumentPass {
  constructor(harness: Harness, options: DurablePassOptions = {}) {
    super(harness, options, (change) => WATCHED_KINDS.has(change.record.kind));
  }

  protected override async run(): Promise<void> {
    const pending = (await this.harness.snapshot(RouterOutboxDoc, this.context))?.pending ?? [];
    const first = pending[0];
    if (!first || this.pass.closed) return;
    const queue = await this.harness.snapshot(WorkQueueDoc, this.context);
    if (this.pass.closed) return;
    const hasActiveTickets = Boolean(queue?.ticketIds.length);
    const urgent = pending.some(({ urgent }) => urgent);
    const delay = first.at + REPLY_WINDOW_MS - Date.now();
    if (!urgent && hasActiveTickets && delay > 0 && pending.length < MAX_REPLIES_PER_NOTICE) {
      this.pass.requestAfter(delay);
      return;
    }
    const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (root === undefined || this.pass.closed) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(RouterOutboxDoc);
      const batch = doc.pending.slice(0, MAX_REPLIES_PER_NOTICE).map((entry) => ({ ...entry }));
      const head = batch[0];
      if (head === undefined) return;
      doc.pending.splice(0, batch.length);
      const ended: EndedWorker[] = [];
      for (const { ticketId, workerId } of batch) {
        const { ticket } = await tx.doc(TicketDoc, ticketId, null);
        const worker = ticket?.workers.find(({ id }) => id === workerId);
        if (!ticket || !worker || !hasEnded(worker)) continue;
        ended.push({ ticket, worker, result: await workerResultInTx(tx, worker) });
      }
      if (!ended.length) return;
      const shares = shareReplyChars(ended.map(({ result }) => result.text?.length ?? 0));
      const replies = ended.map((item, index): WorkerReplyNoticeData => {
        const { ticket, worker, result } = item;
        const { reply } = worker;
        return {
          body: replyBody(item, shares[index] ?? 0),
          ticketId: ticket.id,
          status: worker.status,
          workerId: worker.id,
          workerTitle: worker.title,
          title: ticket.title,
          ...(reply && {
            answerEntryId: reply.entryId,
            specVersion: reply.specVersion,
            currentSpecVersion: ticket.specVersion,
            ...(reply.blocked && { blocked: reply.blocked }),
          }),
          editedPaths: result.editedPaths,
        };
      });
      await admitNotice(tx, root, {
        ...workerReplyNotice(replies),
        requestId: `eevee.ticket.ended:${head.id}`,
      });
    }, this.context);
  }
}
