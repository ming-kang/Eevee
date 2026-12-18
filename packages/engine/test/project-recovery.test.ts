import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createEeveeClient, type ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import { projectPaths } from "../src/data-dir.ts";
import { Engine } from "../src/engine.ts";
import { startForegroundEngine } from "../src/index.ts";
import {
  createRouterWork,
  interruptEngine,
  lastMessage,
  MODEL_ID,
  messageText,
  waitFor,
  withTempDir,
} from "./helpers.ts";

async function startHomeEngine(
  home: string,
  options: { readonly recoverProjects?: boolean; readonly maxActiveWorkers?: number } = {},
) {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const prompts: string[] = [];
  faux.setResponses(
    Array.from({ length: 20 }, () => (context: Parameters<typeof lastMessage>[0]) => {
      const last = lastMessage(context);
      prompts.push(last === undefined ? "" : messageText(last));
      return fauxAssistantMessage("ack");
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const slot = { provider: faux.provider.id, modelId: MODEL_ID };
  const openedIds: string[] = [];
  const foreground = await startForegroundEngine({
    ...options,
    env: { EEVEE_HOME: home },
    port: 0,
    userHomeDir: null,
    models,
    defaultModelSlots: { router: slot, worker: slot },
    openProjectStorage: async (sessionDbPath, project) => {
      openedIds.push(project.id);
      return openNodeSqliteStorage(sessionDbPath);
    },
  });
  return { foreground, engine: foreground.engine, openedIds, prompts };
}

test("project summaries come from persisted activity without opening projects", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(join(dir, "ws"), { recursive: true });
    const setup = await Engine.open({ env: { EEVEE_HOME: home }, userHomeDir: null });
    const create = async (title: string) =>
      (await setup.projects.create({ workspaces: [join(dir, "ws")], title })).id;
    const brokenId = await create("Broken");
    const liveId = await create("Live");
    const broken = {
      projectId: brokenId,
      routerActivity: "idle" as const,
      runningTicketCount: 0,
      pendingQuestionCount: 2,
      failedCount: 1,
    };
    setup.store.saveProjectActivity(broken, false);
    await writeFile(projectPaths(setup.layout, brokenId).sessionDb, "not a sqlite database");
    await setup.close();

    const ctx = await startHomeEngine(home, { recoverProjects: false });
    const abort = new AbortController();
    const events: ProjectSummariesStreamEvent[] = [];
    const client = createEeveeClient({ baseUrl: ctx.foreground.url });
    const reading = (async () => {
      for await (const event of client.streamProjectSummaries({ signal: abort.signal })) {
        events.push(event);
      }
    })().catch(() => undefined);
    try {
      await waitFor(() => events[0]?.type === "snapshot", "summary snapshot");
      assert.deepEqual(events[0], {
        type: "snapshot",
        summaries: ctx.engine.snapshotAllSummaries(),
      });
      assert.deepEqual(ctx.engine.snapshotAllSummaries()[brokenId], broken);
      assert.deepEqual(ctx.openedIds, []);

      const live = await ctx.engine.openProject(liveId);
      await live.questions.create({ items: [{ question: "Ready?" }] });
      await waitFor(
        () =>
          events.some(
            (event) =>
              event.type === "summary" &&
              event.projectId === liveId &&
              event.summary.pendingQuestionCount === 1,
          ),
        "live summary",
      );
      await assert.rejects(ctx.engine.openProject(brokenId));
      assert.deepEqual(ctx.engine.snapshotAllSummaries()[brokenId], broken);
    } finally {
      abort.abort();
      await reading;
      await ctx.foreground.close();
    }
  });
});

test("startup reopens only projects with unfinished work", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const first = await startHomeEngine(home, { maxActiveWorkers: 0 });
    await first.foreground.recovery;
    const queuedId = (await first.engine.projects.create({ workspaces: [ws], title: "Queued" })).id;
    const settledId = (await first.engine.projects.create({ workspaces: [ws], title: "Settled" }))
      .id;
    const settled = await first.engine.openProject(settledId);
    await settled.questions.create({ items: [{ question: "Keep?" }] });
    await settled.settled();
    const work = await createRouterWork(first.engine, queuedId);
    const ticket = await work.create({ title: "Queued work" });
    await work.send(ticket.id, { kind: "start", title: "Queued Worker" }, "run queued task");
    await waitFor(
      async () => (await work.handle.snapshot(BACKGROUND_CONTEXT)).counts.runningTickets === 1,
      "queued Worker",
    );
    await work.handle.settled();
    await first.foreground.close();
    assert.ok(!first.prompts.some((prompt) => prompt.endsWith("run queued task")));

    const second = await startHomeEngine(home, { maxActiveWorkers: 1 });
    try {
      await second.foreground.recovery;
      assert.deepEqual(second.openedIds, [queuedId]);
      await waitFor(
        async () =>
          (await second.engine.projects.getTicket(queuedId, ticket.id)).ticket.status === "review",
        "recovered Worker finished",
      );
      assert.ok(second.prompts.some((prompt) => prompt.endsWith("run queued task")));
      assert.equal(second.engine.snapshotAllSummaries()[settledId]?.pendingQuestionCount, 1);
      assert.equal(second.engine.isProjectOpen(settledId), false);
    } finally {
      await second.foreground.close();
    }
  });
});

test("startup recovers a queued Worker after an abrupt process exit", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const helpers = new URL("./helpers.ts", import.meta.url);
    interruptEngine(
      home,
      `
      import { createRouterWork, startTestEngine } from ${JSON.stringify(helpers.href)};
      const { engine } = await startTestEngine({
        dir: process.env.EEVEE_HOME, dataDir: process.env.EEVEE_HOME, userHomeDir: null, maxActiveWorkers: 0
      });
      const workspaces = [process.env.EEVEE_HOME];
      await engine.projects.create({ title: "Cold", workspaces });
      const { id } = await engine.projects.create({ title: "Queued", workspaces });
      const work = await createRouterWork(engine, id);
      const ticket = await work.create({ title: "Queued work" });
      await work.send(ticket.id, { kind: "start", title: "Queued Worker" }, "run queued task");
      process.exit(42);
    `,
    );

    const recovered = await startHomeEngine(home, { maxActiveWorkers: 1 });
    try {
      await recovered.foreground.recovery;
      const queued = recovered.engine.projects.list().find((project) => project.title === "Queued");
      assert.ok(queued);
      assert.deepEqual(recovered.openedIds, [queued.id]);
      await waitFor(
        () => recovered.prompts.some((prompt) => prompt.endsWith("run queued task")),
        "recovered Worker prompt without opening the project manually",
      );
      await waitFor(async () => {
        const { tickets } = await recovered.engine.projects.listTickets(queued.id);
        return tickets[0]?.status === "review";
      }, "recovered Worker finished");
    } finally {
      await recovered.foreground.close();
    }
  });
});
