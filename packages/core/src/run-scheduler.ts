import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { TicketId } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import { DATE_ANCHOR_ENTRY_KIND, type StoredTicket, TicketRunDoc, TicketsDoc } from "./docs.ts";
import { appendEvents, type TicketEventDraft, ticketEvent } from "./events.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { bumpRevision } from "./revision.ts";
import { SerialPass } from "./serial-pass.ts";
import { formatTicketBrief } from "./ticket-ops.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { admitWorkerInputs, SPEC_CHANGED_NOTE } from "./worker-input.ts";

const WATCHED_KINDS = new Set([
  TicketsDoc.definition.kind,
  TicketRunDoc.definition.kind,
  LiveDoc.definition.kind,
]);

export class RunScheduler {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  readonly #maxActiveWorkers: () => number;
  readonly #onTicketStopped: ((ticketId: TicketId) => void) | undefined;

  constructor(
    harness: Harness,
    options: {
      context?: Context;
      onError?: (error: unknown) => void;
      maxActiveWorkers?: () => number;
      onTicketStopped?: (ticketId: TicketId) => void;
    } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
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
    this.#pass.request();
  }

  close(): void {
    this.#observation.detach();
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
    const queued: { ticket: StoredTicket; seq: number; noticed: boolean }[] = [];
    tickets.forEach((ticket, index) => {
      const run = runs[index];
      if (ticket.status === "running" && run?.pendingPrompt !== undefined) {
        queued.push({ ticket, seq: run.queueSeq ?? 0, noticed: run.queuedNoticed === true });
      } else {
        active.push(ticket);
      }
    });
    await Promise.all(active.map((ticket) => this.#advance(ticket)));
    let available = Math.max(0, this.#maxActiveWorkers() - active.length);
    const waiting: { ticket: StoredTicket; noticed: boolean }[] = [];
    for (const entry of queued.sort((a, b) => a.seq - b.seq)) {
      if (available > 0 && (await this.#advance(entry.ticket, true))) {
        available--;
        continue;
      }
      waiting.push(entry);
    }
    for (const [index, { ticket, noticed }] of waiting.entries()) {
      if (!noticed) await this.#noticeQueued(ticket.id, index + 1);
    }
  }

  async #noticeQueued(ticketId: TicketId, position: number): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const { tickets } = await tx.doc(TicketsDoc);
      const ticket = tickets.find((item) => item.id === ticketId);
      if (ticket?.status !== "running") return;
      const state = await tx.doc(TicketRunDoc, ticketId, null);
      if (state.pendingPrompt === undefined || state.queuedNoticed === true) return;
      state.queuedNoticed = true;
      await appendEvents(tx, [ticketEvent(ticket, { type: "run.queued", data: { position } })]);
    }, this.#context);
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
        const to = state.closeAs ?? "stopped";
        current.status = to;
        if (current.run !== undefined) current.run.updatedAt = now;
        bumpRevision(current, now);
        const events: TicketEventDraft[] = [
          { type: "ticket.status", data: { from: "stopping", to } },
        ];
        if (to === "stopped") {
          events.push({
            type: "run.ended",
            data: {
              outcome: "stopped",
              ...(state.stopBy === undefined ? {} : { by: state.stopBy }),
              durationMs: Math.max(0, now - (state.runStartedAt ?? now)),
            },
          });
        }
        delete state.stopBy;
        delete state.closeAs;
        delete state.runStartedAt;
        await appendEvents(
          tx,
          events.map((draft) => ticketEvent(current, draft, { revised: true })),
        );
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
        const initial = state.specVersionRead === undefined;
        const promptContext = initial
          ? formatTicketBrief(current)
          : state.specVersionRead !== current.specVersion
            ? SPEC_CHANGED_NOTE
            : undefined;
        await admitWorkerInputs(tx, conversation, state, promptContext);
        if (initial) state.specVersionRead = current.specVersion;
        const firstStart = state.runStartedAt === undefined;
        state.runStartedAt ??= Date.now();
        if (firstStart) {
          await appendEvents(tx, [
            ticketEvent(current, {
              type: "run.started",
              data: {
                ...(current.run.model === undefined ? {} : { model: current.run.model }),
                ...(current.run.profile === undefined ? {} : { profile: current.run.profile }),
              },
            }),
          ]);
        }
        return true;
      }
      const failure = live.runFailure;
      if (failure === undefined) return false;
      const now = Date.now();
      current.run.updatedAt = now;
      delete state.outcome;
      const durationMs = Math.max(0, now - (state.runStartedAt ?? now));
      delete state.runStartedAt;
      const events: TicketEventDraft[] = [];
      if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) {
        current.status = "stopped";
        events.push(
          { type: "ticket.status", data: { from: "running", to: "stopped" } },
          { type: "run.ended", data: { outcome: "stopped", durationMs } },
        );
      } else {
        current.status = "failed";
        current.run.failure = {
          reason: failure.reason,
          ...(failure.detail === undefined ? {} : { detail: failure.detail }),
        };
        events.push(
          { type: "ticket.status", data: { from: "running", to: "failed" } },
          {
            type: "run.ended",
            data: {
              outcome: "failed",
              reason: failure.reason,
              ...(failure.detail === undefined ? {} : { detail: failure.detail }),
              durationMs,
            },
          },
        );
      }
      bumpRevision(current, now);
      await appendEvents(
        tx,
        events.map((draft) => ticketEvent(current, draft, { revised: true })),
      );
      return false;
    }, context);
  }
}
