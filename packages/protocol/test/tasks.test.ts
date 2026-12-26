import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createEeveeClient, taskLogPath } from "../src/client.ts";
import {
  BackgroundTaskId,
  ListProjectTasksQuerySchema,
  ProjectId,
  TicketId,
  WorkerId,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

test("project task queries accept an optional Ticket scope", () => {
  ok(ListProjectTasksQuerySchema, {});
  ok(ListProjectTasksQuerySchema, { status: "active", limit: 100 });
  ok(ListProjectTasksQuerySchema, { status: "active", limit: 10, ticketId: TicketId.from(17) });
  bad(ListProjectTasksQuerySchema, { ticketId: "worker-1" });
  bad(ListProjectTasksQuerySchema, { ticketId: "" });
  bad(ListProjectTasksQuerySchema, { status: "active", ticketId: "tk-short" });
  bad(ListProjectTasksQuerySchema, { limit: 0 });
});

test("listProjectTasks sends the Ticket scope in the project tasks query", async () => {
  const requested: string[] = [];
  const client = createEeveeClient({
    baseUrl: "http://engine.test",
    fetch: async (input) => {
      requested.push(String(input));
      return new Response(JSON.stringify({ tasks: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479");
  await client.listProjectTasks(projectId, {
    status: "active",
    limit: 5,
    ticketId: TicketId.from(17),
  });
  await client.listProjectTasks(projectId, { status: "active" });

  assert.deepEqual(requested, [
    `http://engine.test/api/projects/${projectId}/tasks?status=active&limit=5&ticketId=t-17`,
    `http://engine.test/api/projects/${projectId}/tasks?status=active`,
  ]);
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
