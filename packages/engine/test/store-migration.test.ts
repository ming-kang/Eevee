import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Engine } from "../src/index.ts";
import { EngineStore, IncompatibleStoreError } from "../src/store.ts";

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

async function withDatabase(run: (dir: string, file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-migration'-"));
  try {
    await run(dir, join(dir, "engine.sqlite"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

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
  await withDatabase(async (dir, file) => {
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
    const brokenDoc = upgraded.prepare("SELECT doc_json FROM projects WHERE id = 'broken'").get();
    assert.equal(JSON.parse(String(brokenDoc?.doc_json)).workspaces, "{unfinished");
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
  await withDatabase(async (dir, file) => {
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
      assert.equal(engine.projects.list()[0]?.createdAt, 10);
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
  await withDatabase(async (dir, file) => {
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
  await withDatabase(async (_dir, file) => {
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
