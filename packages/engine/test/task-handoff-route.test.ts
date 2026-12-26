import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BackgroundTaskId,
  CodedError,
  type ProjectId,
  type TaskOwner,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { createEeveeClient, EeveeApiError } from "@eevee/protocol/client";
import type { Engine } from "../src/engine.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { TEST_PROJECT_ID } from "./helpers.ts";

test("POST task handoff routes call project.backgroundTasks.handoff for Router and Worker owners and surface race errors", async () => {
  const taskId = BackgroundTaskId.from(42);
  const calls: { owner: TaskOwner; taskId: BackgroundTaskId }[] = [];
  let failure: CodedError | undefined;
  const handoff = async (owner: TaskOwner, id: BackgroundTaskId) => {
    calls.push({ owner, taskId: id });
    if (failure) throw failure;
    return {
      id,
      command: "echo handoff",
      status: "running",
      startedAt: 123,
    };
  };
  const backgroundTasks = { handoff };
  const engine = {
    withProject: async (_projectId: ProjectId, run: (project: unknown) => unknown) =>
      run({ backgroundTasks }),
  } as unknown as Engine;

  const server = await startEngineHttpServer(engine, { port: 0, webDistDir: false });
  try {
    const client = createEeveeClient({ baseUrl: server.url });
    const router: TaskOwner = { kind: "router" };
    const worker: TaskOwner = {
      kind: "ticket",
      ticketId: TicketId.from(5),
      workerId: WorkerId.from(8),
    };

    const routerResult = await client.handoffTask(TEST_PROJECT_ID, router, taskId);
    assert.equal(routerResult.task.id, taskId);
    assert.equal(routerResult.task.status, "running");
    const workerResult = await client.handoffTask(TEST_PROJECT_ID, worker, taskId);
    assert.equal(workerResult.task.id, taskId);
    assert.deepEqual(calls, [
      { owner: router, taskId },
      { owner: worker, taskId },
    ]);

    failure = new CodedError("task_not_running", "Task already handed off");
    await assert.rejects(
      client.handoffTask(TEST_PROJECT_ID, router, taskId),
      (error: unknown) =>
        error instanceof EeveeApiError &&
        error.status === 409 &&
        error.error.code === "task_not_running",
    );
    failure = new CodedError("task_not_found", "Unknown task");
    await assert.rejects(
      client.handoffTask(TEST_PROJECT_ID, worker, taskId),
      (error: unknown) =>
        error instanceof EeveeApiError &&
        error.status === 404 &&
        error.error.code === "task_not_found",
    );
    failure = undefined;

    for (const path of [
      `/api/projects/${TEST_PROJECT_ID}/router/tasks/${taskId}/handoff`,
      `/api/projects/${TEST_PROJECT_ID}/tickets/t-5/workers/w-8/tasks/${taskId}/handoff`,
    ]) {
      const response = await fetch(`${server.url}${path}`, { method: "GET" });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
    }
  } finally {
    await server.close();
  }
});
