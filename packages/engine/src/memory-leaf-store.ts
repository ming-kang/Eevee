import { DatabaseSync } from "node:sqlite";
import type { Leaf, LeafStorage, LeafStorageInput } from "@eevee/memory";

type LeafRow = {
  leaf_index: number;
  entry: number;
  kind: string;
  at: number;
  results_json: string | null;
  text: string;
  source: string | null;
  prose: string | null;
  fields_json: string | null;
};

const COLUMNS = "leaf_index, entry, kind, at, results_json, text, source, prose, fields_json";

function leafFromRow(row: LeafRow): Leaf {
  return {
    entry: row.entry,
    kind: row.kind as Leaf["kind"],
    text: row.text,
    ...(row.source === null ? {} : { source: row.source }),
    ...(row.prose === null ? {} : { prose: row.prose }),
    ...(row.results_json === null
      ? {}
      : { results: JSON.parse(row.results_json) as readonly number[] }),
    ...(row.fields_json === null ? {} : { fields: JSON.parse(row.fields_json) as Leaf["fields"] }),
    at: row.at,
    index: row.leaf_index,
  };
}

export class SqliteLeafStore implements LeafStorage {
  readonly path: string;
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    this.path = path;
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.#db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS leaves (
          leaf_index INTEGER PRIMARY KEY,
          entry INTEGER NOT NULL,
          kind TEXT NOT NULL,
          at INTEGER NOT NULL,
          results_json TEXT,
          text TEXT NOT NULL,
          source TEXT,
          prose TEXT,
          fields_json TEXT,
          search_text TEXT NOT NULL
        )
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  count(): number {
    if (this.#closed) return 0;
    const row = this.#db.prepare("SELECT COUNT(*) AS n FROM leaves").get() as
      | { n: number | bigint }
      | undefined;
    return Number(row?.n ?? 0);
  }

  insertLeaves(leaves: readonly LeafStorageInput[]): void {
    if (this.#closed || leaves.length === 0) return;
    const insert = this.#db.prepare(`
      INSERT OR IGNORE INTO leaves
        (leaf_index, entry, kind, at, results_json, text, source, prose, fields_json, search_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const leaf of leaves) {
        insert.run(
          leaf.index,
          leaf.entry,
          leaf.kind,
          leaf.at,
          leaf.results === undefined ? null : JSON.stringify(leaf.results),
          leaf.text,
          leaf.source ?? null,
          leaf.prose ?? null,
          leaf.fields === undefined ? null : JSON.stringify(leaf.fields),
          leaf.text.toLowerCase(),
        );
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  leaf(index: number): Leaf | undefined {
    if (this.#closed) return undefined;
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM leaves WHERE leaf_index = ?`)
      .get(index) as unknown as LeafRow | undefined;
    return row === undefined ? undefined : leafFromRow(row);
  }

  *matchingLeaves(terms: readonly string[], before: number): Iterable<Leaf> {
    if (this.#closed || terms.length === 0) return;
    const clause = terms.map(() => "instr(search_text, ?) > 0").join(" OR ");
    const rows = this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM leaves WHERE leaf_index < ? AND (${clause}) ORDER BY leaf_index`,
      )
      .iterate(before, ...terms);
    for (const row of rows) yield leafFromRow(row as unknown as LeafRow);
  }

  truncate(count: number): void {
    if (this.#closed) return;
    this.#db.prepare("DELETE FROM leaves WHERE leaf_index >= ?").run(count);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
