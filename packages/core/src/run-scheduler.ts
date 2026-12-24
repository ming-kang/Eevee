import {
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { specChangedNote, type TicketId, WorkerId } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  type StoredTicket,
  TicketDoc,
  WorkerRunDoc,
  type WorkerRunState,
  WorkQueueDoc,
} from "./docs.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { WorkerReply, workerBriefInTx } from "./ticket-ops.ts";
import { activeTickets, recordTicketActivity, recordTicketRevision } from "./ticket-store.ts";
import { hasActiveRun, syncTicketActivity, workerConversationId } from "./ticket-workers.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { admitWorkerInputs, formatWorkerInitialContext, workerInput } from "./worker-input.ts";
import { finishWorkerRunInTx } from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  WorkQueueDoc.definition.kind,
  WorkerRunDoc.definition.kind,
  LiveDoc.definition.kind,
]);

type ScheduledRun = {
  ticketId: TicketId;
  conversationId: ConversationId;
  status: "running" | "stopping";
  activeTasks: number;
};

async function scheduledWorker(tx: Tx, run: ScheduledRun) {
  const { ticket } = await tx.doc(TicketDoc, run.ticketId, null);
  const worker = ticket?.workers.find((w) => w.id === WorkerId.from(run.conversationId));
  if (!ticket || worker?.status !== run.status) return;
  return { ticket, worker };
}

export class RunScheduler extends DocumentPass {
  readonly #maxActiveWorkers: () => number;
  readonly #stopTasks: (conversationId: ConversationId) => Promise<number>;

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
    const tickets = await activeTickets(this.harness, this.context);
    const runs: ScheduledRun[] = [];
    for (const ticket of tickets) {
      if (this.pass.closed) return;
      if (ticket.status !== "running" && ticket.status !== "stopping") continue;
      if (
        ticket.status === "stopping" &&
        ticket.wholeStopRequested &&
        !ticket.workers.some(hasActiveRun)
      ) {
        await this.#finishWholeStop(ticket);
        continue;
      }
      for (const worker of ticket.workers) {
        if (!hasActiveRun(worker)) continue;
        runs.push({
          ticketId: ticket.id,
          status: worker.status,
          activeTasks: worker.activeTasks,
          conversationId: workerConversationId(worker.id),
        });
      }
    }
    const candidates = await Promise.all(
      runs.map(async (run) => ({
        run,
        state: await this.harness.snapshot(WorkerRunDoc, run.conversationId, this.context),
      })),
    );
    if (this.pass.closed) return;
    const active: Promise<void>[] = [];
    let available = this.#maxActiveWorkers();
    const queued: { run: ScheduledRun; seq: number; noticed?: boolean }[] = [];
    for (const { run, state } of candidates) {
      if (run.status === "running" && state?.execution.kind === "queued") {
        const { seq, noticed } = state.execution;
        queued.push({ run, seq, noticed });
      } else {
        if (state?.execution.kind !== "waiting") available--;
        active.push(this.#advanceActive(run, state));
      }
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

  async #finishWholeStop(snapshot: StoredTicket): Promise<void> {
    await Promise.all(
      snapshot.workers
        .filter((w) => w.activeTasks)
        .map((w) => this.#stopTasks(workerConversationId(w.id))),
    );
    await this.harness.commit(async (tx) => {
      const { ticket } = await tx.doc(TicketDoc, snapshot.id, null);
      if (
        !ticket?.wholeStopRequested ||
        ticket.status !== "stopping" ||
        ticket.activeTasks ||
        ticket.workers.some(hasActiveRun)
      )
        return;
      const changes = await syncTicketActivity(tx, ticket);
      await recordTicketRevision(tx, ticket, changes);
    }, this.context);
  }

  async #noticeQueued(run: ScheduledRun, position: number): Promise<void> {
    await this.harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run);
      if (!owner) return;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, run.conversationId);
      if (state.execution.kind !== "queued" || state.execution.noticed) return;
      state.execution.noticed = true;
      await recordTicketActivity(tx, ticket.id, { type: "run.queued", worker, data: { position } });
    }, this.context);
  }

  async #advanceActive(run: ScheduledRun, snapshot: WorkerRunState | undefined): Promise<void> {
    const { harness, context } = this;
    const conversation = await harness.conversation(run.conversationId, context);
    if (!conversation) return;
    if (run.status === "stopping") {
      if (snapshot?.runStartedAt !== undefined)
        await conversation.abort(context, { background: true });
      if (run.activeTasks) await this.#stopTasks(conversation.id);
      await harness.commit(async (tx) => {
        const owner = await scheduledWorker(tx, run);
        if (!owner || owner.worker.activeTasks) return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        await finishWorkerRunInTx(tx, owner.ticket, owner.worker, state, { outcome: "stopped" });
      }, context);
      return;
    }
    if (snapshot?.resumeTaskId !== undefined) {
      // Durable rejects a signal in the commit that admitted the input.
      await harness.commit(async (tx) => {
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        if (state.resumeTaskId === undefined || !(await scheduledWorker(tx, run))) return;
        await tx.signal(state.resumeTaskId, WorkerReply, "answer", true);
        delete state.resumeTaskId;
      }, context);
    }
    if (!snapshot?.pendingSpecChange) {
      const live = await harness.snapshot(LiveDoc, conversation.id, context);
      if (live?.run || !live?.runFailure) return;
    }
    await harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run);
      if (!owner) return;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      const live = await tx.doc(LiveDoc, conversation.id);
      if (state.pendingSpecChange && (live.run || !live.runFailure)) {
        delete state.pendingSpecChange;
        await conversation.admit(
          tx,
          workerInput(specChangedNote(state.specVersionRead, ticket.specVersion)),
        );
        return;
      }
      const failure = live.runFailure;
      if (live.run || !failure || state.execution.kind === "queued") return;
      await finishWorkerRunInTx(
        tx,
        ticket,
        worker,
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
    }, context);
  }

  async #admitQueued(run: ScheduledRun): Promise<boolean> {
    const { harness, context } = this;
    const conversation = await harness.conversation(run.conversationId, context);
    if (!conversation) return false;
    await harness.commit(async (tx) => {
      if (!(await scheduledWorker(tx, run))) return;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      if (state.execution.kind !== "queued" || state.today !== undefined) return;
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run) return;
      const { date, weekday, timeZone } = localCalendarDate();
      state.today = date;
      await conversation.admit(tx, {
        type: "write",
        entry: {
          kind: DATE_ANCHOR_ENTRY_KIND,
          model: [{ role: "user", content: `Today: ${date} (${timeZone})`, timestamp: Date.now() }],
          data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
        },
      });
    }, context);
    return harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run);
      if (!owner) return false;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      if (state.execution.kind !== "queued") return false;
      if (state.resumeTaskId !== undefined && state.execution.inputs.length === 0) {
        state.execution = { kind: "running" };
        delete worker.phase;
        return true;
      }
      if ((await tx.doc(LiveDoc, conversation.id)).run) return false;
      const initial = state.specVersionRead === undefined;
      const promptContext = initial
        ? formatWorkerInitialContext(
            (await workerBriefInTx(tx, ticket, worker)).text,
            worker.history,
          )
        : state.specVersionRead !== ticket.specVersion
          ? specChangedNote(state.specVersionRead, ticket.specVersion)
          : undefined;
      await admitWorkerInputs(tx, conversation, state, promptContext, initial);
      if (initial) state.specVersionRead = ticket.specVersion;
      delete worker.phase;
      if (state.runStartedAt !== undefined) return true;
      state.runStartedAt = Date.now();
      await recordTicketActivity(tx, ticket.id, {
        type: "run.started",
        worker,
        data: {
          ...(worker.model && { model: worker.model }),
          ...(worker.profile && { profile: worker.profile }),
        },
      });
      return true;
    }, context);
  }
}
