import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BackgroundTaskId,
  type CloseWorkerResponse,
  type Ticket,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import {
  closeDialogAfterResult,
  closeWorkerAttempt,
  openWorkersOf,
  startCloseConfirmation,
} from "./worker-close-core.ts";

const workerId = WorkerId.from(3);
const ticket: Ticket = {
  id: TicketId.from(1),
  content: "# T",
  workers: [
    { id: workerId, title: "Build", cwd: "/work", activity: "idle", startedAt: 1 },
    {
      id: WorkerId.from(4),
      title: "Done",
      cwd: "/work",
      activity: "closed",
      startedAt: 1,
      closedAt: 20,
    },
  ],
  activeTasks: 1,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
};

test("Board close flow always pre-confirms before ordinary close, only shows stop-tasks choice after background_tasks_active refusal", async () => {
  assert.deepEqual(startCloseConfirmation(), { step: "confirm_close" });

  const plainClosed: CloseWorkerResponse = { closed: true, ticket };
  assert.deepEqual(closeDialogAfterResult(plainClosed), { step: "idle" });

  const refused: CloseWorkerResponse = {
    closed: false,
    reason: "background_tasks_active",
    tasks: [{ id: BackgroundTaskId.from(7), workerId, status: "running", command: "echo long" }],
    ticket,
  };
  assert.equal(refused.closed, false);
  assert.deepEqual(closeDialogAfterResult(refused), {
    step: "confirm_stop_tasks",
    tasks: refused.closed ? [] : refused.tasks,
  });

  const calls: (unknown | undefined)[] = [];
  const outcomes: CloseWorkerResponse[] = [refused, plainClosed];
  const close = async (options?: { readonly stopTasks?: boolean }) => {
    calls.push(options);
    const next = outcomes.shift();
    assert.ok(next);
    return next;
  };
  const first = await closeWorkerAttempt(close);
  assert.equal(first.closed, false);
  assert.deepEqual(calls, [undefined]);
  const second = await closeWorkerAttempt(close, true);
  assert.equal(second.closed, true);
  assert.deepEqual(second.dialog, { step: "idle" });
  assert.deepEqual(calls, [undefined, { stopTasks: true }]);
});

test("ticket close blockers list only open Workers and never imply a cascade", () => {
  const [openWorker, closedWorker] = ticket.workers;
  assert.ok(openWorker && closedWorker);
  assert.deepEqual(openWorkersOf(ticket), [openWorker]);
  assert.deepEqual(openWorkersOf({ workers: [closedWorker] }), []);
});
