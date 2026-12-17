import assert from "node:assert/strict";
import { test } from "node:test";
import { EeveeApiError } from "@eevee/protocol/client";
import { createRouterWork, withTestEngine } from "./helpers.ts";

test("project task routes accept and validate the Ticket scope", async () => {
  await withTestEngine(async ({ client, dir, engine }) => {
    const projectId = (await client.createProject({ title: "Tasks", workspaces: [dir] })).project
      .id;
    const work = await createRouterWork(engine, projectId);
    const ticketId = (await work.create({ title: "Scoped" })).id;

    assert.deepEqual(await client.listProjectTasks(projectId, { status: "active", ticketId }), {
      tasks: [],
    });
    await assert.rejects(
      client.listProjectTasks(projectId, { ticketId: "not-a-ticket" }),
      (error: unknown) =>
        error instanceof EeveeApiError &&
        error.status === 400 &&
        error.error.code === "invalid_query",
    );
  });
});
