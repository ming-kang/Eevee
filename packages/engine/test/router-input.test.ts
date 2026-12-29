import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import { API_PREFIX, extractContentText, INPUT_ENTRY_KIND, routerInputData } from "@eevee/protocol";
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
    const { id, workspaces } = await projects.create({ workspaces: [dir] });
    const [root] = workspaces;
    assert.ok(root);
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
        .filter((e) => e.kind === INPUT_ENTRY_KIND)
        .map((e) => extractContentText(e.model?.[0]?.content)),
      ["First request", "Second request"],
    );
    assert.deepEqual(
      entries.flatMap((e) => routerInputData(e)?.text ?? []),
      ["/first", "Second request"],
    );
    assert.equal((await projects.listRouterReturns(id)).restored.length, 0);
    const attachment = {
      text: "Read note",
      attachments: [{ kind: "workspace" as const, workspace: root.key, path: "note.txt" }],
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

test("HTTP paste metadata persists and affects replay identity but never the model content", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    using lease = await engine.acquireProject(project.id);
    const firstPaste = "  one\r\n".repeat(300);
    const secondPaste = "二🧭\n\n  ".repeat(400);
    const pastes = [
      { name: "粘贴的文本", length: firstPaste.length },
      { name: "Pasted text", length: secondPaste.length },
    ];
    const text = ["Review these", firstPaste, secondPaste].join("\n\n");
    const input = { requestId: "with-pastes", text, pastes };
    const first = await client.sendRouterMessage(project.id, input);
    await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.deepEqual(await client.sendRouterMessage(project.id, input), {
      ...first,
      deduplicated: true,
    });
    await assert.rejects(
      client.sendRouterMessage(project.id, { ...input, pastes: pastes.slice(1) }),
      apiError(422, "idempotency_mismatch"),
    );
    await client.sendRouterMessage(project.id, { requestId: "plain", text });
    await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
    const { entries } = await client.listAgentEntries(project.id, { kind: "router" });
    const posted = entries.find((entry) => routerInputData(entry)?.requestId === input.requestId);
    const plain = entries.find((entry) => routerInputData(entry)?.requestId === "plain");
    assert.deepEqual(routerInputData(posted)?.pastes, pastes);
    assert.equal(routerInputData(posted)?.text, text);
    assert.equal(routerInputData(plain)?.text, text);
    assert.equal(routerInputData(plain)?.pastes, undefined);
    assert.equal(extractContentText(posted?.model?.[0]?.content), text);
    assert.deepEqual(posted?.model?.[0]?.content, plain?.model?.[0]?.content);
  }, options);
});

test("sent history rejects replaces payloads and has no edit-only message endpoint", async () => {
  await withTestEngine(async ({ client, dir, url }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const sentResponse = await client.sendRouterMessage(project.id, {
      text: "Original prompt",
      requestId: "sent",
    });
    const sent = (await client.listAgentEntries(project.id, { kind: "router" })).entries.find(
      (entry) => entry.kind === INPUT_ENTRY_KIND,
    );
    assert.ok(sent);
    const endpoint = `${url}${API_PREFIX}/projects/${project.id}/router/messages`;

    const readEdit = await fetch(`${endpoint}/${sent.id}`);
    assert.equal(readEdit.status, 404);
    assert.equal(((await readEdit.json()) as { code: string }).code, "route_not_found");
    const replace = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "REPLACED-PROMPT", replaces: sent.id, requestId: "edit" }),
    });
    assert.equal(replace.status, 400);
    assert.equal(((await replace.json()) as { code: string }).code, "invalid_request");

    assert.deepEqual(
      await client.sendRouterMessage(project.id, {
        text: "Original prompt",
        requestId: "sent",
      }),
      { ...sentResponse, deduplicated: true },
    );
    const entries = (await client.listAgentEntries(project.id, { kind: "router" })).entries;
    assert.equal(entries.filter((entry) => entry.kind === INPUT_ENTRY_KIND).length, 1);
    assert.doesNotMatch(JSON.stringify(entries), /REPLACED-PROMPT/);
    assert.equal(
      (await client.getRouterTree(project.id, { query: "Original prompt" })).rows.length,
      1,
    );
    assert.equal(
      (await client.getRouterTree(project.id, { query: "REPLACED-PROMPT" })).rows.length,
      0,
    );
  }, options);
});

test("queue withdrawal and stop restore original draft text and attachments without touching history", async () => {
  const started = Promise.withResolvers<void>();
  let calls = 0;
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { project } = await client.createProject({ workspaces: [dir] });
      const [workspace] = project.workspaces;
      assert.ok(workspace);
      const attachments = [
        { kind: "workspace" as const, workspace: workspace.key, path: "note.txt" },
        await client.uploadAsset(
          project.id,
          { requestId: "asset-1", name: "example.txt", mimeType: "text/plain", size: 3 },
          new Blob(["abc"]),
        ),
      ];
      await writeFile(join(dir, "note.txt"), "note");
      using lease = await engine.acquireProject(project.id);
      const { root } = lease.handle;
      await client.sendRouterMessage(project.id, { text: "First", requestId: "first" });
      await started.promise;

      const queued = await client.sendRouterMessage(project.id, {
        text: "/tidy hedaer",
        attachments,
        mode: "followUp",
        requestId: "queued",
      });
      assert.ok(queued.submissionId);
      assert.deepEqual(await client.withdrawRouterInput(project.id, queued.submissionId), {
        restored: [{ id: queued.submissionId, text: "/tidy hedaer", attachments }],
      });

      const second = await client.sendRouterMessage(project.id, {
        text: "/tidy second",
        attachments,
        mode: "followUp",
        requestId: "queued-2",
      });
      assert.ok(second.submissionId);
      assert.deepEqual(await client.stopRouter(project.id), {
        restored: [{ id: second.submissionId, text: "/tidy second", attachments }],
      });
      await root.waitForIdle(BACKGROUND_CONTEXT);

      const texts = () =>
        client
          .listAgentEntries(project.id, { kind: "router" }, { limit: 100 })
          .then(({ entries }) =>
            entries
              .filter((entry) => entry.kind === INPUT_ENTRY_KIND)
              .map((entry) => extractContentText(entry.model?.[0]?.content))
              .sort(),
          );
      assert.deepEqual(await texts(), ["First"]);

      const { restored } = await client.listRouterReturns(project.id);
      assert.deepEqual(
        restored.map((draft) => draft.id),
        [queued.submissionId, second.submissionId],
      );
      await client.dismissRouterReturn(project.id, queued.submissionId);
      await client.dismissRouterReturn(project.id, queued.submissionId);
      const resubmission = {
        text: "Tidy second",
        attachments,
        requestId: "after-stop",
        returnId: second.submissionId,
      };
      const sent = await client.sendRouterMessage(project.id, resubmission);
      assert.deepEqual(await client.sendRouterMessage(project.id, resubmission), {
        ...sent,
        deduplicated: true,
      });
      await assert.rejects(
        client.sendRouterMessage(project.id, { ...resubmission, requestId: "racing-tab" }),
      );
      assert.deepEqual(await client.listRouterReturns(project.id), { restored: [] });
      await root.waitForIdle(BACKGROUND_CONTEXT);
      const after = await texts();
      assert.equal(after.length, 2);
      assert.ok(after.includes("First") && after.some((text) => text.includes("Tidy second")));
    },
    {
      ...options,
      responseFactory: async (_, opts) => {
        calls += 1;
        if (calls > 1) return fauxAssistantMessage("After stop.");
        started.resolve();
        const signal = opts?.signal;
        if (signal && !signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    },
  );
});
