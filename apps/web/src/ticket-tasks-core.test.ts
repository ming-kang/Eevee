import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectTaskItem, Ticket, TicketWorker } from "@eevee/protocol";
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
    conversationId,
    n,
    status,
    title,
    cwd: "/work",
    startedAt: n * 100,
    updatedAt: n * 100,
  };
}

function ticket(workers: TicketWorker[], revision = 7): Ticket {
  return {
    id: "tk-current",
    title: "Current work",
    body: "",
    todos: [],
    specVersion: 1,
    status: workers.some((item) => item.status === "running") ? "running" : "review",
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
    id,
    conversationId,
    ticketId: "tk-current",
    command: `run ${id}`,
    status: "running",
    startedAt: 100,
    ...overrides,
  };
}

test("active task reads retain exact Ticket and Worker scope, including duplicate task ids", () => {
  const first = task("task-1", 11);
  const second = task("task-1", 22, { startedAt: 200, detached: true });
  const otherTicket = task("task-1", 33, { ticketId: "tk-other" });
  const router = task("task-1", 1, { ticketId: undefined });
  const finished = task("task-2", 11, { status: "completed", endedAt: 300 });
  const all = [first, second, otherTicket, router, finished];
  assert.deepEqual(activeTicketTasks(all, "tk-current"), [first, second]);
  assert.deepEqual(stopScopeTasks(all, "tk-current", { conversationId: 22, n: 1 }), [second]);
  assert.notEqual(ticketTaskKey(first), ticketTaskKey(second));
  assert.deepEqual(ticketTaskOwner("tk-current", second), {
    kind: "ticket",
    ticketId: "tk-current",
    conversationId: 22,
  });
});

test("service groups use current Worker titles without dropping an unlisted owner", () => {
  const current = ticket([worker(11, 1), worker(22, 2)]);
  const groups = groupTicketTasks(
    [
      task("older", 11, { startedAt: 100 }),
      task("detached", 22, { startedAt: 300, detached: true }),
      task("newer", 11, { startedAt: 200 }),
      task("unknown", 44, { startedAt: 400 }),
    ],
    current,
  );
  assert.deepEqual(
    groups.map((group) => [
      group.conversationId,
      group.worker?.title,
      group.tasks.map((item) => item.id),
    ]),
    [
      [44, undefined, ["unknown"]],
      [22, "Work 2", ["detached"]],
      [11, "Work 1", ["newer", "older"]],
    ],
  );
});

test("single-Worker stops preserve the reviewed run and never retarget a replacement", () => {
  const selected = worker(11, 3);
  const other = worker(22, 4);
  const current = ticket([selected, other]);
  assert.deepEqual(ticketStopRequestFor(current, selected), {
    status: "stopped",
    conversationId: 11,
    run: 3,
  });
  assert.deepEqual(affectedStopWorkers(current, selected), [selected]);
  const replacement = worker(11, 5);
  assert.equal(ticketStopRequestFor(ticket([replacement, other]), selected), undefined);
  assert.deepEqual(ticketStopRequestFor(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
});

test("whole-Ticket impact includes active executors and detached services from finished runs", () => {
  const running = worker(11, 1);
  const stopping = worker(22, 2, "stopping");
  const delivered = worker(33, 3, "review");
  const current = { ...ticket([running, stopping, delivered]), activeTasks: 1 };
  assert.deepEqual(affectedStopWorkers(current), [running, stopping]);
  assert.deepEqual(
    stopScopeTasks([task("service", 33, { detached: true })], current.id).map(
      (item) => item.conversationId,
    ),
    [33],
  );
  assert.deepEqual(ticketStopRequestFor(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
});

test("confirmation rejects newly added relevant work but ignores revision-only changes", () => {
  const selected = worker(11, 1);
  const other = worker(22, 2);
  const current = ticket([selected, other]);
  const before = { ticket: current, tasks: [task("task-1", 11)] };
  const revisionOnly = { ticket: { ...current, revision: 8 }, tasks: before.tasks };
  assert.equal(stopImpactChanged(before, revisionOnly, selected), false);
  assert.equal(stopImpactChanged(before, revisionOnly), false);
  assert.equal(ticketStopRequestFor(revisionOnly.ticket)?.expectedRevision, 8);

  const withSelectedTask = { ...revisionOnly, tasks: [...before.tasks, task("task-2", 11)] };
  assert.equal(stopImpactChanged(before, withSelectedTask, selected), true);
  assert.equal(stopImpactChanged(before, withSelectedTask), true);

  const withOtherTask = { ...revisionOnly, tasks: [...before.tasks, task("task-2", 22)] };
  assert.equal(stopImpactChanged(before, withOtherTask, selected), false);
  assert.equal(stopImpactChanged(before, withOtherTask), true);

  const withOtherTicketTask = {
    ...revisionOnly,
    tasks: [...before.tasks, task("task-2", 11, { ticketId: "tk-other" })],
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

  const replacement = { ...before, ticket: ticket([worker(11, 9)], 8) };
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
    ticket: { ...ticket([worker(33, 3, "review")]), activeTasks: 1 },
    tasks: [task("service", 33, { detached: true })],
  };
  const alreadyStopping = {
    ...serviceOnly,
    ticket: { ...serviceOnly.ticket, status: "stopping" as const, revision: 8 },
  };
  assert.equal(stopImpactChanged(serviceOnly, alreadyStopping), true);
  assert.equal(ticketStopRequestFor(alreadyStopping.ticket), undefined);
});
