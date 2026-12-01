import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  ConversationBusy,
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type RunFailure,
} from "@earendil-works/pi-durable";
import {
  ProjectIndexDoc,
  type ProjectIndexState,
  readProjectIndex,
  readTicket,
  readTickets,
  TicketDoc,
  type TicketDocState,
  type TicketId,
} from "./docs.ts";
import { admitNotice } from "./notice.ts";
import { SerialPass } from "./serial-pass.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";

export type ProjectPumpOptions = {
  readonly maxActiveWorkers?: number | (() => number);
  readonly context?: Context;
  readonly onError?: (error: unknown) => void;
};

const WATCHED_DOCUMENT_KINDS = new Set([
  LiveDoc.definition.kind,
  ProjectIndexDoc.definition.kind,
  TicketDoc.definition.kind,
]);

function describeFailure(failure: RunFailure): string {
  return failure.detail === undefined ? failure.reason : `${failure.reason}: ${failure.detail}`;
}

export class ProjectPump {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #maxActiveWorkers: () => number;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;

  constructor(harness: Harness, options: ProjectPumpOptions = {}) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    const max = options.maxActiveWorkers;
    this.#maxActiveWorkers = typeof max === "function" ? max : () => max ?? 3;
    this.#pass = new SerialPass(
      async () => {
        await this.pumpPendingStarts();
        await this.reportRunFailures();
      },
      {
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      },
    );
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        const relevant = publication.changes.some(
          (change) => change.type === "document" && WATCHED_DOCUMENT_KINDS.has(change.record.kind),
        );
        if (relevant) this.request();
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

  async idle(): Promise<void> {
    await this.#pass.idle();
  }

  async pumpPendingStarts(): Promise<void> {
    for (;;) {
      const index = await readProjectIndex(this.#harness, this.#context);
      if (index === undefined || index.pendingStarts.length === 0) return;

      const tickets = await this.#ticketsById(index);
      const invalid = new Set<TicketId>();
      for (const ticketId of index.pendingStarts) {
        const ticket = tickets.get(ticketId);
        if (
          ticket === undefined ||
          ticket.status !== "open" ||
          ticket.execution === undefined ||
          ticket.execution.closedAt !== undefined
        ) {
          invalid.add(ticketId);
        }
      }
      if (invalid.size > 0) {
        await this.#removePendingStarts(invalid);
        continue;
      }

      const active = await this.#activeRunCount(tickets);
      if (active >= this.#maxActiveWorkers()) return;

      for (const ticketId of index.pendingStarts) {
        const ticket = tickets.get(ticketId);
        const execution = ticket?.execution;
        if (ticket === undefined || execution === undefined) {
          await this.#removePendingStarts(new Set([ticketId]));
          break;
        }
        const convId = execution.conversationId as ConversationId;
        const live = await this.#harness.snapshot(LiveDoc, convId, this.#context);
        if (live?.run !== undefined) continue;
        const conversation = await this.#harness.conversation(convId, this.#context);
        if (conversation === undefined) {
          await this.#removePendingStarts(new Set([ticketId]));
          break;
        }

        try {
          const started = await this.#harness.commit(async (tx) => {
            const draft = await tx.doc(ProjectIndexDoc);
            const pos = draft.pendingStarts.indexOf(ticketId);
            if (pos < 0) return false;
            const current = await tx.doc(TicketDoc, ticketId, null);
            if (
              current.status !== "open" ||
              current.execution === undefined ||
              current.execution.closedAt !== undefined ||
              current.execution.conversationId !== convId
            ) {
              draft.pendingStarts.splice(pos, 1);
              return false;
            }
            await conversation.admit(tx, {
              type: "continue",
              requestId: `eevee.ticket.start:${ticketId}`,
            });
            draft.pendingStarts.splice(pos, 1);
            return true;
          }, this.#context);
          if (started) break;
        } catch (error) {
          if (error instanceof ConversationBusy) continue;
          throw error;
        }
      }

      const after = await readProjectIndex(this.#harness, this.#context);
      if (
        after === undefined ||
        (after.pendingStarts.length === index.pendingStarts.length &&
          after.pendingStarts.every((id, idx) => id === index.pendingStarts[idx]))
      ) {
        return;
      }
    }
  }

  async reportRunFailures(): Promise<void> {
    const index = await readProjectIndex(this.#harness, this.#context);
    if (index === undefined || index.ticketOrder.length === 0) return;
    const tickets = await readTickets(this.#harness, this.#context, index);
    const openWithExec = tickets.filter(
      (ticket) =>
        ticket.status === "open" &&
        ticket.execution !== undefined &&
        ticket.execution.closedAt === undefined,
    );
    const snapshots = await Promise.all(
      openWithExec.map(async (ticket) => ({
        ticket,
        live: await this.#harness.snapshot(
          LiveDoc,
          ticket.execution?.conversationId as ConversationId,
          this.#context,
        ),
      })),
    );
    const due: { ticket: TicketDocState; failure: RunFailure }[] = [];

    for (const { ticket, live } of snapshots) {
      if (live?.run !== undefined || live?.runFailure === undefined) continue;
      const failure = live.runFailure;
      if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) continue;
      if (ticket.execution?.reportedFailure === failure.taskId) continue;
      due.push({ ticket, failure });
    }
    if (due.length === 0) return;

    const router = await this.#harness.conversation(ROOT_CONVERSATION_ID, this.#context);
    if (router === undefined) return;

    for (const { ticket, failure } of due) {
      const description = describeFailure(failure);
      await this.#harness.commit(async (tx) => {
        const currentIndex = await tx.doc(ProjectIndexDoc);
        if (!currentIndex.ticketOrder.includes(ticket.id)) return;
        const current = await tx.doc(TicketDoc, ticket.id, null);
        if (
          current.status !== "open" ||
          current.execution === undefined ||
          current.execution.closedAt !== undefined ||
          current.execution.reportedFailure === failure.taskId
        ) {
          return;
        }
        const convId = current.execution.conversationId as ConversationId;
        const live = await tx.doc(LiveDoc, convId);
        if (live.run !== undefined || live.runFailure?.taskId !== failure.taskId) return;

        await admitNotice(tx, router, {
          content: `Ticket ${current.id} ("${current.title}") execution failed: ${description}`,
          data: {
            type: "execution_failed",
            ticketId: current.id,
            ticketTitle: current.title,
            epoch: current.execution.epoch,
            taskId: failure.taskId,
            reason: failure.reason,
            ...(failure.detail === undefined ? {} : { detail: failure.detail }),
          },
          requestId: `eevee.ticket.failed:${failure.taskId}`,
          whenBusy: "followUp",
          onAbort: "keep",
        });
        current.execution.reportedFailure = failure.taskId;
      }, this.#context);
    }
  }

  async #ticketsById(index: ProjectIndexState): Promise<Map<TicketId, TicketDocState>> {
    const tickets = new Map<TicketId, TicketDocState>();
    for (const ticket of await readTickets(this.#harness, this.#context, index)) {
      tickets.set(ticket.id, ticket);
    }
    for (const ticketId of index.pendingStarts) {
      if (tickets.has(ticketId)) continue;
      const ticket = await readTicket(this.#harness, ticketId, this.#context);
      if (ticket !== undefined) tickets.set(ticket.id, ticket);
    }
    return tickets;
  }

  async #activeRunCount(tickets: ReadonlyMap<TicketId, TicketDocState>): Promise<number> {
    const snapshots = await Promise.all(
      [...tickets.values()]
        .filter(
          (ticket) =>
            ticket.status === "open" &&
            ticket.execution !== undefined &&
            ticket.execution.closedAt === undefined,
        )
        .map((ticket) =>
          this.#harness.snapshot(
            LiveDoc,
            ticket.execution?.conversationId as ConversationId,
            this.#context,
          ),
        ),
    );
    let active = 0;
    for (const live of snapshots) {
      if (live?.run !== undefined) active += 1;
    }
    return active;
  }

  async #removePendingStarts(ticketIds: ReadonlySet<TicketId>): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const index = await tx.doc(ProjectIndexDoc);
      const kept = index.pendingStarts.filter((id) => !ticketIds.has(id));
      index.pendingStarts.splice(0, index.pendingStarts.length, ...kept);
    }, this.#context);
  }
}
