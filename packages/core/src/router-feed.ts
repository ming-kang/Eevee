import type { Harness } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { WorkerReplyNoticeData } from "@eevee/protocol";
import { admitNotice, workerReplyNotice } from "./notice.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";

const MAX_REPLIES_PER_NOTICE = 8;
const MAX_NOTICE_REPLY_CHARS = 16_000;

const WATCHED_KINDS = new Set([RouterOutboxDoc.definition.kind]);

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
    super(harness, options, (change) => WATCHED_KINDS.has(change.record.kind));
  }

  protected override async run(): Promise<void> {
    const pending = (await this.harness.snapshot(RouterOutboxDoc, this.context))?.pending ?? [];
    if (!pending[0] || this.pass.closed) return;
    const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (root === undefined || this.pass.closed) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(RouterOutboxDoc);
      const batch = doc.pending.slice(0, MAX_REPLIES_PER_NOTICE);
      const head = batch[0];
      if (head === undefined) return;
      doc.pending.splice(0, batch.length);
      const items = batch.map((entry) => entry.reply);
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
