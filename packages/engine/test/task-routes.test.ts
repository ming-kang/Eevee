import assert from "node:assert/strict";
import { test } from "node:test";
import { EeveeApiError } from "@eevee/protocol/client";
import { withTestEngine } from "./helpers.ts";

test("project task routes accept and validate the Ticket scope", async () => {
  await withTestEngine(async ({ client, dir }) => {
    const projectId = (await client.createProject({ title: "Tasks", workspaces: [dir] })).project
      .id;
    const ticketId = (await client.createTicket(projectId, { title: "Scoped" })).ticket.id;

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
