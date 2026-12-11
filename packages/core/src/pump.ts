import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { TicketId, TicketReportNoticeData } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  ROUTER_MESSAGE_ENTRY_KIND,
  type StoredTicket,
  TicketReportsDoc,
  TicketRunDoc,
  TicketsDoc,
} from "./docs.ts";
import { admitNotice, ticketReportContent, ticketReportHeading } from "./notice.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { bumpRevision } from "./revision.ts";
import { SerialPass } from "./serial-pass.ts";
import { queueStoppedNoticeInTx } from "./ticket-ops.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";

const REPORT_WINDOW_MS = 350;
const MAX_REPORTS_PER_NOTICE = 8;

const WATCHED_KINDS = new Set([
  TicketsDoc.definition.kind,
  TicketRunDoc.definition.kind,
  TicketReportsDoc.definition.kind,
  LiveDoc.definition.kind,
]);

export class ProjectPump {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  readonly #maxActiveWorkers: () => number;
  readonly #onActivityChange: (() => void) | undefined;
  readonly #onTicketStopped: ((ticketId: TicketId) => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    harness: Harness,
    options: {
      context?: Context;
      onError?: (error: unknown) => void;
      maxActiveWorkers?: () => number;
      onActivityChange?: () => void;
      onTicketStopped?: (ticketId: TicketId) => void;
    } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
    this.#onActivityChange = options.onActivityChange;
    this.#onTicketStopped = options.onTicketStopped;
    this.#pass = new SerialPass(
      () => this.#run(),
      options.onError === undefined ? {} : { onError: options.onError },
    );
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (
          publication.changes.some((change) => {
            if (change.type !== "document" || !WATCHED_KINDS.has(change.record.kind)) return false;
            if (change.record.kind !== LiveDoc.definition.kind) return true;
            if (
              change.record.scope.kind !== "conversation" ||
              change.record.scope.conversationId === ROOT_CONVERSATION_ID
            ) {
              return false;
            }
            return change.kind !== "change" || change.value.run === undefined;
          })
        )
          this.request();
      },
      end: () => undefined,
    });
  }

  request(): void {
    const wasActive = this.active;
    this.#pass.request();
    if (!wasActive && this.active) {
      this.#onActivityChange?.();
      void this.idle().then(() => this.#onActivityChange?.());
    }
  }

  close(): void {
    this.#observation.detach();
    clearTimeout(this.#timer);
    this.#pass.close();
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  get active(): boolean {
    return this.#pass.active;
  }

  async #run(): Promise<void> {
    const board = await this.#harness.snapshot(TicketsDoc, this.#context);
    const tickets = (board?.tickets ?? []).filter(
      (ticket) =>
        ticket.run !== undefined && (ticket.status === "running" || ticket.status === "stopping"),
    );
    const runs = await Promise.all(
      tickets.map((ticket) => this.#harness.snapshot(TicketRunDoc, ticket.id, this.#context)),
    );
    const active: StoredTicket[] = [];
    const queued: { ticket: StoredTicket; seq: number }[] = [];
    tickets.forEach((ticket, index) => {
      const run = runs[index];
      if (ticket.status === "running" && run?.pendingPrompt !== undefined) {
        queued.push({ ticket, seq: run.queueSeq ?? 0 });
      } else {
        active.push(ticket);
      }
    });
    await Promise.all(active.map((ticket) => this.#advance(ticket)));
    let available = Math.max(0, this.#maxActiveWorkers() - active.length);
    let admitted = false;
    for (const { ticket } of queued.sort((a, b) => a.seq - b.seq)) {
      if (available === 0) break;
      if (await this.#advance(ticket, true)) {
        available--;
        admitted = true;
      }
    }
    await this.#deliverReports(active.length > 0 || admitted);
  }

  async #deliverReports(hasActiveTickets: boolean): Promise<void> {
    const harness = this.#harness;
    const context = this.#context;
    const state = await harness.snapshot(TicketReportsDoc, context);
    const first = state?.pending[0];
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (first === undefined) return;
    const urgent = state?.pending.some((report) => report.urgent === true) ?? false;
    const delay = first.finishedAt + REPORT_WINDOW_MS - Date.now();
    if (
      !urgent &&
      hasActiveTickets &&
      delay > 0 &&
      (state?.pending.length ?? 0) < MAX_REPORTS_PER_NOTICE
    ) {
      this.#timer = setTimeout(() => this.request(), delay);
      this.#timer.unref();
      return;
    }
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    if (root === undefined) return;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(TicketReportsDoc);
      const batch = doc.pending.slice(0, MAX_REPORTS_PER_NOTICE);
      const currentFirst = batch[0];
      if (currentFirst === undefined) return;
      const { tickets } = await tx.doc(TicketsDoc);
      const reports = batch.map(
        ({ ticketId, status, conversationId, answerEntryId }): TicketReportNoticeData => ({
          type: "ticket_report",
          ticketId,
          status,
          conversationId,
          ...(answerEntryId === undefined ? {} : { answerEntryId }),
        }),
      );
      const content = ticketReportContent(
        batch.map((report) => {
          const title = tickets.find((ticket) => ticket.id === report.ticketId)?.title;
          const heading = ticketReportHeading({
            ticketId: report.ticketId,
            status: report.status,
            ...(title === undefined ? {} : { title }),
          });
          return report.status === "review" || report.status === "blocked"
            ? `${heading}\n\n${report.content}`
            : `${heading} ${report.content}`;
        }),
      );
      const report = reports[0];
      await admitNotice(tx, root, {
        content,
        data:
          reports.length === 1 && report !== undefined
            ? report
            : { type: "ticket_reports", reports },
        requestId: `eevee.ticket.report:${currentFirst.ticketId}:${currentFirst.finishedAt}`,
      });
      doc.pending.splice(0, batch.length);
    }, context);
  }

  async #advance(ticket: StoredTicket, admit = false): Promise<boolean> {
    const context = this.#context;
    const harness = this.#harness;
    const run = ticket.run;
    if (run === undefined) return false;
    const conversation = await harness.conversation(run.conversationId as ConversationId, context);
    if (conversation === undefined) return false;
    if (ticket.status === "stopping") {
      await conversation.abort(context, { background: true });
      const stopped = await harness.commit(async (tx) => {
        const { tickets } = await tx.doc(TicketsDoc);
        const current = tickets.find((item) => item.id === ticket.id);
        if (current?.status !== "stopping") return false;
        const state = await tx.doc(TicketRunDoc, ticket.id, null);
        const now = Date.now();
        current.status = state.closeAs ?? "stopped";
        if (current.run !== undefined) current.run.updatedAt = now;
        if (current.status === "stopped" && state.stopBy === "user") {
          await queueStoppedNoticeInTx(tx, current, now);
        }
        delete state.stopBy;
        delete state.closeAs;
        bumpRevision(current, now);
        return true;
      }, context);
      if (stopped) this.#onTicketStopped?.(ticket.id);
      return false;
    }
    if (admit) {
      await harness.commit(async (tx) => {
        const state = await tx.doc(TicketRunDoc, ticket.id, null);
        if (state.pendingPrompt === undefined || state.today !== undefined) return;
        const live = await tx.doc(LiveDoc, conversation.id);
        if (live.run !== undefined) return;
        const { date, weekday, timeZone } = localCalendarDate();
        state.today = date;
        await conversation.admit(tx, {
          type: "write",
          entry: {
            kind: DATE_ANCHOR_ENTRY_KIND,
            model: [
              { role: "user", content: `Today: ${date} (${timeZone})`, timestamp: Date.now() },
            ],
            data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
          },
        });
      }, context);
    } else {
      const liveSnapshot = await harness.snapshot(LiveDoc, conversation.id, context);
      if (liveSnapshot?.run !== undefined || liveSnapshot?.runFailure === undefined) return false;
    }
    return harness.commit(async (tx) => {
      const { tickets } = await tx.doc(TicketsDoc);
      const current = tickets.find((item) => item.id === ticket.id);
      if (current?.status !== "running" || current.run === undefined) return false;
      const state = await tx.doc(TicketRunDoc, ticket.id, null);
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run !== undefined) return false;
      if (state.pendingPrompt !== undefined) {
        if (!admit) return false;
        await conversation.admit(tx, {
          type: "input",
          content: state.pendingPrompt,
          ...(state.pendingPromptFrom === "router"
            ? { entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } } }
            : {}),
        });
        delete state.pendingPrompt;
        delete state.pendingPromptFrom;
        delete state.queueSeq;
        return true;
      }
      const failure = live.runFailure;
      if (failure === undefined) return false;
      const now = Date.now();
      current.run.updatedAt = now;
      delete state.outcome;
      if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) {
        current.status = "stopped";
        bumpRevision(current, now);
        return false;
      }
      current.status = "failed";
      current.run.failure = {
        reason: failure.reason,
        ...(failure.detail === undefined ? {} : { detail: failure.detail }),
      };
      bumpRevision(current, now);
      const reports = await tx.doc(TicketReportsDoc);
      reports.pending.push({
        ticketId: current.id,
        status: "failed",
        conversationId: current.run.conversationId,
        content: (failure.reason + (failure.detail === undefined ? "" : ` (${failure.detail})`))
          .replace(/\s+/g, " ")
          .slice(0, 500),
        finishedAt: now,
        urgent: true,
      });
      return false;
    }, context);
  }
}
