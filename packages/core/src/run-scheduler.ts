import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { localCalendarDate } from "./date-anchor.ts";
import { DATE_ANCHOR_ENTRY_KIND, TicketsDoc, WorkerRunDoc } from "./docs.ts";
import { appendEvents, ticketEvent } from "./events.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { bumpRevision } from "./revision.ts";
import { SerialPass } from "./serial-pass.ts";
import { formatTicketBrief, ticketContent } from "./ticket-ops.ts";
import { settleTicketRunInTx } from "./ticket-results.ts";
import { currentWorker } from "./ticket-workers.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { admitWorkerInputs, SPEC_CHANGED_NOTE } from "./worker-input.ts";
import { finishWorkerRunInTx } from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  TicketsDoc.definition.kind,
  WorkerRunDoc.definition.kind,
  LiveDoc.definition.kind,
]);

type ScheduledRun = {
  id: string;
  conversationId: ConversationId;
  n: number;
  status: "running" | "stopping";
};

async function scheduledTicket(tx: Tx, run: ScheduledRun) {
  const { tickets } = await tx.doc(TicketsDoc);
  const ticket = tickets.find((t) => t.id === run.id);
  const worker = ticket && currentWorker(ticket);
  return worker?.conversationId === run.conversationId && worker.n === run.n ? ticket : undefined;
}

export class RunScheduler {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  readonly #maxActiveWorkers: () => number;
  readonly #onTicketStopped: ((ids: readonly number[]) => void) | undefined;

  constructor(
    harness: Harness,
    options: {
      context?: Context;
      onError?: (error: unknown) => void;
      maxActiveWorkers?: () => number;
      onTicketStopped?: (ids: readonly number[]) => void;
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
    const tickets = (board?.tickets ?? []).flatMap<ScheduledRun>((ticket) => {
      if (ticket.status !== "running" && ticket.status !== "stopping") return [];
      const worker = currentWorker(ticket);
      return worker
        ? [
            {
              id: ticket.id,
              status: ticket.status,
              n: worker.n,
              conversationId: worker.conversationId as ConversationId,
            },
          ]
        : [];
    });
    const runs = await Promise.all(
      tickets.map((ticket) =>
        this.#harness.snapshot(WorkerRunDoc, ticket.conversationId, this.#context),
      ),
    );
    const active: ScheduledRun[] = [];
    const queued: { ticket: ScheduledRun; seq: number; noticed: boolean }[] = [];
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
    const waiting: { ticket: ScheduledRun; noticed: boolean }[] = [];
    for (const entry of queued.sort((a, b) => a.seq - b.seq)) {
      if (available > 0 && (await this.#advance(entry.ticket, true))) {
        available--;
        continue;
      }
      waiting.push(entry);
    }
    for (const [index, { ticket, noticed }] of waiting.entries()) {
      if (!noticed) await this.#noticeQueued(ticket, index + 1);
    }
  }

  async #noticeQueued(run: ScheduledRun, position: number): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const ticket = await scheduledTicket(tx, run);
      if (ticket?.status !== "running") return;
      const state = await tx.doc(WorkerRunDoc, run.conversationId);
      if (state.pendingPrompt === undefined || state.queuedNoticed === true) return;
      state.queuedNoticed = true;
      await appendEvents(tx, [ticketEvent(ticket, { type: "run.queued", data: { position } })]);
    }, this.#context);
  }

  async #advance(ticket: ScheduledRun, admit = false): Promise<boolean> {
    const context = this.#context;
    const harness = this.#harness;
    const conversation = await harness.conversation(ticket.conversationId, context);
    if (conversation === undefined) return false;
    if (ticket.status === "stopping") {
      await conversation.abort(context, { background: true });
      const stopped = await harness.commit(async (tx) => {
        const current = await scheduledTicket(tx, ticket);
        if (current?.status !== "stopping") return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        const stopIds =
          state.closeAs === "done"
            ? current.workers.map((worker) => worker.conversationId)
            : [conversation.id];
        const now = Date.now();
        const events = await settleTicketRunInTx(
          tx,
          current,
          state,
          now,
          state.closeAs ?? "stopped",
          state.stopBy,
        );
        bumpRevision(current, now);
        await appendEvents(
          tx,
          events.map((draft) => ticketEvent(current, draft, { revised: true })),
        );
        return stopIds;
      }, context);
      if (stopped) this.#onTicketStopped?.(stopped);
      return false;
    }
    if (admit) {
      await harness.commit(async (tx) => {
        if ((await scheduledTicket(tx, ticket))?.status !== "running") return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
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
      const current = await scheduledTicket(tx, ticket);
      if (current?.status !== "running") return false;
      const worker = currentWorker(current);
      if (!worker) return false;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run !== undefined) return false;
      if (state.pendingPrompt !== undefined) {
        if (!admit) return false;
        const initial = state.specVersionRead === undefined;
        const promptContext = initial
          ? formatTicketBrief(ticketContent(current, worker), state.pendingPrompt[0]?.content)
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
                ...(worker.model && { model: worker.model }),
                ...(worker.profile && { profile: worker.profile }),
              },
            }),
          ]);
        }
        return true;
      }
      const failure = live.runFailure;
      if (failure === undefined) return false;
      await finishWorkerRunInTx(
        tx,
        current,
        state,
        DELIBERATE_FAILURE_REASONS.has(failure.reason)
          ? { outcome: "stopped" }
          : {
              outcome: "failed",
              failure: {
                reason: failure.reason,
                ...(failure.detail === undefined ? {} : { detail: failure.detail }),
              },
            },
      );
      return false;
    }, context);
  }
}
