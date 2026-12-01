import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, Harness, Session } from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  killConversationTask,
  listConversationTasks,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  resolveTaskId,
  TaskLogUnavailableError,
  type TaskManager,
  type TaskStream,
} from "@eevee/agent";
import type { ProjectTaskItem, TaskListStatusFilter } from "@eevee/protocol";
import {
  readProjectIndex,
  readTicket,
  readTickets,
  resolveTicketId,
  type TicketDocState,
  type TicketId,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";

export type ListTicketTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
};

export type ResolvedTicketTask = {
  readonly ticket: TicketDocState;
  readonly conversationId: ConversationId;
  readonly record: BackgroundTaskRecord;
};

export type TaskCommitSource = DocumentReader & Pick<Session, "observeCommits">;

async function resolveTicketForTasks(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context,
): Promise<TicketDocState> {
  const direct = await readTicket(reader, rawTicketId as TicketId, context);
  if (direct !== undefined && direct.createdAt > 0) return direct;
  const index = await readProjectIndex(reader, context);
  if (index !== undefined) {
    const res = resolveTicketId(index.ticketOrder, rawTicketId);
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

function filterAndLimitTasks<T extends BackgroundTaskRecord>(
  tasks: readonly T[],
  options?: ListTicketTasksOptions,
): readonly T[] {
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

export async function resolveTicketTask(
  reader: DocumentReader,
  rawTicketId: string,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedTicketTask> {
  const ticket = await resolveTicketForTasks(reader, rawTicketId, context);
  if (ticket.execution === undefined) {
    throw new ProjectError("task_not_found", `Ticket ${ticket.id} has no tasks.`);
  }
  const conversationId = ticket.execution.conversationId as ConversationId;
  const tasks = await listConversationTasks(reader, conversationId, context);
  const resolution = resolveTaskId(tasks, taskId);
  if (resolution.kind === "not_found") {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on ticket ${ticket.id}`);
  }
  if (resolution.kind === "ambiguous") {
    throw new ProjectError(
      "task_ambiguous",
      `Ambiguous task id "${taskId}" on ticket ${ticket.id}; matches: ${resolution.matches.map((m) => m.id).join(", ")}.`,
    );
  }
  return { ticket, conversationId, record: resolution.record };
}

export async function listTicketTasks(
  reader: DocumentReader,
  rawTicketId: string,
  options?: ListTicketTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly BackgroundTaskRecord[]> {
  const ticket = await resolveTicketForTasks(reader, rawTicketId, context);
  if (ticket.execution === undefined) return [];
  const conversationId = ticket.execution.conversationId as ConversationId;
  const rawTasks = await listConversationTasks(reader, conversationId, context);
  const tasks =
    taskManager === undefined
      ? rawTasks
      : rawTasks.map((task) => taskManager.overlayLastOutputAt(conversationId, task));
  return filterAndLimitTasks(tasks, options);
}

export async function listProjectTasks(
  reader: DocumentReader,
  options?: ListTicketTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly ProjectTaskItem[]> {
  const tickets = await readTickets(reader, context);
  const withExecution = tickets.filter((ticket) => ticket.execution !== undefined);
  const perTicket = await Promise.all(
    withExecution.map(async (ticket): Promise<readonly ProjectTaskItem[]> => {
      const convId = ticket.execution?.conversationId as ConversationId | undefined;
      if (convId === undefined) return [];
      const tasks = await listConversationTasks(reader, convId, context);
      return tasks.map((task) => {
        const overlaid =
          taskManager === undefined ? task : taskManager.overlayLastOutputAt(convId, task);
        return { ...overlaid, ticketId: ticket.id };
      });
    }),
  );
  const all = perTicket.flat().sort((a, b) => a.startedAt - b.startedAt);
  return filterAndLimitTasks(all, options);
}

export async function readTicketTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  rawTicketId: string,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { conversationId, record } = await resolveTicketTask(reader, rawTicketId, taskId, context);
  try {
    const output = await taskManager.readOutput(conversationId, record.id, record, options);
    return {
      task: taskManager.overlayLastOutputAt(conversationId, record),
      output,
    };
  } catch (error) {
    if (error instanceof TaskLogUnavailableError) {
      throw new ProjectError("log_unavailable", error.message);
    }
    throw error;
  }
}

export async function subscribeTicketTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  rawTicketId: string,
  taskId: string,
  listener: (chunk: string) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<(() => void) | undefined> {
  const { conversationId, record } = await resolveTicketTask(reader, rawTicketId, taskId, context);
  return taskManager.subscribeOutput(conversationId, record.id, listener);
}

export async function subscribeTicketTaskStream(
  source: TaskCommitSource,
  taskManager: TaskManager,
  rawTicketId: string,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TaskStream> {
  const { conversationId, record } = await resolveTicketTask(source, rawTicketId, taskId, context);
  try {
    return await taskManager.openStream({
      conversationId,
      record,
      ...(options === undefined ? {} : { options }),
      readTask: () => getConversationTask(source, conversationId, record.id, context),
      observeTask: (listener) =>
        observeConversationTask(source, conversationId, record.id, listener),
    });
  } catch (error) {
    if (error instanceof TaskLogUnavailableError) {
      throw new ProjectError("log_unavailable", error.message);
    }
    throw error;
  }
}

export async function killTicketTask(
  harness: Harness,
  taskManager: TaskManager,
  rawTicketId: string,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<BackgroundTaskRecord> {
  const { ticket, conversationId, record } = await resolveTicketTask(
    harness,
    rawTicketId,
    taskId,
    context,
  );
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on ticket ${ticket.id} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    taskManager,
    conversationId,
    record,
    "user",
    {
      commit: (change, ctx) => harness.commit(change, ctx),
      snapshot: (token, convId, key, ctx) => harness.snapshot(token, convId, key, ctx),
      waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
      abortTask: (id, ctx) => harness.abortTask(id, ctx),
      now: () => Date.now(),
    },
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on ticket ${ticket.id} disappeared after kill`);
  }
  return updated;
}
