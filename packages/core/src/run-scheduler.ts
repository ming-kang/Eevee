import {
  type ConversationId,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type RunFailure,
} from "@earendil-works/pi-durable";
import {
  TASK_NOTIFICATION_ENTRY_KIND,
  type TicketId,
  ticketTitle,
  WorkerId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import {
  NoticeEntry,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  WorkerRunDoc,
  type WorkerWakeCandidate,
  WorkerWakeQueueDoc,
} from "./docs.ts";
import { workerReplyNotice } from "./notice.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { WorkerReply } from "./ticket-ops.ts";
import { openTickets, touchTicket, workerInTx } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { DELIBERATE_FAILURE_REASONS, isWaitingOnQuestion } from "./views.ts";
import { assignmentInputContent, routerMessageInput, steerInputDraft } from "./worker-input.ts";
import { failureNoticeBody } from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  TicketDoc.definition.kind,
  WorkerRunDoc.definition.kind,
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
      const tools = change.value.tools as LiveState["tools"];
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

    for (const candidate of openWorkers) {
      const live = await this.harness.snapshot(LiveDoc, candidate.conversationId, context);
      const failure = live?.runFailure;
      if (
        live?.run !== undefined ||
        failure === undefined ||
        DELIBERATE_FAILURE_REASONS.has(failure.reason)
      )
        continue;
      const state = await this.harness.snapshot(WorkerRunDoc, candidate.conversationId, context);
      if (state?.reportedFailureTaskId === failure.taskId) continue;
      await this.#reportFailure(candidate.ticket.id, candidate.conversationId, failure.taskId);
    }
    if (this.pass.closed) return;

    const max = this.#maxActiveWorkers();
    const occupied = new Set<ConversationId>();
    for (const { conversationId } of openWorkers) {
      const [live, state] = await Promise.all([
        this.harness.snapshot(LiveDoc, conversationId, context),
        this.harness.snapshot(WorkerRunDoc, conversationId, context),
      ]);
      let questionState = state;
      const question = state?.question;
      if (question) {
        const task = await this.harness.getTask(question.taskId, context);
        const slot = live?.tools?.find((item) => item.taskId === question.taskId);
        const taskGone =
          task === undefined ||
          task.state.status === "terminal" ||
          task.state.status === "completing" ||
          task.abortRequested === true;
        if (live?.run === undefined || taskGone || slot?.status === "done") {
          await this.harness.commit(async (tx) => {
            const current = await tx.doc(WorkerRunDoc, conversationId);
            if (current.question?.taskId === question.taskId) delete current.question;
          }, context);
          questionState = undefined;
        }
      }
      if (live?.run !== undefined && !isWaitingOnQuestion(live, questionState))
        occupied.add(conversationId);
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

  async #reportFailure(
    ticketId: TicketId,
    conversationId: ConversationId,
    failureTaskId: RunFailure["taskId"],
  ): Promise<void> {
    const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (!root) return;
    const reported = await this.harness.commit(async (tx) => {
      const owner = await workerInTx(tx, WorkerId.from(conversationId));
      if (!owner || owner.worker.closedAt !== undefined || owner.ticket.id !== ticketId)
        return false;
      const { ticket, worker } = owner;
      const live = await tx.doc(LiveDoc, conversationId);
      const failure = live.runFailure;
      if (
        live.run !== undefined ||
        failure === undefined ||
        failure.taskId !== failureTaskId ||
        DELIBERATE_FAILURE_REASONS.has(failure.reason)
      )
        return false;
      const state = await tx.doc(WorkerRunDoc, conversationId);
      if (state.reportedFailureTaskId === failure.taskId) return false;
      const questionTask = state.question ? await tx.task(state.question.taskId) : undefined;
      const noticeData: WorkerReplyNoticeData = {
        body: `Worker ${worker.id} on ${ticket.id} failed: ${failureNoticeBody(failure.reason, failure.detail)}. Use worker read to inspect or worker send to retry.`,
        ticketId: ticket.id,
        status: "failed",
        workerId: worker.id,
        workerTitle: worker.title,
        title: ticketTitle(ticket.content) || "Untitled",
        editedPaths: [],
      };
      const notice = workerReplyNotice([noticeData]);
      await root.admit(tx, {
        type: "input",
        whenBusy: "followUp",
        onAbort: "keep",
        requestId: `eevee.worker-failed:${failure.taskId}`,
        content: notice.content,
        entry: {
          kind: NoticeEntry.kind,
          data: notice.data,
        },
      });
      worker.failure = {
        reason: failure.reason,
        ...(failure.detail === undefined ? {} : { detail: failure.detail }),
      };
      state.reportedFailureTaskId = failure.taskId;
      if (
        questionTask === undefined ||
        questionTask.state.status === "terminal" ||
        questionTask.state.status === "completing"
      ) {
        delete state.question;
      }
      touchTicket(ticket);
      return true;
    }, this.context);
    if (reported)
      logOperation("worker.failed", {
        ticketId,
        workerId: WorkerId.from(conversationId),
      });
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

      if (item.answer && state.question?.taskId === item.answer.taskId) {
        const { taskId, text } = item.answer;
        const task = await tx.task(taskId);
        const alive =
          task !== undefined &&
          task.state.status !== "terminal" &&
          task.state.status !== "completing" &&
          task.abortRequested !== true;
        if (alive) {
          if (!occupied.has(conversationId) && occupied.size >= max)
            return { kind: "deferred" } as const;
          const delivered = await tx.signal(taskId, WorkerReply, "answer", text);
          if (delivered === "delivered" || delivered === "duplicate") {
            doc.items.splice(index, 1);
            delete state.question;
            touchTicket(ticket);
            return { kind: "signaled" } as const;
          }
        }
        delete state.question;
      }

      const answerDraft = item.answer ? routerMessageInput(item.answer.text) : undefined;
      const assignment =
        item.assignmentPrompt !== undefined && state.assignmentEntryId === undefined
          ? assignmentInputContent(ticket, item.assignmentPrompt)
          : undefined;
      const content = assignment?.content ?? answerDraft?.content ?? item.content;
      const entry = assignment?.entry ?? answerDraft?.entry ?? item.entry;
      const draft = steerInputDraft({
        content,
        requestId: item.requestId,
        ...(entry === undefined ? {} : { entry }),
      });
      if (live.run !== undefined) {
        doc.items.splice(index, 1);
        await conversation.admit(tx, draft);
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
      if (!occupied.has(conversationId) && occupied.size >= max)
        return { kind: "deferred" } as const;

      doc.items.splice(index, 1);
      delete worker.failure;
      await conversation.admit(tx, draft);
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
  }
}
