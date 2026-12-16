import type { ProjectTaskItem, Ticket, TicketWorker, UpdateTicketRequest } from "@eevee/protocol";
import type { TaskOwner } from "@eevee/protocol/client";
import { ticketStopRequest, workerStopRequest } from "./worker-targets.ts";
import { isActiveTask } from "./worker-tasks-core.ts";

export type TicketWorkerStopTarget = Pick<TicketWorker, "conversationId" | "n">;

export type TicketStopImpact = {
  readonly ticket: Ticket;
  readonly tasks: readonly ProjectTaskItem[];
};

export type TicketTaskGroup = {
  readonly conversationId: number;
  readonly worker?: TicketWorker;
  readonly tasks: readonly ProjectTaskItem[];
};

export function activeTicketTasks(
  tasks: readonly ProjectTaskItem[],
  ticketId: string,
): ProjectTaskItem[] {
  return tasks.filter((task) => task.ticketId === ticketId && isActiveTask(task));
}

export function stopScopeTasks(
  tasks: readonly ProjectTaskItem[],
  ticketId: string,
  target?: TicketWorkerStopTarget,
): ProjectTaskItem[] {
  return activeTicketTasks(tasks, ticketId).filter(
    (task) => target === undefined || task.conversationId === target.conversationId,
  );
}

export function ticketTaskKey(task: Pick<ProjectTaskItem, "conversationId" | "id">): string {
  return `${task.conversationId}:${task.id}`;
}

export function ticketTaskOwner(
  ticketId: string,
  task: Pick<ProjectTaskItem, "conversationId">,
): TaskOwner {
  return { kind: "ticket", ticketId, conversationId: task.conversationId };
}

export function groupTicketTasks(
  tasks: readonly ProjectTaskItem[],
  ticket: Pick<Ticket, "id" | "workers">,
): TicketTaskGroup[] {
  const ordered = activeTicketTasks(tasks, ticket.id).sort(
    (left, right) => right.startedAt - left.startedAt || left.conversationId - right.conversationId,
  );
  const groups = new Map<number, ProjectTaskItem[]>();
  for (const task of ordered) {
    const group = groups.get(task.conversationId);
    if (group) group.push(task);
    else groups.set(task.conversationId, [task]);
  }
  const workers = new Map(ticket.workers.map((worker) => [worker.conversationId, worker]));
  return [...groups].map(([conversationId, groupTasks]) => ({
    conversationId,
    ...(workers.has(conversationId) ? { worker: workers.get(conversationId) } : {}),
    tasks: groupTasks,
  }));
}

export function affectedStopWorkers(
  ticket: Ticket,
  target?: TicketWorkerStopTarget,
): TicketWorker[] {
  return ticket.workers.filter(
    (worker) =>
      (worker.status === "running" || worker.status === "stopping") &&
      (target === undefined ||
        (worker.conversationId === target.conversationId && worker.n === target.n)),
  );
}

export function ticketStopRequestFor(
  ticket: Ticket,
  target?: TicketWorkerStopTarget,
): UpdateTicketRequest | undefined {
  if (target === undefined) return ticketStopRequest(ticket);
  const current = ticket.workers.find((worker) => worker.conversationId === target.conversationId);
  if (current?.n !== target.n) return undefined;
  return workerStopRequest(ticket, { kind: "worker", conversationId: target.conversationId });
}

function comparableWorkers(ticket: Ticket, target?: TicketWorkerStopTarget) {
  return affectedStopWorkers(ticket, target).map((worker) => [
    worker.conversationId,
    worker.n,
    worker.title,
    worker.status,
  ]);
}

function comparableTasks(impact: TicketStopImpact, target?: TicketWorkerStopTarget) {
  return stopScopeTasks(impact.tasks, impact.ticket.id, target)
    .sort((left, right) => ticketTaskKey(left).localeCompare(ticketTaskKey(right)))
    .map((task) => [
      task.conversationId,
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
