import { rmSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import {
  assertBatchContinues,
  type MemoryLeaf,
  type MemoryLeafBatch,
  type MemoryLeafScan,
  type MemoryLeafStatus,
  type MemoryLeafStore,
  type MemoryReportStatus,
  type MemorySource,
} from "@eevee/memory";

const SCHEMA_VERSION = 2;

type LeafRow = {
  id: number;
  entry_id: number;
  source: string;
  at: number;
  text: string;
  ticket_ids_json: string;
  inbox_id: string | null;
  report_status: string | null;
  report_conversation_id: number | null;
  report_answer_entry_id: number | null;
};

const COLUMNS =
  "leaves.id, entry_id, source, at, text, ticket_ids_json, inbox_id, report_status, report_conversation_id, report_answer_entry_id";

function leafFromRow(row: LeafRow): MemoryLeaf {
  return {
    id: row.id,
    entryId: row.entry_id,
    source: row.source as MemorySource,
    at: row.at,
    text: row.text,
    ticketIds: JSON.parse(row.ticket_ids_json) as string[],
    ...(row.inbox_id === null ? {} : { inboxId: row.inbox_id }),
    ...(row.report_status === null || row.report_conversation_id === null
      ? {}
      : {
          report: {
            status: row.report_status as MemoryReportStatus,
            conversationId: row.report_conversation_id,
            ...(row.report_answer_entry_id === null
              ? {}
              : { answerEntryId: row.report_answer_entry_id }),
          },
        }),
  };
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS leaves (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL,
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    text TEXT NOT NULL,
    ticket_ids_json TEXT NOT NULL,
    inbox_id TEXT,
    report_status TEXT,
    report_conversation_id INTEGER,
    report_answer_entry_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS leaves_at ON leaves(at);
  CREATE INDEX IF NOT EXISTS leaves_source ON leaves(source, id);
  CREATE INDEX IF NOT EXISTS leaves_entry ON leaves(entry_id);
  CREATE TABLE IF NOT EXISTS leaf_tickets (
    ticket_id TEXT NOT NULL,
    leaf_id INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, leaf_id)
  );
`;

function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version.user_version !== SCHEMA_VERSION) {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      for (const { name } of tables) db.exec(`DROP TABLE IF EXISTS "${name.replace(/"/g, '""')}"`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    db.exec(SCHEMA);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function removeDatabase(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

export class SqliteMemoryLeafStore implements MemoryLeafStore {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #stmtGetMeta: StatementSync;
  readonly #stmtSetMeta: StatementSync;
  readonly #stmtCountLeaves: StatementSync;
  readonly #stmtGetLeaf: StatementSync;
  readonly #stmtGetLeaves: StatementSync;
  readonly #stmtCountBefore: StatementSync;
  readonly #stmtInsertLeaf: StatementSync;
  readonly #stmtInsertTicket: StatementSync;
  #status: MemoryLeafStatus;
  #closed = false;

  constructor(path: string) {
    this.path = path;
    let db: DatabaseSync;
    try {
      db = openDatabase(path);
    } catch {
      removeDatabase(path);
      db = openDatabase(path);
    }
    this.#db = db;
    this.#stmtGetMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
    this.#stmtSetMeta = db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    this.#stmtCountLeaves = db.prepare("SELECT COUNT(*) AS n FROM leaves");
    this.#stmtGetLeaf = db.prepare(`SELECT ${COLUMNS} FROM leaves WHERE id = ?`);
    this.#stmtGetLeaves = db.prepare(
      `SELECT ${COLUMNS} FROM leaves WHERE id >= ? AND id < ? ORDER BY id`,
    );
    this.#stmtCountBefore = db.prepare("SELECT COUNT(*) AS n FROM leaves WHERE entry_id < ?");
    this.#stmtInsertLeaf = db.prepare(`
      INSERT INTO leaves (id, entry_id, source, at, text, ticket_ids_json,
        inbox_id, report_status, report_conversation_id, report_answer_entry_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#stmtInsertTicket = db.prepare(
      "INSERT OR IGNORE INTO leaf_tickets (ticket_id, leaf_id) VALUES (?, ?)",
    );
    this.#status = this.#readStatus();
  }

  #meta(key: string): number | undefined {
    const row = this.#stmtGetMeta.get(key) as { value: number } | undefined;
    return row?.value;
  }

  #setMeta(key: string, value: number): void {
    this.#stmtSetMeta.run(key, value);
  }

  #readStatus(): MemoryLeafStatus {
    const count = this.#stmtCountLeaves.get() as { n: number };
    return {
      ready: this.#meta("rebuild_done") === 1,
      leafCount: Number(count.n),
      cursorEntryId: this.#meta("cursor_entry_id") ?? 0,
      projectionVersion: this.#meta("projection_version") ?? 0,
    };
  }

  status(): MemoryLeafStatus {
    return this.#status;
  }

  getLeaf(id: number): MemoryLeaf | undefined {
    if (this.#closed) return undefined;
    const row = this.#stmtGetLeaf.get(id) as LeafRow | undefined;
    return row === undefined ? undefined : leafFromRow(row);
  }

  getLeaves(startId: number, count: number): MemoryLeaf[] {
    if (this.#closed || count <= 0) return [];
    const rows = this.#stmtGetLeaves.all(
      Math.max(0, startId),
      startId + count,
    ) as unknown as LeafRow[];
    return rows.map(leafFromRow);
  }

  *scanLeaves(scan: MemoryLeafScan): Iterable<MemoryLeaf> {
    if (this.#closed) return;
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    let from = "leaves";
    if (scan.ticketId !== undefined) {
      from = "leaf_tickets JOIN leaves ON leaves.id = leaf_tickets.leaf_id";
      where.push("leaf_tickets.ticket_id = ?");
      params.push(scan.ticketId);
    }
    if (scan.sources !== undefined) {
      where.push(`source IN (${scan.sources.map(() => "?").join(", ")})`);
      params.push(...scan.sources);
    }
    if (scan.since !== undefined) {
      where.push("at >= ?");
      params.push(scan.since);
    }
    if (scan.until !== undefined) {
      where.push("at <= ?");
      params.push(scan.until);
    }
    if (scan.cursor !== undefined) {
      where.push(scan.order === "newest" ? "leaves.id < ?" : "leaves.id > ?");
      params.push(scan.cursor);
    }
    const sql = `SELECT ${COLUMNS} FROM ${from}${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`} ORDER BY leaves.id ${scan.order === "newest" ? "DESC" : "ASC"}`;
    for (const row of this.#db.prepare(sql).iterate(...params))
      yield leafFromRow(row as unknown as LeafRow);
  }

  countBeforeEntry(entryId: number): number {
    if (this.#closed) return 0;
    const row = this.#stmtCountBefore.get(entryId) as { n: number };
    return Number(row.n);
  }

  appendBatch(batch: MemoryLeafBatch): void {
    if (this.#closed) return;
    assertBatchContinues(this.#status, batch);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const leaf of batch.leaves) {
        this.#stmtInsertLeaf.run(
          leaf.id,
          leaf.entryId,
          leaf.source,
          leaf.at,
          leaf.text,
          JSON.stringify(leaf.ticketIds),
          leaf.inboxId ?? null,
          leaf.report?.status ?? null,
          leaf.report?.conversationId ?? null,
          leaf.report?.answerEntryId ?? null,
        );
        for (const ticketId of leaf.ticketIds) this.#stmtInsertTicket.run(ticketId, leaf.id);
      }
      this.#setMeta("cursor_entry_id", batch.cursorEntryId);
      this.#setMeta("rebuild_done", batch.ready ? 1 : 0);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    this.#status = {
      ...this.#status,
      ready: batch.ready,
      leafCount: this.#status.leafCount + batch.leaves.length,
      cursorEntryId: batch.cursorEntryId,
    };
  }

  reset(projectionVersion: number): void {
    if (this.#closed) return;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec("DELETE FROM leaves; DELETE FROM leaf_tickets; DELETE FROM meta;");
      this.#setMeta("projection_version", projectionVersion);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    this.#status = { ready: false, leafCount: 0, cursorEntryId: 0, projectionVersion };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
