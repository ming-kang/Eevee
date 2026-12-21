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
import { annotationBlock, type NoteId, type ProjectId, TicketId } from "@eevee/protocol";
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
      const project = await engine.openProject(id);
      await talk(project, original);
      await talk(project, "Browse");
      assert.equal(pages.length, 6);
      for (const page of pages.slice(0, 3)) assert.match(page, /3 events .*Past discussion/);
      assert.match(pages[3] ?? "", /\[0 .* user\] Past discussion .*…\n.*cursor=0/);
      assert.doesNotMatch(pages[3] ?? "", /Original ending/);
      assert.match(pages[4] ?? "", /\[1 .* assistant\] Noted\./);
      assert.ok(pages[5]?.includes(original));
      assert.match(pages[5] ?? "", /\[1 eevee:m-\d+ .* assistant\]\nNoted\./);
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
    let obsolete = "";
    const responseFactory: FauxResponseFactory = (ctx) => {
      const last = lastMessage(ctx);
      if (last?.role === "toolResult") {
        recalls.push(messageText(last));
        return reply("Found.");
      }
      if (last && messageText(last) === "Recall") return ask({ action: "read", range: "0..1" });
      if (last && messageText(last) === "Old link")
        return reply([fauxToolCall("read", { path: obsolete })], { stopReason: "toolUse" });
      if (last && messageText(last) === "Search")
        return ask({ action: "search", query: "  项目伙伴  ", source: "user" });
      return reply(++attempt === 1 ? "Obsolete answer" : "Current answer");
    };
    const options = { dir, faux, responseFactory };
    await withTestEngine(async ({ engine, client }) => {
      projectId = (await client.createProject({ title: "History", workspaces: [dir] })).project.id;
      const project = await engine.openProject(projectId);
      path = projectPaths(engine.layout, projectId).routerIndex;
      await talk(project, `${"甲".repeat(500)}项目伙伴\nKeep this exact line.${"乙".repeat(500)}`);
      const previous = (await project.root.entries({}, 10, undefined, context)).items.find(
        (entry) => entry.model?.[0]?.role === "assistant",
      );
      assert.ok(previous);
      obsolete = `eevee:m-${previous.id}`;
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
      await talk(await engine.openProject(projectId), "Old link");
      assert.match(recalls[3] ?? "", /No such Router message/);
      assert.doesNotMatch(recalls[3] ?? "", /Current answer|Obsolete answer/);
    }, options);
  });
});

test("Worker history and file reads cannot access Router history, even with a message link", async () => {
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
        return reply([fauxToolCall("read", { path: uri })], { stopReason: "toolUse" });
      return reply("Finished.");
    }
    workerTools = getCurrentTools(ctx.messages).map((tool) => tool.name);
    return ask({ action: "search", query: "Router-only text" });
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const { project } = await client.createProject({ title: "Access", workspaces: [dir] });
      const work = await createRouterWork(engine, project.id);
      await talk(work.handle, "Router-only text");
      const original = (await work.handle.root.entries({}, 10, undefined, context)).items.find(
        (entry) =>
          entry.model?.[0]?.role === "user" && messageText(entry.model[0]) === "Router-only text",
      );
      assert.ok(original);
      uri = `eevee:m-${original.id}`;
      const ticket = await work.create({ title: "Access" });
      await work.send(ticket.id, { kind: "start", title: "Inspect" }, uri);
      await waitFor(
        () => results.length === 3,
        "Worker searched and read history and tried the link",
      );
      assert.ok(workerTools.includes("read") && workerTools.includes("history"));
      assert.deepEqual(
        results.map((result) => result.failed),
        [false, false, true],
      );
      assert.match(results[0]?.text ?? "", /No matches/);
      assert.ok(results[1]?.text.includes(uri));
      for (const result of results) assert.doesNotMatch(result.text, /Router-only text/);
      assert.equal(existsSync(projectPaths(engine.layout, project.id).routerIndex), false);
    },
    { responseFactory },
  );
});

test("retry excludes already indexed tool-turn messages without reassigning their links", async () => {
  let oldLink = "";
  let first = true;
  const results: string[] = [];
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      const text = messageText(last);
      if (first) {
        first = false;
        oldLink = text.match(/eevee:m-\d+/)?.[0] ?? "";
        return reply("Old conclusion");
      }
      results.push(text);
      return reply("Done.");
    }
    if (first)
      return reply(
        [
          fauxText("Old reasoning in public"),
          fauxToolCall("history", { action: "search", source: "assistant" }),
        ],
        { stopReason: "toolUse" },
      );
    if (last && messageText(last) === "Old link") return ask({ action: "read", range: oldLink });
    if (last && messageText(last) === "Current") return ask({ action: "read", range: "1" });
    return reply("Replacement");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const id = (await client.createProject({ title: "Retry", workspaces: [dir] })).project.id;
      const project = await engine.openProject(id);
      await talk(project, "Consider this.");
      assert.match(oldLink, /^eevee:m-\d+$/);
      await project.router.retry();
      await project.root.waitForIdle(context);
      await talk(project, "Old link");
      await talk(project, "Current");
      assert.match(results[0] ?? "", /No such Router message/);
      assert.match(results[1] ?? "", /\[1 eevee:m-\d+ .* assistant\]\nReplacement$/);
      assert.ok(!results[1]?.includes(oldLink));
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
      if (last?.role === "user" && messageText(last).includes("<kept-start>"))
        return reply("Handoff from the Router.");
      if (last?.role === "toolResult") {
        recalled = messageText(last);
        return reply(`Current reply ${"z".repeat(2800)}`);
      }
      return reply(
        [fauxText("Before recall"), fauxToolCall("history", { action: "read", range: "0" })],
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
        assert.doesNotMatch(messageText(head), /<history>|Current reply/);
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
        if (last.toolName === "history") {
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
      path = projectPaths(engine.layout, projectId).routerIndex;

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
  const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 32_000 }] });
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
    if (text?.startsWith("Read "))
      return reply([fauxToolCall("read", { path: text.slice(5) })], { stopReason: "toolUse" });
    if (text === "Search through Code Mode") {
      const code =
        'return await tools.history({action: "search", query: "Exact second line", source: "user"});';
      return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
    }
    if (text?.startsWith("Nested ")) {
      const code = `return await tools.read({path: ${JSON.stringify(text.slice(7))}, offset: 2, limit: 1});`;
      return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
    }
    if (text === "Recall") return ask({ action: "read", range: "0..1" });
    if (text?.includes("<kept-start>")) return reply("Handoff only.");
    return reply("Original answer.");
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const {
        project: { id },
      } = await client.createProject({
        title: "History",
        workspaces: [dir],
        tools: { router: { codemode: true } },
      });
      const project = await engine.openProject(id);
      const path = projectPaths(engine.layout, id).routerIndex;
      const request = `Original request. ${"a".repeat(12_400)}\nExact second line.\nEnd of request.`;
      await talk(project, request);
      await talk(project, `Different topic. ${"b".repeat(3000)}`);
      assert.equal((await project.router.compact()).compacted, true);
      assert.equal(existsSync(path), false);
      assert.deepEqual(calls, [MODEL_ID, MODEL_ID, MODEL_ID]);
      await writeFile(join(dir, "notes.txt"), "Workspace notes");
      await talk(project, "Read notes.txt");
      assert.equal(recalled, "Workspace notes");
      assert.equal(existsSync(path), false);
      await talk(project, "Recall");
      assert.ok(existsSync(path));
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

test("Router Code Mode can create and list notes and read their lines without opening history", async () => {
  const markdown = `# Router only\n${"中".repeat(350)}\n- [ ] Exact second item\nEnd of note`;
  const results: string[] = [];
  const responseFactory: FauxResponseFactory = (ctx) => {
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      results.push(messageText(last));
      return reply("Done.");
    }
    const request = last && messageText(last);
    if (request?.startsWith("Read "))
      return reply([fauxToolCall("read", { path: request.slice(5) })], { stopReason: "toolUse" });
    const code = request?.startsWith("Line ")
      ? `return await tools.read({path: ${JSON.stringify(request.slice(5))}, offset: 3, limit: 1});`
      : `await tools.notes({action: "add", text: ${JSON.stringify(markdown)}}); return await tools.notes({action: "list"});`;
    return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir], tools: { router: { codemode: true } } });
      const project = await engine.openProject(id);
      await talk(project, "Create and list");
      assert.match(results[0] ?? "", /Router only/);
      assert.doesNotMatch(results[0] ?? "", /End of note/);
      const { notes } = await client.getNotes(id, null);
      assert.equal(notes.length, 1);
      const uri = `eevee:${notes[0]?.id}`;
      await talk(project, `Read ${uri}`);
      assert.equal(results[1], markdown);
      await talk(project, `Line ${uri}`);
      assert.match(results[2] ?? "", /Exact second item/);
      assert.doesNotMatch(results[2] ?? "", /Router only|中|End of note/);
      assert.equal(existsSync(projectPaths(engine.layout, id).routerIndex), false);
    },
    { responseFactory },
  );
});

test("Workers cannot read note URIs or invoke the Router notes tool", async () => {
  let uri = "";
  const results: { failed: boolean; text: string }[] = [];
  let tools: string[] = [];
  const responseFactory: FauxResponseFactory = (ctx) => {
    if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
    const last = lastMessage(ctx);
    if (last?.role === "toolResult") {
      results.push({ failed: last.isError, text: messageText(last) });
      if (results.length === 1)
        return reply([fauxToolCall("notes", { action: "list" })], { stopReason: "toolUse" });
      return reply("Done.");
    }
    tools = getCurrentTools(ctx.messages).map((tool) => tool.name);
    return reply([fauxToolCall("read", { path: uri })], { stopReason: "toolUse" });
  };
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const { project } = await client.createProject({ workspaces: [dir] });
      const note = await client.editNote(project.id, { text: "Unpublished research" });
      uri = `eevee:${note.id}`;
      const work = await createRouterWork(engine, project.id);
      const ticket = await work.create({ title: "Access" });
      await work.send(ticket.id, { kind: "start", title: "Inspect" }, uri);
      await waitFor(() => results.length === 2, "Worker attempted a note read and list");
      assert.ok(tools.includes("read") && !tools.includes("notes"));
      for (const result of results) {
        assert.equal(result.failed, true);
        assert.doesNotMatch(result.text, /Unpublished research/);
      }
    },
    { responseFactory },
  );
});

test("indexed note backlinks retain user quotes but replace regenerated Markdown links across rebuilds", async () => {
  await withTempDir(async (dir) => {
    let id: ProjectId;
    let noteId: NoteId;
    let path = "";
    let attempt = 0;
    const responseFactory: FauxResponseFactory = () =>
      reply(
        ++attempt === 1
          ? `Obsolete [reference](eevee:${noteId})`
          : `Replacement [reference](eevee:${noteId})`,
      );
    const options = { dir, faux: fauxProvider({ models: [{ id: MODEL_ID }] }), responseFactory };
    const current = await withTestEngine(async ({ engine, client }) => {
      id = (await client.createProject({ workspaces: [dir] })).project.id;
      const project = await engine.openProject(id);
      path = projectPaths(engine.layout, id).routerIndex;
      noteId = (await client.editNote(id, { text: "Original passage" })).id;
      const quote = annotationBlock([
        {
          source: { kind: "note", id: noteId },
          excerpt: "Original passage",
          feedback: "Explain this passage",
        },
      ]);
      await talk(project, `${quote}\n\nPlease clarify.`);
      const links = async () => (await client.getNoteBacklinks(id, noteId)).messages;
      const first = await links();
      assert.ok(existsSync(path));
      assert.deepEqual(
        first.map((item) => [item.source, item.preview]),
        [
          ["assistant", `Obsolete [reference](eevee:${noteId})`],
          ["user", "Explain this passage"],
        ],
      );
      await project.router.retry();
      await project.root.waitForIdle(context);
      const next = await links();
      assert.equal(next.length, 2);
      assert.deepEqual(next[1], first[1]);
      assert.equal(next[0]?.source, "assistant");
      assert.match(next[0]?.preview ?? "", /^Replacement/);
      assert.notEqual(next[0]?.entryId, first[0]?.entryId);
      return next;
    }, options);
    await rm(path);
    await withTestEngine(async ({ client }) => {
      assert.deepEqual((await client.getNoteBacklinks(id, noteId)).messages, current);
      assert.ok(existsSync(path));
    }, options);
  });
});
