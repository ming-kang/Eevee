import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { int, obj } from "@earendil-works/pi-schema";
import { StoreValidationError } from "../src/engine-error.ts";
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
      assert.throws(() =>
        store.transaction(() => {
          store.setKv("k2", { v: 3 });
          throw new Error("rollback");
        }),
      );
      assert.deepEqual(changes, []);
      store.transaction(() => {
        store.updateProject(project.id, { title: "Committed" });
        assert.throws(() =>
          store.transaction(() => {
            store.setKv("k1", { v: 4 });
            throw new Error("rollback inner");
          }),
        );
      });
      assert.deepEqual(changes, [{ scope: "project", projectId: project.id }]);
      changes.length = 0;
      unsubscribe();
      store.setKv("k1", { v: 3 });
      assert.deepEqual(changes, []);
    } finally {
      store.close();
    }
  });
});

test("EngineStore uses a single project identity and evolves optional project fields without DDL migrations", async () => {
  await withTempDir(async (dir) => {
    const freshDb = join(dir, "fresh.sqlite");
    const store1 = EngineStore.open(freshDb);
    const created = store1.createProject({
      workspaces: [dir],
      title: "Fresh",
      env: { API_MODE: "local" },
      routerInstructions: "Follow rules",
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
      userVersion: 5,
      columns: [
        "id",
        "doc_json",
        "created_at",
        "updated_at",
        "deleting_at",
        "activity_json",
        "needs_recovery",
        "session_initialized",
      ],
    });
    const reopened = EngineStore.open(freshDb);
    assert.equal(reopened.getProject(created.id)?.title, "Fresh");
    assert.deepEqual(reopened.getProject(created.id)?.env, { API_MODE: "local" });
    assert.equal(reopened.getProject(created.id)?.routerInstructions, "Follow rules");
    reopened.close();

    const minimalDb = join(dir, "minimal.sqlite");
    EngineStore.open(minimalDb).close();
    const rawDb = new DatabaseSync(minimalDb);
    rawDb
      .prepare(
        "INSERT INTO projects (id, doc_json, created_at, updated_at, activity_json) VALUES (?, ?, 1, 1, '{}')",
      )
      .run(created.id, JSON.stringify({ title: "Minimal One", workspaces: [dir] }));
    rawDb.close();
    const minimal = EngineStore.open(minimalDb);
    try {
      assert.equal(minimal.getProject(created.id)?.env, undefined);
      assert.equal(minimal.setProjectSkillsPolicy(created.id, { foo: "disabled" }), true);
      assert.equal(minimal.setProjectMcpServers(created.id, { srv: { command: "cmd" } }), true);
      const updated = minimal.updateProject(created.id, {
        env: { NODE_ENV: "test" },
        routerInstructions: "Keep it simple",
      });
      assert.deepEqual(updated?.env, { NODE_ENV: "test" });
      assert.deepEqual(minimal.getProjectSkillsPolicy(created.id), { foo: "disabled" });
      assert.deepEqual(minimal.getProjectMcpServers(created.id), { srv: { command: "cmd" } });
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

test("incompatible stores remain untouched when opened with the new project layout", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    createV1(file, JSON_V1, (db) => db.exec("PRAGMA user_version = 2"));
    const original = await readFile(file);
    assert.throws(() => EngineStore.open(file), IncompatibleStoreError);
    assert.deepEqual(await readFile(file), original);
  });
});

for (const version of [0, 4]) {
  test(`legacy project database v${version} is refused without rewriting it`, async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "engine.sqlite");
      createV1(file, JSON_V1, (db) =>
        db.exec(`
        ALTER TABLE projects ADD COLUMN deleting_at INTEGER;
        ALTER TABLE projects ADD COLUMN activity_json TEXT NOT NULL;
        ALTER TABLE projects ADD COLUMN needs_recovery INTEGER NOT NULL DEFAULT 0;
        INSERT INTO projects VALUES ('p_old', '{}', 1, 1, NULL, '{}', 0);
        PRAGMA user_version = ${version};
      `),
      );
      const original = await readFile(file);
      assert.throws(() => EngineStore.open(file), IncompatibleStoreError);
      assert.deepEqual(await readFile(file), original);
      assert.deepEqual(await readdir(dir), ["engine.sqlite"]);
    });
  });
}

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

test("project activity persists outside config changes and marks unreadable rows for recovery", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "engine.sqlite");
    const store = EngineStore.open(file);
    const first = store.createProject({ workspaces: [dir], title: "One" });
    const second = store.createProject({ workspaces: [dir], title: "Two" });
    const changes: unknown[] = [];
    store.subscribe((change) => changes.push(change));
    assert.deepEqual(store.listRecoveryProjectIds(), []);

    store.markProjectActive(first.id);
    store.markProjectActive(second.id);
    const busy = {
      projectId: first.id,
      routerActivity: "running" as const,
      runningTicketCount: 2,
      pendingQuestionCount: 1,
      failedCount: 0,
    };
    assert.equal(store.saveProjectActivity(busy, false), true);
    assert.equal(store.saveProjectActivity(busy, false), false);
    assert.deepEqual(store.listRecoveryProjectIds(), [second.id]);
    assert.deepEqual(changes, []);
    store.close();

    const db = new DatabaseSync(file);
    db.prepare("UPDATE projects SET activity_json = 'nope', needs_recovery = 0 WHERE id = ?").run(
      second.id,
    );
    db.close();

    const reopened = EngineStore.open(file);
    try {
      assert.deepEqual(reopened.listProjectActivities(), [
        busy,
        {
          projectId: second.id,
          routerActivity: "idle",
          runningTicketCount: 0,
          pendingQuestionCount: 0,
          failedCount: 0,
        },
      ]);
      assert.deepEqual(reopened.listRecoveryProjectIds(), [second.id]);
      reopened.markProjectDeleting(second.id);
      assert.equal(reopened.saveProjectActivity({ ...busy, projectId: second.id }, true), false);
      assert.deepEqual(reopened.listRecoveryProjectIds(), []);
    } finally {
      reopened.close();
    }
  });
});
