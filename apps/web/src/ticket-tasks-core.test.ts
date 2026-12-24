import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BackgroundTaskId,
  type ProjectTaskItem,
  type Ticket,
  TicketId,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import {
  activeTicketTasks,
  groupTicketTasks,
  ticketTaskKey,
  ticketTaskOwner,
} from "./ticket-tasks-core.ts";

function worker(conversationId: number, title: string): TicketWorker {
  return {
    id: WorkerId.from(conversationId),
    activity: "running",
    title,
    cwd: "/work",
    startedAt: conversationId * 10,
  };
}

function ticket(workers: TicketWorker[]): Ticket {
  return {
    id: TicketId.from(1),
    content: "# Current work",
    workers,
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function task(
  id: string,
  conversationId: number,
  overrides: Partial<ProjectTaskItem> = {},
): ProjectTaskItem {
  return {
    id: BackgroundTaskId.parse(id),
    workerId: WorkerId.from(conversationId),
    ticketId: TicketId.from(1),
    command: `run ${id}`,
    status: "running",
    startedAt: 100,
    ...overrides,
  };
}

test("active task reads retain exact Ticket and Worker scope, including duplicate task ids", () => {
  const first = task("task-1", 11);
  const second = task("task-1", 22, { startedAt: 200, detached: true });
  const otherTicket = task("task-1", 33, { ticketId: TicketId.from(2) });
  const router = task("task-1", 1, { ticketId: undefined, workerId: undefined });
  const missingOwner = task("task-10", 1, { workerId: undefined });
  const finished = task("task-2", 11, { status: "completed", endedAt: 300 });
  const all = [first, second, otherTicket, router, finished, missingOwner];
  assert.deepEqual(activeTicketTasks(all, TicketId.from(1)), [first, second]);
  assert.notEqual(ticketTaskKey(first), ticketTaskKey(second));
  assert.deepEqual(ticketTaskOwner(TicketId.from(1), { workerId: WorkerId.from(22) }), {
    kind: "ticket",
    ticketId: TicketId.from(1),
    workerId: WorkerId.from(22),
  });
});

test("service groups use current Worker titles without dropping an unlisted owner", () => {
  const current = ticket([worker(11, "Work 1"), worker(22, "Work 2")]);
  const groups = groupTicketTasks(
    [
      task("task-1", 11, { startedAt: 100 }),
      task("task-2", 22, { startedAt: 300, detached: true }),
      task("task-3", 11, { startedAt: 200 }),
      task("task-4", 44, { startedAt: 400 }),
    ],
    current,
  );
  assert.deepEqual(
    groups.map((group) => [
      group.workerId,
      group.worker?.title,
      group.tasks.map((item) => item.id),
    ]),
    [
      ["w-44", undefined, ["task-4"]],
      ["w-22", "Work 2", ["task-2"]],
      ["w-11", "Work 1", ["task-3", "task-1"]],
    ],
  );
});
