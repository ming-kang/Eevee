import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { type EeveeEventOf, progressSummary, type TicketReportNoticeData } from "@eevee/protocol";
import { type StoredTicket, TicketsDoc } from "./docs.ts";
import { appendEvents, EventsDoc, RouterOutboxDoc, type RouterOutboxEntry } from "./events.ts";
import { admitNotice, ticketReportContent, ticketReportHeading } from "./notice.ts";
import { SerialPass } from "./serial-pass.ts";
import { formatEditedPaths, formatOpenTodos, MAX_REPORT_CHARS } from "./worker-report.ts";

export const REPORT_WINDOW_MS = 350;
export const MAX_REPORTS_PER_NOTICE = 8;

type RunEnded = EeveeEventOf<"run.ended">;

const WATCHED_KINDS = new Set([RouterOutboxDoc.definition.kind, TicketsDoc.definition.kind]);

async function findRunEnded(tx: Tx, entry: RouterOutboxEntry): Promise<RunEnded | undefined> {
  const stream = await tx.doc(EventsDoc, `ticket:${entry.ticketId}`, null);
  const event = stream.events.find((item) => item.seq === entry.seq);
  return event?.type === "run.ended" ? (JSON.parse(JSON.stringify(event)) as RunEnded) : undefined;
}

function isUrgent(event: RunEnded): boolean {
  return event.data.outcome !== "review";
}

const reportsEdits = (event: RunEnded) =>
  event.data.outcome !== "failed" && event.data.outcome !== "stopped";

function reportBody(ticket: StoredTicket | undefined, event: RunEnded): string {
  const { outcome } = event.data;
  if (outcome === "failed") {
    const reason = event.data.reason ?? "failed";
    return ` ${(reason + (event.data.detail === undefined ? "" : ` (${event.data.detail})`))
      .replace(/\s+/g, " ")
      .slice(0, 500)}`;
  }
  if (outcome === "stopped") return " stopped by the user from the board.";
  const report = ticket?.report?.text ?? "";
  const text = report.slice(0, MAX_REPORT_CHARS) || "(empty final reply)";
  const suffix =
    report.length > MAX_REPORT_CHARS ? "\n\n[Truncated; read the Ticket for the full report.]" : "";
  const open = formatOpenTodos(ticket?.todos ?? []);
  const progress =
    outcome === "blocked"
      ? progressSummary(ticket?.progress?.replace(/\s+/g, " ").trim())
      : undefined;
  const parts = [text + suffix, open];
  if (progress !== undefined && !text.replace(/\s+/g, " ").includes(progress)) {
    parts.push(`Progress: ${progress}`);
  }
  parts.push(formatEditedPaths(ticket?.report?.editedPaths ?? []));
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
    const streams = await Promise.all(
      pending.map((entry) =>
        this.#harness.snapshot(EventsDoc, `ticket:${entry.ticketId}`, this.#context),
      ),
    );
    const events = pending.map((entry, index) =>
      streams[index]?.events.find((event) => event.seq === entry.seq),
    );
    const urgent = events.some((event) => event?.type === "run.ended" && isUrgent(event));
    const firstAt = events[0]?.at ?? 0;
    const delay = firstAt + REPORT_WINDOW_MS - Date.now();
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
      const found: { event: RunEnded; ticket: StoredTicket | undefined }[] = [];
      for (const entry of batch) {
        const event = await findRunEnded(tx, entry);
        if (event === undefined) continue;
        found.push({ event, ticket: tickets.find((item) => item.id === entry.ticketId) });
      }
      if (found.length === 0) return;
      const parts = found.flatMap(({ event, ticket }) => {
        const conversationId = event.data.reportRef?.conversationId ?? ticket?.run?.conversationId;
        if (event.ticketId === undefined || conversationId === undefined) return [];
        const editedPaths = reportsEdits(event) ? (ticket?.report?.editedPaths ?? []) : [];
        const report: TicketReportNoticeData = {
          type: "ticket_report",
          ticketId: event.ticketId,
          status: event.data.outcome,
          conversationId,
          ...(event.data.reportRef === undefined
            ? {}
            : { answerEntryId: event.data.reportRef.entryId }),
          ...(ticket === undefined ? {} : { title: ticket.title }),
          ...(editedPaths.length ? { editedPaths: [...editedPaths] } : {}),
        };
        const heading = ticketReportHeading({
          ticketId: event.ticketId,
          status: event.data.outcome,
          ...(ticket === undefined ? {} : { title: ticket.title }),
        });
        return [{ report, text: heading + reportBody(ticket, event), seq: event.seq }];
      });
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
