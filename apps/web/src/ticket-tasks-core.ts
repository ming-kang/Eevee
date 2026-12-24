import type {
  ProjectTaskItem,
  StopTicketRequest,
  Ticket,
  TicketId,
  TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import type { TaskOwner } from "@eevee/protocol/client";
import { ticketStopRequest, workerStopRequest } from "./worker-targets.ts";
import { isActiveTask } from "./worker-tasks-core.ts";

export type TicketWorkerStopTarget = Pick<TicketWorker, "id">;

export type TicketStopImpact = {
  readonly ticket: Ticket;
  readonly tasks: readonly ProjectTaskItem[];
};

export type TicketTaskGroup = {
  readonly workerId: WorkerId;
  readonly worker?: TicketWorker;
  readonly tasks: readonly ProjectTaskItem[];
};

type OwnedTask = ProjectTaskItem & { ticketId: TicketId; workerId: WorkerId };

export function activeTicketTasks(
  tasks: readonly ProjectTaskItem[],
  ticketId: TicketId,
): OwnedTask[] {
  return tasks.filter(
    (task): task is OwnedTask =>
      !!task.workerId && task.ticketId === ticketId && isActiveTask(task),
  );
}

export function stopScopeTasks(
  tasks: readonly ProjectTaskItem[],
  ticketId: TicketId,
  target?: TicketWorkerStopTarget,
): OwnedTask[] {
  return activeTicketTasks(tasks, ticketId).filter(
    (task) => target === undefined || task.workerId === target.id,
  );
}

export function ticketTaskKey(task: Pick<ProjectTaskItem, "workerId" | "id">): string {
  return `${task.workerId}:${task.id}`;
}

export function ticketTaskOwner(ticketId: TicketId, task: { workerId: WorkerId }): TaskOwner {
  return { kind: "ticket", ticketId, workerId: task.workerId };
}

export function groupTicketTasks(
  tasks: readonly ProjectTaskItem[],
  ticket: Pick<Ticket, "id" | "workers">,
): TicketTaskGroup[] {
  const ordered = activeTicketTasks(tasks, ticket.id).sort(
    (left, right) => right.startedAt - left.startedAt,
  );
  const groups = new Map<WorkerId, ProjectTaskItem[]>();
  for (const task of ordered) {
    const group = groups.get(task.workerId);
    if (group) group.push(task);
    else groups.set(task.workerId, [task]);
  }
  const workers = new Map(ticket.workers.map((worker) => [worker.id, worker]));
  return [...groups].map(([workerId, groupTasks]) => ({
    workerId,
    ...(workers.has(workerId) ? { worker: workers.get(workerId) } : {}),
    tasks: groupTasks,
  }));
}

export function affectedStopWorkers(
  ticket: Ticket,
  target?: TicketWorkerStopTarget,
): TicketWorker[] {
  return ticket.workers.filter(
    (worker) =>
      (worker.status === "running" ||
        worker.status === "stopping" ||
        worker.status === "review" ||
        worker.status === "blocked") &&
      (target === undefined || worker.id === target.id),
  );
}

export function ticketStopRequestFor(
  ticket: Ticket,
  target?: TicketWorkerStopTarget,
): StopTicketRequest | undefined {
  if (target === undefined) return ticketStopRequest(ticket);
  return workerStopRequest(ticket, target);
}

function comparableWorkers(ticket: Ticket, target?: TicketWorkerStopTarget) {
  return affectedStopWorkers(ticket, target).map((worker) => [
    worker.id,
    worker.title,
    worker.status,
  ]);
}

function comparableTasks(impact: TicketStopImpact, target?: TicketWorkerStopTarget) {
  return stopScopeTasks(impact.tasks, impact.ticket.id, target)
    .sort((left, right) => ticketTaskKey(left).localeCompare(ticketTaskKey(right)))
    .map((task) => [
      task.workerId,
      task.id,
      task.startedAt,
      task.command,
      task.status,
      task.detached === true,
    ]);
}

export function stopImpactChanged(
  previous: TicketStopImpact,
  next: TicketStopImpact,
  target?: TicketWorkerStopTarget,
): boolean {
  if (previous.ticket.id !== next.ticket.id) return true;
  const wasStoppable = ticketStopRequestFor(previous.ticket, target) !== undefined;
  const isStoppable = ticketStopRequestFor(next.ticket, target) !== undefined;
  return (
    wasStoppable !== isStoppable ||
    JSON.stringify(comparableWorkers(previous.ticket, target)) !==
      JSON.stringify(comparableWorkers(next.ticket, target)) ||
    JSON.stringify(comparableTasks(previous, target)) !==
      JSON.stringify(comparableTasks(next, target))
  );
}
