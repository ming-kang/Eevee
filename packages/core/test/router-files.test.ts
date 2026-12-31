import assert from "node:assert/strict";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { type LinkOrigin, routerInputData } from "@eevee/protocol";
import { RouterDispatchEntry, RouterMessageEntry } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { locateWorkspacePath } from "../src/workspace-paths.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  type ProjectFixture,
  roots,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

async function target(fixture: ProjectFixture, origin: LinkOrigin | number, ref: { path: string }) {
  return (
    await fixture.project.fileTarget(typeof origin === "number" ? { entryId: origin } : origin, ref)
  )?.target;
}

async function publish(fixture: ProjectFixture) {
  const { harness, root } = fixture.project;
  const tool = fauxAssistantMessage(
    [fauxText("![fig](eevee:file/docs/fig.png)"), fauxToolCall("ticket", { action: "list" })],
    { stopReason: "toolUse" },
  );
  const reply = fauxAssistantMessage(
    "```genui\n<Card><Link href='eevee:file/fig.png'>Figure</Link></Card>\n```\n\n[paper](eevee:file/paper.md#L1) [again](eevee:file/paper.md#L2) [missing](eevee:file/missing.md) ![plain](docs/fig.png)",
  );
  return harness.commit(async (tx) => {
    const first = await tx.appendEntry(AssistantEntry, root.id, { model: [tool] });
    const last = await tx.appendEntry(AssistantEntry, root.id, { model: [reply] });
    return { first, last };
  }, BACKGROUND_CONTEXT);
}

async function setup() {
  return openTestProject({
    project: { settings: { retry: { baseDelayMs: 1 } } },
    config: (dir) => ({ workspaces: roots(join(dir, "main"), join(dir, "docs")) }),
    async setup(dir) {
      for (const name of ["main", "docs", "other/docs"]) {
        const root = join(dir, name);
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "paper.md"), name);
        if (name !== "main") await writeFile(join(root, "fig.png"), name);
      }
    },
  });
}

test("workspace candidates only accept keys and deleted-file checks use paths", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const workspaces = fixture.config.current().workspaces;
  const [main, docs] = workspaces;
  assert.ok(main && docs);
  for (const workspace of [docs.path, "docs", "1"]) {
    await assert.rejects(locateWorkspacePath(workspaces, { workspace, path: "paper.md" }), {
      code: "workspace_not_found",
    });
  }
  const deleted = { workspace: main.key, path: "deleted.md" };
  const match = await locateWorkspacePath(workspaces, deleted, {
    isDeleted: async (root, path) => root === main.path && path === deleted.path,
  });
  assert.deepEqual(match?.target, deleted);
});

test("user, Worker, report and Ticket links stay on their source root across revisions", async (t) => {
  const f = await setup();
  t.after(() => f.close());
  const { project } = f;
  const [main, docs] = f.config.current().workspaces;
  assert.ok(main && docs);
  const ref = { path: "fig.png" };
  const pinned = { ...ref, workspace: docs.key };
  const link = "[picture](eevee:file/fig.png)";
  f.faux.setResponses(
    fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Send report"))
        return fauxAssistantMessage([fauxToolCall("message_router", { message: link })], {
          stopReason: "toolUse",
        });
      return fauxAssistantMessage(link);
    }),
  );
  await project.router.send("Prepared", {
    original: { text: link },
    request: { requestId: "original", fingerprint: "test" },
  });
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const input = (await conversationEntries(project.root)).find(
    (entry) => entry.model?.[0]?.role === "user",
  );
  assert.ok(input);
  const ticket = await routerCreateTicket(project, { content: `# Source\n${link}` });
  const { id: ticketId, workerId } = await startTicket(project, {
    title: "Reporting",
    prompt: "Send report",
  });
  await waitFor(() => isProjectQuiet(project), "report delivered");
  const { rows } = await project.agents.messages({ kind: "worker", ticketId, workerId });
  const report = rows.find((row) => row.kind === "report");
  const reply = rows.find((row) => row.kind === "text");
  assert.ok(report && reply);
  await project.settled();
  await writeFile(join(main.path, ref.path), "shadow");
  const updated = await routerEditTicket(project, ticket.id, {
    oldText: "Source",
    newText: "Updated",
  });
  await f.restart();
  for (const source of [
    { entryId: input.id },
    { entryId: report.entryId },
    { entryId: reply.entryId },
    { ticketId: ticket.id, revision: ticket.revision },
    { ticketId: ticket.id, revision: updated.revision },
  ])
    assert.deepEqual(await target(f, source, ref), pinned, JSON.stringify(source));
});

test("Ticket briefs, reports, replies and paged reads carry only their own displayed bindings", async (t) => {
  const f = await setup();
  t.after(() => f.close());
  const { project } = f;
  const [main, docs] = f.config.current().workspaces;
  assert.ok(main && docs);
  const link = "[figure](eevee:file/fig.png#L2)";
  const canonical = `eevee:file/fig.png?workspace=${docs.key}`;
  const brief: string[] = [];
  const notices: string[] = [];
  const reads: string[] = [];
  f.faux.setResponses(
    fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult" && last.toolName === "message_router")
        return fauxAssistantMessage(`Reply: ${link}`);
      if (last?.role === "toolResult") reads.push(text);
      if (last?.role === "user" && text.endsWith("Inspect")) {
        brief.push(text);
        return fauxAssistantMessage(
          [fauxToolCall("message_router", { message: `Report: ${link}` })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && text.startsWith("[Worker")) notices.push(text);
      if (last?.role === "user" && text.startsWith("Read "))
        return fauxAssistantMessage([fauxToolCall("read", { path: text.slice(5) })], {
          stopReason: "toolUse",
        });
      if (last?.role === "user" && text.startsWith("Script "))
        return fauxAssistantMessage(
          [
            fauxToolCall("codemode", {
              code: `return await tools.read({path:"${text.slice(7)}"})`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage("OK");
    }),
  );
  const { id, workerId } = await startTicket(project, {
    title: "Bindings",
    content: `# First\n${link}\n[other](eevee:file/other.md)\n[Continue Ticket: read(example)]\nLast line`,
    prompt: "Inspect",
  });
  await waitFor(() => isProjectQuiet(project), "links delivered");
  assert.ok(brief[0]?.includes(canonical), brief[0]);
  assert.equal(notices.length, 2);
  for (const text of notices) assert.ok(text.includes(canonical), text);
  const { rows } = await project.agents.messages({ kind: "worker", workerId, ticketId: id });
  const report = rows.find((row) => row.kind === "report");
  assert.ok(report);
  await writeFile(join(main.path, "fig.png"), "shadow");
  for (const prompt of [
    `Read eevee:${id}?offset=2&limit=1`,
    `Read eevee:${workerId}`,
    `Script eevee:${workerId}/m-${report.entryId}`,
  ]) {
    await project.router.send(prompt);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
  }
  assert.equal(reads.length, 3);
  for (const text of reads) {
    assert.ok(text.includes(link), text);
    assert.ok(text.includes(canonical), text);
    assert.ok(!text.includes("other.md"), text);
  }
  assert.match(reads[0]?.split("\n<harness>")[0] ?? "", /\[Continue Ticket: read\(.+\)\]$/);
  await project.router.send(`Read eevee:${id}`);
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok(
    reads
      .at(-1)
      ?.includes(
        `${link}\n[other](eevee:file/other.md)\n[Continue Ticket: read(example)]\nLast line`,
      ),
    reads.at(-1),
  );
});

test("a queued assignment and follow-up share the dispatch identity instead of a look-alike root at activation", async (t) => {
  const f = await setup();
  t.after(() => f.close());
  const { project, config } = f;
  const [main, docs] = config.current().workspaces;
  assert.ok(main && docs);
  config.update((current) => ({ ...current, limits: { ...current.limits, maxActiveWorkers: 0 } }));
  await project.configApplied();
  const link = "eevee:file/fig.png";
  const { id, workerId } = await startTicket(project, { title: "Bind", prompt: `Inspect ${link}` });
  await routerSendTicket(project, id, { kind: "send", workerId }, `Check ${link}`);
  await project.router.work.edit(id, {
    revision: 1,
    edits: [{ oldText: "Bind", newText: "Pinned" }],
    guidance: [{ workerId, message: `Recheck ${link}` }],
  });
  await project.settled();
  const dispatches = (await conversationEntries(project.root)).filter(RouterDispatchEntry.is);
  assert.equal(dispatches.length, 3);
  for (const entry of dispatches)
    assert.equal((await target(f, entry.id, { path: "fig.png" }))?.workspace, docs.key);
  await writeFile(join(main.path, "fig.png"), "shadow");
  f.faux.setResponses(fauxResponses(() => fauxAssistantMessage("OK")));
  config.update((current) => ({
    ...current,
    workspaces: [main],
    limits: { ...current.limits, maxActiveWorkers: 1 },
  }));
  await project.configApplied();
  await waitFor(() => isProjectQuiet(project), "queued Worker active");
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    100,
  );
  const instructions = items.filter(RouterMessageEntry.is);
  assert.equal(instructions.length, 3);
  for (const [i, entry] of instructions.entries()) {
    assert.equal(entry.data.text, dispatches[i]?.data.text);
    assert.equal(await target(f, entry.id, { path: "fig.png" }), undefined);
    assert.ok(entry.model?.some((m) => messageText(m).includes(`${link}?workspace=${docs.key}`)));
  }
});

test("a queued original binds at submission before a second root gains the same file", async (t) => {
  const f = await setup();
  const release = Promise.withResolvers<void>();
  const busy = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    await f.close();
  });
  const { project } = f;
  f.faux.setResponses([
    async () => {
      busy.resolve();
      await release.promise;
      return fauxAssistantMessage("ready");
    },
    fauxAssistantMessage("done"),
  ]);
  await project.router.send("Hold");
  await busy.promise;
  const [main, docs] = f.config.current().workspaces;
  assert.ok(main && docs);
  await project.router.send("Prepared", {
    mode: "followUp",
    original: { text: "Inspect eevee:file/fig.png。" },
    request: { requestId: "queued", fingerprint: "queued" },
  });
  await writeFile(join(main.path, "fig.png"), "shadow");
  release.resolve();
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const input = (await conversationEntries(project.root)).find((entry) =>
    entry.model?.some((m) => m.role === "user" && messageText(m).startsWith("Prepared")),
  );
  assert.ok(input);
  assert.equal((await target(f, input.id, { path: "fig.png" }))?.workspace, docs.key);
  assert.equal(routerInputData(input)?.text, "Inspect eevee:file/fig.png。");
  assert.ok(
    input.model?.some((m) => messageText(m).includes(`eevee:file/fig.png?workspace=${docs.key}`)),
  );
});

test("published links follow a relocated root, not a replacement at the same path", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(main && docs);
  const { first } = await publish(fixture);
  const ref = { path: "docs/fig.png" };
  const current = () => target(fixture, first.id, ref);
  const original = await current();
  assert.ok(original);
  const moved = { ...docs, path: join(fixture.dir, "other/docs"), binding: 2 };
  fixture.config.update((config) => ({ ...config, workspaces: [moved, main] }));
  await fixture.restart();
  assert.deepEqual(await current(), original);
  fixture.config.update((config) => ({ ...config, workspaces: [main] }));
  fixture.config.update((config) => ({
    ...config,
    workspaces: [main, { ...moved, key: "ws-new", binding: 1 }],
  }));
  await fixture.restart();
  assert.equal(await current(), undefined);
});

test("two Worker streams keep separate bindings for the same bare link after interruption", async (t) => {
  const f = await openTestProject({
    faux: fauxProvider({ models: [{ id: "faux-1" }], tokensPerSecond: 400 }),
    config: (dir) => ({ workspaces: roots(join(dir, "first"), join(dir, "second")) }),
    setup: async (dir) => {
      await mkdir(join(dir, "first"));
      await mkdir(join(dir, "second"));
      await writeFile(join(dir, "first", "a.png"), "first");
    },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return fauxAssistantMessage(
        last?.role === "user" && messageText(last).endsWith("Stream")
          ? `eevee:file/a.png ready ${"wait ".repeat(4000)}`
          : "OK",
      );
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const [a, b] = f.config.current().workspaces;
  assert.ok(a && b);
  const start = async () => {
    const { workerId } = await startTicket(project, { title: "Images", prompt: "Stream" });
    const conversationId = workerConversationId(workerId);
    const conversation = await project.harness.conversation(conversationId, BACKGROUND_CONTEXT);
    assert.ok(conversation);
    const status = () => project.harness.snapshot(LiveDoc, conversationId, BACKGROUND_CONTEXT);
    await waitFor(
      async () =>
        JSON.stringify((await status())?.generation?.message?.content ?? "").includes("ready"),
      "Worker stream",
    );
    const live = await status();
    assert.ok(live?.run && live.generation);
    return {
      conversation,
      origin: { conversationId, taskId: live.run.taskId, attempt: live.generation.attempt },
    };
  };
  const ref = { path: "a.png" };
  const first = await start();
  await writeFile(join(a.path, "unprinted.png"), "unprinted");
  assert.equal(await project.fileTarget(first.origin, { path: "unprinted.png" }), undefined);
  const match = await project.fileTarget(first.origin, ref);
  assert.equal(match?.location?.target.workspace, a.key);
  await rename(join(a.path, ref.path), join(b.path, ref.path));
  const second = await start();
  assert.equal((await target(f, second.origin, ref))?.workspace, b.key);
  await writeFile(join(a.path, ref.path), "shadow");
  assert.equal((await project.fileTarget(first.origin, ref))?.location, undefined);
  const entries = [];
  for (const { conversation, origin } of [first, second]) {
    await conversation.abort(BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    const entry = (await conversationEntries(conversation)).find((e) => AssistantEntry.is(e));
    assert.ok(entry);
    entries.push({ id: entry.id, origin, expected: origin === first.origin ? a.key : b.key });
  }
  await waitFor(() => isProjectQuiet(project), "Workers interrupted");
  await f.restart();
  for (const { id, origin, expected } of entries) {
    assert.equal((await target(f, origin, ref))?.workspace, expected);
    assert.equal((await target(f, id, ref))?.workspace, expected);
  }
});

test("a partial restored after shutdown keeps the generating request's workspace", async (t) => {
  const fixture = await openTestProject({
    faux: fauxProvider({ models: [{ id: "faux-1" }], tokensPerSecond: 400 }),
    config: (dir) => ({ workspaces: roots(join(dir, "app"), join(dir, "docs")) }),
    async setup(dir) {
      for (const root of ["app", "docs"]) {
        await mkdir(join(dir, root));
        await writeFile(join(dir, root, "pic.png"), root);
      }
    },
    project: { settings: { retry: { enabled: false } } },
  });
  t.after(() => fixture.close());
  const { project, config } = fixture;
  const [app, docs] = config.current().workspaces;
  assert.ok(app && docs);
  fixture.faux.setResponses([
    fauxAssistantMessage(
      `![img](eevee:file/pic.png) ![named](eevee:file/docs/pic.png) ready ${"stream ".repeat(4000)}`,
    ),
  ]);
  await project.router.send("Show it");
  await waitFor(async () => {
    const live = await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT);
    return JSON.stringify(live?.generation?.message?.content ?? "").includes("ready");
  }, "streamed picture");
  const live = await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT);
  assert.ok(live?.run && live.generation);
  const generation = {
    conversationId: project.root.id,
    taskId: live.run.taskId,
    attempt: live.generation.attempt,
  };
  const named = { path: "docs/pic.png" };
  const picture = { workspace: docs.key, path: "pic.png" };
  assert.deepEqual(await target(fixture, generation, named), picture);
  assert.equal(await target(fixture, generation, { path: "pic.png" }), undefined);
  await rm(join(app.path, "pic.png"));
  await mkdir(join(app.path, "docs"));
  await writeFile(join(app.path, named.path), "shadow");
  const moved = { ...docs, path: join(fixture.dir, "moved"), binding: 2 };
  await rename(docs.path, moved.path);
  config.update((current) => ({ ...current, workspaces: [moved, app] }));
  assert.deepEqual(await target(fixture, generation, named), picture);
  const resumed = await fixture.restart();
  await resumed.root.waitForIdle(BACKGROUND_CONTEXT);
  const partial = (await conversationEntries(resumed.root)).find((entry) =>
    entry.model?.some((m) => m.role === "assistant" && m.stopReason === "aborted"),
  );
  assert.ok(partial);
  assert.equal(await target(fixture, partial.id, { path: "pic.png" }), undefined);
  assert.deepEqual(await target(fixture, partial.id, named), picture);
  assert.deepEqual(await target(fixture, generation, named), picture);
});

test("a move during generation resolves prompt names against the snapshot and reads the new directory", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(main && docs);
  faux.setResponses([
    async () => {
      const moved = { ...docs, path: join(fixture.dir, "renamed"), binding: 2 };
      await rename(docs.path, moved.path);
      config.update((current) => ({ ...current, workspaces: [moved, main] }));
      return fauxAssistantMessage("[labelled](eevee:file/docs/fig.png)");
    },
  ]);
  await project.router.send("Show it");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const reply = (await conversationEntries(project.root)).find((entry) => AssistantEntry.is(entry));
  assert.ok(reply);
  await fixture.restart();
  assert.deepEqual(await target(fixture, reply.id, { path: "docs/fig.png" }), {
    workspace: docs.key,
    path: "fig.png",
  });
});

test("each Router request binds links to the list in its own prompt, including tool rounds", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(main && docs);
  const text = "![paper](eevee:file/paper.md)";
  config.update((current) => ({ ...current, workspaces: [main] }));
  faux.setResponses([
    () => {
      config.update((current) => ({ ...current, workspaces: [docs, main] }));
      return fauxAssistantMessage([fauxText(text), fauxToolCall("ticket", { action: "list" })], {
        stopReason: "toolUse",
      });
    },
    () => {
      config.update((current) => ({ ...current, workspaces: [main, docs] }));
      return fauxAssistantMessage(text);
    },
  ]);
  await project.router.send("Show both");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const replies = (await conversationEntries(project.root)).filter((entry) =>
    AssistantEntry.is(entry),
  );
  assert.equal(replies.length, 2);
  await fixture.restart();
  for (const [index, reply] of replies.entries()) {
    const ref = { path: "paper.md" };
    assert.deepEqual(
      await target(fixture, reply.id, ref),
      index === 0 ? { ...ref, workspace: main.key } : undefined,
    );
  }
});

test("a link copied while streaming follows the published reply across retries and restarts", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(main && docs);
  let generation: Extract<LinkOrigin, { attempt: number }> | undefined;
  faux.setResponses([
    () => {
      config.update((current) => ({ ...current, workspaces: [docs, main] }));
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
      });
    },
    async () => {
      const live = await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT);
      if (live?.run && live.generation)
        generation = {
          conversationId: project.root.id,
          taskId: live.run.taskId,
          attempt: live.generation.attempt,
        };
      return fauxAssistantMessage("[picture](eevee:file/fig.png)");
    },
  ]);
  await project.router.send("Show the paper");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok(generation);
  assert.equal(generation.attempt, 2);
  config.update((current) => ({ ...current, workspaces: [main, docs] }));
  await fixture.restart();
  const ref = { path: "fig.png" };
  assert.deepEqual(await target(fixture, generation, ref), { workspace: docs.key, ...ref });
  assert.equal(await target(fixture, generation, { path: "paper.md" }), undefined);
  assert.equal(await target(fixture, { ...generation, attempt: 1 }, ref), undefined);
});

test("Router links bind at publication, before the first read in a later project life", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(main && docs);
  const { first, last } = await publish(fixture);
  fixture.config.update((config) => ({ ...config, workspaces: [docs, main] }));
  await fixture.restart();
  const paper = { path: "paper.md" };
  assert.equal(await target(fixture, last.id, paper), undefined);
  assert.deepEqual(await target(fixture, last.id, { path: "docs/fig.png" }), {
    workspace: docs.key,
    path: "fig.png",
  });
  assert.deepEqual(await target(fixture, last.id, { path: "fig.png" }), {
    workspace: docs.key,
    path: "fig.png",
  });
  assert.equal(await target(fixture, first.id, paper), undefined);

  const entries = (await conversationEntries(fixture.project.root)).filter((entry) =>
    AssistantEntry.is(entry),
  );
  assert.deepEqual(
    entries.map((entry) => entry.model),
    [first.model, last.model],
  );
  await rm(join(main.path, "paper.md"));
  const next = await publish(fixture);
  await fixture.restart();
  assert.deepEqual(await target(fixture, next.last.id, paper), {
    workspace: docs.key,
    ...paper,
  });
  assert.equal(await target(fixture, last.id, paper), undefined);
});

test("Router tool text keeps the named fallback, never a shadow, deleted source or replacement root", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(main && docs);
  const { first, last } = await publish(fixture);
  const image = { path: "docs/fig.png" };
  const pinned = { workspace: docs.key, path: "fig.png" };
  assert.deepEqual(await target(fixture, first.id, image), pinned);
  await fixture.project.settled();
  await mkdir(join(main.path, "docs"));
  await writeFile(join(main.path, image.path), "shadow");
  await writeFile(join(main.path, "missing.md"), "too late");
  await fixture.restart();
  assert.deepEqual(await target(fixture, first.id, image), pinned);
  assert.equal(await target(fixture, last.id, { path: "missing.md" }), undefined);
  await rm(join(docs.path, "fig.png"));
  assert.deepEqual(await target(fixture, first.id, image), pinned);
  await assert.rejects(locateWorkspacePath(fixture.config.current().workspaces, pinned), {
    code: "file_not_found",
  });
  await writeFile(join(docs.path, "fig.png"), "updated");
  assert.deepEqual(await target(fixture, first.id, image), pinned);
  for (const workspaces of [
    [main],
    [main, { key: "ws-new", path: join(fixture.dir, "other/docs"), binding: 1 }],
  ] as const) {
    fixture.config.update((config) => ({ ...config, workspaces: [...workspaces] }));
    await fixture.restart();
    assert.equal(await target(fixture, first.id, image), undefined);
  }
});

test("Unbound entries never re-resolve printed links against the current workspace", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(main && docs);
  const outside = join(fixture.dir, "other/docs");
  await symlink(
    outside,
    join(main.path, "outside"),
    process.platform === "win32" ? "junction" : "dir",
  );
  let id = 0;
  await fixture.restart(async (storage, models) => {
    const harness = await Harness.open(
      storage,
      { models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    try {
      const entry = await harness.commit(
        (tx) =>
          tx.appendEntry(AssistantEntry, ROOT_CONVERSATION_ID, {
            model: [
              fauxAssistantMessage(
                "[paper](eevee:file/paper.md?workspace=1) [outside](eevee:file/outside/fig.png)",
              ),
            ],
          }),
        BACKGROUND_CONTEXT,
      );
      id = entry.id;
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  assert.equal(await target(fixture, id, { path: "paper.md" }), undefined);
  assert.equal(await target(fixture, id, { path: "outside/fig.png" }), undefined);
  assert.equal(await target(fixture, id + 1, { path: "paper.md" }), undefined);
});

test("Images in a stopped reply stay bound to the files they showed", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(main && docs);
  const text = [
    "[paper](eevee:file/paper.md) [![wrapped](eevee:file/docs/fig.png)](https://example.com)",
    "```genui",
    '<Image src="eevee:file/fig.png" alt="Figure" />',
    '<Image src="eevee:file/gone.png" alt="Gone" />',
    '<Image src="eevee:file/fig.png',
  ].join("\n");
  const { harness, root } = fixture.project;
  const stop = (stopReason: "aborted" | "error" | "stop") =>
    harness.commit(
      (tx) =>
        tx.appendEntry(AssistantEntry, root.id, {
          model: [fauxAssistantMessage(text, { stopReason })],
        }),
      BACKGROUND_CONTEXT,
    );
  const stopped = await stop("aborted");
  const broken = await stop("error");
  const finished = await stop("stop");
  const image = { path: "fig.png" };
  const pinned = { workspace: docs.key, path: "fig.png" };

  assert.deepEqual(await target(fixture, stopped.id, image), pinned);
  for (const entry of [stopped, finished])
    assert.deepEqual(await target(fixture, entry.id, { path: "docs/fig.png" }), pinned);
  for (const ref of [{ path: "paper.md" }])
    assert.equal(await target(fixture, stopped.id, ref), undefined);
  assert.equal(await target(fixture, broken.id, image), undefined);

  await writeFile(join(main.path, "gone.png"), "too late");
  await writeFile(join(main.path, "fig.png"), "same name");
  fixture.config.update((config) => ({ ...config, workspaces: [docs, main] }));
  await fixture.restart();
  assert.deepEqual(await target(fixture, stopped.id, image), pinned);
  assert.equal(await target(fixture, stopped.id, { path: "gone.png" }), undefined);
  await rm(join(docs.path, "fig.png"));
  assert.deepEqual(await target(fixture, stopped.id, image), pinned);
  await writeFile(join(docs.path, "fig.png"), "back");
  fixture.config.update((config) => ({ ...config, workspaces: [main] }));
  await fixture.restart();
  assert.equal(await target(fixture, stopped.id, image), undefined);
});
