import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createEeveeClient, taskLogPath } from "../src/client.ts";
import {
  BackgroundTaskId,
  ListTasksQuerySchema,
  ProjectId,
  TicketId,
  WorkerId,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

test("task queries accept a status and a bounded limit", () => {
  ok(ListTasksQuerySchema, {});
  ok(ListTasksQuerySchema, { status: "active", limit: 100 });
  bad(ListTasksQuerySchema, { limit: 0 });
});

test("handoffTask posts to the Router and Worker handoff routes and parses the task", async () => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const record = {
    id: BackgroundTaskId.from(7),
    command: "sleep 5",
    status: "running",
    startedAt: 100,
  };
  const client = createEeveeClient({
    baseUrl: "http://engine.test",
    fetch: async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        path: new URL(String(input)).pathname,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({ task: record });
    },
  });
  const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479");
  const taskId = record.id;
  const router = { kind: "router" } as const;
  const worker = {
    kind: "worker",
    ticketId: TicketId.from(3),
    workerId: WorkerId.from(9),
  } as const;

  assert.deepEqual(await client.handoffTask(projectId, router, taskId), { task: record });
  assert.deepEqual(await client.handoffTask(projectId, worker, taskId), { task: record });
  assert.deepEqual(calls, [
    {
      method: "POST",
      path: `/api/projects/${projectId}/router/tasks/${taskId}/handoff`,
      body: undefined,
    },
    {
      method: "POST",
      path: `/api/projects/${projectId}/tickets/t-3/workers/w-9/tasks/${taskId}/handoff`,
      body: undefined,
    },
  ]);
});

test("task routes and log URLs share AgentRef worker addressing", async () => {
  const requested: string[] = [];
  const client = createEeveeClient({
    baseUrl: "http://engine.test",
    fetch: async (input) => {
      requested.push(String(input));
      return Response.json({ tasks: [] });
    },
  });
  const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479");
  const ref = {
    kind: "worker" as const,
    ticketId: TicketId.from(3),
    workerId: WorkerId.from(9),
  };
  const taskId = BackgroundTaskId.from(7);

  await client.listTasks(projectId, ref, { status: "active", limit: 4 });

  assert.deepEqual(requested, [
    `http://engine.test/api/projects/${projectId}/tickets/t-3/workers/w-9/tasks?status=active&limit=4`,
  ]);
  assert.equal(
    taskLogPath(projectId, ref, taskId),
    `/projects/${projectId}/tickets/t-3/workers/w-9/tasks/${taskId}/log`,
  );
  assert.equal(
    taskLogPath(projectId, { kind: "router" }, taskId),
    `/projects/${projectId}/router/tasks/${taskId}/log`,
  );
});
