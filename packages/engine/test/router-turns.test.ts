import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ResetEntry, UserEntry } from "@earendil-works/pi-durable";
import type { RouterHistoryEvent } from "@eevee/core";
import { API_PREFIX, annotationBlock } from "@eevee/protocol";
import { openRouterIndex } from "../src/router-index.ts";
import { apiError, withTestEngine } from "./helpers.ts";

test("turn windows use user ordinals across sparse entry ids, not event counts or timestamps", () => {
  const index = openRouterIndex(":memory:");
  try {
    const events: RouterHistoryEvent[] = [];
    for (let i = 0; i < 5000; i++) {
      const entryId = 10 + i * 100;
      const at = 5000 - i;
      events.push({ id: events.length, entryId, at, source: "user", text: `Question ${i}` });
      if (i % 2) {
        events.push({
          id: events.length,
          entryId: entryId + 1,
          at,
          source: "assistant",
          text: "Ok",
        });
      }
    }
    index.replaceTail(0, events, 500000);
    const middle = index.turns({ entryId: 250109, limit: 5 });
    assert.ok(middle);
    assert.equal(middle.total, 5000);
    assert.equal(middle.firstEntryId, 10);
    assert.equal(middle.focus, 2500);
    assert.equal(middle.start, 2498);
    assert.deepEqual(
      middle.events.map((event) => event.entryId),
      [249810, 249910, 250010, 250110, 250210],
    );
    assert.deepEqual(index.turns({ turn: 2500, limit: 5 }), middle);
    assert.equal(index.turns({ entryId: 1, limit: 1 })?.focus, 0);
    assert.equal(index.turns({ turn: 5000, limit: 41 })?.start, 4959);
    index.replaceTail(3, [], 500001);
    assert.equal(index.turns({ limit: 17 })?.total, 2);
    index.replaceTail(0, [], 500002, { reset: true, activity: [] });
    assert.equal(index.turns({ limit: 17 }), undefined);
  } finally {
    index.close();
  }
});

test("Router turns share the history cursor, keep anchors across compaction and forget them on reset", async () => {
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const { root, router } = lease.handle;
      const empty = await client.getRouterTurns(id);
      assert.equal(empty.conversationId, root.id);
      assert.equal(empty.total, 0);
      assert.equal(empty.focus, null);
      assert.equal(empty.firstEntryId, null);
      assert.deepEqual(empty.rows, []);
      for (const query of [
        { turn: 0, entryId: 1 },
        { turn: -1 },
        { entryId: 0 },
        { limit: 0 },
        { limit: 42 },
      ]) {
        await assert.rejects(client.getRouterTurns(id, query), apiError(400));
      }
      for (const query of ["turn=1&turn=2", "mode=user", "turn=1.5"]) {
        assert.equal(
          (await fetch(`${url}${API_PREFIX}/projects/${id}/router/turns?${query}`)).status,
          400,
        );
      }
      await router.send("First [image]");
      await root.waitForIdle(context);
      const first = await client.getRouterTurns(id);
      const [answer, user] = (await client.getRouterTree(id)).rows;
      assert.ok(answer && user);
      assert.equal(first.firstEntryId, user.entryId);
      assert.deepEqual(first.rows, [
        { turn: 0, at: user.at, entryId: user.entryId, preview: "First [image]", bodyLength: 13 },
      ]);
      await router.send("Next");
      await root.waitForIdle(context);
      const latest = await client.getRouterTurns(id, { limit: 1 });
      assert.equal(latest.total, 2);
      assert.equal(latest.focus, 1);
      assert.equal(latest.rows[0]?.preview, "Next");
      assert.ok(latest.through > first.through);
      assert.equal((await router.compact()).compacted, true);
      const earlier = await client.getRouterTurns(id, { entryId: answer.entryId, limit: 1 });
      assert.ok(earlier.through > latest.through);
      assert.equal(earlier.focus, 0);
      assert.deepEqual(earlier.rows, first.rows);
      await root.reset("After reset", context);
      await root.waitForIdle(context);
      const reset = await client.getRouterTurns(id);
      assert.notEqual(reset.firstEntryId, first.firstEntryId);
      assert.ok(reset.rows.every((row) => row.entryId > earlier.through));
    },
    { responseFactory: () => reply("Answer") },
  );
});

test("a cold index counts only turns after the last reset across sync pages", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const { id } = (await client.createProject({ workspaces: [dir] })).project;
    using lease = await engine.acquireProject(id);
    const { root, harness } = lease.handle;
    await harness.commit(async (tx) => {
      for (let i = 0; i < 300; i++) {
        if (i === 140) await tx.appendEntry(ResetEntry, root.id, {});
        await tx.appendEntry(UserEntry, root.id, {
          model: [{ role: "user", content: `Prompt ${i}`, timestamp: 1000 }],
        });
      }
    }, context);
    const latest = await client.getRouterTurns(id);
    assert.equal(latest.total, 160);
    assert.equal(latest.focus, 159);
    assert.equal(latest.rows.length, 17);
    assert.equal(latest.rows.at(-1)?.preview, "Prompt 299");
    const first = await client.getRouterTurns(id, { turn: 0, limit: 41 });
    assert.equal(first.rows.length, 41);
    assert.equal(first.rows[0]?.entryId, latest.firstEntryId);
    assert.equal(first.rows[0]?.preview, "Prompt 140");
    assert.equal(first.through, latest.through);
  });
});

test("turn length counts the author's raw text, not generated workspace references", async () => {
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id, workspaces } = await engine.projects.create({ workspaces: [dir] });
      const root = workspaces[0];
      assert.ok(root);
      await writeFile(join(dir, "note.txt"), "attachment contents");
      const attachments = [{ kind: "workspace" as const, workspace: root.key, path: "note.txt" }];
      await engine.projects.sendRouterMessage(id, { text: "**Hi**🙂", attachments });
      using lease = await engine.acquireProject(id);
      await lease.handle.root.waitForIdle(context);
      await engine.projects.sendRouterMessage(id, { text: "", attachments });
      await lease.handle.root.waitForIdle(context);
      const page = await client.getRouterTurns(id);
      assert.deepEqual(
        page.rows.map((row) => row.bodyLength),
        [7, 0],
      );
    },
    { responseFactory: () => reply("independent answer") },
  );
});

test("turn previews bound long messages and distinguish attachment counts from literal text", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const { id } = (await client.createProject({ workspaces: [dir] })).project;
    using lease = await engine.acquireProject(id);
    const { root, harness } = lease.handle;
    const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" } as const;
    await harness.commit(async (tx) => {
      for (const content of [
        [image, image],
        [image, { type: "text" as const, text: "[image]" }],
        annotationBlock([{ excerpt: "Original" }]),
        annotationBlock([{ excerpt: "Quoted", feedback: "Comment" }]),
        `${"a".repeat(158)}🙂${"z".repeat(1000)}`,
      ]) {
        await tx.appendEntry(UserEntry, root.id, {
          model: [{ role: "user", content, timestamp: 1000 }],
        });
      }
    }, context);
    const { rows } = await client.getRouterTurns(id, { turn: 0 });
    assert.deepEqual(
      rows.map((row) => row.bodyLength),
      [0, 7, 0, 7, 1159],
    );
    assert.deepEqual(
      rows.map(({ turn, preview, imageCount }) => [turn, preview, imageCount]),
      [
        [0, "", 2],
        [1, "[image]", 1],
        [2, "Original", undefined],
        [3, "Comment", undefined],
        [4, `${"a".repeat(158)}…`, undefined],
      ],
    );
  });
});
