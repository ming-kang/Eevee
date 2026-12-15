import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  progressSummary,
  type TicketReportNoticeData,
  type TicketResult,
  ticketReportHeading,
} from "@eevee/protocol";
import { type StoredTicket, TicketsDoc } from "./docs.ts";
import { appendEvents, RouterOutboxDoc } from "./events.ts";
import { admitNotice, ticketReportContent } from "./notice.ts";
import { SerialPass } from "./serial-pass.ts";
import { ticketResultInTx } from "./ticket-results.ts";
import { formatEditedPaths, formatOpenTodos, MAX_REPORT_CHARS } from "./worker-report.ts";

export const REPORT_WINDOW_MS = 350;
export const MAX_REPORTS_PER_NOTICE = 8;

const WATCHED_KINDS = new Set([RouterOutboxDoc.definition.kind, TicketsDoc.definition.kind]);

function reportBody(ticket: StoredTicket, result: TicketResult): string {
  const { outcome } = result;
  if (outcome === "failed") {
    const { reason = "failed", detail } = result.failure ?? {};
    return ` ${(reason + (detail === undefined ? "" : ` (${detail})`))
      .replace(/\s+/g, " ")
      .slice(0, 500)}`;
  }
  if (outcome === "stopped") return " stopped by the user from the board.";
  const report = result.text ?? "(Original report unavailable.)";
  const text = report.slice(0, MAX_REPORT_CHARS) || "(empty final reply)";
  const suffix =
    report.length > MAX_REPORT_CHARS
      ? "\n\n[Truncated; use ticket read with this run number for the full report.]"
      : "";
  const worker = ticket.workers.find((w) => w.conversationId === result.conversationId);
  const current = worker?.n === result.run;
  const open = current ? formatOpenTodos(ticket.todos) : "";
  const progress =
    current && outcome === "blocked"
      ? progressSummary(worker?.progress?.replace(/\s+/g, " ").trim())
      : undefined;
  const parts = [text + suffix, open];
  if (progress !== undefined && !text.replace(/\s+/g, " ").includes(progress)) {
    parts.push(`Progress: ${progress}`);
  }
  parts.push(formatEditedPaths(result.editedPaths));
  return `\n\n${parts.filter(Boolean).join("\n\n")}`;
}

export class RouterFeed {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    harness: Harness,
    options: { context?: Context; onError?: (error: unknown) => void } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#pass = new SerialPass(
      () => this.#run(),
      options.onError === undefined ? {} : { onError: options.onError },
    );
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
      end: () => undefined,
    });
  }

  request(): void {
    this.#pass.request();
  }

  close(): void {
    this.#observation.detach();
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
    const outbox = await this.#harness.snapshot(RouterOutboxDoc, this.#context);
    const first = outbox?.pending[0];
    if (first === undefined) return;
    const board = await this.#harness.snapshot(TicketsDoc, this.#context);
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
      this.#timer.unref();
      return;
    }
    const root = await this.#harness.conversation(ROOT_CONVERSATION_ID, this.#context);
    if (root === undefined) return;
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(RouterOutboxDoc);
      const batch = doc.pending.slice(0, MAX_REPORTS_PER_NOTICE).map((entry) => ({ ...entry }));
      const head = batch[0];
      if (head === undefined) return;
      doc.pending.splice(0, batch.length);
      const { tickets } = await tx.doc(TicketsDoc);
      const parts = [];
      for (const { ticketId, conversationId, run, seq } of batch) {
        const ticket = tickets.find((item) => item.id === ticketId);
        if (!ticket) continue;
        const result = await ticketResultInTx(tx, ticketId, run);
        if (!result || result.conversationId !== conversationId) continue;
        const report: TicketReportNoticeData = {
          type: "ticket_report",
          ticketId,
          run,
          status: result.outcome,
          conversationId: result.conversationId,
          ...(result.entryRef && { answerEntryId: result.entryRef.entryId }),
          title: ticket.title,
          ...(result.editedPaths.length && { editedPaths: result.editedPaths }),
        };
        const text = ticketReportHeading(report) + reportBody(ticket, result);
        parts.push({ report, text, seq });
      }
      if (parts.length === 0) return;
      const reports = parts.map((part) => part.report);
      const content = ticketReportContent(parts.map((part) => part.text));
      const [report] = reports;
      await admitNotice(tx, root, {
        content,
        data:
          reports.length === 1 && report !== undefined
            ? report
            : { type: "ticket_reports", reports },
        requestId: `eevee.ticket.ended:${head.seq}`,
      });
      await appendEvents(tx, [
        { type: "router.notified", data: { eventSeqs: parts.map((part) => part.seq) } },
      ]);
    }, this.#context);
  }
}
