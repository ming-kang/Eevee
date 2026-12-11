import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Session,
} from "@earendil-works/pi-durable";
import {
  type BackgroundTaskRecord,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  type KillConversationTaskOperations,
  killConversationTask,
  listConversationTasks,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  resolveTaskId,
  TASK_RECORD_DOC_KIND,
  TaskLogUnavailableError,
  type TaskManager,
  type TaskStream,
} from "@eevee/agent";
import type { ProjectTaskItem, TaskCancelReason, TaskListStatusFilter } from "@eevee/protocol";
import { TicketsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { SerialPass } from "./serial-pass.ts";
import { listStoredTickets, readStoredTicket } from "./ticket-ops.ts";

export type ListTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
};

export type TaskOwner =
  | { readonly kind: "router" }
  | { readonly kind: "ticket"; readonly ticketId: string };

export type ResolvedTask = {
  readonly label: string;
  readonly conversationId: ConversationId;
  readonly record: BackgroundTaskRecord;
};

async function resolveOwner(
  reader: DocumentReader,
  owner: TaskOwner,
  context: Context,
): Promise<{ readonly label: string; readonly conversationId: ConversationId | undefined }> {
  if (owner.kind === "router") return { label: "Router", conversationId: ROOT_CONVERSATION_ID };
  const ticket = await readStoredTicket(reader, owner.ticketId, context);
  return {
    label: `Ticket ${ticket.id}`,
    conversationId: ticket.run?.conversationId as ConversationId | undefined,
  };
}

export type TaskCommitSource = DocumentReader & Pick<Session, "observeCommits">;

function filterAndLimitTasks<T extends BackgroundTaskRecord>(
  tasks: readonly T[],
  options?: ListTasksOptions,
): readonly T[] {
  const status = options?.status ?? "all";
  const limit =
    options?.limit === undefined || !Number.isFinite(options.limit) || options.limit < 0
      ? undefined
      : Math.min(100, Math.floor(options.limit));
  if (status === "active") {
    const active = tasks.filter((task) => isTaskActiveStatus(task.status));
    return limit === undefined ? active : limit === 0 ? [] : active.slice(-limit);
  }
  if (status === "finished") {
    const finished = tasks.filter((task) => isTaskTerminalStatus(task.status));
    return limit === undefined ? finished : limit === 0 ? [] : finished.slice(-limit);
  }
  const active: T[] = [];
  const finished: T[] = [];
  for (const task of tasks) {
    if (isTaskActiveStatus(task.status)) active.push(task);
    else if (isTaskTerminalStatus(task.status)) finished.push(task);
  }
  const boundedFinished =
    limit === undefined ? finished : limit === 0 ? [] : finished.slice(-limit);
  return [...active, ...boundedFinished];
}

export async function resolveTask(
  reader: DocumentReader,
  owner: TaskOwner,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedTask> {
  const { label, conversationId } = await resolveOwner(reader, owner, context);
  const tasks =
    conversationId === undefined
      ? []
      : await listConversationTasks(reader, conversationId, context);
  const resolution = resolveTaskId(tasks, taskId);
  if (conversationId === undefined || resolution.kind === "not_found") {
    throw new ProjectError("task_not_found", `Unknown task ${taskId} on ${label}`);
  }
  if (resolution.kind === "ambiguous") {
    throw new ProjectError(
      "task_ambiguous",
      `Ambiguous task id "${taskId}" on ${label}; matches: ${resolution.matches.map((m) => m.id).join(", ")}.`,
    );
  }
  return { label, conversationId, record: resolution.record };
}

export async function listTasks(
  reader: DocumentReader,
  owner: TaskOwner,
  options?: ListTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly BackgroundTaskRecord[]> {
  const { conversationId } = await resolveOwner(reader, owner, context);
  if (conversationId === undefined) return [];
  const rawTasks = await listConversationTasks(reader, conversationId, context);
  const tasks =
    taskManager === undefined
      ? rawTasks
      : rawTasks.map((task) => taskManager.overlayLastOutputAt(conversationId, task));
  return filterAndLimitTasks(tasks, options);
}

export async function projectTaskOwners(
  reader: DocumentReader,
  context: Context,
): Promise<{ readonly conversationId: ConversationId; readonly ticketId?: string }[]> {
  const tickets = await listStoredTickets(reader, context);
  return [
    { conversationId: ROOT_CONVERSATION_ID },
    ...tickets.flatMap((ticket) =>
      ticket.run === undefined
        ? []
        : [{ conversationId: ticket.run.conversationId as ConversationId, ticketId: ticket.id }],
    ),
  ];
}

export async function listProjectTasks(
  reader: DocumentReader,
  options?: ListTasksOptions,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<readonly ProjectTaskItem[]> {
  const owners = await projectTaskOwners(reader, context);
  const perOwner = await Promise.all(
    owners.map(async (owner): Promise<readonly ProjectTaskItem[]> => {
      const tasks = await listConversationTasks(reader, owner.conversationId, context);
      return tasks.map((task) => {
        const overlaid =
          taskManager === undefined
            ? task
            : taskManager.overlayLastOutputAt(owner.conversationId, task);
        return owner.ticketId === undefined
          ? { ...overlaid }
          : { ...overlaid, ticketId: owner.ticketId };
      });
    }),
  );
  const all = perOwner.flat().sort((a, b) => a.startedAt - b.startedAt);
  return filterAndLimitTasks(all, options);
}

export async function readTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }> {
  const { conversationId, record } = await resolveTask(reader, owner, taskId, context);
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

export async function subscribeTaskOutput(
  reader: DocumentReader,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  listener: (chunk: string) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<(() => void) | undefined> {
  const { conversationId, record } = await resolveTask(reader, owner, taskId, context);
  return taskManager.subscribeOutput(conversationId, record.id, listener);
}

export async function subscribeTaskStream(
  source: TaskCommitSource,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  options?: OutputReadOptions,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TaskStream> {
  const { conversationId, record } = await resolveTask(source, owner, taskId, context);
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

function killOperations(harness: Harness): KillConversationTaskOperations {
  return {
    commit: (change, ctx) => harness.commit(change, ctx),
    snapshot: (token, convId, key, ctx) => harness.snapshot(token, convId, key, ctx),
    waitForTask: (id, ctx) => harness.waitForTask(id, ctx),
    abortTask: (id, ctx) => harness.abortTask(id, ctx),
    now: () => Date.now(),
  };
}

export async function killTask(
  harness: Harness,
  taskManager: TaskManager,
  owner: TaskOwner,
  taskId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<BackgroundTaskRecord> {
  const { label, conversationId, record } = await resolveTask(harness, owner, taskId, context);
  if (!isTaskActiveStatus(record.status)) {
    throw new ProjectError(
      "task_not_running",
      `Task ${record.id} on ${label} is not running (${record.status})`,
    );
  }
  const { record: updated } = await killConversationTask(
    taskManager,
    conversationId,
    record,
    "user",
    killOperations(harness),
    context,
  );
  if (updated === undefined) {
    throw new Error(`Task ${record.id} on ${label} disappeared after kill`);
  }
  return updated;
}

export async function killConversationTasks(
  harness: Harness,
  taskManager: TaskManager,
  conversationId: ConversationId,
  reason: TaskCancelReason,
  context: Context = BACKGROUND_CONTEXT,
): Promise<number> {
  const tasks = await listConversationTasks(harness, conversationId, context);
  const active = tasks.filter((task) => isTaskActiveStatus(task.status));
  await Promise.all(
    active.map((task) =>
      killConversationTask(
        taskManager,
        conversationId,
        task,
        reason,
        killOperations(harness),
        context,
      ),
    ),
  );
  return active.length;
}

export type ProjectTaskEvent = {
  readonly kind: "started" | "changed" | "ended";
  readonly task: ProjectTaskItem;
};

export type ProjectTaskWatch = {
  readonly tasks: readonly ProjectTaskItem[];
  stop(): void;
};

const projectTaskKey = (task: ProjectTaskItem) => `${task.ticketId ?? "router"}:${task.id}`;

export async function watchProjectTasks(
  harness: Harness,
  taskManager: TaskManager | undefined,
  listener: (event: ProjectTaskEvent) => void,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ProjectTaskWatch> {
  const read = async () =>
    new Map(
      (await listProjectTasks(harness, undefined, context, taskManager)).map((task) => [
        projectTaskKey(task),
        task,
      ]),
    );
  let known = await read();
  let stopped = false;
  const pass = new SerialPass(async () => {
    if (stopped) return;
    const next = await read();
    if (stopped) return;
    for (const [key, task] of next) {
      const previous = known.get(key);
      if (previous === undefined) {
        listener({ kind: isTaskActiveStatus(task.status) ? "started" : "ended", task });
      } else if (JSON.stringify(previous) !== JSON.stringify(task)) {
        const ended = isTaskActiveStatus(previous.status) && !isTaskActiveStatus(task.status);
        listener({ kind: ended ? "ended" : "changed", task });
      }
    }
    known = next;
  });
  const observation = harness.observeCommits({
    advance: (publication) => {
      if (
        publication.changes.some(
          (change) =>
            change.type === "document" &&
            (change.record.kind === TASK_RECORD_DOC_KIND ||
              change.record.kind === TicketsDoc.definition.kind),
        )
      ) {
        pass.request();
      }
    },
    end: () => undefined,
  });
  return {
    tasks: [...known.values()].sort((a, b) => a.startedAt - b.startedAt),
    stop: () => {
      stopped = true;
      observation.detach();
      pass.close();
    },
  };
}
