import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ProjectId, WorkerId } from "@eevee/protocol";
import { dataDirLayout, ENGINE_STATE_FILE, projectPaths, resolveDataDir } from "../src/data-dir.ts";
import { Engine } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { createRouterWork, FakeMcpServer, mcpTool, seedWorkerProfile, waitFor } from "./helpers.ts";

async function withEngine(
  run: (engine: Engine, workspace: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-project-pool-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const engine = await Engine.open({
    dataDir: join(dir, "home"),
    userHomeDir: null,
  });
  try {
    await run(engine, workspace);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const isNotFound = (error: unknown) => error instanceof EngineError && error.status === 404;

test("deleting a project while it opens rejects the open and leaves nothing open", async () => {
  await withEngine(async (engine, workspace) => {
    const project = await engine.projects.create({ workspaces: [workspace], title: "Race" });

    const opening = engine.acquireProject(project.id);
    const deleting = engine.projects.delete(project.id);

    await assert.rejects(opening, isNotFound);
    assert.deepEqual(await deleting, { ok: true, id: project.id });
    assert.equal(engine.isProjectOpen(project.id), false);
    await assert.rejects(engine.acquireProject(project.id), isNotFound);
  });
});

test("project creation and updates persist the workspaces that passed readiness checks", async () => {
  await withEngine(async (engine, workspace) => {
    const input = { workspaces: [` ${workspace} `] };
    const creating = engine.projects.create(input);
    input.workspaces[0] = join(workspace, "not-checked");
    const created = await creating;
    const [first] = created.workspaces;
    assert.ok(first && first.path === workspace);

    const next = join(workspace, "next");
    await mkdir(next);
    const item = { key: first.key, path: next };
    const patch = { workspaces: { revision: created.workspaceRevision, roots: [item] } };
    const updating = engine.projects.update(created.id, patch);
    item.path = join(workspace, "not-checked");
    await updating;
    assert.deepEqual(engine.projects.get(created.id).workspaces, [
      { ...first, path: next, binding: 2 },
    ]);
  });
});

test("reusing a title never revives an old URL or cursor", async () => {
  await withEngine(async (engine, workspace) => {
    const input = { title: "Naming", workspaces: [workspace] };
    const first = await engine.projects.create(input);
    {
      using lease = await engine.acquireProject(first.id);
      await lease.handle.router.work.create({ content: `# First\n` });
    }
    await engine.projects.delete(first.id);
    const second = await engine.projects.create(input);
    {
      using lease = await engine.acquireProject(second.id);
      await lease.handle.router.work.create({ content: `# Second\n` });
    }
    assert.notEqual(first.id, second.id);
    await assert.rejects(engine.acquireProject(first.id), isNotFound);
    assert.equal(engine.snapshotAllSummaries()[first.id], undefined);
  });
});

test("concurrent readers share a failed open and a later request can retry", async (t) => {
  let attempts = 0;
  const { engine, id } = await openIdleEngine(t, {
    projectIdleMs: 0,
    openProjectStorage: async (path) => {
      if (++attempts === 1) throw new Error("storage offline");
      return openNodeSqliteStorage(path);
    },
  });
  await Promise.all([
    assert.rejects(
      engine.withProject(id, ({ snapshot }) => snapshot()),
      /storage offline/,
    ),
    assert.rejects(
      engine.withProject(id, ({ tickets }) => tickets.search({ q: "any" })),
      /storage offline/,
    ),
    assert.rejects(engine.acquireProject(id), /storage offline/),
  ]);
  assert.equal(attempts, 1);
  assert.equal(engine.isProjectOpen(id), false);
  const [first, second] = await Promise.all([engine.acquireProject(id), engine.acquireProject(id)]);
  first.release();
  second.release();
  assert.equal(first.handle, second.handle);
  assert.equal(attempts, 2);
});

test("the first Pi commit can fail and retry without marking the session initialized", async (t) => {
  let fail = true;
  const { engine, id } = await openIdleEngine(t, {
    projectIdleMs: 0,
    openProjectStorage: async (path) => {
      const storage = await openNodeSqliteStorage(path);
      if (fail) {
        storage.commit = async () => {
          throw new Error("first commit failed");
        };
      }
      return storage;
    },
  });
  await assert.rejects(engine.acquireProject(id), /first commit failed/);
  assert.equal(engine.store.sessionInitialized(id), false);
  fail = false;
  const lease = await engine.acquireProject(id);
  assert.equal(engine.store.sessionInitialized(id), true);
  lease.release();
});

test("a committed namespace survives failure to mark the session initialized", async () => {
  await withEngine(async (engine, workspace) => {
    const { id } = await engine.projects.create({ workspaces: [workspace] });
    using db = new DatabaseSync(engine.layout.engineDb);
    db.exec(
      "CREATE TRIGGER fail_init BEFORE UPDATE OF session_initialized ON projects BEGIN SELECT RAISE(ABORT, 'init failed'); END",
    );
    await assert.rejects(engine.acquireProject(id), /init failed/);
    assert.equal(engine.isProjectOpen(id), false);
    db.exec("DROP TRIGGER fail_init");
    using lease = await engine.acquireProject(id);
    const { handle } = lease;
    assert.equal(
      db.prepare("SELECT session_initialized FROM projects").get()?.session_initialized,
      1,
    );
    assert.equal((await handle.router.work.create({ content: "# First\n" })).id, "t-1");
  });
});

test("a committed session self-heals when its initialization flag was never written", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-session-flag-"));
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  const first = await Engine.open({ dataDir: home, userHomeDir: null });
  let id: ProjectId;
  try {
    id = (await first.projects.create({ workspaces: [workspace], title: "Heal" })).id;
    using lease = await first.acquireProject(id);
    const ticket = await lease.handle.router.work.create({ content: "# First\n" });
    assert.equal(ticket.id, "t-1");
    await lease.handle.settled();
  } finally {
    await first.close();
  }
  using db = new DatabaseSync(join(home, "engine.sqlite"));
  db.prepare("UPDATE projects SET session_initialized = 0 WHERE id = ?").run(id);
  const reopened = await Engine.open({ dataDir: home, userHomeDir: null });
  try {
    using lease = await reopened.acquireProject(id);
    const { handle } = lease;
    assert.equal(
      db.prepare("SELECT session_initialized FROM projects WHERE id = ?").get(id)
        ?.session_initialized,
      1,
    );
    assert.deepEqual(
      (await handle.snapshot()).tickets.map((item) => item.title),
      ["First"],
    );
    assert.equal((await handle.router.work.create({ content: "# Second\n" })).id, "t-2");
  } finally {
    await reopened.close();
  }
});

test("a failed Session is evicted and reopens from the last durable commit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-session-failure-"));
  let fail = false;
  const engine = await Engine.open({
    dataDir: dir,
    userHomeDir: null,
    openProjectStorage: async (path) => {
      const storage = await openNodeSqliteStorage(path);
      const commit = storage.commit.bind(storage);
      storage.commit = async (...args) => {
        if (fail) {
          fail = false;
          throw new Error("storage offline");
        }
        return commit(...args);
      };
      return storage;
    },
  });
  t.after(() => engine.close());
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  const { id } = await engine.projects.create({ workspaces: [dir] });
  using originalLease = await engine.acquireProject(id);
  const original = originalLease.handle;
  await original.router.work.create({ content: "# Persisted\n" });
  await original.settled();
  await waitFor(async () => !(await original.needsRecovery()), "Ticket persisted before failure");
  fail = true;
  await assert.rejects(original.router.work.create({ content: "# Rejected\n" }), /storage offline/);
  assert.equal((await original.harness.closed).kind, "failed");
  using reopenedLease = await engine.acquireProject(id);
  const reopened = reopenedLease.handle;
  assert.notEqual(reopened, original);
  assert.deepEqual(
    (await reopened.snapshot()).tickets.map((t) => t.title),
    ["Persisted"],
  );
  await reopened.router.work.create({ content: "# Recovered\n" });
  assert.ok(engine.snapshotAllSummaries()[id]);
});

for (const phase of ["marked", "renamed"] as const) {
  test(`startup resumes deletion after the project was ${phase} and recreates an empty session`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "eevee-project-delete-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const layout = dataDirLayout(join(dir, "home"));
    const input = { workspaces: [dir], title: "CON" };
    const engine = await Engine.open({ dataDir: layout.root, userHomeDir: null });
    let oldId: string;
    try {
      const project = await engine.projects.create(input);
      assert.ok(ProjectId.is(project.id));
      oldId = project.id;
      const oldPaths = projectPaths(layout, project.id);
      using lease = await engine.acquireProject(project.id);
      await lease.handle.router.work.create({ content: `# Old project data\n` });
      assert.equal(
        (await engine.withProject(project.id, ({ snapshot }) => snapshot())).tickets.length,
        1,
      );
      const deletion = engine.store.markProjectDeleting(project.id);
      assert.ok(deletion);
      assert.deepEqual(engine.projects.list(), { projects: [], unreadable: [] });
      assert.throws(() => engine.projects.get(project.id), isNotFound);
      await assert.rejects(engine.acquireProject(project.id), isNotFound);
      if (phase === "renamed") {
        await engine.close();
        await mkdir(layout.trashDir);
        await rename(oldPaths.dir, join(layout.trashDir, `${project.id}-${deletion.deletingAt}`));
      }
    } finally {
      await engine.close();
    }
    const reopened = await Engine.open({ dataDir: layout.root, userHomeDir: null });
    try {
      assert.deepEqual(reopened.store.listDeletingProjects(), []);
      assert.deepEqual(await readdir(layout.projectsDir), []);
      assert.deepEqual(await readdir(layout.trashDir), []);
      const recreated = await reopened.projects.create(input);
      assert.notEqual(recreated.id, oldId);
      assert.deepEqual(
        (await reopened.withProject(recreated.id, ({ snapshot }) => snapshot())).tickets,
        [],
      );
    } finally {
      await reopened.close();
    }
  });
}

test("opening a project refuses a session copied from another project", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-owner-"));
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  const seed = await Engine.open({ dataDir: home, userHomeDir: null });
  let firstId: ProjectId;
  let secondId: ProjectId;
  try {
    firstId = (await seed.projects.create({ workspaces: [workspace], title: "First" })).id;
    secondId = (await seed.projects.create({ workspaces: [workspace], title: "Second" })).id;
    using lease = await seed.acquireProject(firstId);
    await lease.handle.router.work.create({ content: "# Owned\n" });
    await lease.handle.settled();
  } finally {
    await seed.close();
  }
  const layout = dataDirLayout(home);
  const firstPaths = projectPaths(layout, firstId);
  const secondPaths = projectPaths(layout, secondId);
  await copyFile(firstPaths.sessionDb, secondPaths.sessionDb);
  const copied = await readFile(secondPaths.sessionDb);
  const engine = await Engine.open({ dataDir: home, userHomeDir: null });
  try {
    await assert.rejects(engine.acquireProject(secondId), /Project session ownership mismatch/);
    assert.equal(engine.isProjectOpen(secondId), false);
    assert.deepEqual(await readFile(secondPaths.sessionDb), copied);
    await assert.rejects(engine.projects.delete(secondId), /Project session ownership mismatch/);
    assert.deepEqual(await readFile(secondPaths.sessionDb), copied);
    assert.deepEqual(engine.store.listDeletingProjects(), []);
  } finally {
    await engine.close();
  }
});

test("unreadable project documents are isolated from listing, recovery and readiness", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-project-docs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const layout = dataDirLayout(dir);
  const seed = await Engine.open({ dataDir: dir, userHomeDir: null });
  const healthy = await seed.projects.create({ title: "Healthy", workspaces: [dir] });
  const corrupt = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479");
  const invalid = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d480");
  const unknownField = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d481");
  await seed.close();
  {
    using db = new DatabaseSync(layout.engineDb);
    const insert = db.prepare(
      "INSERT INTO projects (id, doc_json, created_at, updated_at, activity_json) VALUES (?, ?, 1, 1, '{}')",
    );
    insert.run(corrupt, "{");
    insert.run(invalid, '{"title":42}');
    const valid = JSON.parse(
      String(db.prepare("SELECT doc_json FROM projects WHERE id = ?").get(healthy.id)?.doc_json),
    );
    insert.run(unknownField, JSON.stringify({ ...valid, extra: true }));
    insert.run("not-a-project-id", JSON.stringify(valid));
  }
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(faux.provider);
  const model = { provider: faux.provider.id, modelId: "faux-1" };
  seedWorkerProfile(dir, model);
  const engine = await Engine.open({
    dataDir: dir,
    userHomeDir: null,
    models,
    defaultModelSlots: { router: model },
  });
  try {
    assert.throws(() => engine.projects.get(corrupt), isNotFound);
    assert.deepEqual(engine.projects.list(), {
      projects: [healthy],
      unreadable: [corrupt, invalid, unknownField],
    });
    await engine.recoverProjects();
    assert.deepEqual(await engine.ready(), { ready: true, issues: [] });
    assert.deepEqual(
      (await engine.withProject(healthy.id, ({ snapshot }) => snapshot())).tickets,
      [],
    );
    await assert.rejects(engine.acquireProject(unknownField), isNotFound);
  } finally {
    await engine.close();
  }
});

test("resolveDataDir honors EEVEE_HOME and builds Pi-aligned layout paths", () => {
  const root = resolveDataDir({ EEVEE_HOME: "/tmp/eevee-test-home" });
  assert.equal(root, resolve("/tmp/eevee-test-home"));

  const layout = dataDirLayout(root);
  assert.equal(layout.authFile, join(root, "auth.json"));
  assert.equal(layout.modelsFile, join(root, "models.json"));
  assert.equal(layout.modelsStoreFile, join(root, "models-store.json"));
  assert.equal(layout.engineDb, join(root, "engine.sqlite"));
  assert.equal(layout.pidFile, join(root, "engine.pid"));
  assert.equal(layout.stateFile, join(root, ENGINE_STATE_FILE));
  assert.equal(layout.engineStopFile, join(root, "engine.stop"));

  const id = "p-f47ac10b-58cc-4372-a567-0e02b2c3d479";
  for (const invalid of ["demo", id.toUpperCase(), id.replace("p-", "p_"), "../demo"]) {
    assert.throws(() => projectPaths(layout, invalid));
  }
  const project = projectPaths(layout, id);
  assert.equal(project.sessionDb, join(root, "projects", id, "session.sqlite"));
  assert.equal(project.logsDir, join(root, "projects", id, "logs"));
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openIdleEngine(
  t: { after: (fn: () => Promise<void>) => void },
  options: Parameters<typeof Engine.open>[0] = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "eevee-idle-"));
  const engine = await Engine.open({
    dataDir: join(dir, "home"),
    userHomeDir: null,
    projectIdleMs: 40,
    ...options,
  });
  t.after(async () => {
    await engine.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const model = options.defaultModelSlots?.router;
  if (model) await engine.settings.patch({ models: { workers: { Balanced: model } } });
  const { id } = await engine.projects.create({ workspaces: [dir] });
  return { engine, id };
}

test("idle projects release their runtime and MCP while leases keep them open", async (t) => {
  const mcpServer = new FakeMcpServer([mcpTool("ping", "Ping")]);
  const { engine, id } = await openIdleEngine(t, {
    createMcpTransport: () => mcpServer.createTransport(),
  });
  await engine.mcp().putConfig({ servers: { probe: { command: "fake-probe" } } });
  const lease = await engine.acquireProject(id);
  await lease.handle.questions.create({ items: [{ question: "Keep me?" }] });
  await lease.handle.configApplied();
  await delay(150);
  assert.equal(engine.isProjectOpen(id), true);

  const closed = mcpServer.closeCount;
  lease.release();
  await waitFor(() => !engine.isProjectOpen(id), "idle project evicted");
  assert.equal(mcpServer.closeCount, closed + 1);
  assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 1);
});

test("failed activity writes are reported without blocking state changes or retrying", async (t) => {
  const errors: unknown[] = [];
  const { engine, id } = await openIdleEngine(t, { onPumpError: (_, error) => errors.push(error) });
  const lease = await engine.acquireProject(id);
  using db = new DatabaseSync(engine.layout.engineDb);
  db.exec(
    "CREATE TRIGGER reject_activity BEFORE UPDATE OF activity_json ON projects BEGIN SELECT RAISE(ABORT, 'activity unavailable'); END",
  );
  await lease.handle.questions.create({ items: [{ question: "Recover?" }] });
  await lease.handle.settled();
  assert.match(String(errors[0]), /activity unavailable/);
  assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 0);
  lease.release();
  await waitFor(
    () => !engine.isProjectOpen(id) && errors.length >= 2,
    "failed final activity write",
  );
  db.exec("DROP TRIGGER reject_activity");
  await delay(150);
  assert.equal(errors.length, 2);
  assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 0);
  const next = await engine.acquireProject(id);
  assert.notEqual(lease.handle, next.handle);
  await next.handle.questions.create({ items: [{ question: "Next?" }] });
  next.release();
  await waitFor(() => !engine.isProjectOpen(id), "clean close");
  assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 2);
});

test("a lease on a closed session cannot keep its replacement alive", async (t) => {
  const { engine, id } = await openIdleEngine(t);
  const old = await engine.acquireProject(id);
  try {
    await old.handle.close();
    const current = await engine.acquireProject(id);
    assert.notEqual(current.handle, old.handle);
    current.release();
    await waitFor(() => !engine.isProjectOpen(id), "replacement idle eviction", 1_500);
  } finally {
    old.release();
  }
});

test("a lease taken while eviction is deciding keeps the same runtime open", async (t) => {
  const { engine, id } = await openIdleEngine(t);
  const initial = await engine.acquireProject(id);
  const { handle } = initial;
  const canEvict = handle.canEvict.bind(handle);
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  handle.canEvict = async () => {
    entered.resolve();
    await proceed.promise;
    return canEvict();
  };
  initial.release();
  await entered.promise;
  const lease = await engine.acquireProject(id);
  proceed.resolve();
  await delay(100);
  assert.equal(lease.handle, handle);
  assert.equal(engine.isProjectOpen(id), true);
  lease.release();
});

test("pending Worker runs keep an unattended project open", async (t) => {
  const gate = Promise.withResolvers<void>();
  let workerRunning = false;
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  faux.setResponses([
    async () => {
      workerRunning = true;
      await gate.promise;
      return fauxAssistantMessage("done");
    },
    () => fauxAssistantMessage("router ack"),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const slot = { provider: faux.provider.id, modelId: "faux-1" };
  const { engine, id } = await openIdleEngine(t, {
    models,
    defaultModelSlots: { router: slot },
  });
  t.after(async () => gate.resolve());
  {
    using work = await createRouterWork(engine, id);
    const ticket = await work.create({ content: `# Background work\n` });
    await work.send(ticket.id, { kind: "start", profile: "Balanced", title: "Worker" }, "do work");
  }
  await waitFor(() => workerRunning, "Worker started");
  await delay(150);
  assert.equal(engine.isProjectOpen(id), true);

  gate.resolve();
  await waitFor(() => !engine.isProjectOpen(id), "evicted after the Worker finished");
});

test("idle projects with ownerless Worker conversations evict and reopen without resident tasks", async (t) => {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("done")));
  const models = createModels();
  models.setProvider(faux.provider);
  const slot = { provider: faux.provider.id, modelId: "faux-1" };
  const { engine, id } = await openIdleEngine(t, {
    models,
    defaultModelSlots: { router: slot },
  });

  let workerConvId = 0;
  let ticketId = "";
  let workerId: WorkerId | undefined;
  {
    using work = await createRouterWork(engine, id);
    const ticket = await work.create({ content: "# Ownerless workers\n" });
    ticketId = ticket.id;
    const sent = await work.send(
      ticket.id,
      { kind: "start", profile: "Balanced", title: "Resident Worker" },
      "do work",
    );
    workerId = sent.workerId;
    await waitFor(
      async () => (await work.handle.tickets.get(ticket.id)).workers[0]?.reply !== undefined,
      "Worker replied",
    );
    await work.handle.settled();
    await waitFor(
      async () => (await work.handle.canEvict()) && !(await work.handle.needsRecovery()),
      "project with ownerless Worker evictable while open",
    );
    const tasks = (await work.handle.harness.inspect(BACKGROUND_CONTEXT)).tasks;
    assert.equal(tasks.length, 0, "no resident Anchor or Worker tasks remain");
    const worker = (await work.handle.tickets.get(ticket.id)).workers[0];
    assert.ok(worker);
    workerConvId = WorkerId.number(worker.id);
    const record = await work.handle.harness.commit(
      (tx) => tx.conversation(workerConvId as ConversationId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(record);
    assert.equal(record.owner, undefined);
    const wake = work.handle.harness.wake();
    assert.equal(wake.active, false);
    assert.equal(wake.at, undefined);
  }

  await waitFor(() => !engine.isProjectOpen(id), "idle project evicted");

  const next = await engine.acquireProject(id);
  try {
    const inspection = await next.handle.harness.inspect(BACKGROUND_CONTEXT);
    assert.equal(inspection.tasks.length, 0);
    assert.ok(workerId);
    assert.equal(await next.handle.tickets.workerTicket(workerId), ticketId);
    const record = await next.handle.harness.commit(
      (tx) => tx.conversation(workerConvId as ConversationId),
      BACKGROUND_CONTEXT,
    );
    assert.equal(record?.id, workerConvId);
    assert.equal(record?.owner, undefined);
    await next.handle.settled();
    assert.equal(next.handle.harness.wake().active, false);
  } finally {
    next.release();
  }
});
