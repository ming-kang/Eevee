import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxProvider,
  fauxText,
  fauxToolCall,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import type { ProjectHandle } from "@eevee/core";
import { API_PREFIX, type ProjectId } from "@eevee/protocol";
import { projectPaths } from "../src/data-dir.ts";
import {
  apiError,
  lastMessage,
  MODEL_ID,
  messageText,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

async function talk(project: ProjectHandle, text: string) {
  await project.router.send(text);
  await project.root.waitForIdle(context);
}

test("calendar finds the first visible local entry across months, midnight and cold index pages", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const { id } = (await client.createProject({ workspaces: [dir] })).project;
    using lease = await engine.acquireProject(id);
    const { root, harness } = lease.handle;
    const at = (date: string) => new Date(date).getTime();
    const long = "资料段落 ".repeat(2400);
    await harness.commit(async (tx) => {
      await tx.appendEntry(UserEntry, root.id, {
        model: [
          { role: "user", content: "Previous month", timestamp: at("2024-02-29T23:59:59.999") },
        ],
      });
      await tx.appendEntry(AssistantEntry, root.id, {
        model: [reply("Midnight response", { timestamp: at("2024-03-01T00:00:00") })],
      });
      await tx.appendEntry(UserEntry, root.id, {
        model: [{ role: "user", content: "User later", timestamp: at("2024-03-01T01:00:00") }],
      });
      await tx.appendEntry(AssistantEntry, root.id, {
        model: [
          reply(
            [
              fauxToolCall("read", { path: "unrelated" }, { id: "first" }),
              fauxToolCall(
                "worker",
                {
                  action: "send",
                  workerId: "w-42",
                  message: `${long}深处标识 UniqueEnd ÉTÉ\nTOKEN=hidden-credential`,
                  profile: "hidden-profile",
                },
                { id: "second" },
              ),
            ],
            { timestamp: at("2024-03-10T00:00:00"), stopReason: "toolUse" },
          ),
        ],
      });
      await tx.appendEntry(AssistantEntry, root.id, {
        model: [reply("Daylight response", { timestamp: at("2024-03-11T00:00:00") })],
      });
      for (let i = 0; i < 140; i++)
        await tx.appendEntry(UserEntry, root.id, {
          model: [{ role: "user", content: `Later ${i}`, timestamp: at("2024-04-01T00:00:00") }],
        });
    }, context);
    const month = "2024-03";
    const latest = await client.getRouterTree(id);
    assert.ok(latest.older && latest.rows.every((row) => row.preview.startsWith("Later")));
    const days = (await client.getRouterCalendar(id, { month })).days;
    assert.deepEqual(
      days.map((day) => day.date),
      ["2024-03-01", "2024-03-11"],
    );
    const first = days[0];
    assert.ok(first);
    const located = await client.getRouterTree(id, { around: first.entryId, limit: 1 });
    assert.equal(located.rows[0]?.preview, "Midnight response");
    assert.ok(located.older && located.newer);
    assert.equal(
      (await client.getRouterCalendar(id, { month, source: "user" })).days[0]?.entryId,
      first.entryId + 1,
    );
    const all = { mode: "all" } as const;
    const complete = await client.getRouterCalendar(id, { month, ...all });
    assert.deepEqual(
      complete.days.map((day) => day.date),
      ["2024-03-01", "2024-03-10", "2024-03-11"],
    );
    const around = complete.days[1]?.entryId;
    assert.ok(around);
    const contextPage = await client.getRouterTree(id, { around, limit: 3 });
    const [later, tools, earlier] = contextPage.rows;
    assert.ok(earlier && tools && later);
    assert.equal(tools.source, "tool");
    assert.deepEqual(
      tools.tools?.map((tool) => tool.id),
      ["first", "second"],
    );
    assert.equal(earlier.text, "User later");
    const exact = await client.lookupRouterMessages(id, {
      entryIds: [
        earlier.entryId,
        tools.entryId,
        later.entryId,
        earlier.entryId,
        Number.MAX_SAFE_INTEGER,
      ],
    });
    assert.deepEqual(
      exact.rows.map((row) => row.entryId),
      [earlier.entryId, later.entryId],
    );
    assert.ok(exact.rows.every((row) => !row.text && !row.tools));
    assert.equal(later.text, "Daylight response");
    assert.deepEqual((await client.getRouterTree(id, { before: later.entryId, limit: 2 })).rows, [
      tools,
      earlier,
    ]);
    assert.deepEqual((await client.getRouterTree(id, { after: earlier.entryId, limit: 2 })).rows, [
      later,
      tools,
    ]);
    const filters = { ...all, source: "tool", query: "send 深处标识 uniqueend" } as const;
    assert.deepEqual((await client.getRouterCalendar(id, { month, ...filters })).days, [
      complete.days[1],
    ]);
    const result = await client.getRouterTree(id, { ...filters, date: "2024-03-10" });
    assert.equal(result.rows[0]?.toolCallId, "second");
    assert.match(result.rows[0]?.preview ?? "", /深处标识 UniqueEnd/);
    assert.doesNotMatch(JSON.stringify(result), /hidden-|unrelated/);
    for (const query of ["处", "深处", "ue", "é", "été"]) {
      const hit = await client.getRouterTree(id, { ...filters, query });
      assert.equal(hit.rows[0]?.toolCallId, "second", query);
    }
    for (const query of ["hidden-credential", "hidden-profile", "unrelated UniqueEnd"])
      assert.deepEqual((await client.getRouterTree(id, { ...all, query })).rows, []);
    assert.equal((await client.getRouterTree(id, { ...all, date: "2024-03-10" })).rows.length, 1);
    assert.equal((await client.getRouterTree(id, { date: "2024-03-10" })).rows.length, 0);
  });
});

test("message and image pages look up the real turn and apply filters before paging and calendar anchors", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const { id } = (await client.createProject({ workspaces: [dir] })).project;
    using lease = await engine.acquireProject(id);
    const { root, harness } = lease.handle;
    const timestamp = new Date(2024, 2, 2, 0, 0).getTime();
    const prompt = "What did the header look like?";
    await harness.commit(async (tx) => {
      await tx.appendEntry(UserEntry, root.id, {
        model: [{ role: "user", content: prompt, timestamp: timestamp - 1 }],
      });
      for (const name of ["before", "after"]) {
        await tx.appendEntry(AssistantEntry, root.id, {
          model: [
            reply(
              [
                fauxText(
                  `![Header](eevee:work/${name}.png) ${name === "after" ? "![Legacy](eevee:file/legacy.png) ![Query](eevee:work/q.png?workspace=work) " : ""}${"text ".repeat(80)}`,
                ),
                fauxToolCall("read", { path: "secret.txt" }, { id: name }),
              ],
              { timestamp, stopReason: "toolUse" },
            ),
          ],
        });
      }
      for (let i = 0; i < 135; i++)
        await tx.appendEntry(UserEntry, root.id, {
          model: [{ role: "user", content: `Other question ${i}`, timestamp }],
        });
    }, context);
    const month = "2024-03";
    const date = "2024-03-02";
    const images = { mode: "images", limit: 1 } as const;
    const page = await client.getRouterTree(id, images);
    const latest = page.rows[0];
    assert.ok(latest && page.older && !page.newer);
    assert.equal(latest.promptPreview, prompt);
    assert.equal(latest.hasMoreText, true);
    assert.equal(latest.text, undefined);
    assert.equal(latest.tools, undefined);
    assert.deepEqual(latest.imageRefs, [{ src: "eevee:work/after.png", alt: "Header" }]);
    const older = await client.getRouterTree(id, { ...images, before: latest.entryId });
    const first = older.rows[0];
    assert.ok(first && !older.older && older.newer);
    assert.equal(first.turnEntryId, latest.turnEntryId);
    assert.deepEqual((await client.getRouterTree(id, { ...images, after: first.entryId })).rows, [
      latest,
    ]);
    const messages = { mode: "messages" } as const;
    const [user] = (
      await client.getRouterTree(id, { ...messages, around: first.turnEntryId, limit: 1 })
    ).rows;
    assert.equal(user?.entryId, first.turnEntryId);
    assert.equal(user?.turnEntryId, user?.entryId);
    assert.equal(user?.preview, prompt);
    const replies = await client.getRouterTree(id, { ...messages, source: "assistant", date });
    assert.deepEqual(replies.rows, [latest, first]);
    assert.deepEqual((await client.getRouterTree(id, { ...images, source: "user" })).rows, []);
    const tools = { mode: "all", source: "tool" } as const;
    for (const filter of [images.mode, messages.mode] as const) {
      const days = (
        await client.getRouterCalendar(id, { mode: filter, month, source: "assistant" })
      ).days;
      assert.deepEqual(days, [{ date, entryId: latest.entryId }]);
    }
    assert.deepEqual((await client.getRouterCalendar(id, { ...tools, month })).days, [
      { date, entryId: latest.entryId },
    ]);
    assert.equal(
      (await client.getRouterCalendar(id, { month })).days.at(-1)?.entryId,
      first.entryId,
    );
    await client.markRouterMessage(id, { entryId: first.entryId, text: "bookmark" });
    const filters = {
      mode: "images",
      source: "assistant",
      query: "Header bookmark",
      marked: true,
    } as const;
    assert.deepEqual((await client.getRouterCalendar(id, { ...filters, month })).days, [
      { date, entryId: first.entryId },
    ]);
    const hit = await client.getRouterTree(id, {
      ...filters,
      date,
      around: first.entryId,
      limit: 1,
    });
    assert.equal(hit.rows[0]?.entryId, first.entryId);
    assert.equal(hit.rows[0]?.promptPreview, prompt);
    assert.ok(!hit.older && !hit.newer);
    const exact = await client.lookupRouterMessages(id, {
      entryIds: [first.entryId, latest.entryId],
    });
    assert.deepEqual(
      exact.rows.map((row) => row.entryId),
      [first.entryId, latest.entryId],
    );
    assert.ok(
      exact.rows.every(
        (row) =>
          row.hasMoreText && row.text === undefined && !row.tools && row.preview.length < 250,
      ),
    );
    assert.deepEqual(exact.rows[0]?.marks, hit.rows[0]?.marks);
    assert.deepEqual(exact.rows[1]?.imageRefs, latest.imageRefs);
  });
});

test("images retain project asset and workspace metadata without binary input or generated file tails", async () => {
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id, workspaces } = await engine.projects.create({ workspaces: [dir] });
      const ws = workspaces[0];
      assert.ok(ws);
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const bytes = Buffer.from(png, "base64");
      await writeFile(join(dir, "table.png"), bytes);
      const asset = await client.uploadAsset(
        id,
        { requestId: "view", name: "view.png", mimeType: "image/png", size: bytes.length },
        new Blob([bytes]),
      );
      using lease = await engine.acquireProject(id);
      await client.sendRouterMessage(id, {
        text: "Look",
        attachments: [asset, { kind: "workspace", workspace: ws.key, path: "table.png" }],
      });
      await lease.handle.root.waitForIdle(context);
      const page = await client.getRouterTree(id, {
        mode: "images",
        source: "user",
        query: "table.png",
      });
      assert.equal(page.rows.length, 1);
      const [row] = page.rows;
      assert.equal(row?.preview, "Look");
      assert.equal(row.imageCount, 2);
      assert.deepEqual(row.files?.[0], asset);
      assert.equal(row.files?.[1]?.kind, "workspace");
      assert.ok(!JSON.stringify(page).includes(png));
      assert.deepEqual((await client.lookupRouterMessages(id, { entryIds: [row.entryId] })).rows, [
        row,
      ]);
    },
    { responseFactory: () => reply("Done") },
  );
});

test("conditional marks serialize concurrent creates, reject stale writes and protect undo", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const { id } = (await client.createProject({ workspaces: [dir] })).project;
    using lease = await engine.acquireProject(id);
    const { root, harness } = lease.handle;
    await harness.commit(async (tx) => {
      const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" } as const;
      await tx.appendEntry(UserEntry, root.id, {
        model: [{ role: "user", content: [image], timestamp: 1000 }],
      });
      await tx.appendEntry(AssistantEntry, root.id, { model: [reply("Answer")] });
    }, context);
    for (const entryIds of [[], [0], [Number.MAX_SAFE_INTEGER + 1], Array(101).fill(1)])
      await assert.rejects(client.lookupRouterMessages(id, { entryIds }), apiError(400));
    const [answer, user] = (await client.getRouterTree(id)).rows;
    assert.ok(answer && user);
    const entryId = user.entryId;
    const lookup = async () =>
      (await client.lookupRouterMessages(id, { entryIds: [entryId] })).rows[0];
    assert.equal((await lookup())?.imageCount, 1);
    assert.equal((await lookup())?.preview, "");
    const conflict = apiError(409, "revision_conflict");
    const create = () => client.markRouterMessage(id, { entryId, expected: null });
    const settled = await Promise.allSettled([create(), create()]);
    const empty = { text: "", references: [] };
    const success = settled.find((result) => result.status === "fulfilled");
    assert.deepEqual(success?.value, { ok: true, marks: [{ author: "user", ...empty }] });
    assert.ok(conflict(settled.find((result) => result.status === "rejected")?.reason));
    const note = { text: "Saved", references: [answer.entryId] };
    const saved = await client.markRouterMessage(id, {
      entryId,
      expected: empty,
      ...note,
      text: " Saved ",
    });
    assert.deepEqual(saved.marks, [{ author: "user", ...note }]);
    await assert.rejects(
      client.markRouterMessage(id, { entryId, expected: empty, text: "Stale" }),
      conflict,
    );
    await assert.rejects(
      client.markRouterMessage(id, {
        entryId,
        expected: { ...note, references: [] },
        remove: true,
      }),
      conflict,
    );
    assert.deepEqual((await lookup())?.marks, saved.marks);
    assert.deepEqual(
      await client.markRouterMessage(id, { entryId, expected: note, remove: true }),
      { ok: true, marks: [] },
    );
    await assert.rejects(
      client.markRouterMessage(id, { entryId, expected: note, text: "Stale" }),
      conflict,
    );
    const restore = () => client.markRouterMessage(id, { entryId, expected: null, ...note });
    assert.deepEqual(await restore(), saved);
    await client.markRouterMessage(id, { entryId, expected: note, remove: true });
    await client.markRouterMessage(id, { entryId, text: "New" });
    await assert.rejects(restore(), conflict);
    assert.equal((await lookup())?.marks[0]?.text, "New");
  });
});

test("Tree and history share attributed marks but keep original messages and model input intact", async () => {
  const results: string[] = [];
  let target = "";
  let related = "";
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      results.push(messageText(last));
      return reply("Done.");
    }
    const action = last && messageText(last);
    if (!action || action === "Initial request") return reply("Original reply");
    const history = (input: Parameters<typeof fauxToolCall>[1]) =>
      reply([fauxToolCall("history", input)], { stopReason: "toolUse" });
    if (action === "mark")
      return history({ action, target, text: "Router explanation", references: [related] });
    if (action === "unmark") return history({ action, target });
    if (action === "browse") return history({ action, marked: true });
    if (action === "original")
      return reply([fauxToolCall("read", { path: target })], { stopReason: "toolUse" });
    return history({ action: "search", marked: true, query: "备忘" });
  };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await talk(project, "Initial request");
      const original = await project.root.context(context);
      const [answer, prompt] = (await client.getRouterTree(id)).rows;
      assert.ok(answer && prompt);
      target = `eevee:m-${answer.entryId}`;
      related = `eevee:m-${prompt.entryId}`;
      const entryId = answer.entryId;
      await client.markRouterMessage(id, { entryId });
      const marked = () => client.getRouterTree(id, { marked: true });
      assert.deepEqual((await marked()).rows[0]?.marks, [
        { author: "user", text: "", references: [] },
      ]);
      await client.markRouterMessage(id, {
        entryId,
        text: "  我的备忘  ",
        references: [entryId, prompt.entryId, prompt.entryId],
      });
      assert.deepEqual((await project.root.context(context)).messages, original.messages);
      await talk(project, "mark");
      assert.equal(results[0], `Marked ${target}.`);
      const both = (await marked()).rows;
      assert.equal(both.length, 1);
      assert.equal(both[0]?.preview, "Original reply");
      assert.deepEqual(both[0]?.marks, [
        { author: "user", text: "我的备忘", references: [prompt.entryId] },
        { author: "router", text: "Router explanation", references: [prompt.entryId] },
      ]);
      assert.deepEqual((await client.getRouterTree(id, { query: "EXPLANATION" })).rows, both);
      await talk(project, "recall");
      assert.match(
        results[1] ?? "",
        /Original reply[\s\S]*Mark by user.*我的备忘.*eevee:m-\d+[\s\S]*Mark by router.*Router explanation/,
      );
      const all = await client.getRouterTree(id, { mode: "all" });
      const call = all.rows.find((row) => row.source === "tool");
      assert.ok(call?.toolCallId);
      assert.match(call.preview, /^history\b/);
      assert.equal(call.tools?.length, 1);
      await assert.rejects(client.markRouterMessage(id, { entryId: call.entryId }), apiError(400));
      const mine = { text: "我的备忘", references: [prompt.entryId] };
      const removed = await client.markRouterMessage(id, { entryId, expected: mine, remove: true });
      assert.deepEqual(removed.marks, both[0]?.marks.slice(1));
      assert.deepEqual(
        (await client.lookupRouterMessages(id, { entryIds: [entryId, call.entryId] })).rows.map(
          (row) => row.marks,
        ),
        [removed.marks],
      );
      const restored = await client.markRouterMessage(id, { entryId, expected: null, ...mine });
      assert.deepEqual(restored.marks, both[0]?.marks);
      await talk(project, "browse");
      assert.match(results[2] ?? "", /1 events \(0 user, 0 replies\)/);
      await talk(project, "original");
      assert.equal(results[3], "Original reply");
      await talk(project, "unmark");
      assert.equal(results[4], `Unmarked ${target}.`);
      assert.deepEqual((await marked()).rows[0]?.marks, both[0]?.marks.slice(0, 1));
      await client.markRouterMessage(id, { entryId, remove: true });
      assert.deepEqual((await marked()).rows, []);
      assert.equal((await client.getRouterTree(id, { query: "我的备忘" })).rows.length, 0);
    },
    { responseFactory },
  );
});

test("browsing and bookmarking while a response is running neither interrupts nor restarts it", async () => {
  const running = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await project.router.send("Stay on this task");
      await running.promise;
      try {
        const [prompt] = (await client.getRouterTree(id)).rows;
        assert.ok(prompt);
        await client.markRouterMessage(id, { entryId: prompt.entryId });
        assert.equal(
          (await client.getRouterTree(id, { marked: true })).rows[0]?.entryId,
          prompt.entryId,
        );
      } finally {
        finish.resolve();
      }
      await project.root.waitForIdle(context);
      assert.equal(calls, 1);
      assert.deepEqual(
        (await client.getRouterTree(id)).rows.map((row) => row.preview),
        ["Finished", "Stay on this task"],
      );
    },
    {
      responseFactory: async () => {
        calls++;
        running.resolve();
        await finish.promise;
        return reply("Finished");
      },
    },
  );
});

test("mark targets and references stay stable through failed-turn retries and index rebuilds", async () => {
  await withTempDir(async (dir) => {
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    let step = 0;
    const responseFactory: FauxResponseFactory = () => {
      step += 1;
      if (step === 1)
        return reply(
          [fauxText("Checking before failure"), fauxToolCall("read", { path: "note.txt" })],
          {
            stopReason: "toolUse",
          },
        );
      if (step === 2)
        return reply("failed", { stopReason: "error", errorMessage: "fixture error" });
      return reply("Recovered answer");
    };
    const opts = { dir, faux, responseFactory };
    let path = "";
    let id: ProjectId;
    let keep = 0;
    let old = 0;
    await withTestEngine(async ({ client, engine }) => {
      id = (await client.createProject({ workspaces: [dir] })).project.id;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      path = projectPaths(engine.layout, id).routerIndex;
      await writeFile(join(dir, "note.txt"), "body");
      await talk(project, "Question");
      const rows = (await client.getRouterTree(id, { mode: "dialogue" })).rows;
      const answer = rows.find((row) => row.source === "assistant");
      const user = rows.find((row) => row.source === "user");
      assert.ok(answer && user);
      keep = user.entryId;
      old = answer.entryId;
      await client.markRouterMessage(id, { entryId: keep, text: "Keep", references: [old] });
      await client.markRouterMessage(id, { entryId: old, text: "Earlier reply" });

      await project.router.retry();
      await project.root.waitForIdle(context);
      const marked = (await client.getRouterTree(id, { marked: true })).rows;
      assert.deepEqual(
        marked.map((row) => row.entryId),
        [old, keep],
      );
      assert.deepEqual(marked[0]?.marks, [
        { author: "user", text: "Earlier reply", references: [] },
      ]);
      assert.deepEqual(marked[1]?.marks, [{ author: "user", text: "Keep", references: [old] }]);
      assert.ok(
        (await client.getRouterTree(id)).rows.some((row) => row.preview === "Recovered answer"),
      );
    }, opts);
    await rm(path);
    await withTestEngine(async ({ client }) => {
      const page = await client.getRouterTree(id, { marked: true });
      assert.deepEqual(
        page.rows.map((r) => r.entryId),
        [old, keep],
      );
      assert.deepEqual(page.rows[1]?.marks, [{ author: "user", text: "Keep", references: [old] }]);
      await client.markRouterMessage(id, { entryId: old, text: "Still valid" });
      await assert.rejects(
        client.markRouterMessage(id, { entryId: keep, references: [old - 1] }),
        apiError(400),
      );
    }, opts);
  });
});

test("Tree pages can change precision around the same entry, search outside a page and filter calendar dates", async () => {
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const id = (await client.createProject({ workspaces: [dir] })).project.id;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      for (const request of [`${"a".repeat(800)}独特片段`, "second", "third"])
        await talk(project, request);
      const user = await client.getRouterTree(id, { source: "user", limit: 2 });
      assert.deepEqual(
        user.rows.map((r) => r.preview),
        ["third", "second"],
      );
      const anchor = user.rows[1]?.entryId;
      assert.ok(anchor && user.older && !user.newer);
      const around = await client.getRouterTree(id, { around: anchor, limit: 3 });
      assert.equal(around.rows[1]?.entryId, anchor);
      assert.ok(around.older && around.newer);
      const earlier = await client.getRouterTree(id, { source: "user", before: anchor, limit: 2 });
      assert.equal(earlier.rows.length, 1);
      assert.ok(!earlier.older && earlier.newer);
      const later = await client.getRouterTree(id, {
        source: "user",
        after: earlier.rows[0]?.entryId,
        limit: 2,
      });
      assert.deepEqual(later, user);
      const hits = await client.getRouterTree(id, { query: "独特片段" });
      assert.match(hits.rows[0]?.preview ?? "", /独特片段/);
      const old = hits.rows[0];
      assert.ok(old);
      const time = new Date(old.at);
      const year = String(time.getFullYear());
      const month = `${year}-${String(time.getMonth() + 1).padStart(2, "0")}`;
      const date = `${month}-${String(time.getDate()).padStart(2, "0")}`;
      await client.markRouterMessage(id, { entryId: old.entryId, text: "Bookmark" });
      const filters = { marked: true, source: "user", query: "独特片段 Bookmark" } as const;
      const calendar = await client.getRouterCalendar(id, { month, ...filters });
      assert.deepEqual(calendar, {
        conversationId: hits.conversationId,
        days: [{ date, entryId: old.entryId }],
      });
      assert.deepEqual(
        (await client.getRouterCalendar(id, { month, ...filters, source: "assistant" })).days,
        [],
      );
      assert.deepEqual((await client.getRouterCalendar(id, { month: "1999-12" })).days, []);
      const located = await client.getRouterTree(id, {
        date,
        ...filters,
        around: old.entryId,
        limit: 1,
      });
      assert.equal(located.rows[0]?.entryId, old.entryId);
      assert.ok(!located.older && !located.newer);
      assert.equal((await client.getRouterTree(id, { date: year })).rows.length, 6);
      assert.equal((await client.getRouterTree(id, { date: "1999-12" })).rows.length, 0);
      await assert.rejects(client.getRouterTree(id, { date: "2026-02-29" }), apiError(400));
      await assert.rejects(
        client.getRouterTree(id, { around: anchor, before: anchor }),
        apiError(400),
      );
      await assert.rejects(
        client.markRouterMessage(id, { entryId: anchor, remove: true, text: "ignored" }),
        apiError(400),
      );
      const endpoint = `${url}${API_PREFIX}/projects/${id}/router`;
      assert.equal((await fetch(`${endpoint}/tree?mode=all&mode=user`)).status, 400);
      for (const params of [
        "",
        "month=2024-00",
        "month=2024-12-01",
        "month=2024-01&month=2024-02",
        "month=2024-01&marked=1",
        "month=2024-01&before=1",
        "month=2024-01&source=reply",
      ])
        assert.equal((await fetch(`${endpoint}/calendar?${params}`)).status, 400, params);
      const spoof = await fetch(`${endpoint}/mark`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entryId: anchor, author: "router" }),
      });
      assert.equal(spoof.status, 400);
    },
    { responseFactory: () => reply("Acknowledged.") },
  );
});

test("Tree previews keep line breaks so clients can recognize Markdown blocks", async () => {
  const answer =
    "Two paths.\n\n| Format | State |\n| --- | --- |\n| CSV | slow |\n\n### Next\n\n- Fix CSV";
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      await talk(lease.handle, "Which path first?");
      assert.equal((await client.getRouterTree(id)).rows[0]?.preview, answer);
      assert.match(
        (await client.getRouterTree(id, { query: "fix csv" })).rows[0]?.preview ?? "",
        /\n- Fix CSV$/,
      );
    },
    { responseFactory: () => reply(answer) },
  );
});

test("all view pages mixed tool calls and failed or interrupted calls with safe summaries", async () => {
  let step = 0;
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") return reply("Finished after tools.");
    const prompt = last ? messageText(last) : "";
    if (prompt.startsWith("Normal tools"))
      return reply(
        [
          fauxText("Reading and checking now."),
          fauxToolCall("read", { path: "notes/alpha.txt" }, { id: "call-read" }),
          fauxToolCall(
            "bash",
            { command: "node scripts/verify.mjs --tag=UNIQUE-TAIL-ARGUMENT" },
            { id: "call-bash" },
          ),
        ],
        { stopReason: "toolUse" },
      );
    if (prompt.startsWith("Abort tools"))
      return reply(
        [fauxToolCall("read", { path: "notes/interrupted.txt" }, { id: "call-aborted" })],
        { stopReason: "aborted" },
      );
    if (prompt.startsWith("Error tools"))
      return reply(
        [fauxToolCall("grep", { pattern: "needle", path: "packages/core" }, { id: "call-error" })],
        { stopReason: "error", errorMessage: "400 invalid request" },
      );
    step++;
    return reply(`Acknowledged ${step}.`);
  };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      await talk(lease.handle, "Normal tools please");
      await talk(lease.handle, "Abort tools now");
      await talk(lease.handle, "Error tools now");

      const all = await client.getRouterTree(id, { mode: "all", limit: 100 });
      const mixed = all.rows.filter((row) => row.tools?.some((tool) => tool.id === "call-read"));
      assert.equal(mixed.length, 1);
      assert.equal(mixed[0]?.source, "assistant");
      assert.equal(mixed[0]?.preview, "Reading and checking now.");
      assert.deepEqual(mixed[0]?.tools, [
        { id: "call-read", name: "read", preview: "notes/alpha.txt" },
        {
          id: "call-bash",
          name: "bash",
          preview: "node scripts/verify.mjs --tag=UNIQUE-TAIL-ARGUMENT",
        },
      ]);
      assert.deepEqual(mixed[0]?.tools?.map(Object.keys), [
        ["id", "name", "preview"],
        ["id", "name", "preview"],
      ]);

      for (const query of ["alpha.txt", "UNIQUE-TAIL-ARGUMENT"]) {
        const found = await client.getRouterTree(id, { mode: "all", query });
        assert.equal(found.rows.length, 1);
        assert.equal(found.rows[0]?.entryId, mixed[0]?.entryId);
        assert.equal(found.rows[0]?.tools?.length, 1);
        assert.equal(found.rows[0]?.source, "tool");
        assert.equal(found.rows[0]?.toolCallId, query === "alpha.txt" ? "call-read" : "call-bash");
      }

      const aborted = all.rows.find((row) => row.tools?.some((tool) => tool.id === "call-aborted"));
      const failed = all.rows.find((row) => row.tools?.some((tool) => tool.id === "call-error"));
      assert.ok(aborted);
      assert.equal(aborted.source, "tool");
      assert.equal(aborted.tools?.length, 1);
      assert.equal(aborted.tools?.[0]?.recordOnly, undefined);
      assert.ok(failed);
      assert.deepEqual(failed.tools, [
        { id: "call-error", name: "grep", preview: "needle in packages/core", recordOnly: true },
      ]);
      const hit = await client.getRouterTree(id, { mode: "all", source: "tool", query: "needle" });
      assert.deepEqual(hit.rows, [failed]);

      const dialogue = await client.getRouterTree(id, { mode: "dialogue", limit: 100 });
      assert.deepEqual(
        dialogue.rows.filter((row) => row.tools),
        all.rows.filter((row) => row.tools),
      );
      assert.deepEqual(
        (await client.getRouterTree(id, { mode: "dialogue", query: "alpha.txt" })).rows,
        [],
      );

      const longQuote = "quoted line ".repeat(80);
      await client.sendRouterMessage(id, {
        text: "User own words stay visible",
        annotations: [{ excerpt: longQuote, feedback: "用户批注原话" }],
      });
      await lease.handle.root.waitForIdle(context);
      const userRows = await client.getRouterTree(id, { source: "user", limit: 1 });
      assert.match(userRows.rows[0]?.preview ?? "", /用户批注原话/);
      assert.match(userRows.rows[0]?.preview ?? "", /User own words stay visible/);
      assert.doesNotMatch(userRows.rows[0]?.preview ?? "", /<annotations>|quoted line/);
      assert.match(userRows.rows[0]?.quote ?? "", /quoted line/);
    },
    { responseFactory },
  );
});

test("rebuilding the index after multiple resets preserves marks without editing the session", async () => {
  await withTempDir(async (dir) => {
    const options = {
      dir,
      faux: fauxProvider({ models: [{ id: MODEL_ID }] }),
      responseFactory: () => reply("ok"),
    };
    let id: ProjectId;
    let index = "";
    let latest = 0;
    await withTestEngine(async ({ client, engine }) => {
      id = (await client.createProject({ workspaces: [dir] })).project.id;
      index = projectPaths(engine.layout, id).routerIndex;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      for (const text of ["first", "second", "third"]) {
        if (latest) {
          await project.root.reset(undefined, context);
          await project.root.waitForIdle(context);
        }
        await talk(project, text);
        const user = (await client.getRouterTree(id, { source: "user" })).rows[0];
        assert.ok(user);
        latest = user.entryId;
        await project.router.mark({ entryId: latest, text });
      }
    }, options);
    for (let round = 0; round < 3; round++) {
      await rm(index);
      await withTestEngine(async ({ client, engine }) => {
        using lease = await engine.acquireProject(id);
        let commits = 0;
        const observer = lease.handle.harness.observeCommits({
          advance: () => {
            commits++;
          },
          end: () => {},
        });
        const marked = await client.getRouterTree(id, { marked: true });
        observer.detach();
        assert.equal(commits, 0);
        assert.deepEqual(
          marked.rows.map((row) => row.entryId),
          [latest],
        );
        assert.equal(marked.rows[0]?.marks[0]?.text, "third");
        const all = await client.getRouterTree(id, { mode: "all" });
        assert.ok(all.rows.every((row) => row.entryId >= latest));
      }, options);
    }
  });
});

test("a committed reset fences marks before index sync and history even after compaction", async () => {
  let recalled = "";
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") recalled = messageText(last);
    if (last?.role === "user" && messageText(last) === "Recall")
      return reply([fauxToolCall("history", { action: "read", range: "1..999" })], {
        stopReason: "toolUse",
      });
    return reply("ok");
  };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await talk(project, "Before reset request");
      const marked = (await client.getRouterTree(id, { source: "user" })).rows[0];
      assert.ok(marked);
      await client.markRouterMessage(id, {
        entryId: marked.entryId,
        text: "bookmark before reset",
      });
      assert.equal((await client.getRouterTree(id, { marked: true })).rows.length, 1);

      await project.root.reset("After reset", context);
      await project.root.waitForIdle(context);

      await assert.rejects(
        project.router.mark({ entryId: marked.entryId }),
        /No such Router message/,
      );
      await talk(project, "Current request");
      const current = (await project.root.entries({}, 10, undefined, context)).items.find(
        (entry) => entry.model?.[0]?.role === "user",
      );
      assert.ok(current);
      const exact = await client.lookupRouterMessages(id, {
        entryIds: [marked.entryId, current.id],
      });
      assert.deepEqual(
        exact.rows.map((row) => row.entryId),
        [current.id],
      );
      await assert.rejects(
        project.router.mark({ entryId: current.id, references: [marked.entryId] }),
        /No such Router message/,
      );
      assert.deepEqual((await client.getRouterTree(id, { marked: true })).rows, []);
      const all = await client.getRouterTree(id, { mode: "all" });
      assert.ok(all.rows.every((row) => row.entryId > marked.entryId));
      assert.equal((await client.getRouterTree(id, { query: "bookmark" })).rows.length, 0);
      assert.equal((await project.router.compact()).compacted, true);
      await project.router.mark({ entryId: current.id });
      await assert.rejects(
        project.router.mark({ entryId: marked.entryId }),
        /No such Router message/,
      );
      await talk(project, "Recall");
      assert.match(recalled, /Current request/);
      assert.doesNotMatch(recalled, /Before reset request/);
    },
    { responseFactory },
  );
});
