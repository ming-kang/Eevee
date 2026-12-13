import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { InMemoryLeafStore } from "@eevee/memory";
import { MemorySummariesDoc, openProject } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("Dreamer summaries commit with their usage and survive a leaf table rebuild", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-dreamer-"));
  const router = fauxProvider({ provider: "router-faux", models: [{ id: "router" }] });
  const dreamer = fauxProvider({ provider: "dreamer-faux", models: [{ id: "dreamer" }] });
  const models = createModels();
  models.setProvider(router.provider);
  models.setProvider(dreamer.provider);
  const longReply = "我们决定使用 SQLite WAL，理由如下。".repeat(40);
  router.setResponses([fauxAssistantMessage(longReply), fauxAssistantMessage("好的。")]);
  dreamer.setResponses([fauxAssistantMessage("助手决定用 SQLite WAL。")]);
  const backing = new MemoryStorage();
  const storage = new Proxy(backing, {
    get(target, property) {
      if (property === "close") return async () => {};
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const config = createProjectConfigCell({
    title: "Dreamer",
    workspaces: [dir],
    modelSlots: {
      router: { provider: router.provider.id, modelId: "router" },
      worker: { provider: router.provider.id, modelId: "router" },
      dreamer: { provider: dreamer.provider.id, modelId: "dreamer" },
    },
  });
  try {
    const first = await openProject(storage, {
      projectId: "dreamer",
      config,
      models: () => models,
      memoryLeafStore: () => new InMemoryLeafStore(),
    });
    try {
      await first.router.send("用什么存储？");
      await first.root.waitForIdle(BACKGROUND_CONTEXT);
      await first.router.send("就这么定了。");
      await first.root.waitForIdle(BACKGROUND_CONTEXT);
      await until(async () => {
        const doc = await first.harness.snapshot(MemorySummariesDoc, BACKGROUND_CONTEXT);
        return doc?.summaries["1+1"] !== undefined;
      }, "leaf summary");
      const doc = await first.harness.snapshot(MemorySummariesDoc, BACKGROUND_CONTEXT);
      assert.equal(doc?.summaries["1+1"], "助手决定用 SQLite WAL。");
      assert.ok((doc?.usage[`${dreamer.provider.id}/dreamer`]?.totalTokens ?? 0) > 0);
      const report = await first.usageReport(BACKGROUND_CONTEXT);
      assert.ok(report.byRole.dreamer.totalTokens > 0);
      assert.deepEqual(
        { ...first.memory.status(), lastError: undefined },
        {
          ready: true,
          leafCount: 3,
          active: true,
          inFlight: 0,
          pending: 0,
          failed: 0,
          lastError: undefined,
        },
      );
    } finally {
      await first.close();
    }

    const second = await openProject(storage, {
      projectId: "dreamer",
      config,
      models: () => models,
      memoryLeafStore: () => new InMemoryLeafStore(),
    });
    try {
      const zoomed = await second.memory.zoom({ span: "0+2" });
      assert.equal(second.memory.status().leafCount, 3);
      assert.equal(zoomed.kind, "branch");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(dreamer.state.callCount, 1);
      const status = second.memory.status();
      assert.equal(status.pending, 0);
      assert.equal(status.failed, 0);
      const line =
        zoomed.kind === "branch"
          ? zoomed.nodes.map((node) => `${node.head} | ${node.text}`).join("\n")
          : "";
      assert.match(line, /1\+1 \S+ \S+ assistant \| 助手决定用 SQLite WAL。/);
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
