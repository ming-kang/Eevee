import assert from "node:assert/strict";
import { test } from "node:test";
import {
  API_PREFIX,
  ApiErrorSchema,
  type BackgroundTaskId,
  parseWithSchema,
  type WorkerId,
} from "@eevee/protocol";
import { apiError, createRouterWork, withTestEngine } from "./helpers.ts";

test("project task routes accept and validate the Ticket scope", async () => {
  await withTestEngine(async ({ client, dir, engine, url }) => {
    const projectId = (await client.createProject({ title: "Tasks", workspaces: [dir] })).project
      .id;
    using work = await createRouterWork(engine, projectId);
    const ticketId = (await work.create({ content: `# Scoped\n` })).id;

    assert.deepEqual(await client.listProjectTasks(projectId, { status: "active", ticketId }), {
      tasks: [],
    });
    const projects = `${url}${API_PREFIX}/projects`;
    const base = `${projects}/${projectId}`;
    for (const value of ["not-a-ticket", "w-1", "t-01", "t-1&ticketId=t-2"]) {
      const response = await fetch(`${base}/tasks?ticketId=${value}`);
      assert.equal(response.status, 400);
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_request");
    }
    for (const path of [
      `${projects}/missing`,
      `${base}/tickets/t-0`,
      `${base}/workers/1`,
      `${base}/tickets/${ticketId}/workers/1/entries`,
      `${base}/questions/q-01`,
      `${base}/router/tasks/task-01`,
      `${base}/tickets/${ticketId}/workers/w-1/tasks/task-1x`,
    ])
      assert.equal((await fetch(path)).status, 400, path);
    for (const error of [
      client
        .streamAgent(projectId, { kind: "worker", ticketId, workerId: "w-01" as WorkerId })
        .next(),
      client.streamTask(projectId, { kind: "router" }, "w-1" as BackgroundTaskId).next(),
    ])
      await assert.rejects(error, apiError(400, "invalid_request"));
    assert.equal((await fetch(`${base}/router/tasks/1/kill`, { method: "POST" })).status, 400);
    assert.equal((await fetch(`${base}/router/tasks/1/handoff`, { method: "POST" })).status, 400);
    assert.equal(
      (await fetch(`${base}/tickets/${ticketId}/workers/w-1/tasks/1/handoff`, { method: "POST" }))
        .status,
      400,
    );
  });
});
