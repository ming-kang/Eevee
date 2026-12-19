import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { progressSummary, type TicketReportNoticeData, type TicketResult } from "@eevee/protocol";
import { type StoredTicket, TicketDoc, WorkQueueDoc } from "./docs.ts";
import { appendEvents } from "./events.ts";
import { admitNotice, ticketReportNotice } from "./notice.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { ticketResultInTx } from "./ticket-results.ts";
import { hasActiveRun } from "./ticket-workers.ts";
import { formatOpenTodos, MAX_REPORT_CHARS } from "./worker-report.ts";

const REPORT_WINDOW_MS = 350;
const MAX_REPORTS_PER_NOTICE = 8;
const BATCH_REPORT_CHARS = 1200;
const BATCH_TRUNCATE_THRESHOLD = 3;

const WATCHED_KINDS = new Set([RouterOutboxDoc.definition.kind, WorkQueueDoc.definition.kind]);

function reportBody(ticket: StoredTicket, result: TicketResult, batchSize: number): string {
  const { outcome } = result;
  if (outcome === "failed") {
    const { reason = "failed", detail } = result.failure ?? {};
    const message = detail === undefined ? reason : `${reason} (${detail})`;
    return message.replace(/\s+/g, " ").slice(0, 500);
  }
  if (outcome === "stopped") return "";
  const limit = batchSize >= BATCH_TRUNCATE_THRESHOLD ? BATCH_REPORT_CHARS : MAX_REPORT_CHARS;
  const report = result.text ?? "(Original report unavailable.)";
  const text = report.slice(0, limit) || "(empty final reply)";
  const suffix =
    report.length > limit
      ? "\n\n[Truncated; use report read with this ticketId and workerId for the full report.]"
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
      ? `Ticket ${ticket.id} status: ${ticket.status} (${activeWorkers} active Worker${activeWorkers === 1 ? "" : "s"} still running).`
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
    const delay = first.at + REPORT_WINDOW_MS - Date.now();
    if (!urgent && hasActiveTickets && delay > 0 && pending.length < MAX_REPORTS_PER_NOTICE) {
      this.pass.requestAfter(delay);
      return;
    }
    const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (root === undefined || this.pass.closed) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(RouterOutboxDoc);
      const batch = doc.pending.slice(0, MAX_REPORTS_PER_NOTICE).map((entry) => ({ ...entry }));
      const head = batch[0];
      if (head === undefined) return;
      doc.pending.splice(0, batch.length);
      const reports: TicketReportNoticeData[] = [];
      const noticeIds: number[] = [];
      for (const { ticketId, workerId, id } of batch) {
        const { ticket } = await tx.doc(TicketDoc, ticketId, null);
        if (!ticket) continue;
        const result = await ticketResultInTx(tx, ticketId, workerId);
        if (!result || result.workerId !== workerId) continue;
        reports.push({
          body: reportBody(ticket, result, batch.length),
          ticketId,
          dispatchNo: result.dispatchNo,
          status: result.outcome,
          workerId: result.workerId,
          ...(result.entryRef && { answerEntryId: result.entryRef.entryId }),
          title: ticket.title,
          ...(result.entryRef &&
            result.specVersion !== undefined && {
              specVersion: result.specVersion,
              currentSpecVersion: ticket.specVersion,
            }),
          editedPaths: result.editedPaths,
        });
        noticeIds.push(id);
      }
      if (!reports.length) return;
      await admitNotice(tx, root, {
        ...ticketReportNotice(reports),
        requestId: `eevee.ticket.ended:${head.id}`,
      });
      await appendEvents(tx, [{ type: "router.notified", data: { noticeIds } }]);
    }, this.context);
  }
}
