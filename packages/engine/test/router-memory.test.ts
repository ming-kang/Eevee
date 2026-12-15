import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import { EpisodesDoc, type ProjectHandle } from "@eevee/core";
import { estimateTokens } from "@eevee/protocol";
import { projectPaths } from "../src/data-dir.ts";
import {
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

const ask = (args: Record<string, string>) =>
  reply([fauxToolCall("memory", args)], { stopReason: "toolUse" });

test("Router recall works without Dreamer and excludes a regenerated answer, including after rebuilding the index", async () => {
  await withTempDir(async (dir) => {
    let projectId = "";
    let path = "";
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const recalls: string[] = [];
    let attempt = 0;
    const responseFactory: FauxResponseFactory = (ctx) => {
      const last = lastMessage(ctx);
      if (last?.role === "toolResult") {
        recalls.push(messageText(last));
        return reply("Found.");
      }
      if (last && messageText(last) === "Recall") return ask({ action: "read", range: "0..1" });
      if (last && messageText(last) === "Search")
        return ask({ action: "search", query: "  项目伙伴  ", source: "user" });
      return reply(++attempt === 1 ? "Obsolete answer" : "Current answer");
    };
    const options = { dir, faux, responseFactory };
    await withTestEngine(async ({ engine, client }) => {
      projectId = (await client.createProject({ title: "History", workspaces: [dir] })).project.id;
      const project = await engine.openProject(projectId);
      const storageId = engine.store.getProjectStorageId(projectId);
      assert.ok(storageId);
      path = projectPaths(engine.layout, storageId).memoryIndex;
      await talk(project, `${"甲".repeat(500)}项目伙伴\nKeep this exact line.${"乙".repeat(500)}`);
      await project.router.retry();
      await project.root.waitForIdle(context);
      await talk(project, "Recall");
      await talk(project, "Search");
      assert.match(recalls[0] ?? "", /项目伙伴\nKeep this exact line.[\s\S]*Current answer/);
      assert.doesNotMatch(recalls[0] ?? "", /Obsolete answer/);
      assert.match(recalls[1] ?? "", /\[0 .* user\]\n…甲+项目伙伴\nKeep this exact line\.乙+…/);
      assert.equal(await project.harness.snapshot(EpisodesDoc, context), undefined);
    }, options);
    await rm(path);
    await withTestEngine(async ({ engine }) => {
      await talk(await engine.openProject(projectId), "Recall");
      assert.equal(recalls.length, 3);
      assert.equal(recalls[2], recalls[0]);
    }, options);
  });
});

test("recall sees settled events during a tool turn and refresh preserves text on both sides of the cut", async () => {
  await withTempDir(async (dir) => {
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 32_000 }] });
    let recalled = "";
    const responseFactory: FauxResponseFactory = (ctx) => {
      const last = lastMessage(ctx);
      if (last?.role === "toolResult") {
        recalled = messageText(last);
        return reply(`Current reply ${"z".repeat(2800)}`);
      }
      return reply(
        [fauxText("Before recall"), fauxToolCall("memory", { action: "read", range: "0" })],
        { stopReason: "toolUse" },
      );
    };
    await withTestEngine(
      async ({ engine, client }) => {
        const id = (await client.createProject({ title: "Cut", workspaces: [dir] })).project.id;
        const project = await engine.openProject(id);
        await talk(project, "My original request");
        assert.match(recalled, /My original request/);
        assert.equal((await project.router.compact()).compacted, true);
        const view = await project.root.context(context);
        const head = view.head?.model?.[0];
        assert.ok(head);
        assert.match(messageText(head), /My original request[\s\S]*Before recall/);
        assert.doesNotMatch(messageText(head), /Current reply/);
        assert.ok(
          view.messages.some(
            (message) =>
              message.role === "assistant" && messageText(message).includes("Current reply"),
          ),
        );
      },
      { dir, faux, responseFactory },
    );
  });
});

test("Router records exact direct and Code Mode dispatches once and rebuilds their original order", async () => {
  await withTempDir(async (dir) => {
    let projectId = "";
    let ticketId = "";
    let path = "";
    const direct = `Direct dispatch original\n${"d".repeat(240)}\nDirect tail`;
    const nested = `Nested dispatch original\n${"n".repeat(240)}\nNested tail`;
    const userOnly = "A user-sent Worker message is not a Router dispatch.";
    const failed = "A failed send must not become a dispatch.";
    const recalls: string[] = [];
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const readAll = () => ask({ action: "read", range: "0", around: "20" });
    const responseFactory: FauxResponseFactory = (ctx) => {
      const last = lastMessage(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") {
        if (last.toolName === "memory") {
          recalls.push(text);
          return reply("Recalled.");
        }
        if (last.toolName === "codemode" || (last.toolName === "ticket" && !last.isError)) {
          return readAll();
        }
        return reply("Failed as expected.");
      }
      if (text === "Fail a send") {
        return reply(
          [
            fauxToolCall("ticket", {
              action: "send",
              ticketId: "tk-missing",
              message: failed,
              target: { kind: "new", title: "Failed send", assignment: failed },
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text === "Dispatch directly") {
        return reply(
          [
            fauxToolCall("ticket", {
              action: "send",
              ticketId,
              message: direct,
              target: { kind: "new", title: "Direct dispatch", assignment: direct },
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text === "Dispatch through Code Mode") {
        return reply(
          [
            fauxToolCall("codemode", {
              code: `await tools.ticket(${JSON.stringify({ action: "send", ticketId, message: nested, target: { kind: "new", title: "Nested dispatch", assignment: nested } })}); throw new Error("later failure");`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text === "Recall") return readAll();
      if (text === direct || text === nested || text === userOnly) return reply("Worker finished.");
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
      const project = await engine.openProject(projectId);
      ticketId = (await client.createTicket(projectId, { title: "Long messages" })).ticket.id;
      const storageId = engine.store.getProjectStorageId(projectId);
      assert.ok(storageId);
      path = projectPaths(engine.layout, storageId).memoryIndex;

      await talk(project, "Fail a send");
      await talk(project, "Dispatch directly");
      assert.match(recalls.at(-1) ?? "", new RegExp(direct));
      await talk(project, "Dispatch through Code Mode");
      const beforeRebuild = recalls.at(-1) ?? "";
      assert.ok(beforeRebuild.includes(nested), beforeRebuild);
      assert.equal(occurrences(beforeRebuild, direct), 1);
      assert.equal(occurrences(beforeRebuild, nested), 1);
      assert.ok(beforeRebuild.indexOf(direct) < beforeRebuild.indexOf(nested));
      assert.doesNotMatch(beforeRebuild, new RegExp(failed));

      await project.tickets.send(
        ticketId,
        { kind: "new", title: "User dispatch", assignment: userOnly },
        userOnly,
        context,
      );
      await talk(project, "Recall");
      assert.doesNotMatch(recalls.at(-1) ?? "", new RegExp(userOnly));
      const entries = await project.root.entries({ order: "ascending" }, 200, undefined, context);
      const facts = entries.items.filter((entry) => entry.kind === "eevee.router-dispatch");
      assert.equal(facts.length, 2);
      const data = facts.map(
        (entry) => entry.data as { ticketId: string; text: string; at: number },
      );
      assert.deepEqual(
        data.map((fact) => ({ ticketId: fact.ticketId, text: fact.text })),
        [
          { ticketId, text: direct },
          { ticketId, text: nested },
        ],
      );
      assert.ok(facts.every((entry) => entry.model === undefined));
      assert.ok(data.every((fact) => typeof fact.at === "number"));
      const codeResult = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === "toolResult" && message.toolName === "codemode");
      assert.ok(codeResult?.role === "toolResult");
      assert.equal(codeResult.isError, true);
    }, options);

    await rm(path);
    await withTestEngine(async ({ engine }) => {
      const project = await engine.openProject(projectId);
      await talk(project, "Recall");
      const rebuilt = recalls.at(-1) ?? "";
      assert.ok(rebuilt.includes(direct));
      assert.ok(rebuilt.includes(nested));
      assert.equal(occurrences(rebuilt, direct), 1);
      assert.equal(occurrences(rebuilt, nested), 1);
      assert.ok(rebuilt.indexOf(direct) < rebuilt.indexOf(nested));
    }, options);
  });
});

test("an 8K Dreamer processes two long exchanges intact, carrying over only the previous brief", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "dream", contextWindow: 8000 }] });
  const question = "问".repeat(5900);
  const answer = "答".repeat(5900);
  const calls: { source: string; tokens: number }[] = [];
  const responseFactory: FauxResponseFactory = (ctx, options, _, model) => {
    if (model.id !== "dream") return reply(answer);
    const last = lastMessage(ctx);
    const source = last ? messageText(last) : "";
    const system = ctx.messages.find((m) => m.role === "system");
    const input = estimateTokens((system ? getSystemMessageText(system) : "") + source);
    const lastEvent = calls.length;
    calls.push({ source, tokens: input + (options?.maxTokens ?? Infinity) });
    return reply(
      JSON.stringify({
        episodes: [
          {
            lastEvent,
            importance: "normal",
            title: "布局",
            brief: "建议保留侧栏",
            detailed: "还未决定。",
          },
        ],
      }),
    );
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const id = (await client.createProject({ title: "Batches", workspaces: [dir] })).project.id;
      const project = await engine.openProject(id);
      await talk(project, question);
      await client.patchSettings({
        models: { dreamer: { provider: faux.provider.id, modelId: "dream" } },
      });
      const snapshot = () => project.harness.snapshot(EpisodesDoc, context);
      await waitFor(async () => (await snapshot())?.inspected === 2, "both exchanges inspected");
      assert.deepEqual(
        (await snapshot())?.episodes.map(({ start, end }) => [start, end]),
        [
          [0, 1],
          [1, 2],
        ],
      );
      assert.equal(calls.length, 2);
      assert.ok(calls.every(({ tokens }) => tokens <= 8000));
      assert.ok(calls[0]?.source.includes(question));
      assert.ok(!calls[0]?.source.includes("答"));
      assert.ok(calls[1]?.source.includes(answer));
      assert.ok(!calls[1]?.source.includes("问"));
      assert.match(calls[1]?.source ?? "", /建议保留侧栏/);
      assert.doesNotMatch(calls[1]?.source ?? "", /还未决定/);
    },
    { faux, responseFactory },
  );
});

test("optional Dreamer publishes from original exchanges, compaction uses the view locally, and rebuilding reuses episodes", async () => {
  await withTempDir(async (dir) => {
    const faux = fauxProvider({
      models: [
        { id: MODEL_ID, contextWindow: 32_000 },
        { id: "dream", reasoning: true },
      ],
    });
    const exchange = `Keep this as a proposal.\n${"a".repeat(12_400)}`;
    const calls: string[] = [];
    let search = "";
    let path = "";
    let id = "";
    const responseFactory: FauxResponseFactory = (ctx, _, _state, model) => {
      const last = lastMessage(ctx);
      const text = last ? messageText(last) : "";
      if (model.id === "dream") {
        calls.push(text);
        return reply(
          JSON.stringify({
            episodes: [
              {
                lastEvent: 1,
                importance: "high",
                title: "Sidebar review",
                brief: "Pending user approval",
                detailed:
                  "The user requested a proposal. Moving the sidebar to the left has not been approved.",
              },
            ],
          }),
        );
      }
      if (last?.role === "toolResult") {
        search = text;
        return reply("I found the proposal.");
      }
      if (text === "Recall") return ask({ action: "search", query: "not been approved" });
      return reply("The left side is an option.");
    };
    const options = { dir, faux, responseFactory };
    await withTestEngine(async ({ engine, client }) => {
      id = (await client.createProject({ title: "Dream", workspaces: [dir] })).project.id;
      const project = await engine.openProject(id);
      const storageId = engine.store.getProjectStorageId(id);
      assert.ok(storageId);
      path = projectPaths(engine.layout, storageId).memoryIndex;
      await talk(project, exchange);
      assert.equal(calls.length, 0);
      await client.patchSettings({
        models: { dreamer: { provider: faux.provider.id, modelId: "dream" } },
      });
      await waitFor(
        async () => (await project.harness.snapshot(EpisodesDoc, context))?.episodes.length === 1,
        "episode published",
      );
      assert.equal(calls.length, 1);
      assert.ok(calls[0]?.includes(exchange));
      assert.match(calls[0] ?? "", /The left side is an option/);
      const before = await project.root.context(context);
      assert.ok(!before.head);
      await talk(project, `New objective. ${"b".repeat(2500)}`);
      const callCount = faux.state.callCount;
      assert.equal((await project.router.compact()).compacted, true);
      assert.equal(faux.state.callCount, callCount, "the foreground model never rewrites memory");
      const head = (await project.root.context(context)).head?.model?.[0];
      assert.ok(head);
      assert.match(
        messageText(head),
        /<memory>[\s\S]*Sidebar review[\s\S]*not been approved[\s\S]*<\/memory>\n<opening>/,
      );
      assert.doesNotMatch(messageText(head), /New objective|a{100}/);
      assert.ok((await project.usageReport()).byRole.dreamer.totalTokens > 0);
    }, options);
    await rm(path);
    await withTestEngine(async ({ engine }) => {
      const project = await engine.openProject(id);
      await talk(project, "Recall");
      assert.match(search, /0\.\.1[\s\S]*Sidebar review[\s\S]*not been approved/);
      assert.equal(calls.length, 1);
    }, options);
  });
});
