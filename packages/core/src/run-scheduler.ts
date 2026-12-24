import {
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { SPEC_CHANGED_NOTE, type TicketId, WorkerId } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import { DATE_ANCHOR_ENTRY_KIND, TicketDoc, WorkerRunDoc, type WorkerRunState } from "./docs.ts";
import { appendEvents } from "./events.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { formatTicketBrief, WorkerReply } from "./ticket-ops.ts";
import { listStoredTickets, recordTicketRevision } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { admitWorkerInputs, workerInput } from "./worker-input.ts";
import { finishWorkerRunInTx } from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  TicketDoc.definition.kind,
  WorkerRunDoc.definition.kind,
  LiveDoc.definition.kind,
]);

type ScheduledRun = {
  ticketId: TicketId;
  conversationId: ConversationId;
  activeTasks: number;
};

type Candidate = {
  run: ScheduledRun;
  state: WorkerRunState | undefined;
  liveRun: boolean;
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
  readonly #cleaning = new Set<ConversationId>();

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
  }

  protected override async run(): Promise<void> {
    const tickets = await listStoredTickets(this.harness, this.context);
    const candidates: Candidate[] = [];
    for (const ticket of tickets) {
      if (this.pass.closed) return;
      for (const worker of ticket.workers) {
        const conversationId = workerConversationId(worker.id);
        const state = await this.harness.snapshot(WorkerRunDoc, conversationId, this.context);
        const live =
          worker.closedAt !== undefined ||
          state?.runStartedAt !== undefined ||
          state?.question !== undefined
            ? await this.harness.snapshot(LiveDoc, conversationId, this.context)
            : undefined;
        const candidate: Candidate = {
          run: {
            ticketId: ticket.id,
            conversationId,
            activeTasks: worker.activeTasks,
          },
          state,
          liveRun: live?.run !== undefined,
        };
        if (worker.closedAt !== undefined) {
          if (this.#needsClosedCleanup(candidate)) await this.#cleanupClosed(candidate);
          continue;
        }
        candidates.push(candidate);
      }
    }
    if (this.pass.closed) return;
    const active: Promise<void>[] = [];
    const queued: { run: ScheduledRun; seq: number; noticed?: true }[] = [];
    let available = this.#maxActiveWorkers();
    for (const candidate of candidates) {
      const { run, state } = candidate;
      if (state?.queue) {
        queued.push({
          run,
          seq: state.queue.seq,
          ...(state.queue.noticed ? { noticed: true } : {}),
        });
        continue;
      }
      const activeRun =
        state?.runStartedAt !== undefined ||
        state?.question !== undefined ||
        state?.resumeTaskId !== undefined;
      if (!activeRun) continue;
      if (state?.question === undefined) available--;
      active.push(this.#advanceActive(run));
    }
    await Promise.all(active);
    let position = 0;
    for (const { run, noticed } of queued.sort((a, b) => a.seq - b.seq)) {
      if (this.pass.closed) return;
      if (available > 0 && (await this.#admitQueued(run))) {
        available--;
        continue;
      }
      position++;
      if (!noticed && !this.pass.closed) await this.#noticeQueued(run, position);
    }
  }

  #needsClosedCleanup({ state, liveRun }: Candidate): boolean {
    return (
      liveRun ||
      state?.queue !== undefined ||
      state?.question !== undefined ||
      state?.runStartedAt !== undefined ||
      state?.resumeTaskId !== undefined ||
      state?.pendingTicketChange !== undefined
    );
  }

  async #cleanupClosed({ run, liveRun }: Candidate): Promise<void> {
    const { harness, context } = this;
    if (this.#cleaning.has(run.conversationId)) return;
    this.#cleaning.add(run.conversationId);
    const work = (async () => {
      try {
        const conversation = await harness.conversation(run.conversationId, context);
        if (!conversation) return;
        await Promise.all([
          liveRun ? conversation.abort(context).catch(() => undefined) : Promise.resolve(),
          this.#stopTasks(conversation.id),
        ]);
      } finally {
        this.#cleaning.delete(run.conversationId);
        if (!this.pass.closed) this.request();
      }
    })();
    void work.catch(() => undefined);
    await harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, true);
      if (!owner) return;
      const current = await tx.doc(WorkerRunDoc, run.conversationId);
      delete current.queue;
      delete current.question;
      delete current.resumeTaskId;
      delete current.pendingTicketChange;
      delete current.runStartedAt;
      if (!owner.worker.activeTasks) delete current.stopBy;
      await recordTicketRevision(tx, owner.ticket, []);
    }, context);
  }

  async #noticeQueued(run: ScheduledRun, position: number): Promise<void> {
    await this.harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, false);
      if (!owner) return;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, run.conversationId);
      if (!state.queue || state.queue.noticed) return;
      state.queue.noticed = true;
      await appendEvents(tx, ticket.id, [{ type: "run.queued", worker, data: { position } }]);
    }, this.context);
  }

  async #advanceActive(run: ScheduledRun): Promise<void> {
    const { harness, context } = this;
    const conversation = await harness.conversation(run.conversationId, context);
    if (!conversation) return;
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
    const live = await harness.snapshot(LiveDoc, conversation.id, context);
    if (snapshot?.pendingTicketChange && !snapshot.question && (live?.run || !live?.runFailure)) {
      await harness.commit(async (tx) => {
        const owner = await scheduledWorker(tx, run, false);
        if (!owner) return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        const currentLive = await tx.doc(LiveDoc, conversation.id);
        if (
          !state.pendingTicketChange ||
          state.question ||
          (!currentLive.run && currentLive.runFailure)
        )
          return;
        delete state.pendingTicketChange;
        await conversation.admit(
          tx,
          workerInput(formatTicketBrief(owner.ticket), SPEC_CHANGED_NOTE),
        );
      }, context);
      return;
    }
    if (live?.run || !live?.runFailure) return;
    await harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, false);
      if (!owner) return;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      const currentLive = await tx.doc(LiveDoc, conversation.id);
      const failure = currentLive.runFailure;
      if (currentLive.run || !failure || state.runStartedAt === undefined) return;
      await finishWorkerRunInTx(tx, ticket, worker, state, {
        outcome: "failed",
        failure: {
          reason: failure.reason,
          ...(failure.detail === undefined ? {} : { detail: failure.detail }),
        },
      });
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
      if ((await tx.doc(LiveDoc, conversation.id)).run) return;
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
    return harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run, false);
      if (!owner) return false;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      if (!state.queue) return false;
      if ((await tx.doc(LiveDoc, conversation.id)).run) return false;
      const initial = state.assignmentEntryId === undefined;
      const promptContext = initial
        ? formatTicketBrief(ticket)
        : state.pendingTicketChange
          ? `${SPEC_CHANGED_NOTE}\n\n${formatTicketBrief(ticket)}`
          : undefined;
      await admitWorkerInputs(tx, conversation, state, promptContext, initial);
      delete state.pendingTicketChange;
      delete worker.failure;
      delete state.queue;
      if (state.runStartedAt === undefined) {
        state.runStartedAt = Date.now();
        await appendEvents(tx, ticket.id, [{ type: "run.started", worker, data: {} }]);
      }
      await recordTicketRevision(tx, ticket, []);
      return true;
    }, context);
  }
}
