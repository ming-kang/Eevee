import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ProjectId, TicketId } from "@eevee/protocol";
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
  seedWorkerProfile,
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
  seedWorkerProfile(home, slot);
  const storageOpens: ProjectId[] = [];
  const foreground = await startForegroundEngine({
    ...options,
    env: { EEVEE_HOME: home },
    port: 0,
    userHomeDir: null,
    models,
    defaultModelSlots: { router: slot },
    openProjectStorage: async (sessionDbPath, project) => {
      storageOpens.push(project.id);
      return openNodeSqliteStorage(sessionDbPath);
    },
  });
  return { foreground, engine: foreground.engine, storageOpens, prompts };
}

test("cold projects remain lazy; initialized sessions cannot be recreated or exchanged", async () => {
  await withTempDir(async (dir) => {
    const options = { dataDir: dir, userHomeDir: null };
    const first = await Engine.open(options);
    const create = async () => (await first.projects.create({ workspaces: [dir] })).id;
    const cold = await create();
    const id = await create();
    const other = await create();
    const path = projectPaths(first.layout, id).sessionDb;
    {
      using project = await first.acquireProject(id);
      await project.handle.router.work.create({ content: "# Old\n" });
      await project.handle.settled();
      await waitFor(async () => {
        if (await project.handle.needsRecovery()) return false;
        const tasks = (await project.handle.harness.inspect(BACKGROUND_CONTEXT)).tasks;
        return tasks.length === 0;
      }, "Ticket write settles with no live tasks before close");
    }
    {
      const otherLease = await first.acquireProject(other);
      await otherLease.handle.settled();
      await waitFor(async () => !(await otherLease.handle.needsRecovery()), "other clean");
      otherLease.release();
    }
    await first.close();
    await rm(path);
    const opens: string[] = [];
    const engine = await Engine.open({
      ...options,
      openProjectStorage: async (file, project) => {
        opens.push(project.id);
        return openNodeSqliteStorage(file);
      },
    });
    try {
      await engine.recoverProjects();
      assert.deepEqual(opens, [other]);
      assert.equal(engine.isProjectOpen(other), false);
      await assert.rejects(readFile(projectPaths(engine.layout, cold).sessionDb), {
        code: "ENOENT",
      });
      await assert.rejects(engine.acquireProject(id), /Missing project session/);
      assert.deepEqual(opens, [other]);
      await assert.rejects(readFile(path), { code: "ENOENT" });
      await writeFile(path, "");
      await assert.rejects(engine.acquireProject(id), /Missing project session ownership/);
      assert.deepEqual(opens, [other]);
      assert.equal((await readFile(path)).length, 0);
      await rm(path);
      await (await openNodeSqliteStorage(path)).close(BACKGROUND_CONTEXT);
      await assert.rejects(engine.acquireProject(id), /Missing project session ownership/);
      assert.deepEqual(opens, [other]);
      await copyFile(projectPaths(engine.layout, other).sessionDb, path);
      await assert.rejects(engine.acquireProject(id), /Project session ownership mismatch/);
      assert.equal(engine.isProjectOpen(id), false);
      assert.deepEqual(opens, [other]);
      (await engine.acquireProject(cold)).release();
      assert.equal(engine.isProjectOpen(cold), true);
    } finally {
      await engine.close();
    }
  });
});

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
    };
    setup.store.saveProjectActivity(broken);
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
      assert.deepEqual(ctx.storageOpens, []);

      using liveLease = await ctx.engine.acquireProject(liveId);
      const live = liveLease.handle;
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
      await assert.rejects(ctx.engine.acquireProject(brokenId));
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
    using settledLease = await first.engine.acquireProject(settledId);
    const settled = settledLease.handle;
    await settled.questions.create({ items: [{ question: "Keep?" }] });
    await settled.settled();
    using work = await createRouterWork(first.engine, queuedId);
    const ticket = await work.create({ content: `# Queued work\n` });
    await work.send(
      ticket.id,
      { kind: "start", profile: "Balanced", title: "Queued Worker" },
      "run queued task",
    );
    await waitFor(
      async () => (await work.handle.snapshot()).counts.runningTickets === 1,
      "queued Worker",
    );
    await work.handle.settled();
    await first.foreground.close();
    assert.ok(!first.prompts.some((prompt) => prompt.endsWith("run queued task")));

    const second = await startHomeEngine(home, { maxActiveWorkers: 1 });
    try {
      await second.foreground.recovery;
      assert.ok(second.storageOpens.every((id) => id === queuedId || id === settledId));
      assert.ok(second.storageOpens.includes(queuedId));
      assert.equal(second.engine.isProjectOpen(queuedId), true);
      assert.equal(second.engine.isProjectOpen(settledId), false);
      await waitFor(async () => {
        const current = await second.engine.withProject(queuedId, ({ tickets }) =>
          tickets.get(ticket.id),
        );
        return current.workers.some((worker) => worker.reply !== undefined);
      }, "recovered Worker finished");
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
      using work = await createRouterWork(engine, id);
      const ticket = await work.create({ content: "# Queued work\\n" });
      await work.send(ticket.id, { kind: "start", profile: "Balanced", title: "Queued Worker" }, "run queued task");
      process.exit(42);
    `,
    );

    const recovered = await startHomeEngine(home, { maxActiveWorkers: 1 });
    try {
      await recovered.foreground.recovery;
      const { projects } = recovered.engine.projects.list();
      const queued = projects.find((project) => project.title === "Queued");
      const cold = projects.find((project) => project.title === "Cold");
      assert.ok(queued && cold);
      assert.ok(recovered.storageOpens.every((id) => id === queued.id));
      assert.equal(recovered.engine.isProjectOpen(queued.id), true);
      assert.equal(recovered.engine.isProjectOpen(cold.id), false);
      await waitFor(
        () => recovered.prompts.some((prompt) => prompt.endsWith("run queued task")),
        "recovered Worker prompt without opening the project manually",
      );
      await waitFor(async () => {
        const { tickets } = await recovered.engine.withProject(queued.id, ({ snapshot }) =>
          snapshot(),
        );
        return tickets[0]?.lastWorker?.text !== undefined;
      }, "recovered Worker finished");
    } finally {
      await recovered.foreground.close();
    }
  });
});

test("an interrupted Worker with a lost directory fails without retrying the provider", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const root = join(dir, "root");
    await mkdir(join(root, "data"), { recursive: true });
    const helpers = new URL("./helpers.ts", import.meta.url);
    interruptEngine(
      home,
      `
      import { createRouterWork, startTestEngine } from ${JSON.stringify(helpers.href)};
      const { engine } = await startTestEngine({
        dir: process.env.EEVEE_HOME, dataDir: process.env.EEVEE_HOME, userHomeDir: null,
        responseFactory: () => process.exit(42),
      });
      const { id } = await engine.projects.create({ title: "Interrupted",workspaces: [${JSON.stringify(root)}] });
      using work = await createRouterWork(engine, id);
      const ticket=await work.create({content: "# Read data"});
      await work.send(ticket.id,{kind:"start",title:"Read",profile:"Balanced",cwd:"eevee:ws-1/data/"},"read the missing directory");
      await new Promise(()=>{});
    `,
    );
    await rm(join(root, "data"), { recursive: true });
    const recovered = await startHomeEngine(home);
    try {
      await recovered.foreground.recovery;
      const project = recovered.engine.projects.list().projects[0];
      assert.ok(project);
      await waitFor(() => recovered.prompts.length > 0, "directory failure notice");
      assert.equal(
        recovered.prompts.some((text) => text.endsWith("read the missing directory")),
        false,
      );
      assert.match(recovered.prompts[0] ?? "", /working_directory_unavailable.*eevee:ws-1\/data\//);
    } finally {
      await recovered.foreground.close();
    }
  });
});

test("startup leaves projects with Tickets and idle open Workers closed until demand", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const first = await startHomeEngine(home, { maxActiveWorkers: 1 });
    await first.foreground.recovery;
    const id = (await first.engine.projects.create({ workspaces: [ws], title: "Document tickets" }))
      .id;
    let ticketId: TicketId | undefined;
    {
      using work = await createRouterWork(first.engine, id);
      const ticket = await work.create({ content: "# Worker stays open\n" });
      ticketId = ticket.id;
      await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Worker" },
        "say hi once",
      );
      await waitFor(
        async () =>
          (await work.handle.tickets.get(ticket.id)).workers.some(
            (worker) => worker.reply !== undefined,
          ),
        "Worker reply before close",
      );
      await work.handle.settled();
      await waitFor(
        async () => !(await work.handle.needsRecovery()) && (await work.handle.canEvict()),
        "no recovery work with idle open Worker",
      );
      const tasks = (await work.handle.harness.inspect(BACKGROUND_CONTEXT)).tasks;
      assert.equal(tasks.length, 0);
    }
    await first.foreground.close();

    const second = await startHomeEngine(home, { maxActiveWorkers: 1 });
    try {
      await second.foreground.recovery;
      assert.deepEqual(second.storageOpens, [id]);
      assert.equal(second.engine.isProjectOpen(id), false);

      const lease = await second.engine.acquireProject(id);
      try {
        await lease.handle.settled();
        const tasks = (await lease.handle.harness.inspect(BACKGROUND_CONTEXT)).tasks;
        assert.equal(tasks.length, 0);
        assert.equal(lease.handle.harness.wake().active, false);
        assert.ok(ticketId);
        const ticket = await lease.handle.tickets.get(ticketId);
        assert.equal(ticket.workers[0]?.closedAt, undefined);
        assert.equal(ticket.workers[0]?.activity, "idle");
      } finally {
        lease.release();
      }
    } finally {
      await second.foreground.close();
    }
  });
});

async function holdRecovery(dir: string) {
  const options = { dataDir: dir, userHomeDir: null };
  const setup = await Engine.open(options);
  const { id } = await setup.projects.create({ workspaces: [dir] });
  (await setup.acquireProject(id)).release();
  await setup.close();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const storages = { open: 0, most: 0 };
  let first = true;
  const engine = await Engine.open({
    ...options,
    openProjectStorage: async (file) => {
      const storage = await openNodeSqliteStorage(file);
      storages.most = Math.max(storages.most, ++storages.open);
      const close = storage.close.bind(storage);
      storage.close = async (context) => {
        await close(context);
        storages.open--;
      };
      if (first) {
        first = false;
        entered.resolve();
        await gate.promise;
      }
      return storage;
    },
  });
  const recovery = engine.recoverProjects();
  await entered.promise;
  return { engine, id, storages, recovery, release: gate.resolve };
}

test("a project can be deleted while startup recovery is inspecting it", async () => {
  await withTempDir(async (dir) => {
    const { engine, id, recovery, release } = await holdRecovery(dir);
    try {
      const deleted = engine.projects.delete(id);
      setTimeout(release, 50);
      assert.deepEqual(await deleted, { ok: true, id });
      await recovery;
      assert.equal(existsSync(projectPaths(engine.layout, id).dir), false);
    } finally {
      release();
      await engine.close();
    }
  });
});

test("opening a project waits for startup recovery to finish inspecting it", async () => {
  await withTempDir(async (dir) => {
    const { engine, id, storages, recovery, release } = await holdRecovery(dir);
    try {
      const opening = engine.acquireProject(id);
      setTimeout(release, 50);
      (await opening).release();
      await recovery;
      assert.deepEqual(storages, { open: 1, most: 1 });
    } finally {
      release();
      await engine.close();
    }
  });
});

test("closing the Engine waits for startup recovery to release its storage", async () => {
  await withTempDir(async (dir) => {
    const { engine, storages, recovery, release } = await holdRecovery(dir);
    const closed = engine.close();
    setTimeout(release, 50);
    await closed;
    assert.equal(storages.open, 0);
    await recovery;
  });
});
