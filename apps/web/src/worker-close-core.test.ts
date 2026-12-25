import assert from "node:assert/strict";
import { test } from "node:test";
import { BackgroundTaskId, type CloseWorkerResponse, TicketId } from "@eevee/protocol";
import { closeDialogAfterResult, startCloseConfirmation } from "./worker-close-core.ts";

const ticket = {
  id: TicketId.from(1),
  content: "# T",
  workers: [],
  activeTasks: 1,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
};

test("Board close flow always pre-confirms before ordinary close, only shows stop-tasks choice after background_tasks_active refusal", () => {
  assert.deepEqual(startCloseConfirmation(), { step: "confirm_close" });

  const plainClosed: CloseWorkerResponse = { closed: true, ticket };
  assert.deepEqual(closeDialogAfterResult(plainClosed), { step: "idle" });

  const refused: CloseWorkerResponse = {
    closed: false,
    reason: "background_tasks_active",
    tasks: [{ id: BackgroundTaskId.from(7), status: "running", command: "echo long" }],
    ticket,
  };
  assert.deepEqual(closeDialogAfterResult(refused), {
    step: "confirm_stop_tasks",
    tasks: refused.tasks,
  });
});
