import assert from "node:assert/strict";
import { test } from "node:test";
import { API_PREFIX, ApiErrorSchema, parseWithSchema } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { createRouterWork, withTestEngine } from "./helpers.ts";

const date = "2026-12-11";

test("a conflict on an unwritten Today page preserves revision zero and the empty page", async () => {
  await withTestEngine(async ({ client, dir }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const { page } = await client.getTodayPage(project.id, date);
    await assert.rejects(
      client.editTodayPage(project.id, date, { text: "Stale", expectedRevision: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof EeveeApiError);
        assert.equal(error.status, 409);
        assert.equal(error.error.code, "conflict");
        assert.equal(error.error.currentRevision, 0);
        assert.deepEqual(error.error.current, page);
        return true;
      },
    );
  });
});

test("an empty Today page's ETag permits exactly one first edit", async () => {
  await withTestEngine(async ({ client, dir, url }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const path = `${url}${API_PREFIX}/projects/${project.id}/today/${date}`;
    const tag = (await fetch(path)).headers.get("etag");
    assert.equal(tag, '"r0"');
    const edit = () =>
      fetch(path, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "If-Match": tag },
        body: JSON.stringify({ text: "First note" }),
      });
    const first = await edit();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("etag"), '"r1"');
    assert.equal((await edit()).status, 409);
    assert.equal((await client.getTodayPage(project.id, date)).page.nodes.length, 1);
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
