import assert from "node:assert/strict";
import { test } from "node:test";
import { API_PREFIX, ApiErrorSchema, parseWithSchema } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { createRouterWork, withTestEngine } from "./helpers.ts";

test("a conflict on unwritten notes reports revision zero without creating a note", async () => {
  await withTestEngine(async ({ client, dir }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    await assert.rejects(
      client.editNote(project.id, { text: "Stale", expectedRevision: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof EeveeApiError);
        assert.equal(error.status, 409);
        assert.equal(error.error.code, "conflict");
        assert.equal(error.error.currentRevision, 0);
        assert.deepEqual(error.error.current, { revision: 0 });
        return true;
      },
    );
  });
});

test("concurrent edits across note roots share one revision precondition", async () => {
  await withTestEngine(async ({ client, dir, url }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const path = `${url}${API_PREFIX}/projects/${project.id}/notes`;
    const tag = (await fetch(path)).headers.get("etag");
    assert.equal(tag, '"r0"');
    const edit = (root: string | null) =>
      fetch(path, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "If-Match": tag },
        body: JSON.stringify({ in: root, text: "First note" }),
      });
    const responses = await Promise.all([edit(null), edit("2024-02-29")]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(responses.find((response) => response.ok)?.headers.get("etag"), '"r1"');
    const root = await client.getNotes(project.id, null);
    const day = await client.getNotes(project.id, "2024-02-29");
    assert.equal(root.revision, 1);
    assert.equal(day.revision, 1);
    assert.equal(root.notes.length + day.notes.length, 1);
  });
});

test("stopping and deleting a Ticket enforce the same revision preconditions", async () => {
  await withTestEngine(async ({ client, dir, url, engine }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const work = await createRouterWork(engine, project.id);
    const { id } = await work.create({ title: "Before" });
    const path = `${url}${API_PREFIX}/projects/${project.id}/tickets/${id}`;
    const current = await work.update(id, { title: "After" });
    const stop = (tag: string, expectedRevision?: number) =>
      fetch(`${path}/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "If-Match": tag },
        body: JSON.stringify({ status: "stopped", allWorkers: true, expectedRevision }),
      });
    const remove = (tag: string) => fetch(path, { method: "DELETE", headers: { "If-Match": tag } });
    for (const request of [stop, remove]) {
      const stale = await request('"r1"');
      assert.equal(stale.status, 409);
      const conflict = parseWithSchema(ApiErrorSchema, await stale.json());
      assert.equal(conflict.currentRevision, current.revision);
      assert.deepEqual(conflict.current, current);
      assert.equal((await request('"r0"')).status, 400);
    }
    assert.equal((await stop('"r2"', 1)).status, 400);
    assert.deepEqual((await client.getTicket(project.id, id)).ticket, current);
    assert.equal((await stop('"r2"', 2)).status, 200);
    assert.equal((await remove('"r3"')).status, 200);
  });
});

test("notes reject invalid IDs, dates, cursors and revisions before writing", async () => {
  await withTestEngine(async ({ client, dir, url }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const path = `${url}${API_PREFIX}/projects/${project.id}/notes`;
    for (const suffix of [
      "/n-0",
      "/n-01/backlinks",
      "?date=",
      "?date=2026-02-29",
      "?date=2026-04-31",
      "?date=2024-02-29&date=2024-03-01",
      "?revision=0",
      "/search?cursor=-1",
      "/search?cursor=9007199254740992",
      "/search?todo=invalid",
      "/search?query=a&query=b",
    ]) {
      assert.equal((await fetch(path + suffix)).status, 400, suffix);
    }
    for (const input of [
      { id: "n-0" },
      { in: "2026-02-29" },
      { after: "n-01" },
      { expectedRevision: -1 },
      { expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { expectedRevision: 1 },
    ]) {
      const response = await fetch(path, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...(input.expectedRevision === 1 ? { "If-Match": '"r0"' } : {}),
        },
        body: JSON.stringify({ text: "Invalid", ...input }),
      });
      assert.equal(response.status, 400, JSON.stringify(input));
    }
    assert.equal((await client.getProjectState(project.id)).notesRevision, 0);
  });
});
