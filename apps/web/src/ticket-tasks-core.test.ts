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
  affectedStopWorkers,
  groupTicketTasks,
  stopImpactChanged,
  stopScopeTasks,
  ticketStopRequestFor,
  ticketTaskKey,
  ticketTaskOwner,
} from "./ticket-tasks-core.ts";

function worker(
  conversationId: number,
  n: number,
  status: TicketWorker["status"] = "running",
  title = `Work ${n}`,
): TicketWorker {
  return {
    round: 1,
    id: WorkerId.from(conversationId),
    status,
    title,
    cwd: "/work",
    startedAt: n * 100,
  };
}

function ticket(workers: TicketWorker[], revision = 7): Ticket {
  return {
    id: TicketId.from(1),
    title: "Current work",
    body: "",
    todos: [],
    specVersion: 1,
    round: 1,
    acceptances: [],
    status: "open",
    workers,
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
    revision,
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
  assert.deepEqual(stopScopeTasks(all, TicketId.from(1), { id: WorkerId.from(22) }), [second]);
  assert.notEqual(ticketTaskKey(first), ticketTaskKey(second));
  const [owned] = stopScopeTasks(all, TicketId.from(1), { id: WorkerId.from(22) });
  assert.ok(owned);
  assert.deepEqual(ticketTaskOwner(owned.ticketId, owned), {
    kind: "ticket",
    ticketId: TicketId.from(1),
    workerId: WorkerId.from(22),
  });
});

test("service groups use current Worker titles without dropping an unlisted owner", () => {
  const current = ticket([worker(11, 1), worker(22, 2)]);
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

test("stop requests target the selected Worker run, or the whole Ticket without a target", () => {
  const selected = worker(11, 3);
  const other = worker(22, 4);
  const current = ticket([selected, other]);
  assert.deepEqual(ticketStopRequestFor(current, selected), {
    status: "stopped",
    workerId: WorkerId.from(11),
  });
  assert.deepEqual(affectedStopWorkers(current, selected), [selected]);
  assert.deepEqual(ticketStopRequestFor(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
});

test("whole-Ticket impact includes active executors and detached services from finished runs", () => {
  const running = worker(11, 1);
  const stopping = worker(22, 2, "stopping");
  const delivered = worker(33, 3, "replied");
  const current = { ...ticket([running, stopping, delivered]), activeTasks: 1 };
  assert.deepEqual(affectedStopWorkers(current), [running, stopping, delivered]);
  assert.deepEqual(
    stopScopeTasks([task("task-5", 33, { detached: true })], current.id).map(
      (item) => item.workerId,
    ),
    ["w-33"],
  );
});

test("confirmation rejects newly added relevant work but ignores revision-only changes", () => {
  const selected = worker(11, 1);
  const other = worker(22, 2);
  const current = ticket([selected, other]);
  const before = { ticket: current, tasks: [task("task-1", 11)] };
  const revisionOnly = { ticket: { ...current, revision: 8 }, tasks: before.tasks };
  assert.equal(stopImpactChanged(before, revisionOnly, selected), false);
  assert.equal(stopImpactChanged(before, revisionOnly), false);

  const withSelectedTask = { ...revisionOnly, tasks: [...before.tasks, task("task-2", 11)] };
  assert.equal(stopImpactChanged(before, withSelectedTask, selected), true);
  assert.equal(stopImpactChanged(before, withSelectedTask), true);

  const withOtherTask = { ...revisionOnly, tasks: [...before.tasks, task("task-2", 22)] };
  assert.equal(stopImpactChanged(before, withOtherTask, selected), false);
  assert.equal(stopImpactChanged(before, withOtherTask), true);

  const withOtherTicketTask = {
    ...revisionOnly,
    tasks: [...before.tasks, task("task-2", 11, { ticketId: TicketId.from(2) })],
  };
  assert.equal(stopImpactChanged(before, withOtherTicketTask), false);
});

test("confirmation detects executor, run, ownership, and task lifecycle drift", () => {
  const selected = worker(11, 1);
  const current = ticket([selected]);
  const before = { ticket: current, tasks: [task("task-1", 11)] };
  const addedWorker = {
    ...before,
    ticket: ticket([selected, worker(22, 2)], 8),
  };
  assert.equal(stopImpactChanged(before, addedWorker), true);
  assert.equal(stopImpactChanged(before, addedWorker, selected), false);
  const waiting = { ...before, ticket: ticket([{ ...selected, status: "waiting" }], 8) };
  assert.equal(stopImpactChanged(before, waiting, selected), false);

  const replacement = { ...before, ticket: ticket([worker(99, 9)], 8) };
  assert.equal(stopImpactChanged(before, replacement, selected), true);

  const ended = { ...before, tasks: [] };
  assert.equal(stopImpactChanged(before, ended, selected), true);
  const changedOwner = {
    ...before,
    tasks: [task("task-1", 22)],
  };
  assert.equal(stopImpactChanged(before, changedOwner, selected), true);
  const changedService = {
    ...before,
    tasks: [task("task-1", 11, { detached: true })],
  };
  assert.equal(stopImpactChanged(before, changedService, selected), true);

  const serviceOnly = {
    ticket: { ...ticket([worker(33, 3, "replied")]), activeTasks: 1 },
    tasks: [task("task-5", 33, { detached: true })],
  };
  const alreadyStopping = {
    ...serviceOnly,
    ticket: { ...serviceOnly.ticket, status: "stopped" as const, revision: 8 },
  };
  assert.equal(stopImpactChanged(serviceOnly, alreadyStopping), true);
});
