import type { ProjectTaskItem, Ticket, TicketId, TicketWorker, WorkerId } from "@eevee/protocol";
import type { TaskOwner } from "@eevee/protocol/client";
import { isActiveTask } from "./worker-tasks-core.ts";

type OwnedTask = ProjectTaskItem & { ticketId: TicketId; workerId: WorkerId };

export type TicketTaskGroup = {
  readonly workerId: WorkerId;
  readonly worker?: TicketWorker;
  readonly tasks: readonly ProjectTaskItem[];
};

export function activeTicketTasks(
  tasks: readonly ProjectTaskItem[],
  ticketId: TicketId,
): OwnedTask[] {
  return tasks.filter(
    (task): task is OwnedTask =>
      !!task.workerId && task.ticketId === ticketId && isActiveTask(task),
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
