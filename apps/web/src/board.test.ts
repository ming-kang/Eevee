import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket, Worker } from "@eevee/protocol";
import { activeBoardWork, resolveBoardSelection, workerNoticeSelection } from "./board.ts";

const ticket: Ticket = {
  assignmentGeneration: 0,
  id: "tk-demo0001",
  title: "Verify exports",
  body: "Compare against the reference.",
  progress: "Checking dates",
  status: "open",
  workerId: "worker-2",
  createdAt: 1,
  updatedAt: 3,
  revision: 1,
};
const worker: Worker = {
  id: "worker-2",
  conversationId: 2,
  ticketId: ticket.id,
  status: "running",
  cwd: "/",
  createdAt: 1,
  updatedAt: 2,
};

test("a ticket selection follows its current linked worker without losing ticket context", () => {
  const selection = { kind: "ticket", id: ticket.id } as const;
  assert.deepEqual(resolveBoardSelection(selection, [ticket], [worker]), { ticket, worker });
  assert.deepEqual(resolveBoardSelection(selection, [ticket], []), { ticket, worker: undefined });
  assert.equal(resolveBoardSelection(selection, [], [worker]), undefined);
});

test("a worker notice opens its linked ticket, or the worker when no ticket exists", () => {
  assert.deepEqual(workerNoticeSelection(worker.id, [ticket], [worker]), {
    kind: "ticket",
    id: ticket.id,
  });
  assert.deepEqual(workerNoticeSelection(worker.id, [ticket], []), {
    kind: "ticket",
    id: ticket.id,
  });
  assert.deepEqual(workerNoticeSelection(worker.id, [], [worker]), {
    kind: "worker",
    id: worker.id,
  });
  assert.equal(workerNoticeSelection("worker-missing", [ticket], [worker]), undefined);
});

test("the Router strip counts running and stopping workers and opens the latest active ticket", () => {
  const older = { ...ticket, id: "tk-demo0002", workerId: "worker-3", updatedAt: 2 };
  const stopping: Worker = { ...worker, id: "worker-3", status: "stopping", ticketId: older.id };
  const finished: Worker = { ...worker, id: "worker-4", status: "finished" };
  assert.deepEqual(activeBoardWork([older, ticket], [stopping, worker, finished]), {
    count: 2,
    selection: { kind: "ticket", id: ticket.id },
    title: ticket.title,
    progress: ticket.progress,
  });
  assert.equal(activeBoardWork([ticket], [finished]), undefined);
});

test("the Router strip opens a worker directly when its ticket is missing", () => {
  const activity = activeBoardWork([], [worker]);
  assert.ok(activity);
  assert.equal(activity.count, 1);
  assert.deepEqual(resolveBoardSelection(activity.selection, [], [worker]), {
    ticket: undefined,
    worker,
  });
});
