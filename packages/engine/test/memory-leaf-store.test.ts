import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type MemoryLeaf, MemoryQueryError } from "@eevee/memory";
import { toEngineError } from "../src/engine-error.ts";
import { SqliteMemoryLeafStore } from "../src/memory-leaf-store.ts";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-store-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const leaf = (id: number, extra: Partial<MemoryLeaf> = {}): MemoryLeaf => ({
  id,
  entryId: id * 2 + 1,
  source: "user",
  at: 1_000 + id,
  text: `leaf ${id}`,
  ticketIds: [],
  ...extra,
});

test("the SQLite leaf store appends atomically, filters, and survives a reopen", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "memory.sqlite");
    const store = new SqliteMemoryLeafStore(path);
    store.reset(3);
    assert.deepEqual(store.status(), {
      ready: false,
      leafCount: 0,
      cursorEntryId: 0,
      projectionVersion: 3,
    });
    const report = leaf(1, {
      source: "report",
      ticketIds: ["tk-aaaa1111", "tk-bbbb2222"],
      report: { status: "blocked", conversationId: 4, answerEntryId: 9 },
    });
    store.appendBatch({ leaves: [leaf(0), report], cursorEntryId: 3, ready: false });
    store.appendBatch({
      leaves: [leaf(2, { source: "inbox", inboxId: "inb-1", ticketIds: ["tk-aaaa1111"] })],
      cursorEntryId: 6,
      ready: true,
    });
    assert.throws(() => store.appendBatch({ leaves: [leaf(5)], cursorEntryId: 7, ready: true }));
    assert.throws(() => store.appendBatch({ leaves: [], cursorEntryId: 1, ready: true }));

    assert.deepEqual(store.getLeaf(1), report);
    assert.deepEqual(
      [...store.scanLeaves({ order: "newest", ticketId: "tk-aaaa1111" })].map((item) => item.id),
      [2, 1],
    );
    assert.deepEqual(
      [...store.scanLeaves({ order: "oldest", sources: ["user", "inbox"], cursor: 0 })].map(
        (item) => item.id,
      ),
      [2],
    );
    assert.deepEqual(
      [...store.scanLeaves({ order: "oldest", since: 1_001, until: 1_001 })].map((item) => item.id),
      [1],
    );
    assert.equal(store.countBeforeEntry(4), 2);
    store.close();

    const reopened = new SqliteMemoryLeafStore(path);
    assert.deepEqual(reopened.status(), {
      ready: true,
      leafCount: 3,
      cursorEntryId: 6,
      projectionVersion: 3,
    });
    assert.deepEqual(reopened.getLeaves(0, 10).length, 3);
    reopened.reset(4);
    assert.equal(reopened.getLeaf(0), undefined);
    assert.equal(reopened.status().ready, false);
    const afterReset = leaf(0, { ticketIds: ["tk-cccc3333"] });
    reopened.appendBatch({ leaves: [afterReset], cursorEntryId: 2, ready: true });
    assert.deepEqual(reopened.getLeaf(0), afterReset);
    assert.deepEqual(reopened.getLeaves(0, 10), [afterReset]);
    assert.equal(reopened.countBeforeEntry(2), 1);
    assert.deepEqual(reopened.status(), {
      ready: true,
      leafCount: 1,
      cursorEntryId: 2,
      projectionVersion: 4,
    });
    reopened.close();
  });
});

test("a corrupt or outdated memory database is replaced", async () => {
  await withDir(async (dir) => {
    const corrupt = join(dir, "corrupt.sqlite");
    await writeFile(corrupt, "not a database at all, just bytes".repeat(100));
    const fresh = new SqliteMemoryLeafStore(corrupt);
    assert.equal(fresh.status().leafCount, 0);
    fresh.close();

    const outdated = join(dir, "outdated.sqlite");
    const old = new DatabaseSync(outdated);
    old.exec("CREATE TABLE leaves (leaf_index INTEGER PRIMARY KEY, text TEXT)");
    old.exec("INSERT INTO leaves VALUES (0, 'old')");
    old.close();
    const upgraded = new SqliteMemoryLeafStore(outdated);
    assert.deepEqual(upgraded.status(), {
      ready: false,
      leafCount: 0,
      cursorEntryId: 0,
      projectionVersion: 0,
    });
    upgraded.close();

    const v1 = join(dir, "v1.sqlite");
    const oldV1 = new DatabaseSync(v1);
    oldV1.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE leaves (
        id INTEGER PRIMARY KEY,
        source_key TEXT UNIQUE NOT NULL,
        entry_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        at INTEGER NOT NULL,
        text TEXT NOT NULL,
        tokens INTEGER NOT NULL,
        ticket_ids_json TEXT NOT NULL,
        inbox_id TEXT,
        report_status TEXT,
        report_conversation_id INTEGER,
        report_answer_entry_id INTEGER
      );
      CREATE TABLE leaf_tickets (
        ticket_id TEXT NOT NULL,
        leaf_id INTEGER NOT NULL,
        PRIMARY KEY (ticket_id, leaf_id)
      );
      INSERT INTO meta VALUES ('rebuild_done', 1), ('cursor_entry_id', 5), ('projection_version', 1);
      INSERT INTO leaves VALUES (0, '1', 1, 'user', 1000, 'old leaf', 2, '[]', NULL, NULL, NULL, NULL);
    `);
    oldV1.close();
    const upgradedV1 = new SqliteMemoryLeafStore(v1);
    assert.deepEqual(upgradedV1.status(), {
      ready: false,
      leafCount: 0,
      cursorEntryId: 0,
      projectionVersion: 0,
    });
    upgradedV1.appendBatch({ leaves: [leaf(0)], cursorEntryId: 1, ready: true });
    assert.deepEqual(upgradedV1.getLeaf(0), leaf(0));
    upgradedV1.close();

    const inspected = new DatabaseSync(v1);
    try {
      const version = inspected.prepare("PRAGMA user_version").get() as { user_version: number };
      const columns = (
        inspected.prepare("PRAGMA table_info(leaves)").all() as { name: string }[]
      ).map((column) => column.name);
      assert.equal(version.user_version, 2);
      assert.equal(columns.includes("source_key"), false);
      assert.equal(columns.includes("tokens"), false);
    } finally {
      inspected.close();
    }
  });
});

test("memory query errors map to HTTP errors", () => {
  const notReady = toEngineError(new MemoryQueryError("not_ready", "rebuilding"));
  assert.deepEqual(
    [
      (notReady as { status: number }).status,
      (notReady as { code: string }).code,
      (notReady as { retryable?: boolean }).retryable,
    ],
    [503, "memory_not_ready", true],
  );
  const invalid = toEngineError(new MemoryQueryError("invalid_request", "bad span"));
  assert.equal((invalid as { status: number }).status, 400);
});
