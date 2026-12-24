import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { progressSummary, type TicketResult, type WorkerReplyNoticeData } from "@eevee/protocol";
import { type StoredTicket, TicketDoc, WorkQueueDoc } from "./docs.ts";
import { appendEvents } from "./events.ts";
import { admitNotice, workerReplyNotice } from "./notice.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { ticketResultInTx } from "./ticket-results.ts";
import { hasActiveRun } from "./ticket-workers.ts";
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

function replyBody(ticket: StoredTicket, result: TicketResult, limit: number): string {
  const { outcome } = result;
  if (outcome === "failed") {
    const { reason = "failed", detail } = result.failure ?? {};
    const message = detail === undefined ? reason : `${reason} (${detail})`;
    return message.replace(/\s+/g, " ").slice(0, 500);
  }
  if (outcome === "stopped") return "";
  const reply = result.text;
  const text = reply === undefined ? "(Original reply unavailable.)" : reply.slice(0, limit);
  const suffix =
    reply !== undefined && reply.length > limit
      ? `\n\n[+${reply.length - limit} characters; worker read ${result.workerId} shows the full reply]`
      : "";
  const worker = ticket.workers.find((w) => w.id === result.workerId);
  const current = worker !== undefined && result.specVersion === ticket.specVersion;
  const open = current ? formatOpenTodos(ticket.todos) : "";
  const progress =
    current && outcome === "blocked"
      ? progressSummary(worker?.progress?.replace(/\s+/g, " ").trim())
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
    const urgent = pending.some(({ outcome }) => outcome !== "review");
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
      const ended: { ticket: StoredTicket; result: TicketResult }[] = [];
      const noticeIds: number[] = [];
      for (const { ticketId, workerId, id } of batch) {
        const { ticket } = await tx.doc(TicketDoc, ticketId, null);
        if (!ticket) continue;
        const result = await ticketResultInTx(tx, ticketId, workerId);
        if (!result || result.workerId !== workerId) continue;
        ended.push({ ticket, result });
        noticeIds.push(id);
      }
      if (!ended.length) return;
      const shares = shareReplyChars(ended.map(({ result }) => result.text?.length ?? 0));
      const replies = ended.map(
        ({ ticket, result }, index): WorkerReplyNoticeData => ({
          body: replyBody(ticket, result, shares[index] ?? 0),
          ticketId: ticket.id,
          dispatchNo: result.dispatchNo,
          status: result.outcome,
          workerId: result.workerId,
          ...(result.workerTitle && { workerTitle: result.workerTitle }),
          ...(result.entryRef && { answerEntryId: result.entryRef.entryId }),
          title: ticket.title,
          ...(result.entryRef &&
            result.specVersion !== undefined && {
              specVersion: result.specVersion,
              currentSpecVersion: ticket.specVersion,
            }),
          editedPaths: result.editedPaths,
        }),
      );
      await admitNotice(tx, root, {
        ...workerReplyNotice(replies),
        requestId: `eevee.ticket.ended:${head.id}`,
      });
      await appendEvents(tx, [{ type: "router.notified", data: { noticeIds } }]);
    }, this.context);
  }
}
