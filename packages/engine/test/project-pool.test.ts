import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { dataDirLayout, ENGINE_STATE_FILE, projectPaths, resolveDataDir } from "../src/data-dir.ts";
import { Engine, EngineError } from "../src/index.ts";
import { createRouterWork } from "./helpers.ts";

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

    const opening = engine.openProject(project.id);
    const deleting = engine.projects.delete(project.id);

    await assert.rejects(opening, isNotFound);
    assert.deepEqual(await deleting, { ok: true, id: project.id });
    assert.equal(engine.isProjectOpen(project.id), false);
    await assert.rejects(engine.openProject(project.id), isNotFound);
  });
});

test("reusing a title never revives an old URL or cursor", async () => {
  await withEngine(async (engine, workspace) => {
    const input = { title: "Naming", workspaces: [workspace] };
    const first = await engine.projects.create(input);
    await (await createRouterWork(engine, first.id)).create({ title: "First" });
    await engine.projects.delete(first.id);
    const second = await engine.projects.create(input);
    await (await createRouterWork(engine, second.id)).create({ title: "Second" });
    assert.notEqual(first.id, second.id);
    await assert.rejects(engine.openProject(first.id), isNotFound);
    assert.equal(engine.replayProjectEvents(first.id, 1), undefined);
  });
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
  const original = await engine.openProject(id);
  await original.router.work.create({ title: "Persisted" });
  await original.settled();
  const frames: string[] = [];
  engine.subscribeProjectFrames(id, (frame) => frames.push(frame.type));
  fail = true;
  await assert.rejects(original.router.work.create({ title: "Rejected" }), /storage offline/);
  assert.equal((await original.harness.closed).kind, "failed");
  const reopened = await engine.openProject(id);
  assert.notEqual(reopened, original);
  assert.deepEqual(frames, ["reset"]);
  assert.deepEqual(
    (await reopened.snapshot()).tickets.map((t) => t.title),
    ["Persisted"],
  );
  await reopened.router.work.create({ title: "Recovered" });
  assert.ok((await engine.snapshotAllSummaries())[id]);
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
      assert.match(project.id, /^p_[a-f0-9-]+$/);
      oldId = project.id;
      const oldPaths = projectPaths(layout, project.id);
      assert.equal(await readFile(join(oldPaths.dir, ".owner"), "utf8"), project.id);
      const work = await createRouterWork(engine, project.id);
      await work.create({ title: "Old project data" });
      assert.equal((await engine.projects.listTickets(project.id)).tickets.length, 1);
      const deletion = engine.store.markProjectDeleting(project.id);
      assert.ok(deletion);
      assert.deepEqual(engine.projects.list(), []);
      assert.throws(() => engine.projects.get(project.id), isNotFound);
      await assert.rejects(engine.openProject(project.id), isNotFound);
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
      await assert.rejects(readdir(layout.trashDir), { code: "ENOENT" });
      const recreated = await reopened.projects.create(input);
      assert.notEqual(recreated.id, oldId);
      assert.deepEqual(await reopened.projects.listTickets(recreated.id), { tickets: [] });
    } finally {
      await reopened.close();
    }
  });
}

test("opening a project refuses a directory with a mismatched owner", async () => {
  await withEngine(async (engine, workspace) => {
    const project = await engine.projects.create({ workspaces: [workspace] });
    const layout = dataDirLayout(join(workspace, "..", "home"));
    const paths = projectPaths(layout, project.id);
    await writeFile(join(paths.dir, ".owner"), "another-project");
    await assert.rejects(engine.openProject(project.id), /storage ownership mismatch/);
    assert.equal(await readFile(join(paths.dir, ".owner"), "utf8"), "another-project");
    await assert.rejects(readFile(paths.sessionDb), { code: "ENOENT" });
  });
});

test("unreadable project documents are isolated from listing, recovery and readiness", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-project-docs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const layout = dataDirLayout(dir);
  const seed = await Engine.open({ dataDir: dir, userHomeDir: null });
  const healthy = await seed.projects.create({ title: "Healthy", workspaces: [dir] });
  await seed.close();
  {
    using db = new DatabaseSync(layout.engineDb);
    const insert = db.prepare(
      "INSERT INTO projects (id, doc_json, created_at, updated_at) VALUES (?, ?, 1, 1)",
    );
    insert.run("corrupt", "{");
    insert.run("invalid", '{"title":42}');
    insert.run("newer", JSON.stringify({ v: 2, title: "Newer", workspaces: [dir] }));
  }
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(faux.provider);
  const engine = await Engine.open({
    dataDir: dir,
    userHomeDir: null,
    models,
    defaultModelSlots: { router: { provider: faux.provider.id, modelId: "faux-1" } },
  });
  try {
    assert.throws(() => engine.projects.get("corrupt"), isNotFound);
    assert.deepEqual(engine.projects.list(), [healthy]);
    await engine.recoverProjects();
    assert.deepEqual(await engine.ready(), { ready: true, issues: [] });
    assert.deepEqual(await engine.projects.listTickets(healthy.id), { tickets: [] });
    await assert.rejects(engine.openProject("newer"), isNotFound);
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

  const project = projectPaths(layout, "demo");
  assert.equal(project.sessionDb, join(root, "projects", "demo", "session.sqlite"));
  assert.equal(project.logsDir, join(root, "projects", "demo", "logs"));
});
