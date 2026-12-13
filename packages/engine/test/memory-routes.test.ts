import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { EeveeApiError, EeveeClient } from "@eevee/protocol/client";
import { startForegroundEngine } from "../src/index.ts";

const MODEL_ID = "faux-1";

test("Router memory search and zoom serve leaves over HTTP and rebuild after deletion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-routes-"));
  try {
    const ws = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 1_000_000 }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            { type: "text", text: "Checking the notes first." },
            fauxToolCall("read", { path: "missing.md" }),
          ],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("We settle on SQLite WAL for storage."),
    ]);
    const start = () =>
      startForegroundEngine({
        dataDir: home,
        port: 0,
        models,
        defaultModelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      });

    let projectId: string;
    const first = await start();
    try {
      const client = new EeveeClient({ baseUrl: first.url });
      projectId = (await client.createProject({ workspaces: [ws], title: "Memory" })).project.id;
      const handle = await first.engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "Which storage should we use?" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      await client.sendRouterMessage(projectId, { text: "Thanks, go with WAL." });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const all = await client.searchProjectMemory(projectId, { order: "oldest" });
      assert.deepEqual(
        all.hits.map(({ leafId, source }) => [leafId, source]),
        [
          [0, "user"],
          [1, "assistant"],
          [2, "user"],
        ],
      );
      const wal = await client.searchProjectMemory(projectId, {
        query: "sqlite wal",
        sources: ["assistant", "user"],
      });
      assert.deepEqual(
        wal.hits.map((hit) => [
          hit.leafId,
          hit.snippet.slice(hit.matches[0]?.[0], hit.matches[0]?.[1]),
        ]),
        [[1, "SQLite"]],
      );

      const zoomed = await client.zoomProjectMemory(projectId, { span: "1", around: 1 });
      assert.equal(zoomed.kind, "leaf");
      if (zoomed.kind === "leaf") {
        assert.equal(
          zoomed.leaf.text,
          "Checking the notes first.\n\nWe settle on SQLite WAL for storage.",
        );
        assert.deepEqual(
          [...zoomed.before, ...zoomed.after].map((item) => item.leafId),
          [0, 2],
        );
      }
      const branch = await client.zoomProjectMemory(projectId, { span: "0+2" });
      assert.deepEqual(branch.kind === "branch" ? branch.nodes.map((node) => node.span) : [], [
        "0+1",
        "1+1",
      ]);

      for (const query of [{ span: "0+4" }, { span: "1+2" }])
        await assert.rejects(
          client.zoomProjectMemory(projectId, query),
          (error: unknown) => error instanceof EeveeApiError && error.status === 400,
        );
      await assert.rejects(
        client.searchProjectMemory(projectId, { since: "yesterday" }),
        (error: unknown) => error instanceof EeveeApiError && error.status === 400,
      );
      await assert.rejects(
        client.getProjectMemoryReply(projectId, 1),
        (error: unknown) => error instanceof EeveeApiError && error.status === 404,
      );
      const malformed = await fetch(
        `${first.url}/api/projects/${encodeURIComponent(projectId)}/memory/leaves/x/reply`,
      );
      assert.equal(malformed.status, 400);
    } finally {
      await first.close();
    }

    const projectsDir = join(home, "projects");
    const [storageId] = await readdir(projectsDir);
    await rm(join(projectsDir, storageId ?? "", "memory.sqlite"), { force: true });
    const second = await start();
    try {
      const client = new EeveeClient({ baseUrl: second.url });
      const rebuilt = await client.searchProjectMemory(projectId, { query: "WAL" });
      assert.deepEqual(
        rebuilt.hits.map((hit) => hit.leafId),
        [2, 1],
      );
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Router memory overview, frames, diagnostics and usage follow the Dreamer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-overview-"));
  const streams = new AbortController();
  try {
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });
    const router = fauxProvider({
      provider: "router-faux",
      models: [{ id: MODEL_ID, contextWindow: 1_000_000 }],
    });
    const dreamer = fauxProvider({ provider: "dreamer-faux", models: [{ id: "dreamer" }] });
    const models = createModels();
    models.setProvider(router.provider);
    models.setProvider(dreamer.provider);
    router.setResponses([
      fauxAssistantMessage(`We settle on SQLite WAL. ${"Reasoning follows here. ".repeat(100)}`),
      fauxAssistantMessage("Noted."),
    ]);
    dreamer.setResponses([
      fauxAssistantMessage("The assistant chose SQLite WAL."),
      fauxAssistantMessage(""),
    ]);
    const engine = await startForegroundEngine({
      dataDir: join(dir, "home"),
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: router.provider.id, modelId: MODEL_ID },
        worker: { provider: router.provider.id, modelId: MODEL_ID },
        dreamer: { provider: dreamer.provider.id, modelId: "dreamer" },
      },
    });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Overview" }))
        .project.id;
      const handle = await engine.engine.openProject(projectId);
      const frames: { leafCount: number; pendingCount: number; failedCount: number }[] = [];
      const watching = (async () => {
        for await (const event of client.streamProjectEvents(projectId, {
          signal: streams.signal,
        })) {
          if (event.type === "memory.updated") {
            const { type: _, ...counts } = event;
            frames.push(counts);
          }
        }
      })().catch(() => undefined);

      await client.sendRouterMessage(projectId, { text: "Which storage should we use?" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      await client.sendRouterMessage(projectId, {
        text: `Remember these details. ${"Detail worth keeping. ".repeat(100)}`,
      });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const deadline = Date.now() + 10_000;
      let overview = await client.getProjectMemoryOverview(projectId);
      while (overview.status.lastError === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        overview = await client.getProjectMemoryOverview(projectId);
      }
      assert.deepEqual(
        overview.nodes.map(({ span, state, form }) => [span, state, form]),
        [
          ["0+2", "ready", "concat"],
          ["2+1", "pending", undefined],
        ],
      );
      assert.match(overview.nodes[0]?.text ?? "", /The assistant chose SQLite WAL\./);
      assert.equal(overview.status.leafCount, 3);
      assert.equal(overview.status.pending, 1);
      assert.match(overview.status.lastError ?? "", /^2\+1: /);
      assert.ok(overview.usage.totalTokens > 0);
      assert.equal(overview.lastView, undefined);

      const settled = Date.now() + 5_000;
      while (frames.at(-1)?.pendingCount !== 1 && Date.now() < settled)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(frames.at(-1), { leafCount: 3, pendingCount: 1, failedCount: 0 });

      const diagnostics = await client.getDiagnostics();
      const memory = diagnostics.projects.find((project) => project.id === projectId)?.memory;
      assert.equal(memory?.leafCount, 3);
      assert.equal(memory?.active, true);
      const usage = await client.getProjectUsage(projectId);
      assert.ok((usage.byRole?.dreamer.totalTokens ?? 0) > 0);
      streams.abort();
      await watching;
    } finally {
      streams.abort();
      await engine.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
