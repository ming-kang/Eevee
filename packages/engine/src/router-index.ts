import { DatabaseSync } from "node:sqlite";
import type {
  MemoryEvent,
  MemoryFilter,
  MemoryIndex,
  MemoryPeriod,
  MemoryQuery,
} from "@eevee/core";
import { TicketId } from "@eevee/protocol";

type EventRow = {
  readonly event_json: string;
};

function eventFromRow(row: EventRow): MemoryEvent {
  return JSON.parse(row.event_json) as MemoryEvent;
}

function ftsQuery(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

class SqliteRouterIndex implements MemoryIndex {
  readonly #db: DatabaseSync;
  readonly #hasFts: boolean;

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY,
        entry_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        at INTEGER NOT NULL,
        text TEXT NOT NULL,
        ticket_id TEXT,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_router_events_entry_id ON events(entry_id);
      CREATE INDEX IF NOT EXISTS idx_router_events_at ON events(at);
      CREATE TABLE IF NOT EXISTS position (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        through INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO position (id, through) VALUES (1, 0);
    `);
      if (this.#db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = 'day'").get()) {
        this.#db.exec("DROP INDEX IF EXISTS idx_router_days; ALTER TABLE events DROP COLUMN day;");
      }
      if (this.#db.prepare("PRAGMA user_version").get()?.user_version === 0) {
        // Older indexes merged several assistant messages under the last entry ID.
        this.#db.exec(`
          BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS events_fts;
          DELETE FROM events;
          UPDATE position SET through = 0 WHERE id = 1;
          PRAGMA user_version = 1;
          COMMIT;
        `);
      }
      this.#hasFts = this.#openFts();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #openFts(): boolean {
    try {
      this.#db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(text, content='events', content_rowid='id', tokenize='trigram')",
      );
      return true;
    } catch {
      return false;
    }
  }

  position(): { through: number; count: number } {
    const row = this.#db
      .prepare(
        "SELECT through, (SELECT coalesce(max(id) + 1, 0) FROM events) AS count FROM position WHERE id = 1",
      )
      .get() as { through: number; count: number };
    return { through: Number(row.through), count: Number(row.count) };
  }

  replaceTail(start: number, events: readonly MemoryEvent[], through: number): void {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(through)) {
      throw new Error("Invalid Router memory index position");
    }
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (event?.id !== start + index) {
        throw new Error("Router memory events must have contiguous zero-based ids");
      }
      if (index > 0 && (events[index - 1]?.entryId ?? 0) > event.entryId) {
        throw new Error("Router memory events must be sorted by entry id");
      }
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const { count } = this.position();
      if (start > count) throw new Error("Router memory event tail starts beyond the index");
      if (start < count) {
        if (this.#hasFts) {
          this.#db
            .prepare(
              "INSERT INTO events_fts(events_fts, rowid, text) SELECT 'delete', id, text FROM events WHERE id >= ?",
            )
            .run(start);
        }
        this.#db.prepare("DELETE FROM events WHERE id >= ?").run(start);
      }
      const insert = this.#db.prepare(
        "INSERT INTO events (id, entry_id, source, at, text, ticket_id, event_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = this.#hasFts
        ? this.#db.prepare("INSERT INTO events_fts (rowid, text) VALUES (?, ?)")
        : undefined;
      for (const event of events) {
        const text = event.text.toLowerCase();
        insert.run(
          event.id,
          event.entryId,
          event.source,
          event.at,
          text,
          event.ticketId ?? null,
          JSON.stringify(event),
        );
        insertFts?.run(event.id, text);
      }
      this.#db.prepare("UPDATE position SET through = ? WHERE id = 1").run(through);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  countBefore(entryId: number): number {
    const row = this.#db
      .prepare("SELECT id FROM events WHERE entry_id < ? ORDER BY entry_id DESC, id DESC LIMIT 1")
      .get(entryId);
    return row ? Number(row.id) + 1 : 0;
  }

  read(start: number, end: number): MemoryEvent[] {
    const rows = this.#db
      .prepare("SELECT event_json FROM events WHERE id >= ? AND id < ? ORDER BY id")
      .all(start, end) as EventRow[];
    return rows.map(eventFromRow);
  }

  #filter(query: MemoryFilter): { sql: string; parameters: (string | number)[] } {
    const clauses: string[] = [];
    const parameters: (string | number)[] = [];
    if (query.source !== undefined) {
      clauses.push("e.source = ?");
      parameters.push(query.source);
    }
    if (query.ticketId !== undefined) {
      const ticket = TicketId.parse(query.ticketId);
      clauses.push("(e.ticket_id = ? OR (instr(e.text, ?) > 0 AND (' ' || e.text || ' ') GLOB ?))");
      parameters.push(ticket, ticket, `*[^a-z0-9_-]${ticket}[^a-z0-9_-]*`);
    }
    if (query.from !== undefined) {
      clauses.push("e.at >= ?");
      parameters.push(query.from);
    }
    if (query.until !== undefined) {
      clauses.push("e.at < ?");
      parameters.push(query.until);
    }
    return {
      sql: clauses.length === 0 ? "" : ` AND ${clauses.join(" AND ")}`,
      parameters,
    };
  }

  calendar(unit: "year" | "month" | "day", query: MemoryFilter): MemoryPeriod[] {
    const format = { year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" }[unit];
    const filter = this.#filter(query);
    const rows = this.#db
      .prepare(`
        WITH periods AS (
          SELECT strftime(?, e.at / 1000.0, 'unixepoch', 'localtime') AS date,
                 count(*) AS total, sum(e.source = 'user') AS users,
                 sum(e.source = 'report') AS reports,
                 min(e.id) FILTER (WHERE e.source = 'user') AS first_id
          FROM events AS e WHERE 1 ${filter.sql} GROUP BY date
        )
        SELECT date, total, users, reports,
               substr(json_extract(first.event_json, '$.text'), 1, 80) AS firstUser
        FROM periods LEFT JOIN events AS first ON first.id = periods.first_id
        ORDER BY date DESC
      `)
      .all(format, ...filter.parameters) as MemoryPeriod[];
    return rows.map((row) => ({ ...row }));
  }

  search(query: MemoryQuery): MemoryEvent[] {
    if (query.limit <= 0) return [];
    const needle = query.query?.toLowerCase() ?? "";
    const filter = this.#filter(query);
    const fts = this.#hasFts && [...needle].length >= 3 && !needle.includes("\0");
    const order = query.oldestFirst ? "ASC" : "DESC";
    if (query.cursor !== undefined) {
      filter.sql += ` AND (e.at, e.id) ${query.oldestFirst ? ">" : "<"} (SELECT at, id FROM events WHERE id = ?)`;
      filter.parameters.push(query.cursor);
    }
    const rows = this.#db
      .prepare(`
      SELECT e.event_json FROM events AS e
      ${fts ? "JOIN events_fts ON e.id = events_fts.rowid" : ""}
      WHERE 1 ${fts ? "AND events_fts MATCH ?" : ""} ${needle ? "AND instr(e.text, ?) > 0" : ""} ${filter.sql}
      ORDER BY e.at ${order}, e.id ${order} LIMIT ?
    `)
      .all(
        ...(fts ? [ftsQuery(needle)] : []),
        ...(needle ? [needle] : []),
        ...filter.parameters,
        query.limit,
      ) as EventRow[];
    return rows.map(eventFromRow);
  }

  close(): void {
    this.#db.close();
  }
}

export function openRouterIndex(path: string): MemoryIndex {
  return new SqliteRouterIndex(path);
}
