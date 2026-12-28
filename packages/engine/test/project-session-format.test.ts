import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineDocFamily,
  Harness,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { API_PREFIX, type ProjectId } from "@eevee/protocol";
import { projectPaths } from "../src/data-dir.ts";
import { Engine } from "../src/engine.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { withTempDir } from "./helpers.ts";

const LegacyTicketDoc = defineDocFamily<{ ticket?: JsonObject }, null>({
  kind: "eevee.ticket",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

async function fileDigest(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

test("Engine refuses legacy Ticket records with a clear preservation error and leaves the original file unchanged", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const workspace = join(dir, "ws");
    await mkdir(workspace, { recursive: true });
    const first = await Engine.open({ dataDir: dir, env: { EEVEE_HOME: home }, userHomeDir: null });
    const summary = await first.projects.create({ workspaces: [workspace], title: "Legacy" });
    const id: ProjectId = summary.id;
    let ticketId = "";
    {
      using lease = await first.acquireProject(id);
      const created = await lease.handle.router.work.create({
        content: "# Legacy design\n\nKeep the original text.",
      });
      ticketId = created.id;
      await lease.handle.settled();
    }
    await first.close();

    const sessionDb = projectPaths(first.layout, id).sessionDb;
    const storage = await openNodeSqliteStorage(sessionDb);
    const harness = await Harness.open(
      storage,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    await harness.commit(async (tx) => {
      const doc = await tx.doc(LegacyTicketDoc, ticketId, null);
      const current = doc.ticket as JsonObject;
      const legacy: JsonObject = {
        id: current.id as string,
        content: current.content as string,
        workers: [],
        createdAt: current.createdAt as number,
        updatedAt: current.updatedAt as number,
      };
      (doc as { ticket?: JsonObject }).ticket = legacy;
    }, BACKGROUND_CONTEXT);
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT);

    const digestBefore = await fileDigest(sessionDb);
    const engine = await Engine.open({
      dataDir: dir,
      env: { EEVEE_HOME: home },
      userHomeDir: null,
    });
    const http = await startEngineHttpServer(engine, { port: 0 });
    try {
      await engine.recoverProjects();
      await assert.rejects(engine.acquireProject(id), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: string }).code, "project_data_unsupported");
        assert.match(error.message, /Unsupported Ticket data format/);
        assert.match(error.message, new RegExp(`Ticket ${ticketId}`));
        assert.match(error.message, /workerIds, createdAt|revision/);
        assert.match(error.message, /Preserve the original project files/);
        return true;
      });
      assert.equal(engine.isProjectOpen(id), false);

      const response = await fetch(
        `${http.url}${API_PREFIX}/projects/${id}/tickets/${encodeURIComponent(ticketId)}`,
      );
      assert.equal(response.status, 422);
      const body = (await response.json()) as {
        code: string;
        message: string;
        detail?: string;
      };
      assert.equal(body.code, "project_data_unsupported");
      assert.match(body.message, new RegExp(`Ticket ${ticketId}`));
      assert.match(body.message, /Preserve the original project files/);
      assert.match(body.detail ?? "", new RegExp(`Ticket ${ticketId}`));

      assert.equal(await fileDigest(sessionDb), digestBefore);
      assert.ok(engine.projects.list().projects.some((project) => project.id === id));

      await engine.projects.delete(id);
      assert.equal(
        engine.projects.list().projects.some((project) => project.id === id),
        false,
      );
    } finally {
      await http.close().catch(() => undefined);
      await engine.close().catch(() => undefined);
    }
  });
});
