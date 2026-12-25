import { type Harness, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { WorkerReplyNoticeData } from "@eevee/protocol";
import { admitNotice, admitTicketUpdate, workerReplyNotice } from "./notice.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";

const MAX_REPLIES_PER_NOTICE = 8;
const MAX_NOTICE_REPLY_CHARS = 16_000;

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

function clipBody(reply: WorkerReplyNoticeData, limit: number): string {
  if (reply.body.length <= limit) return reply.body;
  return `${reply.body.slice(0, limit)}\n\n[+${reply.body.length - limit} characters; worker read ${reply.workerId} shows the full reply]`;
}

export class RouterFeed extends DocumentPass {
  constructor(harness: Harness, options: DurablePassOptions = {}) {
    super(harness, options, (change) => {
      if (change.record.kind === RouterOutboxDoc.definition.kind) return true;
      if (
        change.record.kind !== InboxDoc.definition.kind &&
        change.record.kind !== LiveDoc.definition.kind
      )
        return false;
      return (
        change.record.scope.kind === "conversation" &&
        change.record.scope.conversationId === ROOT_CONVERSATION_ID
      );
    });
  }

  protected override async run(): Promise<void> {
    const pending = (await this.harness.snapshot(RouterOutboxDoc, this.context))?.pending ?? [];
    if (!pending[0] || this.pass.closed) return;
    const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (root === undefined || this.pass.closed) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(RouterOutboxDoc);
      const head = doc.pending[0];
      if (head === undefined) return;
      const busy = (await tx.doc(LiveDoc, root.id)).run !== undefined;
      if ("update" in head) {
        const write = head.write === true || head.delivery === "passive" || !busy;
        const delivered = await admitTicketUpdate(tx, root, {
          ticketId: head.update.ticketId,
          body: head.update.body,
          write,
          requestId: `eevee.ticket-update:${head.id}`,
          at: head.at,
        });
        if (!delivered) {
          head.write = true;
          if (!busy && head.barrierFlushed !== true) {
            await root.admit(tx, { type: "continue" });
            head.barrierFlushed = true;
          }
          return;
        }
        doc.pending.shift();
        return;
      }
      const items: WorkerReplyNoticeData[] = [];
      for (const entry of doc.pending.slice(0, MAX_REPLIES_PER_NOTICE)) {
        if (!("reply" in entry)) break;
        items.push(entry.reply);
      }
      doc.pending.splice(0, items.length);
      const shares = shareReplyChars(items.map((reply) => reply.body.length));
      const replies = items.map((reply, index) => ({
        ...reply,
        body: clipBody(reply, shares[index] ?? 0),
      }));
      await admitNotice(tx, root, {
        ...workerReplyNotice(replies),
        requestId: `eevee.ticket.ended:${head.id}`,
      });
    }, this.context);
  }
}
