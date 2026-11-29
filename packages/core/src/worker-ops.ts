import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  type Harness,
  type InputSubmissionDraft,
  LiveDoc,
  type Submission,
  type SubmissionDraft,
  type Tx,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  killConversationTask,
  listConversationTasks,
  type OutputReadOptions,
  type OutputSlice,
  resolveTaskId,
  type TaskManager,
} from "@eevee/agent";
import type { TaskListStatusFilter, WhenBusy } from "@eevee/protocol";
import {
  generateTicketId,
  NOTICE_ENTRY_KIND,
  ProjectBoardDoc,
  readBoard,
  readTicket,
  readWorker,
  readWorkers,
  resolveTicketId,
  resolveWorkerId,
  TicketDoc,
  type TicketDocState,
  type TicketId,
  type TicketRecord,
  type TicketTodoItem,
  WorkerDoc,
  type WorkerDocState,
  type WorkerId,
  type WorkerRecord,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { resolveWorkerStatus } from "./status.ts";

export type ProjectTarget = "router" | WorkerId;

export type ListWorkerTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
};

export type ResolvedWorkerTask = {
  readonly worker: WorkerDocState;
  readonly record: BackgroundTaskRecord;
};

export async function resolveWorkerDoc(
  reader: DocumentReader,
  rawWorkerId: string,
  context: Context,
): Promise<WorkerDocState> {
  const direct = await readWorker(reader, rawWorkerId as WorkerId, context);
  if (direct !== undefined && direct.conversationId !== 0) return direct;
  const board = await readBoard(reader, context);
  if (board !== undefined) {
    const res = resolveWorkerId(board.workerOrder, rawWorkerId);
    if (res.kind === "ambiguous") {
      throw new ProjectError(
        "worker_ambiguous",
        `Ambiguous worker id "${rawWorkerId}"; matches: ${res.matches.join(", ")}.`,
      );
    }
    if (res.kind === "match") {
      const matched = await readWorker(reader, res.item, context);
      if (matched !== undefined) return matched;
    }
  }
  throw new ProjectError("worker_not_found", `Unknown worker ${rawWorkerId}`);
}

export async function resolveTargetConversation(
  harness: Harness,
  root: Conversation,
  target: ProjectTarget,
  context: Context,
): Promise<Conversation> {
  if (target === "router") return root;
  const worker = await resolveWorkerDoc(harness, target, context);
  const conversation = await harness.conversation(worker.conversationId, context);
  if (conversation === undefined) {
    throw new ProjectError("worker_not_found", `Worker ${worker.id} has no conversation`);
  }
  return conversation;
}

export type WorkerMessageSubmissionInput = {
  readonly queued: boolean;
  readonly whenBusy?: WhenBusy;
  readonly onAbort?: InputSubmissionDraft["onAbort"];
  readonly requestId?: string;
  readonly timestamp?: number;
} & (
  | { readonly text: string; readonly content?: never }
  | { readonly content: UserInput; readonly text?: never }
);

export function buildWorkerMessageSubmission(input: WorkerMessageSubmissionInput): SubmissionDraft {
  const content: UserInput = input.content ?? input.text;
  const request = input.requestId === undefined ? {} : { requestId: input.requestId };
  if (input.queued) {
    return {
      ...request,
      type: "write",
      entry: {
        kind: UserEntry.kind,
        model: [{ role: "user", content, timestamp: input.timestamp ?? Date.now() }],
      },
    };
  }
  return {
    ...request,
    type: "input",
    content,
    whenBusy: input.whenBusy ?? "followUp",
    ...(input.onAbort === undefined ? {} : { onAbort: input.onAbort }),
  };
}

export async function commitWorkerSubmission(
  harness: Harness,
  workerId: WorkerId,
  context: Context,
  buildSubmission: (input: { readonly queued: boolean }) => SubmissionDraft,
): Promise<Submission> {
  const worker = await resolveWorkerDoc(harness, workerId, context);
  const resolvedId = worker.id;
  if (worker.closedAt !== undefined) {
    throw new ProjectError("worker_closed", `Worker ${resolvedId} is closed`);
  }
  const conversation = await harness.conversation(worker.conversationId, context);
  if (conversation === undefined) {
    throw new ProjectError("worker_not_found", `Worker ${resolvedId} has no conversation`);
  }
  const submissionId = await harness.commit(async (tx) => {
    const current = await tx.doc(WorkerDoc, resolvedId, null);
    if (current.conversationId !== worker.conversationId) {
      throw new ProjectError("worker_not_found", `Unknown worker ${resolvedId}`);
    }
    if (current.closedAt !== undefined) {
      throw new ProjectError("worker_closed", `Worker ${resolvedId} is closed`);
    }
    const board = await tx.doc(ProjectBoardDoc);
    const queued = board.pendingStarts.some((start) => start.workerId === resolvedId);
    return conversation.admit(tx, buildSubmission({ queued }));
  }, context);
  const submission = await harness.submission(submissionId, context);
  if (submission === undefined) throw new Error(`Submission ${submissionId} does not exist`);
  return submission;
}

export async function resolveWorkerTask(
  reader: DocumentReader,
  workerId: WorkerId,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedWorkerTask> {
  const worker = await resolveWorkerDoc(reader, workerId, context);
  const tasks = await listConversationTasks(reader, worker.conversationId, context);
  const resolution = resolveTaskId(tasks, taskId);
  if (resolution.kind === "not_found") {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on worker ${worker.id}`);
  }
  if (resolution.kind === "ambiguous") {
    throw new ProjectError(
      "task_ambiguous",
      `Ambiguous task id "${taskId}" on worker ${worker.id}; matches: ${resolution.matches.map((m) => m.id).join(", ")}.`,
    );
  }
  return { worker, record: resolution.record };
}

export async function listWorkerTasks(
  reader: DocumentReader,
  workerId: WorkerId,
  options?: ListWorkerTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<readonly BackgroundTaskRecord[]> {
  const worker = await resolveWorkerDoc(reader, workerId, context);
  const tasks = await listConversationTasks(reader, worker.conversationId, context);
  const status = options?.status ?? "all";
  const limit =
    options?.limit === undefined || !Number.isFinite(options.limit) || options.limit < 0
      ? undefined
      : Math.min(100, Math.floor(options.limit));
  const active = tasks.filter((task) => isTaskActiveStatus(task.status));
  const finished = tasks.filter((task) => isTaskTerminalStatus(task.status));
  if (status === "active") {
    return limit === undefined ? active : limit === 0 ? [] : active.slice(-limit);
  }
  const boundedFinished =
    limit === undefined ? finished : limit === 0 ? [] : finished.slice(-limit);
  return status === "finished" ? boundedFinished : [...active, ...boundedFinished];
}

export async function readWorkerTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { worker, record } = await resolveWorkerTask(reader, workerId, taskId, context);
  return {
    task: record,
    output: await taskManager.readOutput(worker.conversationId, record.id, record, options),
  };
}

export async function subscribeWorkerTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  listener: (chunk: string) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<(() => void) | undefined> {
  const { worker, record } = await resolveWorkerTask(reader, workerId, taskId, context);
  return taskManager.subscribeOutput(worker.conversationId, record.id, listener);
}

export async function killWorkerTask(
  harness: Harness,
  taskManager: TaskManager,
  workerId: WorkerId,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<BackgroundTaskRecord> {
  const { worker, record } = await resolveWorkerTask(harness, workerId, taskId, context);
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on worker ${workerId} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    taskManager,
    worker.conversationId,
    record,
    "user",
    {
      commit: (change, ctx) => harness.commit(change, ctx),
      snapshot: (token, conversationId, key, ctx) =>
        harness.snapshot(token, conversationId, key, ctx),
      waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
      abortTask: (id, ctx) => harness.abortTask(id, ctx),
      now: () => Date.now(),
    },
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on worker ${workerId} disappeared after kill`);
  }
  return updated;
}

export async function listProjectWorkers(
  harness: Harness,
  context: Context = BACKGROUND_CONTEXT,
): Promise<WorkerRecord[]> {
  const board = await readBoard(harness, context);
  const workers = await readWorkers(harness, context, board);
  const pendingWorkerIds = board?.pendingStarts.map((start) => start.workerId) ?? [];
  return Promise.all(
    workers.map(async (worker) => ({
      ...worker,
      status: await resolveWorkerStatus(harness, worker, pendingWorkerIds, context),
    })),
  );
}

export type TicketMutationHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  now?(): number;
};

export type CreateTicketInput = {
  readonly title: string;
  readonly body?: string;
  readonly todos?: readonly TicketTodoItem[];
};

export type UpdateTicketInput = {
  readonly title?: string;
  readonly body?: string;
  readonly todos?: readonly TicketTodoItem[];
  readonly status?: "done" | "cancelled";
  readonly note?: string | null;
};

export function cloneTicketDoc(ticket: TicketDocState): TicketRecord {
  return {
    id: ticket.id,
    title: ticket.title,
    body: ticket.body,
    todos: ticket.todos.map((item) => ({ content: item.content, status: item.status })),
    status: ticket.status,
    ...(ticket.workerId === undefined ? {} : { workerId: ticket.workerId }),
    ...(ticket.note === undefined ? {} : { note: ticket.note }),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.closedAt === undefined ? {} : { closedAt: ticket.closedAt }),
  };
}

export async function resolveTicketDoc(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketDocState> {
  const direct = await readTicket(reader, rawTicketId as TicketId, context);
  if (direct !== undefined && direct.createdAt > 0) return direct;
  const board = await readBoard(reader, context);
  if (board !== undefined) {
    const res = resolveTicketId(board.ticketOrder, rawTicketId);
    if (res.kind === "ambiguous") {
      throw new ProjectError(
        "ticket_ambiguous",
        `Ambiguous ticket id "${rawTicketId}"; matches: ${res.matches.join(", ")}.`,
      );
    }
    if (res.kind === "match") {
      const matched = await readTicket(reader, res.item, context);
      if (matched !== undefined) return matched;
    }
  }
  throw new ProjectError("ticket_not_found", `Unknown ticket ${rawTicketId}`);
}

export async function createProjectTicket(
  host: TicketMutationHost,
  input: CreateTicketInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketRecord> {
  const title = input.title.trim();
  if (title === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty");
  }
  const todos = (input.todos ?? []).map((item) => ({
    content: item.content,
    status: item.status,
  }));
  return host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    const ticketId = generateTicketId(board.ticketOrder);
    board.ticketOrder.push(ticketId);
    const now = host.now?.() ?? Date.now();
    const ticket = await tx.doc(TicketDoc, ticketId, null);
    ticket.id = ticketId;
    ticket.title = title;
    ticket.body = input.body ?? "";
    ticket.todos = todos;
    ticket.status = "draft";
    ticket.createdAt = now;
    ticket.updatedAt = now;
    return cloneTicketDoc(ticket);
  }, context);
}

export async function updateProjectTicket(
  host: TicketMutationHost,
  rawTicketId: string,
  input: UpdateTicketInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ticket: TicketRecord; readonly workerClosed: boolean }> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty");
  }
  if (
    input.status !== undefined &&
    (existing.status === "done" || existing.status === "cancelled")
  ) {
    throw new ProjectError(
      "ticket_already_closed",
      `Ticket ${existing.id} is already ${existing.status}.`,
    );
  }

  const workerSnapshot =
    existing.workerId === undefined
      ? undefined
      : await readWorker(host, existing.workerId, context);
  const [workerConv, workerLive] =
    workerSnapshot === undefined
      ? [undefined, undefined]
      : await Promise.all([
          host.conversation(workerSnapshot.conversationId, context),
          host.snapshot(LiveDoc, workerSnapshot.conversationId, context),
        ]);

  const committed = await host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    if (!board.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (input.status !== undefined && (ticket.status === "done" || ticket.status === "cancelled")) {
      throw new ProjectError(
        "ticket_already_closed",
        `Ticket ${existing.id} is already ${ticket.status}.`,
      );
    }

    const now = host.now?.() ?? Date.now();
    const nextTitle = input.title === undefined ? ticket.title : input.title.trim();
    const nextBody = input.body === undefined ? ticket.body : input.body;
    const specChanged = nextTitle !== ticket.title || nextBody !== ticket.body;

    ticket.title = nextTitle;
    ticket.body = nextBody;
    if (input.todos !== undefined) {
      ticket.todos = input.todos.map((item) => ({
        content: item.content,
        status: item.status,
      }));
    }
    if (input.note === null) {
      delete ticket.note;
    } else if (input.note !== undefined) {
      ticket.note = input.note;
    }
    ticket.updatedAt = now;

    let shouldAbortWorker = false;
    let workerClosed = false;

    if (input.status === "done" || input.status === "cancelled") {
      ticket.status = input.status;
      ticket.closedAt = now;
      if (ticket.workerId !== undefined && board.workerOrder.includes(ticket.workerId)) {
        const worker = await tx.doc(WorkerDoc, ticket.workerId, null);
        if (worker.closedAt === undefined) {
          worker.closedAt = now;
          shouldAbortWorker = true;
        }
        const kept = board.pendingStarts.filter((start) => start.workerId !== ticket.workerId);
        board.pendingStarts.splice(0, board.pendingStarts.length, ...kept);
        workerClosed = true;
      }
    } else if (
      specChanged &&
      ticket.status === "open" &&
      ticket.workerId !== undefined &&
      board.workerOrder.includes(ticket.workerId)
    ) {
      const worker = await tx.doc(WorkerDoc, ticket.workerId, null);
      if (worker.closedAt === undefined && workerConv !== undefined) {
        const noticeText = `Ticket ${ticket.id} ("${ticket.title}") specification was updated. Call ticket({ action: "read" }) to review the latest requirements.`;
        const noticeData = {
          type: "ticket_updated" as const,
          ticketId: ticket.id,
          title: ticket.title,
        };
        if (workerLive?.run !== undefined) {
          await workerConv.admit(tx, {
            type: "input",
            content: noticeText,
            whenBusy: "followUp",
            onAbort: "keep",
            entry: {
              kind: NOTICE_ENTRY_KIND,
              data: noticeData,
            },
          });
        } else {
          await workerConv.admit(tx, {
            type: "write",
            entry: {
              kind: NOTICE_ENTRY_KIND,
              data: noticeData,
              model: [{ role: "user", content: noticeText, timestamp: now }],
            },
          });
        }
      }
    }

    return {
      ticket: cloneTicketDoc(ticket),
      shouldAbortWorker,
      workerClosed,
    };
  }, context);

  if (committed.shouldAbortWorker && workerConv !== undefined) {
    await workerConv.abort(context, { background: true });
  }
  return { ticket: committed.ticket, workerClosed: committed.workerClosed };
}

export async function deleteProjectTicket(
  host: TicketMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketId> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (existing.status !== "draft" || existing.workerId !== undefined) {
    throw new ProjectError(
      "ticket_not_draft",
      `Cannot delete ticket ${existing.id} (status: ${existing.status}); only draft tickets without an assigned Worker can be deleted. Use close instead.`,
    );
  }
  return host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    const index = board.ticketOrder.indexOf(existing.id);
    if (index < 0) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (ticket.status !== "draft" || ticket.workerId !== undefined) {
      throw new ProjectError(
        "ticket_not_draft",
        `Cannot delete ticket ${existing.id} (status: ${ticket.status}); only draft tickets without an assigned Worker can be deleted. Use close instead.`,
      );
    }
    board.ticketOrder.splice(index, 1);
    await tx.retireDoc(TicketDoc, existing.id);
    return existing.id;
  }, context);
}
