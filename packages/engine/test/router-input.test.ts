import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import { extractContentText } from "@eevee/protocol";
import { withTestEngine } from "./helpers.ts";

function holdPreparation(handle: ProjectHandle) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = handle.router.send;
  handle.router.send = (prepare, context, options) => {
    handle.router.send = send;
    assert.ok(typeof prepare === "function");
    return send(
      async () => {
        entered.resolve();
        await release.promise;
        return prepare();
      },
      context,
      options,
    );
  };
  return { entered: entered.promise, release: release.resolve };
}

const options = { userHomeDir: null, responseFactory: () => fauxAssistantMessage("ok") };

test("Router admits slow inputs in order, independently per project, and replays before reading files", async () => {
  await withTestEngine(async ({ engine, dir }) => {
    const { projects } = engine;
    await mkdir(join(engine.layout.root, "prompts"), { recursive: true });
    await writeFile(join(engine.layout.root, "prompts", "first.md"), "First request");
    const { id } = await projects.create({ workspaces: [dir] });
    const other = await projects.create({ workspaces: [dir] });
    const handle = await engine.openProject(id);
    const gate = holdPreparation(handle);
    const first = projects.sendRouterMessage(id, {
      text: "/first",
      mode: "followUp",
      requestId: "first",
    });
    await gate.entered;
    const second = projects.sendRouterMessage(id, {
      text: "Second request",
      mode: "followUp",
      requestId: "second",
    });
    try {
      await projects.sendRouterMessage(other.id, { text: "Independent" });
    } finally {
      gate.release();
    }
    await Promise.all([first, second]);
    await handle.root.waitForIdle(BACKGROUND_CONTEXT);
    const { entries } = await projects.listRouterEntries(id, { order: "ascending", limit: 50 });
    assert.deepEqual(
      entries
        .filter((e) => e.kind === "pi.user")
        .map((e) => extractContentText(e.model?.[0]?.content)),
      ["First request", "Second request"],
    );
    const attachment = {
      text: "Read note",
      attachments: [{ kind: "workspace" as const, workspace: 0, path: "note.txt" }],
    };
    await assert.rejects(projects.sendRouterMessage(id, attachment), { status: 404 });
    await writeFile(join(dir, "note.txt"), "note");
    const request = { ...attachment, requestId: "read" };
    const [sent, replay] = await Promise.all([
      projects.sendRouterMessage(id, request),
      projects.sendRouterMessage(id, request),
    ]);
    assert.deepEqual(replay, { ...sent, deduplicated: true });
    await rm(join(dir, "note.txt"));
    assert.deepEqual(await projects.sendRouterMessage(id, request), replay);
    await assert.rejects(projects.sendRouterMessage(id, { ...request, text: "Different" }), {
      status: 422,
      code: "idempotency_mismatch",
    });
  }, options);
});

test("pause, restore and manual compaction cannot overtake an earlier input", async () => {
  await withTestEngine(async ({ engine, dir }) => {
    const { projects } = engine;
    const { id } = await projects.create({ workspaces: [dir] });
    const handle = await engine.openProject(id);
    const order: string[] = [];
    const gate = holdPreparation(handle);
    const { router, root } = handle;
    const admit = root.admit.bind(root);
    root.admit = (tx, submission) => {
      if (submission.type === "input") order.push("send");
      return admit(tx, submission);
    };
    const compact = root.compact.bind(root);
    root.compact = (...args) => {
      order.push("compact");
      return compact(...args);
    };
    const sent = projects.sendRouterMessage(id, { text: "First", requestId: "first" });
    await gate.entered;
    const pauseRouter = router.pause;
    router.pause = (...args) => {
      order.push("pause");
      return pauseRouter(...args);
    };
    const restoreInputs = router.restoreInputs;
    router.restoreInputs = (...args) => {
      order.push("restore");
      return restoreInputs(...args);
    };
    const pause = projects.pauseRouter(id);
    const restore = projects.restoreRouterInputs(id);
    const compaction = projects.compactRouter(id);
    gate.release();
    await Promise.all([sent, pause, restore, compaction]);
    assert.deepEqual(order, ["send", "pause", "restore", "compact"]);
  }, options);
});

test("manual compaction holds a lease but releases the input queue after admission", async () => {
  await withTestEngine(async ({ engine, dir }) => {
    const { projects } = engine;
    const { id } = await projects.create({ workspaces: [dir] });
    const { router } = await engine.openProject(id);
    const waiting = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    router.startCompaction = async () => async () => {
      waiting.resolve();
      await finish.promise;
      return { ok: true, compacted: true };
    };
    const result = projects.compactRouter(id);
    await waiting.promise;
    try {
      await projects.pauseRouter(id);
    } finally {
      finish.resolve();
    }
    assert.equal((await result).compacted, true);
  }, options);
});

test("late preparation cannot start work after project deletion or Engine shutdown", async () => {
  await withTestEngine(async ({ engine, foreground, dir }) => {
    for (const close of [false, true]) {
      const { id } = await engine.projects.create({ workspaces: [dir] });
      const gate = holdPreparation(await engine.openProject(id));
      const sent = engine.projects.sendRouterMessage(id, {
        text: "/skill:missing Late",
        requestId: "late",
      });
      await gate.entered;
      if (close) await foreground.close();
      else await engine.projects.delete(id);
      gate.release();
      await assert.rejects(sent, { code: close ? "engine_closed" : "project_not_found" });
      assert.equal(engine.isProjectOpen(id), false);
    }
  }, options);
});
