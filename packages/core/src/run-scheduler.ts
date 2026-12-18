import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { type TicketId, WorkerId } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  type StoredTicket,
  TicketDoc,
  WorkerRunDoc,
  WorkQueueDoc,
} from "./docs.ts";
import { appendEvents, ticketEvent } from "./events.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { bumpRevision } from "./revision.ts";
import { durablePass, type SerialPass, type SerialPassRetryOptions } from "./serial-pass.ts";
import { formatTicketBrief, WorkerReply, workerBriefInTx } from "./ticket-ops.ts";
import { activeTickets } from "./ticket-store.ts";
import { hasActiveRun, syncTicketActivity, workerConversationId } from "./ticket-workers.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { admitWorkerInputs, SPEC_CHANGED_NOTE, workerInput } from "./worker-input.ts";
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
  pendingSpecChange?: true;
  replyReady?: true;
};

async function scheduledWorker(tx: Tx, run: ScheduledRun) {
  const { ticket } = await tx.doc(TicketDoc, run.ticketId, null);
  const worker = ticket?.workers.find((w) => w.id === WorkerId.from(run.conversationId));
  if (!ticket || worker?.status !== run.status) return;
  return { ticket, worker };
}

export class RunScheduler {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #unsubscribeClose: () => void;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  readonly #maxActiveWorkers: () => number;
  readonly #stopTasks: (conversationId: ConversationId) => Promise<number>;
  #closed = false;

  constructor(
    harness: Harness,
    options: {
      context?: Context;
      onError?: (error: unknown) => void;
      retry?: Partial<SerialPassRetryOptions>;
      maxActiveWorkers?: () => number;
      stopTasks: (conversationId: ConversationId) => Promise<number>;
    },
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
    this.#stopTasks = options.stopTasks;
    this.#pass = durablePass(() => this.#run(), this.#context, options);
    this.#unsubscribeClose = harness.subscribeClose(() => this.#stop());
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
    this.#pass.close();
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  get active(): boolean {
    return this.#pass.active;
  }

  async #run(): Promise<void> {
    if (this.#closed) return;
    const tickets = await activeTickets(this.#harness, this.#context);
    if (this.#closed) return;
    const runs: ScheduledRun[] = [];
    for (const ticket of tickets) {
      if (this.#closed) return;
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
          conversationId: workerConversationId(worker.id),
        });
      }
    }
    const states = await Promise.all(
      runs.map((run) => this.#harness.snapshot(WorkerRunDoc, run.conversationId, this.#context)),
    );
    if (this.#closed) return;
    const active: ScheduledRun[] = [];
    const queued: { run: ScheduledRun; seq: number; noticed: boolean }[] = [];
    runs.forEach((run, index) => {
      const state = states[index];
      if (run.status === "running" && state?.execution.kind === "queued") {
        queued.push({ run, seq: state.execution.seq, noticed: state.execution.noticed === true });
      } else {
        if (state?.pendingSpecChange) run.pendingSpecChange = true;
        if (state?.resumeTaskId !== undefined) run.replyReady = true;
        active.push(run);
      }
    });
    await Promise.all(active.map((run) => this.#advance(run)));
    let available = Math.max(0, this.#maxActiveWorkers() - active.length);
    let position = 0;
    for (const { run, noticed } of queued.sort((a, b) => a.seq - b.seq)) {
      if (this.#closed) return;
      if (available > 0 && (await this.#advance(run, true))) {
        available--;
        continue;
      }
      position++;
      if (!noticed && !this.#closed) await this.#noticeQueued(run, position);
    }
  }

  async #finishWholeStop(snapshot: StoredTicket): Promise<void> {
    await Promise.all(
      snapshot.workers
        .filter((w) => w.activeTasks)
        .map((w) => this.#stopTasks(workerConversationId(w.id))),
    );
    await this.#harness.commit(async (tx) => {
      const { ticket } = await tx.doc(TicketDoc, snapshot.id, null);
      if (
        !ticket?.wholeStopRequested ||
        ticket.status !== "stopping" ||
        ticket.activeTasks ||
        ticket.workers.some(hasActiveRun)
      )
        return;
      const changes = await syncTicketActivity(tx, ticket);
      bumpRevision(ticket);
      await appendEvents(
        tx,
        changes.map((draft) => ticketEvent(ticket, draft, { revised: true })),
      );
    }, this.#context);
  }

  async #noticeQueued(run: ScheduledRun, position: number): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run);
      if (!owner) return;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, run.conversationId);
      if (state.execution.kind !== "queued" || state.execution.noticed) return;
      state.execution.noticed = true;
      await appendEvents(tx, [
        ticketEvent(ticket, { type: "run.queued", worker, data: { position } }),
      ]);
    }, this.#context);
  }

  async #advance(run: ScheduledRun, admit = false): Promise<boolean> {
    const context = this.#context;
    const harness = this.#harness;
    const conversation = await harness.conversation(run.conversationId, context);
    if (conversation === undefined) return false;
    if (run.status === "stopping") {
      await conversation.abort(context, { background: true });
      await this.#stopTasks(conversation.id);
      await harness.commit(async (tx) => {
        const owner = await scheduledWorker(tx, run);
        if (!owner || owner.worker.activeTasks) return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        await finishWorkerRunInTx(tx, owner.ticket, owner.worker, state, { outcome: "stopped" });
      }, context);
      return false;
    }
    if (run.replyReady) {
      // Durable requires separate commits for input admission and signalling a parked tool.
      await harness.commit(async (tx) => {
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        if (state.resumeTaskId === undefined || !(await scheduledWorker(tx, run))) return;
        await tx.signal(state.resumeTaskId, WorkerReply, "answer", true);
        delete state.resumeTaskId;
      }, context);
    }
    if (admit) {
      await harness.commit(async (tx) => {
        if (!(await scheduledWorker(tx, run))) return;
        const state = await tx.doc(WorkerRunDoc, conversation.id);
        if (state.execution.kind !== "queued" || state.today !== undefined) return;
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
    } else if (!run.pendingSpecChange) {
      const liveSnapshot = await harness.snapshot(LiveDoc, conversation.id, context);
      if (liveSnapshot?.run !== undefined || liveSnapshot?.runFailure === undefined) return false;
    }
    return harness.commit(async (tx) => {
      const owner = await scheduledWorker(tx, run);
      if (!owner) return false;
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversation.id);
      const live = await tx.doc(LiveDoc, conversation.id);
      if (state.pendingSpecChange && (live.run || !live.runFailure)) {
        delete state.pendingSpecChange;
        await conversation.admit(tx, workerInput(SPEC_CHANGED_NOTE));
        return false;
      }
      if (live.run !== undefined) return false;
      if (state.execution.kind === "queued") {
        if (!admit) return false;
        const initial = state.specVersionRead === undefined;
        const promptContext = initial
          ? formatTicketBrief(await workerBriefInTx(tx, ticket, worker))
          : state.specVersionRead !== ticket.specVersion
            ? SPEC_CHANGED_NOTE
            : undefined;
        await admitWorkerInputs(tx, conversation, state, promptContext);
        if (initial) state.specVersionRead = ticket.specVersion;
        const firstStart = state.runStartedAt === undefined;
        state.runStartedAt ??= Date.now();
        if (firstStart) {
          delete worker.phase;
          await appendEvents(tx, [
            ticketEvent(ticket, {
              type: "run.started",
              worker,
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
      return false;
    }, context);
  }
}
