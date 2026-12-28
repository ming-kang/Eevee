import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { routerInputData } from "@eevee/protocol";
import { dataDirLayout, projectPaths } from "../src/data-dir.ts";
import {
  apiError,
  interruptEngine,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

const owner = { kind: "router" } as const;
const pending = {
  requestId: "interrupted",
  name: "interrupted.txt",
  mimeType: "text/plain",
  size: 6,
};

function interruptSealedUpload(home: string) {
  const helpers = new URL("./helpers.ts", import.meta.url);
  interruptEngine(
    home,
    `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { startTestEngine } from ${JSON.stringify(helpers.href)};
    const { client } = await startTestEngine({ dataDir:process.env.EEVEE_HOME,dir:process.env.EEVEE_HOME,userHomeDir:null });
    const { projects:[{id}] } = await client.listProjects();
    const rename = fs.rename;
    fs.rename = async (from,to) => {
      if (String(from).endsWith("original.part")) process.exit(42);
      return rename(from,to);
    };
    syncBuiltinESMExports();
    await client.uploadAsset(id, ${JSON.stringify(pending)}, new Blob(["sealed"]));
  `,
  );
}

test("relocating HOME and a workspace together recovers a mark, return, task, credential and interrupted upload", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "before"),
      moved = join(dir, "after");
    const ws = join(dir, "source"),
      target = join(dir, "relocated");
    await mkdir(ws);
    await writeFile(join(ws, "notes.md"), "workspace content");
    const options = { dir, dataDir: home, userHomeDir: null, env: {} };
    const key = "offline-test-only";
    const project = await withTestEngine(
      async ({ client }) => {
        await client.createProvider({
          id: "offline",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:1/v1",
          models: [{ id: "test" }],
          credential: { key },
        });
        return (await client.createProject({ workspaces: [ws] })).project;
      },
      { ...options, faux: false },
    );
    const {
      id,
      workspaces: [root],
    } = project;
    assert.ok(root);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      if (last?.role === "user" && messageText(last) === "start task") {
        const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
        const command = `${node} -e 'console.log("persisted-output")'`;
        return fauxAssistantMessage([fauxToolCall("bash", { command, async: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "user" && messageText(last) === "hold") {
        entered.resolve();
        await release.promise;
      }
      return fauxAssistantMessage("ok");
    };
    const { task, entryId, draft, file } = await withTestEngine(
      async ({ client, engine }) => {
        using lease = await engine.acquireProject(id);
        await client.sendRouterMessage(id, { text: "start task" });
        await waitFor(
          async () => (await client.listTasks(id, owner)).tasks[0]?.status === "completed",
          "task completion",
        );
        await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
        const [task] = (await client.listTasks(id, owner)).tasks;
        assert.ok(task);
        const { entries } = await client.listAgentEntries(id, owner);
        const entryId = entries.find((e) => routerInputData(e)?.text === "start task")?.id;
        assert.ok(entryId);
        await client.markRouterMessage(id, { entryId, text: "review later" });
        const file = await client.uploadAsset(
          id,
          { requestId: "attached", name: "notes.md", mimeType: "text/plain", size: 8 },
          new Blob(["imported"]),
        );
        const attachments = [
          { kind: "workspace" as const, workspace: root.key, path: "notes.md" },
          file,
        ];
        try {
          await client.sendRouterMessage(id, { text: "hold" });
          await entered.promise;
          const { submissionId } = await client.sendRouterMessage(id, {
            text: "edit me",
            mode: "followUp",
            attachments,
          });
          assert.ok(submissionId);
          await client.withdrawRouterInput(id, submissionId);
          return { task, entryId, draft: { id: submissionId, text: "edit me", attachments }, file };
        } finally {
          release.resolve();
          await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
        }
      },
      { ...options, responseFactory },
    );
    interruptSealedUpload(home);
    await rename(home, moved);
    await rename(ws, target);
    const { routerIndex } = projectPaths(dataDirLayout(moved), id);
    for (const suffix of ["", "-wal", "-shm"]) await rm(routerIndex + suffix, { force: true });
    await withTestEngine(
      async ({ client, engine }) => {
        const { project: current } = await client.updateProject(id, {
          workspaces: {
            revision: project.workspaceRevision,
            roots: [{ key: root.key, path: target }],
          },
        });
        assert.equal(current.workspaces[0]?.key, root.key);
        assert.equal((await engine.modelRuntime.models().getAuth("offline"))?.auth.apiKey, key);
        assert.equal(
          (await client.getRouterTree(id, { mode: "marked", query: "start task" })).rows[0]
            ?.entryId,
          entryId,
        );
        const log = await client.readTask(id, owner, task.id);
        assert.match(log.output.text, /persisted-output/);
        assert.ok(!log.task.logPath?.includes(home));
        const { assets } = engine.projects;
        const recovered = await assets.lookup(id, pending);
        assert.ok(recovered);
        assert.equal(await readFile(await assets.resolve(id, recovered), "utf8"), "sealed");
        assert.deepEqual(await client.projectAssetUsage(id), {
          boundCount: 1,
          boundBytes: file.size,
          unbound: [recovered],
        });
        await assert.rejects(client.discardProjectAsset(id, file.assetId), apiError(409));
        assert.deepEqual((await client.listRouterReturns(id)).restored, [draft]);
        const retry = {
          text: "revised",
          returnId: draft.id,
          requestId: "retry",
          attachments: draft.attachments,
        };
        const sent = await client.sendRouterMessage(id, retry);
        assert.deepEqual(await client.sendRouterMessage(id, retry), {
          ...sent,
          deduplicated: true,
        });
        assert.deepEqual((await client.listRouterReturns(id)).restored, []);
        await engine.withProject(id, ({ root }) => root.waitForIdle(BACKGROUND_CONTEXT));
        const { entries } = await client.listAgentEntries(id, owner);
        const revised = entries.filter((e) => routerInputData(e)?.text === "revised");
        assert.equal(revised.length, 1);
        assert.match(JSON.stringify(revised[0]?.model), /workspace content/);
        assert.match(JSON.stringify(revised[0]?.model), /imported/);
      },
      { ...options, dataDir: moved, responseFactory },
    );
  });
});
