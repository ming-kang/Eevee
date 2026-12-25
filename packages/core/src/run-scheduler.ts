import {
  type ConversationId,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type TaskId,
} from "@earendil-works/pi-durable";
import { TASK_NOTIFICATION_ENTRY_KIND, WorkerId } from "@eevee/protocol";
import {
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  WorkerRunDoc,
  type WorkerWakeCandidate,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { WorkerReply } from "./ticket-ops.ts";
import { openTickets, touchTicket, workerInTx } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { isWaitingOnQuestion, pendingQuestionOf } from "./views.ts";
import { assignmentInputContent, routerMessageInput, steerInputDraft } from "./worker-input.ts";
import {
  WORKER_REPORT_SIGNAL_KEY,
  WorkerReportTask,
  workerReportTaskInput,
} from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  TicketDoc.definition.kind,
  LiveDoc.definition.kind,
  WorkerWakeQueueDoc.definition.kind,
]);

export class RunScheduler extends DocumentPass {
  readonly #maxActiveWorkers: () => number;

  constructor(
    harness: Harness,
    options: DurablePassOptions & {
      maxActiveWorkers?: () => number;
    },
  ) {
    super(harness, options, (change) => {
      if (!WATCHED_KINDS.has(change.record.kind)) return false;
      if (change.record.kind !== LiveDoc.definition.kind) return true;
      if (change.record.scope.kind !== "conversation") return false;
      if (
        change.kind !== "change" ||
        change.value.run === undefined ||
        change.value.runFailure !== undefined
      )
        return true;
      const tools = (change.value as LiveState).tools;
      return (
        tools?.some((slot) => slot.status === "sleeping" || slot.status === "waiting") ?? false
      );
    });
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
  }

  protected override async run(): Promise<void> {
    const context = this.context;
    const [open, queueSnapshot] = await Promise.all([
      openTickets(this.harness, context),
      this.harness.snapshot(WorkerWakeQueueDoc, context),
    ]);
    if (this.pass.closed) return;

    const openWorkers: {
      ticket: StoredTicket;
      worker: StoredWorker;
      conversationId: ConversationId;
    }[] = [];
    for (const ticket of open) {
      for (const worker of ticket.workers) {
        if (worker.closedAt !== undefined) continue;
        openWorkers.push({
          ticket,
          worker,
          conversationId: workerConversationId(worker.id),
        });
      }
    }

    const max = this.#maxActiveWorkers();
    const occupied = new Set<ConversationId>();
    for (const { conversationId } of openWorkers) {
      const live = await this.harness.snapshot(LiveDoc, conversationId, context);
      if (live?.run !== undefined && !isWaitingOnQuestion(live)) occupied.add(conversationId);
    }

    const items = queueSnapshot?.items ?? [];
    const ownerByConv = new Map<ConversationId, { ticket: StoredTicket; worker: StoredWorker }>();
    for (const candidate of openWorkers)
      ownerByConv.set(candidate.conversationId, {
        ticket: candidate.ticket,
        worker: candidate.worker,
      });

    for (const item of items) {
      if (this.pass.closed) return;
      if (item.conversationId === ROOT_CONVERSATION_ID) {
        await this.#deliverRootItem(item);
        continue;
      }
      const owner = ownerByConv.get(item.conversationId);
      if (!owner || owner.worker.closedAt !== undefined) {
        await this.#removeWakeItem(item);
        continue;
      }
      await this.#deliverWorkerItem(item, item.conversationId, occupied, max);
    }
  }

  async #removeWakeItem(item: WorkerWakeCandidate): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerWakeQueueDoc);
      doc.items = doc.items.filter(
        (candidate) =>
          !(
            candidate.requestId === item.requestId &&
            candidate.conversationId === item.conversationId
          ),
      );
    }, this.context);
  }

  async #deliverRootItem(item: WorkerWakeCandidate): Promise<void> {
    if (this.pass.closed) return;
    const conversation = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (conversation === undefined) {
      await this.#removeWakeItem(item);
      return;
    }
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerWakeQueueDoc);
      const index = doc.items.findIndex(
        (candidate) =>
          candidate.requestId === item.requestId &&
          candidate.conversationId === item.conversationId,
      );
      if (index === -1) return;
      doc.items.splice(index, 1);
      await conversation.admit(
        tx,
        steerInputDraft({
          content: item.content,
          requestId: item.requestId,
          ...(item.entry === undefined ? {} : { entry: item.entry }),
        }),
      );
    }, this.context);
  }

  async #deliverWorkerItem(
    item: WorkerWakeCandidate,
    conversationId: ConversationId,
    occupied: Set<ConversationId>,
    max: number,
  ): Promise<void> {
    if (this.pass.closed) return;
    const conversation = await this.harness.conversation(conversationId, this.context);
    if (!conversation) {
      await this.#removeWakeItem(item);
      return;
    }

    const liveBefore = await this.harness.snapshot(LiveDoc, conversationId, this.context);
    const contextOnly =
      item.entry?.kind === TASK_NOTIFICATION_ENTRY_KIND && liveBefore?.runFailure !== undefined;
    let reporterId: TaskId | undefined;
    if (
      !item.answer &&
      !contextOnly &&
      (liveBefore?.run !== undefined || occupied.has(conversationId) || occupied.size < max)
    ) {
      reporterId = await this.harness.commit(
        (tx) =>
          tx.createTask(WorkerReportTask, workerReportTaskInput(conversationId, item.requestId), {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          }),
        this.context,
      );
    }

    const outcome = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerWakeQueueDoc);
      const index = doc.items.findIndex(
        (candidate) =>
          candidate.requestId === item.requestId &&
          candidate.conversationId === item.conversationId,
      );
      if (index === -1) return { kind: "skip" } as const;
      const owner = await workerInTx(tx, WorkerId.from(conversationId));
      if (!owner || owner.worker.closedAt !== undefined) {
        doc.items.splice(index, 1);
        return { kind: "dropped" } as const;
      }
      const { ticket, worker } = owner;
      const state = await tx.doc(WorkerRunDoc, conversationId);
      const live = await tx.doc(LiveDoc, conversationId);

      if (item.answer) {
        const question = pendingQuestionOf(live);
        if (question?.taskId === item.answer.taskId) {
          const { text } = item.answer;
          const task = await tx.task(question.taskId);
          const alive =
            task !== undefined &&
            task.state.status !== "terminal" &&
            task.state.status !== "completing" &&
            task.abortRequested !== true;
          if (alive) {
            if (!occupied.has(conversationId) && occupied.size >= max)
              return { kind: "deferred" } as const;
            const delivered = await tx.signal(question.taskId, WorkerReply, "answer", text);
            if (delivered === "delivered") {
              doc.items.splice(index, 1);
              touchTicket(ticket);
              return { kind: "signaled" } as const;
            }
          }
        }
        const fallback = routerMessageInput(item.answer.text);
        doc.items[index] = {
          conversationId,
          requestId: item.requestId,
          content: fallback.content,
          entry: fallback.entry,
        };
        return { kind: "converted" } as const;
      }

      const assignment =
        item.assignmentPrompt !== undefined && state.assignmentEntryId === undefined
          ? assignmentInputContent(ticket, item.assignmentPrompt)
          : undefined;
      const content = assignment?.content ?? item.content;
      const entry = assignment?.entry ?? item.entry;
      const draft = steerInputDraft({
        content,
        requestId: item.requestId,
        ...(entry === undefined ? {} : { entry }),
      });
      if (live.run !== undefined) {
        if (reporterId === undefined) return { kind: "deferred" } as const;
        doc.items.splice(index, 1);
        await conversation.admit(tx, {
          ...draft,
          notify: { taskId: reporterId, key: WORKER_REPORT_SIGNAL_KEY },
        });
        return { kind: "steered" } as const;
      }
      if (entry?.kind === TASK_NOTIFICATION_ENTRY_KIND && live.runFailure !== undefined) {
        doc.items.splice(index, 1);
        await tx.appendEntry(conversationId, {
          ...entry,
          model: [{ role: "user", content, timestamp: Date.now() }],
        });
        return { kind: "context-only" } as const;
      }
      if ((!occupied.has(conversationId) && occupied.size >= max) || reporterId === undefined)
        return { kind: "deferred" } as const;

      doc.items.splice(index, 1);
      delete worker.failure;
      await conversation.admit(tx, {
        ...draft,
        notify: { taskId: reporterId, key: WORKER_REPORT_SIGNAL_KEY },
      });
      const after = await tx.doc(LiveDoc, conversationId);
      if (state.assignmentEntryId === undefined && after.run?.first !== undefined)
        state.assignmentEntryId = after.run.first;
      touchTicket(ticket);
      return { kind: "started", ticketId: ticket.id } as const;
    }, this.context);

    if (outcome.kind === "signaled" || outcome.kind === "started") {
      occupied.add(conversationId);
      if (outcome.kind === "started")
        logOperation("worker.running", {
          ticketId: outcome.ticketId,
          workerId: WorkerId.from(conversationId),
        });
    }
    if (outcome.kind === "converted") this.request();
    if (reporterId !== undefined && outcome.kind !== "started" && outcome.kind !== "steered") {
      await this.harness.abortTask(reporterId, this.context).catch(() => undefined);
    }
  }
}
