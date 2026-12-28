import assert from "node:assert/strict";
import { readFile, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { InputAssetDoc } from "@eevee/core";
import { apiError, withTestEngine } from "./helpers.ts";

const body = new Blob(["draft"]);
const input = () => ({
  name: "note.txt",
  size: body.size,
  mimeType: "text/plain",
  requestId: crypto.randomUUID(),
});

test("discard is scoped to one unbound upload and never reuses its receipt", async () => {
  await withTestEngine(
    async ({ client, home, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const other = await client.createProject({ workspaces: [home] });
      const request = input();
      const draft = await client.uploadAsset(id, request, body);
      const sent = await client.uploadAsset(id, input(), body);
      await client.sendRouterMessage(id, { text: "submitted", attachments: [sent] });
      assert.deepEqual(await client.projectAssetUsage(id), {
        boundCount: 1,
        boundBytes: body.size,
        unbound: [draft],
      });
      await assert.rejects(
        client.discardProjectAsset(other.project.id, draft.assetId),
        apiError(409),
      );
      await assert.rejects(client.discardProjectAsset(id, sent.assetId), apiError(409));
      const original = (key: string) => join(home, "projects", id, "assets", key, "original");
      await Promise.all([1, 2].map(() => client.discardProjectAsset(id, draft.assetId)));
      await assert.rejects(readFile(original(draft.assetId)), { code: "ENOENT" });
      assert.equal(await readFile(original(sent.assetId), "utf8"), "draft");
      await assert.rejects(
        client.uploadAsset(id, request, body),
        apiError(422, "idempotency_mismatch"),
      );
      await assert.rejects(
        client.sendRouterMessage(id, { text: "stale draft", attachments: [draft] }),
      );
      assert.deepEqual((await client.projectAssetUsage(id)).unbound, []);
    },
    { userHomeDir: null, responseFactory: () => fauxAssistantMessage("ok") },
  );
});

test("a committed discard blocks binding and retries across each interrupted file operation", async () => {
  await withTestEngine(
    async ({ engine, client, home, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      for (const stage of ["claimed", "unlinked", "removed"]) {
        const draft = await client.uploadAsset(id, input(), body);
        const folder = join(home, "projects", id, "assets", draft.assetId);
        await lease.handle.harness.commit(async (tx) => {
          const doc = await tx.doc(InputAssetDoc, draft.assetId, null);
          doc.status = "discarding";
        }, BACKGROUND_CONTEXT);
        await assert.rejects(
          client.sendRouterMessage(id, { text: "late send", attachments: [draft] }),
          apiError(404),
        );
        if (stage !== "claimed") await unlink(join(folder, "original"));
        if (stage === "removed") await rmdir(folder);
        await client.discardProjectAsset(id, draft.assetId);
        assert.equal(
          (await lease.handle.harness.snapshot(InputAssetDoc, draft.assetId, BACKGROUND_CONTEXT))
            ?.status,
          "discarded",
        );
      }
    },
    { userHomeDir: null },
  );
});

test("concurrent submission and discard cannot both win", async () => {
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const draft = await client.uploadAsset(id, input(), body);
      const [sent, discarded] = await Promise.allSettled([
        client.sendRouterMessage(id, { text: "race", attachments: [draft] }),
        client.discardProjectAsset(id, draft.assetId),
      ]);
      assert.notEqual(sent.status, discarded.status);
      const usage = await client.projectAssetUsage(id);
      assert.deepEqual(usage.unbound, []);
      if (sent.status === "fulfilled") {
        assert.equal(usage.boundCount, 1);
        assert.equal(
          await readFile(await engine.projects.assets.resolve(id, draft), "utf8"),
          "draft",
        );
      } else {
        assert.equal(usage.boundCount, 0);
        await assert.rejects(engine.projects.assets.resolve(id, draft));
      }
    },
    { userHomeDir: null, responseFactory: () => fauxAssistantMessage("ok") },
  );
});

test("discard checks the digest and preserves unexpected contents", async () => {
  await withTestEngine(
    async ({ client, dir, home }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const draft = await client.uploadAsset(id, input(), body);
      const folder = join(home, "projects", id, "assets", draft.assetId);
      const path = join(folder, "original");
      await writeFile(path, "other");
      await assert.rejects(client.discardProjectAsset(id, draft.assetId));
      assert.equal(await readFile(path, "utf8"), "other");
      await writeFile(path, "draft");
      await writeFile(join(folder, "unknown"), "keep");
      await assert.rejects(client.discardProjectAsset(id, draft.assetId));
      assert.deepEqual((await client.projectAssetUsage(id)).unbound, []);
      assert.equal(await readFile(join(folder, "unknown"), "utf8"), "keep");
      await unlink(join(folder, "unknown"));
      const outside = join(dir, "outside");
      await rename(folder, outside);
      await symlink(outside, folder, "junction");
      await assert.rejects(client.discardProjectAsset(id, draft.assetId), apiError(404));
      assert.deepEqual((await client.projectAssetUsage(id)).unbound, []);
      assert.equal(await readFile(join(outside, "original"), "utf8"), "draft");
    },
    { userHomeDir: null },
  );
});
