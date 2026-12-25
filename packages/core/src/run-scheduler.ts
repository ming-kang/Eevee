import {
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { type TicketId, WorkerId } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import { DATE_ANCHOR_ENTRY_KIND, TicketDoc, WorkerRunDoc, type WorkerRunState } from "./docs.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { formatTicketBrief, WorkerReply } from "./ticket-ops.ts";
import { activeTickets, syncWorkQueue } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { admitWorkerInputs } from "./worker-input.ts";
import { finishWorkerRunInTx } from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  TicketDoc.definition.kind,
  WorkerRunDoc.definition.kind,
  LiveDoc.definition.kind,
]);

const TEARDOWN_RETRY_MS = 1_000;

type ScheduledRun = {
  ticketId: TicketId;
  conversationId: ConversationId;
};

type Candidate = {
  run: ScheduledRun;
  state: WorkerRunState | undefined;
};

async function scheduledWorker(tx: Tx, run: ScheduledRun, closed: boolean) {
  const { ticket } = await tx.doc(TicketDoc, run.ticketId, null);
  const worker = ticket?.workers.find((w) => w.id === WorkerId.from(run.conversationId));
  if (!ticket || !worker) return;
  if ((worker.closedAt !== undefined) !== closed) return;
  return { ticket, worker };
}

export class RunScheduler extends DocumentPass {
  readonly #maxActiveWorkers: () => number;
  readonly #stopTasks: (conversationId: ConversationId) => Promise<number>;
  readonly #onError: DurablePassOptions["onError"];
  readonly #stopping = new Set<ConversationId>();

  constructor(
    harness: Harness,
    options: DurablePassOptions & {
      maxActiveWorkers?: () => number;
      stopTasks: (conversationId: ConversationId) => Promise<number>;
    },
  ) {
    super(harness, options, (change) => {
      if (!WATCHED_KINDS.has(change.record.kind)) return false;
      if (change.record.kind !== LiveDoc.definition.kind) return true;
      const { scope } = change.record;
      if (scope.kind !== "conversation" || scope.conversationId === ROOT_CONVERSATION_ID)
        return false;
      return change.kind !== "change" || change.value.run === undefined;
    });
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
    this.#stopTasks = options.stopTasks;
    this.#onError = options.onError;
  }

  protected override async run(): Promise<void> {
    const tickets = await activeTickets(this.harness, this.context);
    const candidates: Candidate[] = [];
    for (const ticket of tickets) {
      if (this.pass.closed) return;
      for (const worker of ticket.workers) {
        const conversationId = workerConversationId(worker.id);
        const state = await this.harness.snapshot(WorkerRunDoc, conversationId, this.context);
        const run = { ticketId: ticket.id, conversationId };
        if (worker.closedAt === undefined) candidates.push({ run, state });
        else if (state?.stopping) this.#teardown(run);
      }
    }
    if (this.pass.closed) return;
    const active: Promise<void>[] = [];
    const queued: { run: ScheduledRun; seq: number; noticed?: true }[] = [];
    let available = this.#maxActiveWorkers();
    for (const candidate of candidates) {
      const { run, state } = candidate;
      if (state?.runStartedAt !== undefined) {
        if (state.question === undefined) available--;
        active.push(this.#advanceActive(run));
        continue;
      }
      if (state?.queue) {
        queued.push({
          run,
          seq: state.queue.seq,
          ...(state.queue.noticed ? { noticed: true } : {}),
        });
        continue;
      }
      if (state?.question !== undefined || state?.resumeTaskId !== undefined)
        active.push(this.#advanceActive(run));
    }
    await Promise.all(active);
    for (const { run, noticed } of queued.sort((a, b) => a.seq - b.seq)) {
      if (this.pass.closed) return;
      if (available > 0 && (await this.#admitQueued(run))) {
        available--;
        continue;
      }
      if (!noticed && !this.pass.closed) await this.#noticeQueued(run);
    }
  }

  #teardown(run: ScheduledRun): void {
    const { conversationId } = run;
    if (this.#stopping.has(conversationId)) return;
    this.#stopping.add(conversationId);
    void this.#stopClosed(run)
      .then(() => this.#stopping.delete(conversationId))
      .catch((error: unknown) => {
        this.#stopping.delete(conversationId);
        if (this.pass.closed) return;
        this.#onError?.(error);
        this.pass.requestAfter(TEARDOWN_RETRY_MS);
      });
  }

  async #stopClosed(run: ScheduledRun): Promise<void> {
    const { harness, context } = this;
    const conversation = await harness.conversation(run.conversationId, context);
    if (conversation) {
      await Promise.all([conversation.abort(context), this.#stopTasks(conversation.id)]);
      // The run can start another task before its abort lands.
      await this.#stopTasks(conversation.id);
    }
    await harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, true);
      if (!owner) return;
      delete (await tx.doc(WorkerRunDoc, run.conversationId)).stopping;
      await syncWorkQueue(tx, owner.ticket);
    }, context);
  }

  async #noticeQueued(run: ScheduledRun): Promise<void> {
    await this.harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, false);
      if (!owner) return;
      const state = await tx.doc(WorkerRunDoc, run.conversationId);
      if (!state.queue || state.queue.noticed) return;
      state.queue.noticed = true;
    }, this.context);
  }

  async #advanceActive(run: ScheduledRun): Promise<void> {
    const { harness, context } = this;
    const conversation = await harness.conversation(run.conversationId, context);
    if (!conversation) return;
    const live = await harness.snapshot(LiveDoc, conversation.id, context);
    if (live?.runFailure !== undefined && live.run === undefined) {
      const outcome = await harness.commit(async (tx) => {
        const owner = await scheduledWorker(tx, run, false);
        if (!owner) return;
        const { ticket, worker } = owner;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        const currentLive = await tx.doc(LiveDoc, conversation.id);
        const failure = currentLive.runFailure;
        if (currentLive.run || !failure || state.runStartedAt === undefined) return;
        const outcome = await finishWorkerRunInTx(
          tx,
          ticket,
          worker,
          state,
          {
            outcome: "failed",
            failure: {
              reason: failure.reason,
              ...(failure.detail === undefined ? {} : { detail: failure.detail }),
            },
          },
          { releaseRun: true },
        );
        delete currentLive.runFailure;
        return outcome;
      }, context);
      if (outcome)
        logOperation(`worker.${outcome}`, {
          ticketId: run.ticketId,
          workerId: WorkerId.from(run.conversationId),
        });
      return;
    }
    const snapshot = await harness.snapshot(WorkerRunDoc, run.conversationId, context);
    if (snapshot?.resumeTaskId !== undefined) {
      await harness.commit(async (tx) => {
        if (!(await scheduledWorker(tx, run, false))) return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        if (state.resumeTaskId === undefined) return;
        await tx.signal(state.resumeTaskId, WorkerReply, "answer", true);
        delete state.resumeTaskId;
      }, context);
      return;
    }
    if (live?.run !== undefined) return;
    if (snapshot?.queue !== undefined) {
      await this.#admitQueued(run);
      return;
    }
    await harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, false);
      if (!owner) return;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      const currentLive = await tx.doc(LiveDoc, conversation.id);
      if (
        state.runStartedAt === undefined ||
        state.queue !== undefined ||
        state.question !== undefined ||
        state.resumeTaskId !== undefined
      )
        return;
      if (currentLive.run !== undefined || currentLive.runFailure !== undefined) return;
      delete state.runStartedAt;
      delete state.reportedAnswerEntryId;
      await syncWorkQueue(tx, owner.ticket);
    }, context);
  }

  async #admitQueued(run: ScheduledRun): Promise<boolean> {
    const { harness, context } = this;
    const conversation = await harness.conversation(run.conversationId, context);
    if (!conversation) return false;
    await harness.commit(async (tx) => {
      if (!(await scheduledWorker(tx, run, false))) return;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      if (!state.queue || state.today !== undefined) return;
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run || live.runFailure) return;
      const { date, weekday, timeZone } = localCalendarDate();
      await conversation.admit(tx, {
        type: "write",
        entry: {
          kind: DATE_ANCHOR_ENTRY_KIND,
          model: [{ role: "user", content: `Today: ${date} (${timeZone})`, timestamp: Date.now() }],
          data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
        },
      });
      state.today = date;
    }, context);
    const result = await harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, false);
      if (!owner) return { admitted: false, startedNow: false };
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      if (!state.queue) return { admitted: false, startedNow: false };
      const currentLive = await tx.doc(LiveDoc, conversation.id);
      if (currentLive.run || currentLive.runFailure) return { admitted: false, startedNow: false };
      const initial = state.assignmentEntryId === undefined;
      const promptContext = initial ? formatTicketBrief(ticket) : undefined;
      await admitWorkerInputs(tx, conversation, state, promptContext, initial);
      delete worker.failure;
      delete state.queue;
      let startedNow = false;
      if (state.runStartedAt === undefined) {
        state.runStartedAt = Date.now();
        startedNow = true;
      }
      await syncWorkQueue(tx, ticket);
      return { admitted: true, startedNow };
    }, context);
    if (result.startedNow)
      logOperation("worker.running", {
        ticketId: run.ticketId,
        workerId: WorkerId.from(run.conversationId),
      });
    return result.admitted;
  }
}
