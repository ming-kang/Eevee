import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import { extractContentText } from "@eevee/protocol";
import { apiError, withTestEngine } from "./helpers.ts";

function holdPreparation(handle: ProjectHandle) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = handle.router.send;
  handle.router.send = (prepare, options) => {
    handle.router.send = send;
    assert.ok(typeof prepare === "function");
    return send(async () => {
      entered.resolve();
      await release.promise;
      return prepare();
    }, options);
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
    using lease = await engine.acquireProject(id);
    const { handle } = lease;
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
    const { entries } = await projects.listEntries(
      id,
      { kind: "router" },
      { order: "ascending", limit: 50 },
    );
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

test("stop and manual compaction cannot overtake an earlier input", async () => {
  await withTestEngine(async ({ engine, dir }) => {
    const { projects } = engine;
    const { id } = await projects.create({ workspaces: [dir] });
    using lease = await engine.acquireProject(id);
    const { handle } = lease;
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
    const restoreInputs = router.restoreInputs;
    router.restoreInputs = (...args) => {
      order.push("restore");
      return restoreInputs(...args);
    };
    const stop = projects.restoreRouterInputs(id);
    const compaction = projects.compactRouter(id, {});
    gate.release();
    await Promise.all([sent, stop, compaction]);
    assert.deepEqual(order, ["send", "restore", "compact"]);
  }, options);
});

test("manual compaction holds a lease but releases the input queue after admission", async () => {
  await withTestEngine(
    async ({ engine, dir }) => {
      const { projects } = engine;
      const { id } = await projects.create({ workspaces: [dir] });
      const lease = await engine.acquireProject(id);
      const { router } = lease.handle;
      const waiting = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      router.startCompaction = async () => async () => {
        waiting.resolve();
        await finish.promise;
        return { ok: true, compacted: true };
      };
      lease.release();
      const result = projects.compactRouter(id, {});
      await waiting.promise;
      try {
        await projects.restoreRouterInputs(id);
        await delay(150);
        assert.equal(engine.isProjectOpen(id), true);
      } finally {
        finish.resolve();
      }
      assert.equal((await result).compacted, true);
    },
    { ...options, projectIdleMs: 40 },
  );
});

test("late preparation cannot start work after project deletion or Engine shutdown", async () => {
  await withTestEngine(async ({ engine, foreground, dir }) => {
    for (const close of [false, true]) {
      const { id } = await engine.projects.create({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const gate = holdPreparation(lease.handle);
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

test("an edited message replaces the sent one, keeping its attachments and dropping it from search", async () => {
  const requests: string[] = [];
  await withTestEngine(
    async ({ engine, client, dir }) => {
      await mkdir(join(engine.layout.root, "prompts"), { recursive: true });
      await writeFile(join(engine.layout.root, "prompts", "tidy.md"), "Tidy up: $1");
      await writeFile(join(dir, "note.txt"), "note");
      const { project } = await client.createProject({ workspaces: [dir] });
      using lease = await engine.acquireProject(project.id);
      const { root } = lease.handle;
      const original = {
        text: "/tidy hedaer",
        attachments: [
          { kind: "workspace" as const, workspace: 0, path: "note.txt" },
          { kind: "inline" as const, name: "a.csv", mimeType: "text/csv", data: "YSxi" },
        ],
      };
      await client.sendRouterMessage(project.id, { ...original, requestId: "sent" });
      await root.waitForIdle(BACKGROUND_CONTEXT);
      const sent = (await client.listAgentEntries(project.id, { kind: "router" })).entries.find(
        (entry) => entry.kind === "pi.user",
      );
      assert.ok(sent);
      assert.deepEqual(await client.getRouterMessage(project.id, sent.id), original);

      const edit = { ...original, text: "/tidy header", requestId: "edit", replaces: sent.id };
      await client.sendRouterMessage(project.id, edit);
      await root.waitForIdle(BACKGROUND_CONTEXT);
      assert.match(requests.at(-1) ?? "", /Tidy up: header/);
      assert.doesNotMatch(requests.at(-1) ?? "", /hedaer/);
      const rows = async (query: string) =>
        (await client.getRouterTree(project.id, { query })).rows.length;
      assert.deepEqual([await rows("hedaer"), await rows("Tidy up: header")], [0, 1]);

      const { replaces: _, ...retried } = edit;
      assert.equal((await client.sendRouterMessage(project.id, retried)).deduplicated, true);
      await assert.rejects(
        client.sendRouterMessage(project.id, { text: "Again", replaces: sent.id }),
        apiError(409, "message_not_editable"),
      );
      await assert.rejects(client.getRouterMessage(project.id, 0), apiError(400));
    },
    {
      userHomeDir: null,
      responseFactory: (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("ok");
      },
    },
  );
});
