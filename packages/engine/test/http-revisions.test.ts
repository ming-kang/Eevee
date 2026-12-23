import assert from "node:assert/strict";
import { test } from "node:test";
import { API_PREFIX, ApiErrorSchema, parseWithSchema } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { createRouterWork, withTestEngine } from "./helpers.ts";

test("stopping and deleting a Ticket enforce the same revision preconditions", async () => {
  await withTestEngine(async ({ client, dir, url, engine }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    using work = await createRouterWork(engine, project.id);
    const { id } = await work.create({ title: "Before" });
    const path = `${url}${API_PREFIX}/projects/${project.id}/tickets/${id}`;
    const tag = (await fetch(path)).headers.get("etag");
    assert.equal(tag, '"r1"');
    const current = await work.update(id, { title: "After" });
    const stop = (tag: string, expectedRevision?: number) =>
      fetch(`${path}/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "If-Match": tag },
        body: JSON.stringify({ status: "stopped", allWorkers: true, expectedRevision }),
      });
    const remove = (tag: string) => fetch(path, { method: "DELETE", headers: { "If-Match": tag } });
    await assert.rejects(
      client.deleteTicket(project.id, id, { expectedRevision: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof EeveeApiError);
        assert.equal(error.status, 409);
        assert.equal(error.error.code, "revision_conflict");
        assert.equal(error.error.currentRevision, current.revision);
        assert.deepEqual(error.error.current, current);
        return true;
      },
    );
    for (const request of [stop, remove]) {
      const stale = await request(tag);
      assert.equal(stale.status, 409);
      const conflict = parseWithSchema(ApiErrorSchema, await stale.json());
      assert.equal(conflict.currentRevision, current.revision);
      assert.deepEqual(conflict.current, current);
      for (const invalid of ['"r0"', '"r01"', '"r-1"', '"r9007199254740992"']) {
        assert.equal((await request(invalid)).status, 400, invalid);
      }
    }
    for (const expectedRevision of [-1, 0, 1.5]) {
      await assert.rejects(
        client.deleteTicket(project.id, id, { expectedRevision }),
        (error: unknown) => error instanceof EeveeApiError && error.status === 400,
      );
    }
    assert.equal((await stop('"r2"', 1)).status, 400);
    assert.deepEqual((await client.getTicket(project.id, id)).ticket, current);
    const responses = await Promise.all([stop('"r2"', 2), stop('"r2"', 2)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(responses.find((response) => response.ok)?.headers.get("etag"), '"r3"');
    assert.equal((await remove('"r3"')).status, 200);
  });
});
