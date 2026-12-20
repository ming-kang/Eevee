import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxProvider,
  fauxText,
  fauxToolCall,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { ProjectHandle } from "@eevee/core";
import { type ProjectId, TicketId } from "@eevee/protocol";
import { projectPaths } from "../src/data-dir.ts";
import {
  createRouterWork,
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

const ask = (args: Record<string, string | number>) =>
  reply([fauxToolCall("memory", args)], { stopReason: "toolUse" });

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
    if (pages.length === 5) return ask({ action: "read", range: "0" });
    return reply("Done.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const id = (await client.createProject({ title: "Calendar", workspaces: [dir] })).project.id;
      const project = await engine.openProject(id);
      await talk(project, original);
      await talk(project, "Browse");
      assert.equal(pages.length, 6);
      for (const page of pages.slice(0, 3)) assert.match(page, /3 events .*Past discussion/);
      assert.match(pages[3] ?? "", /\[0 .* user\] Past discussion .*…\n.*cursor=0/);
      assert.doesNotMatch(pages[3] ?? "", /Original ending/);
      assert.match(pages[4] ?? "", /\[1 .* assistant\] Noted\./);
      assert.ok(pages[5]?.includes(original));
      await talk(project, "List");
      assert.match(pages[6] ?? "", /user\] List\n.*user\] Browse\n.*cursor=2/);
      await talk(project, "Invalid");
      assert.match(pages[7] ?? "", /valid calendar date/);
    },
    { faux, responseFactory },
  );
});

test("Router recall excludes a regenerated answer, including after rebuilding the index", async () => {
  await withTempDir(async (dir) => {
    let projectId: ProjectId;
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
      path = projectPaths(engine.layout, projectId).memoryIndex;
      await talk(project, `${"甲".repeat(500)}项目伙伴\nKeep this exact line.${"乙".repeat(500)}`);
      await project.router.retry();
      await project.root.waitForIdle(context);
      await talk(project, "Recall");
      await talk(project, "Search");
      assert.match(recalls[0] ?? "", /项目伙伴\nKeep this exact line.[\s\S]*Current answer/);
      assert.doesNotMatch(recalls[0] ?? "", /Obsolete answer/);
      assert.match(recalls[1] ?? "", /\[0 .* user\]\n…甲+项目伙伴\nKeep this exact line\.乙+…/);
    }, options);
    await rm(path);
    await withTestEngine(async ({ engine }) => {
      await talk(await engine.openProject(projectId), "Recall");
      assert.equal(recalls.length, 3);
      assert.equal(recalls[2], recalls[0]);
    }, options);
  });
});

test("recall sees settled events during a tool turn without overriding Router compaction", async () => {
  await withTempDir(async (dir) => {
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 32_000 }] });
    let recalled = "";
    const responseFactory: FauxResponseFactory = (ctx) => {
      const last = lastMessage(ctx);
      if (last?.role === "user" && messageText(last).includes("<kept-start>"))
        return reply("Handoff from the Router.");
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
        assert.match(
          messageText(head),
          /<opening>[\s\S]*My original request[\s\S]*Handoff from the Router\./,
        );
        assert.doesNotMatch(messageText(head), /<memory>|Current reply/);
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
    let projectId: ProjectId;
    let ticketId: TicketId;
    let path = "";
    const direct = `Direct dispatch original\n${"d".repeat(240)}\nDirect tail`;
    const nested = `Nested dispatch original\n${"n".repeat(240)}\nNested tail`;
    const userOnly = "A directly dispatched Worker message is recorded as a Router dispatch.";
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
        if (last.toolName === "codemode" || (last.toolName === "worker" && !last.isError)) {
          return readAll();
        }
        return reply("Failed as expected.");
      }
      if (text === "Fail a send") {
        return reply(
          [
            fauxToolCall("worker", {
              action: "start",
              ticketId: TicketId.from(999),
              title: "Failed send",
              prompt: failed,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text === "Dispatch directly") {
        return reply(
          [
            fauxToolCall("worker", {
              action: "start",
              ticketId,
              title: "Direct dispatch",
              prompt: direct,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text === "Dispatch through Code Mode") {
        return reply(
          [
            fauxToolCall("codemode", {
              code: `await tools.worker(${JSON.stringify({ action: "start", ticketId, title: "Nested dispatch", prompt: nested })}); throw new Error("later failure");`,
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
      const work = await createRouterWork(engine, projectId);
      ticketId = (await work.create({ title: "Long messages" })).id;
      path = projectPaths(engine.layout, projectId).memoryIndex;

      await talk(project, "Fail a send");
      await talk(project, "Dispatch directly");
      assert.match(recalls.at(-1) ?? "", new RegExp(direct));
      await talk(project, "Dispatch through Code Mode");
      const beforeRebuild = recalls.at(-1) ?? "";
      assert.equal(occurrences(beforeRebuild, direct), 1);
      assert.equal(occurrences(beforeRebuild, nested), 1);
      assert.ok(beforeRebuild.indexOf(direct) < beforeRebuild.indexOf(nested));
      assert.doesNotMatch(beforeRebuild, new RegExp(failed));

      await work.send(ticketId, { kind: "start", title: "User dispatch" }, userOnly);
      await talk(project, "Recall");
      assert.match(recalls.at(-1) ?? "", new RegExp(userOnly));
      const entries = await project.root.entries({ order: "ascending" }, 200, undefined, context);
      const facts = entries.items.filter((entry) => entry.kind === "eevee.router-dispatch");
      assert.equal(facts.length, 3);
      const data = facts.map((entry) => entry.data as { ticketId: TicketId; text: string });
      assert.deepEqual(
        data.map((fact) => ({ ticketId: fact.ticketId, text: fact.text })),
        [
          { ticketId, text: direct },
          { ticketId, text: nested },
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
      const project = await engine.openProject(projectId);
      await talk(project, "Recall");
      const rebuilt = recalls.at(-1) ?? "";
      assert.equal(occurrences(rebuilt, direct), 1);
      assert.equal(occurrences(rebuilt, nested), 1);
      assert.ok(rebuilt.indexOf(direct) < rebuilt.indexOf(nested));
    }, options);
  });
});

test("only recall opens the index, and it can recover pre-compaction exchanges from the session", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 32_000 }, { id: "dream" }] });
  const calls: string[] = [];
  let recalled = "";
  const responseFactory: FauxResponseFactory = (ctx, _, _state, model) => {
    calls.push(model.id);
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      recalled = messageText(last);
      return reply("Found.");
    }
    const text = last && messageText(last);
    if (text === "Recall") return ask({ action: "read", range: "0..1" });
    if (text?.includes("<kept-start>")) return reply("Handoff only.");
    return reply("Original answer.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      await client.patchSettings({
        models: { dreamer: { provider: faux.provider.id, modelId: "dream" } },
      });
      const id = (await client.createProject({ title: "History", workspaces: [dir] })).project.id;
      const project = await engine.openProject(id);
      const path = projectPaths(engine.layout, id).memoryIndex;
      const request = `Original request. ${"a".repeat(12_400)} End of request.`;
      await talk(project, request);
      await talk(project, `Different topic. ${"b".repeat(3000)}`);
      assert.equal((await project.router.compact()).compacted, true);
      assert.equal(existsSync(path), false);
      assert.deepEqual(calls, [MODEL_ID, MODEL_ID, MODEL_ID]);
      await talk(project, "Recall");
      assert.ok(existsSync(path));
      assert.ok(recalled.includes(request));
      assert.match(recalled, /Original answer\./);
      assert.doesNotMatch(recalled, /Handoff only|Different topic/);
    },
    { faux, responseFactory },
  );
});
