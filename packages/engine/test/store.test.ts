import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { int, obj } from "@earendil-works/pi-schema";
import { Engine, StoreValidationError } from "../src/index.ts";
import { EngineStore, IncompatibleStoreError } from "../src/store.ts";
import { withTempDir } from "./helpers.ts";

test("EngineStore.transaction commits nested savepoints and rolls back cleanly on error", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const kvSchema = obj({ v: int() });
    try {
      store.setKv("k1", { v: 1 });
      assert.throws(() => {
        store.transaction(() => {
          store.setKv("k1", { v: 2 });
          store.setKv("k2", { v: 2 });
          assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 2 });
          throw new Error("boom inside tx");
        });
      }, /boom inside tx/);
      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 1 });
      assert.equal(store.hasKv("k2"), false);

      store.transaction(() => {
        store.setKv("k1", { v: 3 });
        assert.throws(() => {
          store.transaction(() => {
            store.setKv("k1", { v: 4 });
            throw new Error("inner fail");
          });
        }, /inner fail/);
        store.setKv("k2", { v: 3 });
      });
      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 3 });
      assert.deepEqual(store.getKvParsed("k2", kvSchema), { v: 3 });
    } finally {
      store.close();
    }
  });
});

test("EngineStore.subscribe reports each changed scope once, after the outermost transaction ends", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const changes: unknown[] = [];
    const unsubscribe = store.subscribe((change) => changes.push(change));
    try {
      const project = store.createProject({ workspaces: [dir] });
      assert.deepEqual(changes, [{ scope: "project", projectId: project.id }]);
      changes.length = 0;
      store.transaction(() => {
        store.setKv("k1", { v: 1 });
        store.setKv("k2", { v: 2 });
        store.updateProject(project.id, { title: "Renamed" });
        assert.deepEqual(changes, []);
      });
      assert.deepEqual(changes, [{ scope: "global" }, { scope: "project", projectId: project.id }]);
      changes.length = 0;
      unsubscribe();
      store.setKv("k1", { v: 3 });
      assert.deepEqual(changes, []);
    } finally {
      store.close();
    }
  });
});

test("EngineStore uses v2 layout and evolves optional project fields without DDL migrations", async () => {
  await withTempDir(async (dir) => {
    const freshDb = join(dir, "fresh.sqlite");
    const store1 = EngineStore.open(freshDb);
    const created = store1.createProject({
      workspaces: [dir],
      title: "Fresh",
      env: { API_MODE: "local" },
      instructions: "Follow rules",
    });
    store1.close();
    const inspectDb = (dbPath: string) => {
      const db = new DatabaseSync(dbPath);
      try {
        return {
          userVersion: (
            db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined
          )?.user_version,
          columns: (db.prepare("PRAGMA table_info(projects)").all() as { name: string }[]).map(
            (col) => col.name,
          ),
        };
      } finally {
        db.close();
      }
    };
    assert.deepEqual(inspectDb(freshDb), {
      userVersion: 2,
      columns: ["id", "doc_json", "created_at", "updated_at", "storage_id", "deleting_at"],
    });
    const reopened = EngineStore.open(freshDb);
    assert.equal(reopened.getProject(created.id)?.title, "Fresh");
    assert.deepEqual(reopened.getProject(created.id)?.env, { API_MODE: "local" });
    assert.equal(reopened.getProject(created.id)?.instructions, "Follow rules");
    reopened.close();

    const minimalDb = join(dir, "minimal.sqlite");
    EngineStore.open(minimalDb).close();
    const rawDb = new DatabaseSync(minimalDb);
    rawDb
      .prepare(
        "INSERT INTO projects (id, storage_id, doc_json, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
      )
      .run("minimal-1", "minimal-1", JSON.stringify({ title: "Minimal One", workspaces: [dir] }));
    rawDb.close();
    const minimal = EngineStore.open(minimalDb);
    try {
      assert.equal(minimal.getProject("minimal-1")?.env, undefined);
      assert.equal(minimal.setProjectSkillsPolicy("minimal-1", { foo: "disabled" }), true);
      assert.equal(minimal.setProjectMcpServers("minimal-1", { srv: { command: "cmd" } }), true);
      const updated = minimal.updateProject("minimal-1", {
        env: { NODE_ENV: "test" },
        instructions: "Keep it simple",
      });
      assert.deepEqual(updated?.env, { NODE_ENV: "test" });
      assert.deepEqual(minimal.getProjectSkillsPolicy("minimal-1"), { foo: "disabled" });
      assert.deepEqual(minimal.getProjectMcpServers("minimal-1"), { srv: { command: "cmd" } });
    } finally {
      minimal.close();
    }
  });
});

test("EngineStore caches isolate callers, invalidate on writes/rollbacks, expose lightweight queries, and validate domains", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      assert.throws(() => store.createProject({ workspaces: [] }), StoreValidationError);
      assert.throws(() => store.createProject({ workspaces: ["  "] }), StoreValidationError);
      const p1 = store.createProject({
        workspaces: [dir],
        title: "Alpha",
        tools: { router: { ls: false } },
      });
      assert.throws(() => store.updateProject(p1.id, { title: "   " }), StoreValidationError);

      const fetched = store.getProject(p1.id);
      assert.ok(fetched);
      fetched.workspaces.push("mutated-path");
      if (fetched.tools?.router) fetched.tools.router.ls = true;
      assert.equal(store.getProject(p1.id)?.workspaces.length, 1);
      assert.equal(store.getProject(p1.id)?.tools?.router?.ls, false);
      store.listProjects()[0]?.workspaces.push("mutated-list");
      assert.equal(store.listProjects()[0]?.workspaces.length, 1);

      assert.throws(() => {
        store.transaction(() => {
          store.updateProject(p1.id, { title: "RolledBackTitle" });
          throw new Error("abort project update");
        });
      }, /abort project update/);
      assert.equal(store.getProject(p1.id)?.title, "Alpha");

      const p2 = store.createProject({ workspaces: [dir], title: "Beta" });
      assert.deepEqual(store.listProjectIds(), [p1.id, p2.id]);
      const mcpInput = { srv: { command: "srv-cmd", args: ["--flag"] } };
      assert.equal(store.setProjectMcpServers(p2.id, mcpInput), true);
      mcpInput.srv.args.push("--mutated");
      assert.deepEqual(store.listProjectMcpEntries(), [
        { id: p1.id, servers: undefined },
        { id: p2.id, servers: { srv: { command: "srv-cmd", args: ["--flag"] } } },
      ]);
      assert.deepEqual(store.getProjectMcpServers(p2.id), {
        srv: { command: "srv-cmd", args: ["--flag"] },
      });

      assert.equal(store.setProjectSkillsPolicy(p1.id, { mySkill: "disabled" }), true);
      assert.equal(store.setProjectSkillsPolicy(p1.id, {}), true);
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), {});
      assert.equal(store.setProjectSkillsPolicy(p1.id, null), true);
      assert.equal(store.getProjectSkillsPolicy(p1.id), undefined);
      assert.equal(store.setProjectSkillsPolicy(p1.id, { mySkill: "user" }), true);

      assert.throws(() => {
        store.transaction(() => {
          store.setProjectSkillsPolicy(p1.id, { mySkill: "disabled" });
          store.setProjectMcpServers(p2.id, null);
          store.createProject({ workspaces: [dir], title: "Gamma" });
          throw new Error("rollback unified row cache");
        });
      }, /rollback unified row cache/);
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), { mySkill: "user" });
      assert.deepEqual(
        (store.getProjectMcpServers(p2.id)?.srv as { args?: string[] } | undefined)?.args,
        ["--flag"],
      );
      assert.deepEqual(store.listProjectIds(), [p1.id, p2.id]);

      const deletion = store.markProjectDeleting(p2.id);
      assert.ok(deletion);
      assert.equal(store.finishProjectDeletion(deletion), true);
      assert.equal(store.getProject(p2.id), undefined);
      assert.deepEqual(store.listProjectIds(), [p1.id]);
    } finally {
      store.close();
    }
  });
});

const LEGACY_V1 = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, workspaces_json TEXT NOT NULL, memory TEXT,
    tools_json TEXT, env_json TEXT, instructions TEXT, skills_policy_json TEXT, mcp_json TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
`;
const JSON_V1 = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, doc_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
`;

function createV1(file: string, layout: string, init: (db: DatabaseSync) => void): void {
  using db = new DatabaseSync(file);
  db.exec(`
    ${layout}
    CREATE TABLE kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    PRAGMA user_version = 1;
  `);
  init(db);
}

test("legacy v1 migrates all project columns and backs up committed WAL data", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    createV1(file, LEGACY_V1, (db) => {
      db.exec("CREATE INDEX idx_projects_created_at_id ON projects(created_at, id)");
    });
    using writer = new DatabaseSync(file);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    const tools = { worker: { bash: false }, codemode: { mode: "inline" } };
    const insert = writer.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run(
      "legacy",
      "Legacy",
      JSON.stringify([dir]),
      "memory",
      JSON.stringify(tools),
      '{"TOKEN":"secret"}',
      "instructions",
      '{"skill":"disabled"}',
      '{"server":{"command":"tool"}}',
      42,
      43,
    );
    insert.run("broken", "Broken", "{unfinished", null, null, null, null, null, null, 44, 45);

    const store = EngineStore.open(file);
    try {
      assert.deepEqual(store.listProjects(), [
        {
          id: "legacy",
          title: "Legacy",
          workspaces: [dir],
          memory: "memory",
          tools: { worker: { bash: false } },
          instructions: "instructions",
          createdAt: 42,
          updatedAt: 43,
        },
      ]);
      assert.deepEqual(store.getProject("legacy")?.env, { TOKEN: "secret" });
      assert.deepEqual(store.getProjectSkillsPolicy("legacy"), { skill: "disabled" });
      assert.deepEqual(store.getProjectMcpServers("legacy"), { server: { command: "tool" } });
      assert.equal(store.getProjectStorageId("legacy"), "legacy");
    } finally {
      store.close();
    }
    using upgraded = new DatabaseSync(file);
    assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, 2);
    const doc = String(upgraded.prepare("SELECT doc_json FROM projects").get()?.doc_json);
    assert.deepEqual(JSON.parse(doc).tools, tools);
    const backups = (await readdir(dir)).filter((name) => name.startsWith("engine.sqlite.bak-v1-"));
    assert.equal(backups.length, 1);
    const [backupName] = backups;
    assert.ok(backupName);
    using backup = new DatabaseSync(join(dir, backupName), { readOnly: true });
    assert.equal(backup.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.equal(backup.prepare("SELECT title FROM projects").get()?.title, "Legacy");
  });
});

test("JSON-doc v1 keeps its storage path and preserves extra fields on update", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    const projectDir = join(dir, "projects", "existing");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "existing-data"), "preserved");
    const raw = JSON.stringify({
      v: 1,
      title: "Existing",
      workspaces: [dir],
      extra: { nested: true },
      futureSetting: ["preserve"],
      tools: { futureToggle: "preserve" },
    });
    createV1(file, JSON_V1, (db) => {
      db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)").run("existing", raw, 10, 20);
    });
    const engine = await Engine.open({ dataDir: dir, userHomeDir: null });
    try {
      assert.equal(engine.store.getProjectStorageId("existing"), "existing");
      await engine.openProject("existing");
      assert.equal(await readFile(join(projectDir, ".owner"), "utf8"), "existing");
      assert.equal(await readFile(join(projectDir, "existing-data"), "utf8"), "preserved");
      await engine.projects.update("existing", { title: "Renamed" });
    } finally {
      await engine.close();
    }
    using db = new DatabaseSync(file);
    const doc = String(db.prepare("SELECT doc_json FROM projects").get()?.doc_json);
    assert.deepEqual(JSON.parse(doc), { ...JSON.parse(raw), title: "Renamed" });
  });
});

test("future SQLite versions are refused without changing database bytes or creating sidecars", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    createV1(file, JSON_V1, (db) => db.exec("PRAGMA user_version = 99"));
    const original = await readFile(file);
    assert.throws(() => EngineStore.open(file), {
      name: "IncompatibleStoreError",
      message: /version 99 is newer/,
    });
    assert.deepEqual(await readFile(file), original);
    assert.deepEqual(await readdir(dir), ["engine.sqlite"]);
  });
});

test("an unknown v1 layout is rejected without advancing user_version", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    createV1(file, "CREATE TABLE projects (id TEXT PRIMARY KEY);", () => {});
    assert.throws(() => EngineStore.open(file), IncompatibleStoreError);
    using db = new DatabaseSync(file);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.deepEqual(
      db
        .prepare("PRAGMA table_info(projects)")
        .all()
        .map((row) => row.name),
      ["id"],
    );
  });
});
