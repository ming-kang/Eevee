import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createEeveeClient } from "../src/client.ts";
import { ListProjectTasksQuerySchema } from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

test("project task queries accept an optional Ticket scope", () => {
  ok(ListProjectTasksQuerySchema, {});
  ok(ListProjectTasksQuerySchema, { status: "active", limit: 100 });
  ok(ListProjectTasksQuerySchema, { status: "active", limit: 10, ticketId: "tk-0a1b2c3d" });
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

  await client.listProjectTasks("demo", {
    status: "active",
    limit: 5,
    ticketId: "tk-0a1b2c3d",
  });
  await client.listProjectTasks("demo", { status: "active" });

  assert.deepEqual(requested, [
    "http://engine.test/api/projects/demo/tasks?status=active&limit=5&ticketId=tk-0a1b2c3d",
    "http://engine.test/api/projects/demo/tasks?status=active",
  ]);
});
