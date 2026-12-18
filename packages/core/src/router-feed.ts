import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { progressSummary, type TicketReportNoticeData, type TicketResult } from "@eevee/protocol";
import { type StoredTicket, TicketsDoc } from "./docs.ts";
import { appendEvents, RouterOutboxDoc } from "./events.ts";
import { admitNotice, ticketReportNotice } from "./notice.ts";
import { durablePass, type SerialPass, type SerialPassRetryOptions } from "./serial-pass.ts";
import { ticketResultInTx } from "./ticket-results.ts";
import { formatOpenTodos, MAX_REPORT_CHARS } from "./worker-report.ts";

export const REPORT_WINDOW_MS = 350;
export const MAX_REPORTS_PER_NOTICE = 8;

const WATCHED_KINDS = new Set([RouterOutboxDoc.definition.kind, TicketsDoc.definition.kind]);

function reportBody(ticket: StoredTicket, result: TicketResult): string {
  const { outcome } = result;
  if (outcome === "failed") {
    const { reason = "failed", detail } = result.failure ?? {};
    const message = detail === undefined ? reason : `${reason} (${detail})`;
    return message.replace(/\s+/g, " ").slice(0, 500);
  }
  if (outcome === "stopped") return "";
  const report = result.text ?? "(Original report unavailable.)";
  const text = report.slice(0, MAX_REPORT_CHARS) || "(empty final reply)";
  const suffix =
    report.length > MAX_REPORT_CHARS
      ? "\n\n[Truncated; use report read with this ticketId and reportId for the full report.]"
      : "";
  const worker = ticket.workers.find((w) => w.conversationId === result.conversationId);
  const current = worker?.n === result.run && result.specVersion === ticket.specVersion;
  const open = current ? formatOpenTodos(ticket.todos) : "";
  const progress =
    current && outcome === "blocked"
      ? progressSummary(worker?.progress?.replace(/\s+/g, " ").trim())
      : undefined;
  const parts = [text + suffix, open];
  if (progress !== undefined && !text.replace(/\s+/g, " ").includes(progress)) {
    parts.push(`Progress: ${progress}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

export class RouterFeed {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #unsubscribeClose: () => void;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(
    harness: Harness,
    options: {
      context?: Context;
      onError?: (error: unknown) => void;
      retry?: Partial<SerialPassRetryOptions>;
    } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#pass = durablePass(() => this.#run(), this.#context, options);
    this.#unsubscribeClose = harness.subscribeClose(() => this.#stop());
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (
          publication.changes.some(
            (change) => change.type === "document" && WATCHED_KINDS.has(change.record.kind),
          )
        ) {
          this.request();
        }
      },
      end: () => this.#stop(),
    });
  }

  request(): void {
    this.#pass.request();
  }

  close(): void {
    this.#unsubscribeClose();
    this.#observation.detach();
    this.#stop();
  }

  #stop(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pass.close();
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  get active(): boolean {
    return this.#pass.active || this.#timer !== undefined;
  }

  async #run(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed) return;
    const outbox = await this.#harness.snapshot(RouterOutboxDoc, this.#context);
    const first = outbox?.pending[0];
    if (first === undefined || this.#closed) return;
    const board = await this.#harness.snapshot(TicketsDoc, this.#context);
    if (this.#closed) return;
    const hasActiveTickets = (board?.tickets ?? []).some(
      (ticket) => ticket.status === "running" || ticket.status === "stopping",
    );
    const pending = outbox?.pending ?? [];
    const urgent = pending.some(({ outcome }) => outcome !== "review");
    const delay = first.at + REPORT_WINDOW_MS - Date.now();
    if (!urgent && hasActiveTickets && delay > 0 && pending.length < MAX_REPORTS_PER_NOTICE) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.request();
      }, delay);
      this.#timer.unref?.();
      return;
    }
    const root = await this.#harness.conversation(ROOT_CONVERSATION_ID, this.#context);
    if (root === undefined || this.#closed) return;
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(RouterOutboxDoc);
      const batch = doc.pending.slice(0, MAX_REPORTS_PER_NOTICE).map((entry) => ({ ...entry }));
      const head = batch[0];
      if (head === undefined) return;
      doc.pending.splice(0, batch.length);
      const { tickets } = await tx.doc(TicketsDoc);
      const reports: TicketReportNoticeData[] = [];
      const eventSeqs: number[] = [];
      for (const { ticketId, conversationId, run, seq } of batch) {
        const ticket = tickets.find((item) => item.id === ticketId);
        if (!ticket) continue;
        const result = await ticketResultInTx(tx, ticketId, run);
        if (!result || result.conversationId !== conversationId) continue;
        reports.push({
          body: reportBody(ticket, result),
          ticketId,
          run,
          status: result.outcome,
          conversationId: result.conversationId,
          ...(result.entryRef && { answerEntryId: result.entryRef.entryId }),
          title: ticket.title,
          ...(result.entryRef &&
            result.specVersion !== undefined && {
              specVersion: result.specVersion,
              currentSpecVersion: ticket.specVersion,
            }),
          editedPaths: result.editedPaths,
        });
        eventSeqs.push(seq);
      }
      if (!reports.length) return;
      await admitNotice(tx, root, {
        ...ticketReportNotice(reports),
        requestId: `eevee.ticket.ended:${head.seq}`,
      });
      await appendEvents(tx, [{ type: "router.notified", data: { eventSeqs } }]);
    }, this.#context);
  }
}
