import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import { annotationBlock, type ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { projectPaths } from "../src/data-dir.ts";
import {
  createRouterWork,
  lastMessage,
  MODEL_ID,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

async function talk(project: ProjectHandle, text: string) {
  await project.router.send(text);
  await project.root.waitForIdle(context);
}

const ask = (args: Record<string, string | number>) =>
  reply([fauxToolCall("history", args)], { stopReason: "toolUse" });

test("Router can browse from year to day, page through excerpts and recover the original without keywords", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const pages: string[] = [];
  const original = `Past discussion\n${"界".repeat(400)} Original ending.`;
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    const text = last && messageText(last);
    if (last?.role !== "toolResult") {
      if (text === "Browse") return ask({ action: "browse" });
      if (text === "List") return ask({ action: "search", source: "user", limit: 2 });
      if (text === "Invalid") return ask({ action: "browse", date: "2025-02-29" });
      return reply("Noted.");
    }
    pages.push(text ?? "");
    if (pages.length <= 3) {
      const date = text?.match(/^(\d{4}(?:-\d\d){0,2}) /m)?.[1];
      if (date) return ask({ action: "browse", date, limit: 1 });
    }
    if (pages.length === 4) {
      const date = text?.match(/\d{4}-\d\d-\d\d/)?.[0];
      if (date) return ask({ action: "browse", date, limit: 1, cursor: 0 });
    }
    if (pages.length === 5) {
      const uri = pages[3]?.match(/eevee:m-\d+/)?.[0];
      if (uri) return ask({ action: "read", range: uri, around: 1 });
    }
    return reply("Done.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const id = (await client.createProject({ title: "Calendar", workspaces: [dir] })).project.id;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await talk(project, original);
      await talk(project, "Browse");
      assert.equal(pages.length, 6);
      for (const page of pages.slice(0, 3)) assert.match(page, /3 events .*Past discussion/);
      assert.match(pages[3] ?? "", /\[eevee:m-\d+ .* user\] Past discussion .*…\n.*cursor=0/);
      assert.doesNotMatch(pages[3] ?? "", /Original ending/);
      assert.match(pages[4] ?? "", /\[eevee:m-\d+ .* assistant\] Noted\./);
      assert.ok(pages[5]?.includes(original));
      assert.match(pages[5] ?? "", /\[eevee:m-\d+ .* assistant\]\nNoted\./);
      await talk(project, "List");
      assert.match(pages[6] ?? "", /user\] List\n.*user\] Browse\n.*cursor=2/);
      await talk(project, "Invalid");
      assert.match(pages[7] ?? "", /valid calendar date/);
    },
    { faux, responseFactory },
  );
});

test("raw worker reply notices stay replies with fixed provenance and never count or link as reports", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const results: string[] = [];
  let day = "";
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      results.push(messageText(last));
      return reply("Checked.");
    }
    const text = last ? messageText(last) : "";
    if (text === "Browse month") return ask({ action: "browse", date: day.slice(0, 7) });
    if (text === "Search replies") return ask({ action: "search", source: "reply" });
    if (text === "Search tree") return ask({ action: "read", range: "1..999" });
    return reply("Noted.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const { id } = (await client.createProject({ title: "Replies", workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await talk(project, "Seed exchange");
      const at = Date.now();
      const local = new Date(at);
      day = [
        local.getFullYear(),
        String(local.getMonth() + 1).padStart(2, "0"),
        String(local.getDate()).padStart(2, "0"),
      ].join("-");
      await project.harness.commit(
        (tx) =>
          tx.appendEntry(project.root.id, {
            kind: "eevee.notice",
            data: {
              type: "worker_replies",
              replies: [
                {
                  title: "Findings",
                  body: "Unsaved investigation details",
                  editedPaths: [],
                  ticketId: TicketId.from(1),
                  status: "replied",
                  workerId: WorkerId.from(2),
                  answerEntryId: 40,
                },
                {
                  title: "Failed check",
                  body: "Need direction",
                  editedPaths: [],
                  ticketId: TicketId.from(1),
                  status: "failed",
                  workerId: WorkerId.from(3),
                  answerEntryId: 41,
                },
              ],
            },
            model: [{ role: "user", content: "raw worker reply", timestamp: at }],
          }),
        context,
      );
      await talk(project, "Browse month");
      await talk(project, "Search replies");
      await talk(project, "Search tree");
      assert.match(results[0] ?? "", /\(\d+ user, 2 replies\)/);
      assert.doesNotMatch(results[0] ?? "", /reports?\)/);
      assert.match(results[1] ?? "", /\[m-\d+ .* reply t-1 Worker w-2 eevee:w-2\/m-40\]/);
      assert.match(results[1] ?? "", /\[m-\d+ .* reply t-1 Worker w-3 eevee:w-3\/m-41 failed\]/);
      assert.doesNotMatch(results[1] ?? "", /\/report|\/result/);
      assert.match(results[2] ?? "", /eevee:w-2\/m-40/);
      assert.doesNotMatch(results[2] ?? "", /eevee:w-\d+\/(?:report|result)/);
      const all = await client.getRouterTree(id, { mode: "all" });
      const replies = all.rows.filter((row) => row.source === "reply");
      assert.equal(replies.length, 2);
      const one = await client.getRouterTree(id, {
        mode: "all",
        source: "worker",
        query: "Unsaved investigation",
        limit: 1,
      });
      assert.deepEqual(one.rows, [replies[1]]);
      const anchor = replies[0]?.entryId;
      assert.ok(anchor);
      for (const cursor of [{ around: anchor }, { before: anchor + 1 }, { after: anchor - 1 }]) {
        const page = await client.getRouterTree(id, { mode: "all", limit: 1, ...cursor });
        assert.deepEqual(page.rows, replies);
      }
      assert.deepEqual(
        replies.map((row) => row.workerId),
        [WorkerId.from(3), WorkerId.from(2)],
      );
      assert.equal(
        all.rows.some((row) => (row.source as string) === "report"),
        false,
      );
    },
    { faux, responseFactory },
  );
});

test("Router recall and links keep earlier turns through a failed-turn retry and index rebuild", async () => {
  await withTempDir(async (dir) => {
    let projectId: ProjectId;
    let path = "";
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const recalls: string[] = [];
    let step = 0;
    let obsolete = "";
    let retryLastRole: string | undefined;
    const responseFactory: FauxResponseFactory = (ctx) => {
      if (step === 0) {
        step += 1;
        return reply(
          [fauxText("Partial before failure"), fauxToolCall("read", { path: "notes.txt" })],
          { stopReason: "toolUse" },
        );
      }
      if (step === 1) {
        step += 1;
        return reply("failed", { stopReason: "error", errorMessage: "fixture error" });
      }
      if (step === 2) {
        step += 1;
        retryLastRole = ctx.messages.findLast((m) => m.role !== "system")?.role;
        return reply("Current answer");
      }
      const last = lastMessage(ctx);
      if (last?.role === "toolResult") {
        recalls.push(messageText(last));
        return reply("Found.");
      }
      if (last && messageText(last) === "Recall") return ask({ action: "read", range: "1..999" });
      if (last && messageText(last) === "Old link")
        return reply([fauxToolCall("open", { ref: obsolete })], { stopReason: "toolUse" });
      if (last && messageText(last) === "Missing link")
        return reply([fauxToolCall("open", { ref: "eevee:m-9999" })], { stopReason: "toolUse" });
      if (last && messageText(last) === "Search")
        return ask({ action: "search", query: "  项目伙伴  ", source: "user" });
      return reply("Noted.");
    };
    const options = { dir, faux, responseFactory };
    await withTestEngine(async ({ engine, client }) => {
      projectId = (await client.createProject({ title: "History", workspaces: [dir] })).project.id;
      using lease = await engine.acquireProject(projectId);
      const project = lease.handle;
      await writeFile(join(dir, "notes.txt"), "note body");
      path = projectPaths(engine.layout, projectId).routerIndex;
      await talk(project, `${"甲".repeat(500)}项目伙伴\nKeep this exact line.${"乙".repeat(500)}`);
      const previous = (
        await project.root.entries({ order: "ascending" }, 20, undefined, context)
      ).items.find(
        (entry) =>
          entry.model?.[0]?.role === "assistant" &&
          messageText(entry.model[0]).includes("Partial before failure"),
      );
      assert.ok(previous);
      obsolete = `eevee:m-${previous.id}`;
      await project.router.retry();
      await project.root.waitForIdle(context);
      assert.equal(retryLastRole, "toolResult");
      await talk(project, "Recall");
      await talk(project, "Search");
      assert.match(
        recalls[0] ?? "",
        /项目伙伴\nKeep this exact line.[\s\S]*Partial before failure[\s\S]*Current answer/,
      );
      assert.match(
        recalls[1] ?? "",
        /\[eevee:m-\d+ .* user\]\n…甲+项目伙伴\nKeep this exact line\.乙+…/,
      );
    }, options);
    await rm(path);
    await withTestEngine(async ({ engine }) => {
      using lease = await engine.acquireProject(projectId);
      await talk(lease.handle, "Recall");
      assert.equal(recalls.length, 3);
      assert.match(recalls[2] ?? "", /项目伙伴\nKeep this exact line/);
      assert.match(recalls[2] ?? "", /Partial before failure[\s\S]*Current answer/);
      await talk(lease.handle, "Old link");
      assert.match(recalls[3] ?? "", /Partial before failure/);
      assert.doesNotMatch(recalls[3] ?? "", /No such Router message/);
      await talk(lease.handle, "Missing link");
      assert.match(recalls[4] ?? "", /No such Router message: eevee:m-9999/);
    }, options);
  });
});

test("Worker history stays local while open opens an exact Router message", async () => {
  let uri = "";
  let workerTools: string[] = [];
  const results: { failed: boolean; text: string }[] = [];
  const responseFactory: FauxResponseFactory = (ctx) => {
    if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      results.push({ failed: last.isError, text: messageText(last) });
      if (results.length === 1) return ask({ action: "read" });
      if (results.length === 2)
        return reply([fauxToolCall("open", { ref: uri })], { stopReason: "toolUse" });
      return reply("Finished.");
    }
    workerTools = getCurrentTools(ctx.messages).map((tool) => tool.name);
    return ask({ action: "search", query: "Router-only text" });
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const { project } = await client.createProject({ title: "Access", workspaces: [dir] });
      using work = await createRouterWork(engine, project.id);
      await talk(work.handle, "Router-only text");
      const original = (await work.handle.root.entries({}, 10, undefined, context)).items.find(
        (entry) =>
          entry.model?.[0]?.role === "user" && messageText(entry.model[0]) === "Router-only text",
      );
      assert.ok(original);
      uri = `eevee:m-${original.id}`;
      const ticket = await work.create({ content: `# Access\n` });
      await work.send(ticket.id, { kind: "start", profile: "Balanced", title: "Inspect" }, uri);
      await waitFor(
        () => results.length === 3,
        "Worker searched and read history and tried the link",
      );
      assert.ok(
        workerTools.includes("open") &&
          workerTools.includes("read") &&
          workerTools.includes("history"),
      );
      assert.deepEqual(
        results.map((result) => result.failed),
        [false, false, false],
      );
      assert.match(results[0]?.text ?? "", /No matches/);
      assert.ok(results[1]?.text.includes(uri));
      for (const result of results.slice(0, 2))
        assert.doesNotMatch(result.text, /Router-only text/);
      assert.equal(results[2]?.text, "Router-only text");
      assert.equal(existsSync(projectPaths(engine.layout, project.id).routerIndex), true);
    },
    { responseFactory },
  );
});

test("retry appends after an indexed tool turn without removing its rows or changing links", async () => {
  let step = 0;
  const responseFactory: FauxResponseFactory = () => {
    step += 1;
    if (step === 1)
      return reply(
        [
          fauxText("Old reasoning in public"),
          fauxToolCall("history", { action: "search", source: "assistant" }),
        ],
        { stopReason: "toolUse" },
      );
    if (step === 2) return reply("failed", { stopReason: "error", errorMessage: "fixture error" });
    return reply("Replacement");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const id = (await client.createProject({ title: "Retry", workspaces: [dir] })).project.id;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await talk(project, "Consider this.");
      const before = await client.getRouterTree(id, { mode: "all" });
      const earlier = before.rows.find((row) => row.source === "assistant");
      assert.ok(earlier);
      assert.match(earlier.preview, /history|Old reasoning in public/);
      const entriesBefore = (
        await project.root.entries({ order: "ascending" }, 50, undefined, context)
      ).items;

      await project.router.retry();
      await project.root.waitForIdle(context);

      const after = (await client.getRouterTree(id, { mode: "all" })).rows;
      assert.ok(
        after.some((row) => row.entryId === earlier.entryId && row.preview === earlier.preview),
      );
      assert.ok(after.some((row) => row.source === "assistant" && row.preview === "Replacement"));
      assert.equal(
        (await client.getRouterTree(id, { mode: "all", query: "history" })).rows.length,
        1,
      );
      const entriesAfter = (
        await project.root.entries({ order: "ascending" }, 50, undefined, context)
      ).items;
      assert.deepEqual(entriesAfter.slice(0, entriesBefore.length), entriesBefore);
      assert.equal(
        entriesAfter.some((entry) => entry.edits?.length),
        false,
      );
    },
    { responseFactory },
  );
});

test("recall sees settled events during a tool turn without overriding Router compaction", async () => {
  await withTempDir(async (dir) => {
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 32_000 }] });
    let recalled = "";
    const responseFactory: FauxResponseFactory = (ctx) => {
      const last = lastMessage(ctx);
      if (last?.role === "user" && messageText(last).startsWith("<compaction-request>"))
        return reply(`${"A recap. ".repeat(100)}Handoff from the Router.`);
      if (last?.role === "toolResult") {
        recalled = messageText(last);
        return reply(`Current reply ${"z".repeat(2800)}`);
      }
      return reply(
        [fauxText("Before recall"), fauxToolCall("history", { action: "read", range: "1..999" })],
        { stopReason: "toolUse" },
      );
    };
    await withTestEngine(
      async ({ engine, client }) => {
        const id = (await client.createProject({ title: "Cut", workspaces: [dir] })).project.id;
        using lease = await engine.acquireProject(id);
        const project = lease.handle;
        await talk(project, "My original request");
        assert.match(recalled, /My original request/);
        const user = (await client.getRouterTree(id, { source: "user" })).rows[0];
        assert.ok(user);
        await client.markRouterMessage(id, { entryId: user.entryId, text: "Only on the original" });
        assert.equal((await project.router.compact()).compacted, true);
        assert.equal(
          (await client.getRouterTree(id, { marked: true })).rows[0]?.entryId,
          user.entryId,
        );
        assert.equal(
          (await client.getRouterTree(id, { mode: "all" })).rows[0]?.source,
          "compaction",
        );
        const summaries = await client.getRouterTree(id, {
          mode: "all",
          source: "compaction",
          query: "Handoff from the Router",
        });
        assert.match(summaries.rows[0]?.preview ?? "", /Handoff from the Router/);
        const view = await project.root.context(context);
        const head = view.head?.model?.[0];
        assert.ok(head);
        assert.match(messageText(head), /Handoff from the Router\./);
        assert.doesNotMatch(
          messageText(head),
          /My original request|Only on the original|marked by user/,
        );
        assert.doesNotMatch(messageText(head), /<history>|Current reply/);
        assert.ok(
          view.messages.some(
            (message) =>
              message.role === "assistant" && messageText(message).includes("Current reply"),
          ),
        );
        recalled = "";
        await talk(project, "Recall the original");
        assert.ok(recalled.includes(`eevee:m-${user.entryId}`));
        assert.match(recalled, /My original request/);
      },
      { dir, faux, responseFactory },
    );
  });
});

test("Router history rebuilds direct dispatches in order without failed sends or blocked Code Mode calls", async () => {
  await withTempDir(async (dir) => {
    let projectId: ProjectId;
    let ticketId: TicketId;
    let path = "";
    const direct = `Direct dispatch original\n${"d".repeat(240)}\nDirect tail`;
    const nested = `Nested dispatch original\n${"n".repeat(240)}\nNested tail`;
    const userOnly = "A directly dispatched Worker message is recorded as a Router dispatch.";
    const failed = "A failed send must not become a dispatch.";
    const recalls: string[] = [];
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const readAll = () => ask({ action: "read", range: "1..999" });
    const responseFactory: FauxResponseFactory = (ctx) => {
      const turn = ctx.messages.slice(
        ctx.messages.findLastIndex((m) => m.role === "assistant") + 1,
      );
      const last = turn.find((m) => m.role === "toolResult");
      if (last) {
        if (last.toolName === "history") {
          recalls.push(messageText(last));
          return reply("Recalled.");
        }
        if (last.toolName === "codemode" || (last.toolName === "worker" && !last.isError)) {
          return readAll();
        }
        return reply("Failed as expected.");
      }
      const inputs = turn.filter((m) => m.role === "user").map(messageText);
      if (inputs.includes("Fail a send")) {
        return reply(
          [
            fauxToolCall("worker", {
              action: "start",
              profile: "Balanced",
              ticketId: TicketId.from(999),
              title: "Failed send",
              prompt: failed,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (inputs.includes("Dispatch directly")) {
        return reply(
          [
            fauxToolCall("worker", {
              action: "start",
              profile: "Balanced",
              ticketId,
              title: "Direct dispatch",
              prompt: direct,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (inputs.includes("Dispatch through Code Mode")) {
        return reply(
          [
            fauxToolCall("codemode", {
              code: `await tools.worker(${JSON.stringify({ action: "start", profile: "Balanced", ticketId, title: "Nested dispatch", prompt: nested })});`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (inputs.includes("Recall")) return readAll();
      if (inputs.some((text) => text === direct || text === nested || text === userOnly))
        return reply("Worker finished.");
      return reply("Okay.");
    };
    const options = { dir, faux, responseFactory };
    const occurrences = (text: string, value: string) => text.split(value).length - 1;
    await withTestEngine(async ({ engine, client }) => {
      projectId = (
        await client.createProject({
          title: "Dispatches",
          workspaces: [dir],
          tools: { router: { codemode: true } },
        })
      ).project.id;
      using lease = await engine.acquireProject(projectId);
      const project = lease.handle;
      using work = await createRouterWork(engine, projectId);
      ticketId = (await work.create({ content: `# Long messages\n` })).id;
      path = projectPaths(engine.layout, projectId).routerIndex;

      await talk(project, "Fail a send");
      await talk(project, "Dispatch directly");
      assert.match(recalls.at(-1) ?? "", new RegExp(direct));
      await talk(project, "Dispatch through Code Mode");
      const beforeRebuild = recalls.at(-1) ?? "";
      assert.equal(occurrences(beforeRebuild, direct), 1);
      assert.equal(occurrences(beforeRebuild, nested), 0);
      assert.doesNotMatch(beforeRebuild, new RegExp(failed));

      await work.send(
        ticketId,
        { kind: "start", profile: "Balanced", title: "User dispatch" },
        userOnly,
      );
      await talk(project, "Recall");
      const accepted = recalls.at(-1) ?? "";
      assert.equal(occurrences(accepted, userOnly), 1);
      assert.ok(accepted.indexOf(direct) < accepted.indexOf(userOnly));
      const entries = await project.root.entries({ order: "ascending" }, 200, undefined, context);
      const facts = entries.items.filter((entry) => entry.kind === "eevee.router-dispatch");
      assert.equal(facts.length, 2);
      const data = facts.map((entry) => entry.data as { ticketId: TicketId; text: string });
      assert.deepEqual(
        data.map((fact) => ({ ticketId: fact.ticketId, text: fact.text })),
        [
          { ticketId, text: direct },
          { ticketId, text: userOnly },
        ],
      );
      assert.ok(facts.every((entry) => entry.model === undefined));
      const codeResult = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === "toolResult" && message.toolName === "codemode");
      assert.ok(codeResult?.role === "toolResult");
      assert.equal(codeResult.isError, true);
    }, options);

    await rm(path);
    await withTestEngine(async ({ engine }) => {
      using lease = await engine.acquireProject(projectId);
      const project = lease.handle;
      await talk(project, "Recall");
      const rebuilt = recalls.at(-1) ?? "";
      assert.equal(occurrences(rebuilt, direct), 1);
      assert.equal(occurrences(rebuilt, nested), 0);
      assert.equal(occurrences(rebuilt, failed), 0);
      assert.equal(occurrences(rebuilt, userOnly), 1);
      assert.ok(rebuilt.indexOf(direct) < rebuilt.indexOf(userOnly));
    }, options);
  });
});

test("file reads leave the index closed, and recall recovers pre-compaction exchanges from the session", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 32_000 }] });
  const calls: string[] = [];
  let recalled = "";
  let range = "";
  const responseFactory: FauxResponseFactory = (ctx, _, _state, model) => {
    calls.push(model.id);
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      recalled = messageText(last);
      return reply("Found.");
    }
    const text = last && messageText(last);
    if (text?.startsWith("Read ")) {
      const target = text.slice(5);
      return reply(
        [
          target.startsWith("eevee:")
            ? fauxToolCall("open", { ref: target })
            : fauxToolCall("read", { path: target }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (text === "Search through Code Mode") {
      const code =
        'return await tools.history({action: "search", query: "Exact second line", source: "user"});';
      return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
    }
    if (text?.startsWith("Nested ")) {
      const code = `return await tools.open({ref: ${JSON.stringify(text.slice(7))}, offset: 2, limit: 1});`;
      return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
    }
    if (text === "Recall") return ask({ action: "read", range });
    if (text?.startsWith("<compaction-request>")) return reply("Handoff only.");
    return reply("Original answer.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const {
        project: { id, workDir },
      } = await client.createProject({
        title: "History",
        workspaces: [dir],
        tools: { router: { codemode: true } },
      });
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      const path = projectPaths(engine.layout, id).routerIndex;
      const request = `Original request. ${"a".repeat(12_400)}\nExact second line.\nEnd of request.`;
      await writeFile(join(workDir, "notes.txt"), "Workspace notes");
      await talk(project, request);
      await talk(project, "Read notes.txt");
      assert.equal(recalled, "Workspace notes");
      assert.equal(existsSync(path), false);
      calls.length = 0;
      await talk(project, `Different topic. ${"b".repeat(3000)}`);
      assert.equal((await project.router.compact()).compacted, true);
      assert.deepEqual(calls, [MODEL_ID, MODEL_ID]);
      const [answer, question] = (await client.getRouterTree(id)).rows.slice(-2);
      assert.ok(answer && question);
      range = `m-${question.entryId}..m-${answer.entryId}`;
      await talk(project, "Recall");
      assert.ok(recalled.includes(request));
      assert.match(recalled, /Original answer\./);
      assert.doesNotMatch(recalled, /Handoff only|Different topic/);
      const [user, assistant] = recalled.match(/eevee:m-\d+/g) ?? [];
      assert.ok(user && assistant);
      await talk(project, "Search through Code Mode");
      assert.ok(recalled.includes(user));
      assert.match(recalled, /Exact second line/);
      await talk(project, `Read ${assistant}`);
      assert.equal(recalled, "Original answer.");
      await talk(project, `Nested ${user}`);
      assert.match(recalled, /Exact second line\./);
      assert.doesNotMatch(recalled, /Original request|End of request/);
    },
    { faux, responseFactory },
  );
});

test("recall finds annotation words after compaction and Mark edits retire stale keywords", async () => {
  const results: string[] = [];
  let target = "";
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      results.push(messageText(last));
      return reply("Checked.");
    }
    const text = last && messageText(last);
    if (text?.startsWith("<compaction-request>")) return reply("Handoff summary.");
    const history = (input: Parameters<typeof fauxToolCall>[1]) =>
      reply([fauxToolCall("history", input)], { stopReason: "toolUse" });
    if (text === "Recall annotated") return history({ action: "search", query: "muted-cedar" });
    if (text === "Mark old") return history({ action: "mark", target, text: "cobalt-tag" });
    if (text === "Mark new") return history({ action: "mark", target, text: "amber-tag" });
    if (text === "Find old") return history({ action: "search", query: "cobalt-tag" });
    if (text === "Find new") return history({ action: "search", query: "amber-tag" });
    if (text === "Read original") return history({ action: "read", range: target, around: 1 });
    return reply("Noted.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const id = (await client.createProject({ title: "Marks", workspaces: [dir] })).project.id;
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await project.root.configure(
        { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } },
        context,
      );
      const annotation = annotationBlock([
        { excerpt: "Try a bright border", feedback: "keep it muted-cedar" },
      ]);
      await talk(project, `${annotation}\n\nPanel styling`);
      const [user] = (await client.getRouterTree(id, { source: "user" })).rows;
      assert.ok(user);
      target = `eevee:m-${user.entryId}`;
      await talk(project, "Recall annotated");
      assert.match(results.at(-1) ?? "", /Panel styling/);
      await talk(project, "Mark old");
      await talk(project, "Find old");
      assert.match(results.at(-1) ?? "", /\[Mark by router\] cobalt-tag/);
      await talk(project, "Mark new");
      await talk(project, "Find old");
      assert.match(results.at(-1) ?? "", /No matching history\..*other words/);
      await talk(project, "Find new");
      assert.match(results.at(-1) ?? "", /\[Mark by router\] amber-tag/);
      for (let i = 0; i < 4; i++) await talk(project, `Other work ${i}`);
      assert.equal((await project.router.compact()).compacted, true);
      const summary = (await project.root.context(context)).head?.model?.[0];
      assert.ok(summary);
      assert.doesNotMatch(messageText(summary), /Panel styling|muted-cedar|amber-tag/);
      await talk(project, "Recall annotated");
      assert.ok(results.at(-1)?.includes(target));
      assert.match(results.at(-1) ?? "", /Panel styling/);
      await talk(project, "Find new");
      assert.ok(results.at(-1)?.includes(target));
      await talk(project, "Read original");
      assert.match(
        results.at(-1) ?? "",
        /Try a bright border[\s\S]*keep it muted-cedar[\s\S]*Panel styling[\s\S]*Noted\./,
      );
    },
    { responseFactory },
  );
});
