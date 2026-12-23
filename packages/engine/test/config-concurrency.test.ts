import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { McpTransport } from "@earendil-works/pi-mcp";
import { Engine } from "../src/engine.ts";
import { FakeMcpServer, mcpTool, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

function gatedMcpTransport(server: FakeMcpServer) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inner = server.createTransport();
  let isClosed = false;
  const transport: McpTransport = {
    start: () => inner.start(),
    onMessage: (fn) => inner.onMessage(fn),
    onError: (fn) => inner.onError(fn),
    onClose: (fn) => inner.onClose(fn),
    close: () => {
      isClosed = true;
      release.resolve();
      return inner.close();
    },
    send: async (message, options) => {
      if ("method" in message && message.method === "initialize") {
        entered.resolve();
        await release.promise;
        if (isClosed || options?.signal?.aborted) return;
      }
      return inner.send(message, options);
    },
  };
  return { entered: entered.promise, release: () => release.resolve(), transport };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

test("project MCP init does not block other projects, export, or same-project saves", async () => {
  await withTempDir(async (dir) => {
    const [wsA, wsB] = [join(dir, "ws-a"), join(dir, "ws-b")];
    await Promise.all([wsA, wsB].map((ws) => mkdir(ws, { recursive: true })));
    const gate = gatedMcpTransport(new FakeMcpServer([mcpTool("a_tool", "Tool A")]));
    const engine = await Engine.open({
      dataDir: join(dir, "home"),
      userHomeDir: null,
      projectIdleMs: 60,
      createMcpTransport: ({ entry }) => {
        assert.equal(entry.name, "slowa");
        return gate.transport;
      },
    });
    const pending: Promise<unknown>[] = [];
    try {
      await engine.settings.put({ backgroundAfterMs: 1234 });
      const a = await engine.projects.create({ workspaces: [wsA], title: "A" });
      const b = await engine.projects.create({ workspaces: [wsB], title: "B" });
      const opened = await Promise.all([a.id, b.id].map((id) => engine.acquireProject(id)));
      for (const lease of opened) lease.release();
      let aDone = false;
      const upsertA = engine
        .mcp(a.id)
        .upsertServer("slowa", { config: { command: "slow-a", exposure: "direct" } })
        .finally(() => {
          aDone = true;
        });
      pending.push(upsertA);
      await withTimeout(gate.entered, 2_000, "A MCP initialize");
      const stateA = engine.mcp(a.id).getState();
      assert.equal(Object.hasOwn(stateA.projectServers, "slowa"), true);
      assert.deepEqual([stateA.status[0]?.status, aDone], ["connecting", false]);

      const renameB = engine.projects.update(b.id, { title: "B2" });
      const exportCfg = engine.settings.exportConfig();
      pending.push(renameB, exportCfg);
      const bAndExport = Promise.all([renameB, exportCfg]);
      const [renamedB, exported] = await withTimeout(bAndExport, 1_500, "B rename and export");
      assert.deepEqual([renamedB.project.title, engine.projects.get(b.id).title], ["B2", "B2"]);
      assert.deepEqual([exported.settings, exported.mcpServers], [{ backgroundAfterMs: 1234 }, {}]);
      assert.equal(aDone, false);

      await waitFor(() => !engine.isProjectOpen(b.id), "independent project idle eviction");
      assert.equal(engine.isProjectOpen(a.id), true);
      const saveA1 = engine.projects.update(a.id, { title: "A1" });
      const saveA2 = engine.projects.update(a.id, { routerInstructions: "Second" });
      pending.push(saveA1, saveA2);
      await waitFor(
        () => engine.projects.get(a.id).routerInstructions === "Second",
        "A commits",
        1_500,
      );
      assert.equal(aDone, false);

      gate.release();
      const aAll = Promise.all([upsertA, saveA1, saveA2]);
      const [appliedA, r1, r2] = await withTimeout(aAll, 2_000, "A saves after release");
      const finalA = engine.projects.get(a.id);
      assert.deepEqual([aDone, appliedA.status[0]?.status], [true, "connected"]);
      assert.deepEqual([r1.project.title, r1.project.routerInstructions], ["A1", undefined]);
      assert.deepEqual([r2.project.title, r2.project.routerInstructions], ["A1", "Second"]);
      assert.deepEqual([finalA.title, finalA.routerInstructions], ["A1", "Second"]);
      using projectA = await engine.acquireProject(a.id);
      assert.equal(projectA.handle, opened[0]?.handle);
      const tools = (await projectA.handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
      assert.ok(tools.includes("mcp__slowa__a_tool"));
    } finally {
      gate.release();
      await Promise.allSettled(pending);
      await engine.close();
    }
  });
});

test("closing or deleting during MCP initialization cancels the wait without accessing a closed store", async () => {
  for (const close of [false, true]) {
    const gate = gatedMcpTransport(new FakeMcpServer([]));
    await withTestEngine(
      async ({ engine, dir }) => {
        const { id } = await engine.projects.create({ workspaces: [dir] });
        (await engine.acquireProject(id)).release();
        const saving = engine.mcp(id).upsertServer("held", { config: { command: "held" } });
        const rejected = assert.rejects(saving, {
          code: close ? "engine_closed" : "project_not_found",
        });
        try {
          await withTimeout(gate.entered, 3000, "pending MCP initialization");
          const stop = close ? engine.close() : engine.projects.delete(id);
          await withTimeout(Promise.all([stop, rejected]), 3000, "MCP shutdown");
        } finally {
          gate.release();
        }
        assert.equal(engine.isProjectOpen(id), false);
      },
      { createMcpTransport: () => gate.transport, userHomeDir: null },
    );
  }
});

test("superseding an MCP save cannot replace the earlier caller's committed servers", async () => {
  const gate = gatedMcpTransport(new FakeMcpServer([]));
  await withTestEngine(
    async ({ engine, dir }) => {
      const { id } = await engine.projects.create({ workspaces: [dir] });
      (await engine.acquireProject(id)).release();
      const mcp = engine.mcp(id);
      const first = mcp.upsertServer("slow", { config: { command: "slow" } });
      try {
        await withTimeout(gate.entered, 3_000, "first server");
        const second = mcp.deleteServer("slow");
        const [added, removed] = await withTimeout(
          Promise.all([first, second]),
          3_000,
          "superseded server",
        );
        assert.deepEqual(added.projectServers, { slow: { command: "slow" } });
        assert.deepEqual(removed.projectServers, {});
        assert.deepEqual(mcp.getState().projectServers, {});
      } finally {
        gate.release();
      }
    },
    { createMcpTransport: () => gate.transport, userHomeDir: null },
  );
});
