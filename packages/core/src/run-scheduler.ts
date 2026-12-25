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
import { localCalendarDate } from "./date-anchor.ts";
import {
  AgentInputQueueDoc,
  DATE_ANCHOR_ENTRY_KIND,
  NOTICE_ENTRY_KIND,
  type PendingAgentInput,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { workerReplyNotice } from "./notice.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { WorkerReply } from "./ticket-ops.ts";
import { openTickets, touchTicket, workerForId, workerInTx } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";
import { DELIBERATE_FAILURE_REASONS, isWaitingOnQuestion } from "./views.ts";
import { assignmentInputContent, steerInputDraft } from "./worker-input.ts";
import { failureNoticeBody } from "./worker-report.ts";

const WATCHED_KINDS = new Set([
  TicketDoc.definition.kind,
  WorkerRunDoc.definition.kind,
  LiveDoc.definition.kind,
  AgentInputQueueDoc.definition.kind,
]);

function isTaskNotice(item: PendingAgentInput): boolean {
  return item.kind === "input" && item.entry?.kind === TASK_NOTIFICATION_ENTRY_KIND;
}

function inputDraftFor(item: PendingAgentInput, overrideText?: string) {
  const content = overrideText ?? (item.kind === "input" ? item.content : item.text);
  return steerInputDraft({
    content,
    requestId: item.requestId,
    ...(item.kind === "input" && item.entry !== undefined ? { entry: item.entry } : {}),
  });
}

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
      this.harness.snapshot(AgentInputQueueDoc, context),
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
      if (item.conversationId === ROOT_CONVERSATION_ID) {
        await this.#deliverRootItem(item);
        continue;
      }
      let owner = ownerByConv.get(item.conversationId);
      if (!owner) {
        const fallback = await this.#lookupOwner(item.conversationId);
        if (fallback && fallback.worker.closedAt === undefined) owner = fallback;
      }
      if (!owner || owner.worker.closedAt !== undefined) {
        await this.#removeQueueItem(item);
        continue;
      }
      await this.#deliverWorkerItem(item, item.conversationId, occupied, max);
    }
  }

  async #lookupOwner(conversationId: ConversationId) {
    const workerId = WorkerId.from(conversationId);
    if (!WorkerId.is(workerId)) return undefined;
    return workerForId(this.harness, workerId, this.context);
  }

  async #removeQueueItem(item: PendingAgentInput): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(AgentInputQueueDoc);
      doc.items = doc.items.filter(
        (candidate) =>
          !(
            candidate.requestId === item.requestId &&
            candidate.conversationId === item.conversationId
          ),
      );
    }, this.context);
  }

  async #deliverRootItem(item: PendingAgentInput): Promise<void> {
    const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
    if (!root) return;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(AgentInputQueueDoc);
      const index = doc.items.findIndex(
        (candidate) =>
          candidate.requestId === item.requestId &&
          candidate.conversationId === item.conversationId,
      );
      if (index === -1) return;
      const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
      doc.items.splice(index, 1);
      if (isTaskNotice(item) && live.run === undefined && live.runFailure !== undefined) {
        await tx.appendEntry(root.id, {
          kind: TASK_NOTIFICATION_ENTRY_KIND,
          ...(item.kind === "input" && item.entry?.data !== undefined
            ? { data: item.entry.data }
            : {}),
          model: [
            {
              role: "user",
              content: item.kind === "input" ? item.content : item.text,
              timestamp: Date.now(),
            },
          ],
        });
        return;
      }
      await root.admit(tx, inputDraftFor(item));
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
          kind: NOTICE_ENTRY_KIND,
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

  async #ensureDateAnchor(conversationId: ConversationId, canUseSlot: boolean): Promise<void> {
    if (!canUseSlot) return;
    const { date, weekday, timeZone } = localCalendarDate();
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(WorkerRunDoc, conversationId);
      if (state.today === date) return;
      const live = await tx.doc(LiveDoc, conversationId);
      if (live.run !== undefined || live.runFailure !== undefined) return;
      await tx.appendEntry(conversationId, {
        kind: DATE_ANCHOR_ENTRY_KIND,
        model: [{ role: "user", content: `Today: ${date} (${timeZone})`, timestamp: Date.now() }],
        data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
      });
      state.today = date;
    }, this.context);
  }

  async #deliverWorkerItem(
    item: PendingAgentInput,
    conversationId: ConversationId,
    occupied: Set<ConversationId>,
    max: number,
  ): Promise<void> {
    if (this.pass.closed) return;
    const conversation = await this.harness.conversation(conversationId, this.context);
    if (!conversation) {
      await this.#removeQueueItem(item);
      return;
    }
    const canOccupy = occupied.has(conversationId) || occupied.size < max;
    if (!occupied.has(conversationId)) await this.#ensureDateAnchor(conversationId, canOccupy);
    const outcome = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(AgentInputQueueDoc);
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
      let answerText: string | undefined;

      if (item.kind === "answer") {
        answerText = item.text;
        if (state.question?.taskId === item.questionTaskId) {
          const task = await tx.task(item.questionTaskId);
          const alive =
            task !== undefined &&
            task.state.status !== "terminal" &&
            task.state.status !== "completing" &&
            task.abortRequested !== true;
          if (alive) {
            if (!occupied.has(conversationId) && occupied.size >= max)
              return { kind: "deferred" } as const;
            const delivered = await tx.signal(
              item.questionTaskId,
              WorkerReply,
              "answer",
              item.text,
            );
            if (delivered === "delivered" || delivered === "duplicate") {
              doc.items.splice(index, 1);
              delete state.question;
              touchTicket(ticket);
              return { kind: "signaled" } as const;
            }
            doc.items[index] = {
              kind: "input",
              conversationId,
              requestId: item.requestId,
              content: item.text,
            };
            delete state.question;
            return { kind: "retry-as-input" } as const;
          }
          delete state.question;
        }
      }

      const assignment =
        item.kind === "input" &&
        item.assignmentPrompt !== undefined &&
        state.assignmentEntryId === undefined
          ? assignmentInputContent(ticket, item.assignmentPrompt)
          : undefined;
      const content =
        assignment?.content ?? answerText ?? (item.kind === "input" ? item.content : item.text);
      const draft = steerInputDraft({
        content,
        requestId: item.requestId,
        ...(assignment
          ? { entry: assignment.entry }
          : item.kind === "input" && item.entry !== undefined
            ? { entry: item.entry }
            : {}),
      });
      if (live.run !== undefined) {
        doc.items.splice(index, 1);
        await conversation.admit(tx, draft);
        return { kind: "steered" } as const;
      }
      if (isTaskNotice(item) && live.runFailure !== undefined) {
        doc.items.splice(index, 1);
        await tx.appendEntry(conversationId, {
          kind: TASK_NOTIFICATION_ENTRY_KIND,
          ...(item.kind === "input" && item.entry?.data !== undefined
            ? { data: item.entry.data }
            : {}),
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
    } else if (outcome.kind === "retry-as-input") {
      await this.#deliverWorkerItem(
        {
          kind: "input",
          conversationId,
          requestId: item.requestId,
          content: item.kind === "answer" ? item.text : item.content,
        },
        conversationId,
        occupied,
        max,
      );
    }
  }
}
