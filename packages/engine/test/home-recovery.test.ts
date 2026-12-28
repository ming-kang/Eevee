import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { dataDirLayout, projectPaths } from "../src/data-dir.ts";
import { Engine } from "../src/engine.ts";
import { finishProjectDeletion } from "../src/project-deletion.ts";
import { interruptEngine, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

function open(root: string) {
  return Engine.open({ env: { EEVEE_HOME: root }, userHomeDir: null });
}

test("an unreadable catalog of projects cannot open as an empty HOME", async () => {
  await withTempDir(async (root) => {
    const seed = await open(root);
    const { id } = await seed.projects.create({ workspaces: [root] });
    (await seed.acquireProject(id)).release();
    const { engineDb } = seed.layout;
    const { sessionDb } = projectPaths(seed.layout, id);
    await seed.close();
    {
      using db = new DatabaseSync(engineDb);
      db.prepare(
        "UPDATE projects SET doc_json = json_remove(doc_json, '$.workspaceRevision') WHERE id = ?",
      ).run(id);
    }
    const catalog = await readFile(engineDb);
    const session = await readFile(sessionDb);
    await assert.rejects(
      async () => (await open(root)).close(),
      (error: Error) => {
        assert.match(error.message, /cannot read any.*project/i);
        assert.ok(error.message.includes(engineDb));
        assert.match(error.message, /back up.*EEVEE_HOME/i);
        assert.ok(error.message.indexOf("EEVEE_HOME") < error.message.indexOf(engineDb));
        return true;
      },
    );
    assert.deepEqual(await readFile(engineDb), catalog);
    assert.deepEqual(await readFile(sessionDb), session);
  });
});

test("the project list reports unreadable records instead of presenting them as deleted", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "home");
    const seed = await open(dataDir);
    const { id } = await seed.projects.create({ workspaces: [dir] });
    const healthy = await seed.projects.create({ workspaces: [dir] });
    const { engineDb } = seed.layout;
    await seed.close();
    {
      using db = new DatabaseSync(engineDb);
      db.prepare("UPDATE projects SET doc_json = '{}' WHERE id = ?").run(id);
    }
    await withTestEngine(
      async ({ client }) => {
        assert.deepEqual(await client.listProjects(), { projects: [healthy], unreadable: [id] });
        await client.deleteProject(healthy.id);
        assert.deepEqual(await client.listProjects(), { projects: [], unreadable: [id] });
      },
      { dir, dataDir, userHomeDir: null },
    );
  });
});

for (const damage of ["missing", "empty", "foreign"] as const) {
  test(`startup refuses a catalog that is ${damage} when project data exists`, async () => {
    await withTempDir(async (root) => {
      const seed = await open(root);
      const { id } = await seed.projects.create({ workspaces: [root] });
      (await seed.acquireProject(id)).release();
      const { engineDb } = seed.layout;
      await seed.close();
      await rename(engineDb, `${engineDb}.bak`);
      if (damage === "empty") await writeFile(engineDb, "");
      if (damage === "foreign") {
        using db = new DatabaseSync(engineDb);
        db.exec("CREATE TABLE foreign_data(value)");
      }
      const before = existsSync(engineDb) && (await readFile(engineDb));
      await assert.rejects(
        async () => (await open(root)).close(),
        damage === "missing" ? new RegExp(id) : /engine.sqlite/,
      );
      assert.deepEqual(existsSync(engineDb) && (await readFile(engineDb)), before);
    });
  });
}

test("startup only cleans the verified deletion generation, never unrelated trash or conflicting paths", async () => {
  await withTempDir(async (root) => {
    const seed = await open(root);
    const { id } = await seed.projects.create({ workspaces: [root] });
    const healthy = await seed.projects.create({ workspaces: [root] });
    const deletion = seed.store.markProjectDeleting(id);
    assert.ok(deletion);
    const layout = seed.layout;
    await seed.close();
    const target = join(layout.trashDir, `${id}-${deletion.deletingAt}`);
    await mkdir(target, { recursive: true });
    const sentinel = join(layout.trashDir, "unrelated.txt");
    await writeFile(sentinel, "keep");
    const engine = await open(root);
    try {
      assert.equal(await readFile(sentinel, "utf8"), "keep");
      assert.ok(existsSync(projectPaths(layout, id).dir));
      assert.ok(existsSync(target));
      assert.equal(engine.store.listDeletingProjects().length, 1);
      (await engine.acquireProject(healthy.id)).release();
    } finally {
      await engine.close();
    }
  });
});

test("the current lease holds project files until release and blocks new leases", async () => {
  await withTempDir(async (root) => {
    const engine = await open(root);
    try {
      const { id } = await engine.projects.create({ workspaces: [root] });
      const { dir } = projectPaths(engine.layout, id);
      const lease = await engine.acquireProject(id);
      await engine.projects.delete(id);
      assert.ok(existsSync(dir));
      assert.equal(engine.store.listDeletingProjects().length, 1);
      await assert.rejects(engine.acquireProject(id), { code: "project_not_found" });
      lease.release();
      await waitFor(
        () => engine.store.listDeletingProjects().length === 0,
        "lease release finishes cleanup",
      );
      assert.equal(existsSync(dir), false);
    } finally {
      await engine.close();
    }
  });
});

test("an outdated cleanup cannot move data or clear a pending deletion; a post-removal crash can be recovered", async () => {
  await withTempDir(async (root) => {
    const seed = await open(root);
    const { id } = await seed.projects.create({ workspaces: [root] });
    const { dir } = projectPaths(seed.layout, id);
    const deletion = seed.store.markProjectDeleting(id);
    assert.ok(deletion);
    try {
      const stale = { ...deletion, deletingAt: deletion.deletingAt - 1 };
      await assert.rejects(finishProjectDeletion(seed.layout, seed.store, stale), /Stale deletion/);
      assert.equal(seed.store.finishProjectDeletion(stale), false);
      assert.ok(existsSync(dir));
    } finally {
      await seed.close();
    }
    interruptEngine(
      root,
      `
      import { EngineStore } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
      import { Engine } from ${JSON.stringify(new URL("../src/engine.ts", import.meta.url).href)};
      EngineStore.prototype.finishProjectDeletion = () => process.exit(42);
      await Engine.open({userHomeDir:null});
    `,
    );
    assert.equal(existsSync(dir), false);
    const reopened = await open(root);
    try {
      assert.deepEqual(reopened.store.listDeletingProjects(), []);
    } finally {
      await reopened.close();
    }
  });
});

test("unrecognized content prevents cleanup until the user resolves it", async () => {
  await withTempDir(async (root) => {
    const seed = await open(root);
    const { id } = await seed.projects.create({ workspaces: [root] });
    const { dir } = projectPaths(seed.layout, id);
    const other = join(dir, "not-engine-data");
    await writeFile(other, "keep");
    seed.store.markProjectDeleting(id);
    await seed.close();
    const blocked = await open(root);
    try {
      assert.equal(await readFile(other, "utf8"), "keep");
      assert.equal(blocked.store.listDeletingProjects().length, 1);
    } finally {
      await blocked.close();
    }
    await rename(other, join(root, "mine"));
    const resumed = await open(root);
    try {
      assert.deepEqual(resumed.store.listDeletingProjects(), []);
      assert.equal(existsSync(dir), false);
    } finally {
      await resumed.close();
    }
  });
});

test("recovery preserves a moved directory if the Pi owner disagrees, and ignores invalid generations", async () => {
  await withTempDir(async (root) => {
    const seed = await open(root);
    const create = async () => (await seed.projects.create({ workspaces: [root] })).id;
    const healthy = await create();
    const malformed = await create();
    const victim = await create();
    (await seed.acquireProject(healthy)).release();
    (await seed.acquireProject(victim)).release();
    const deletion = seed.store.markProjectDeleting(victim);
    assert.ok(deletion);
    const layout = seed.layout;
    await seed.close();
    {
      using db = new DatabaseSync(layout.engineDb);
      db.prepare("UPDATE projects SET deleting_at = 9223372036854775807 WHERE id = ?").run(
        malformed,
      );
    }
    const paths = projectPaths(layout, victim);
    await copyFile(projectPaths(layout, healthy).sessionDb, paths.sessionDb);
    {
      using db = new DatabaseSync(paths.sessionDb);
      db.prepare("UPDATE eevee_session_owner SET project_id = ?").run(victim);
    }
    await mkdir(layout.trashDir);
    const target = join(layout.trashDir, `${victim}-${deletion.deletingAt}`);
    await rename(paths.dir, target);
    const reopened = await open(root);
    try {
      assert.deepEqual(reopened.store.listDeletingProjects(), [deletion]);
      assert.ok(existsSync(join(target, "session.sqlite")));
      assert.ok(existsSync(projectPaths(layout, malformed).dir));
      (await reopened.acquireProject(healthy)).release();
    } finally {
      await reopened.close();
    }
  });
});

for (const substitute of ["directory", "junction"] as const) {
  test(`deletion will not claim a replacement ${substitute}`, async () => {
    await withTempDir(async (root) => {
      const seed = await open(root);
      const { id } = await seed.projects.create({ workspaces: [root] });
      const { dir } = projectPaths(dataDirLayout(root), id);
      seed.store.markProjectDeleting(id);
      await seed.close();
      await rm(dir, { recursive: true });
      const other = substitute === "junction" ? join(root, "workspace") : dir;
      await mkdir(other);
      if (other !== dir) await symlink(other, dir, "junction");
      await writeFile(join(other, "mine"), "keep");
      const engine = await open(root);
      try {
        assert.equal(await readFile(join(other, "mine"), "utf8"), "keep");
        assert.equal(engine.store.listDeletingProjects().length, 1);
      } finally {
        await engine.close();
      }
    });
  });
}
