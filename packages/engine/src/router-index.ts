import { DatabaseSync } from "node:sqlite";
import type {
  HistoryHit,
  HistoryUpdate,
  RouterHistoryEvent,
  RouterHistoryFilter,
  RouterHistoryIndex,
  RouterHistoryPeriod,
  RouterHistoryQuery,
  TreeSlice,
} from "@eevee/core";
import { TicketId } from "@eevee/protocol";
import { treeEntries, updateTree, withMarks } from "./router-tree.ts";

type EventRow = {
  readonly event_json: string;
};

function eventFromRow(row: EventRow): RouterHistoryEvent {
  return JSON.parse(row.event_json) as RouterHistoryEvent;
}

function ftsQuery(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

class SqliteRouterIndex implements RouterHistoryIndex {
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
      CREATE TABLE IF NOT EXISTS marks (
        entry_id INTEGER NOT NULL,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        mark_json TEXT NOT NULL,
        PRIMARY KEY (entry_id, author)
      );
      CREATE TABLE IF NOT EXISTS activity (
        entry_id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        text TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS position (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        through INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO position (id, through) VALUES (1, 0);
    `);
      this.#hasFts = this.#openFts();
      if (this.#db.prepare("PRAGMA user_version").get()?.user_version === 0) {
        if (this.position().through)
          this.replaceTail(0, [], 0, { reset: true, marks: [], activity: [], hidden: [] });
        this.#db.exec("PRAGMA user_version = 1");
      }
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

  replaceTail(
    start: number,
    events: readonly RouterHistoryEvent[],
    through: number,
    update?: HistoryUpdate,
  ): void {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(through)) {
      throw new Error("Invalid Router history index position");
    }
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (event?.id !== start + index) {
        throw new Error("Router history events must have contiguous zero-based ids");
      }
      if (index > 0 && (events[index - 1]?.entryId ?? 0) > event.entryId) {
        throw new Error("Router history events must be sorted by entry id");
      }
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const { count } = this.position();
      if (start > count) throw new Error("Router history event tail starts beyond the index");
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
      if (update) updateTree(this.#db, update);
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

  read(start: number, end: number): RouterHistoryEvent[] {
    const rows = this.#db
      .prepare("SELECT event_json FROM events WHERE id >= ? AND id < ? ORDER BY id")
      .all(start, end) as EventRow[];
    return rows.map(eventFromRow);
  }

  #filter(
    query: RouterHistoryFilter,
    text?: string,
  ): { sql: string; parameters: (string | number)[] } {
    const clauses: string[] = [];
    const parameters: (string | number)[] = [];
    if (query.marked) clauses.push("e.entry_id IN (SELECT entry_id FROM marks)");
    const needle = text?.toLowerCase();
    if (needle) {
      const fts = this.#hasFts && [...needle].length >= 3 && !needle.includes("\0");
      if (fts) {
        clauses.push(`e.id IN (
          SELECT rowid FROM events_fts WHERE events_fts MATCH ? AND instr(text, ?) > 0
          UNION ALL SELECT id FROM events WHERE entry_id IN (SELECT entry_id FROM marks WHERE instr(text, ?) > 0)
        )`);
        parameters.push(ftsQuery(needle), needle, needle);
      } else {
        clauses.push(
          "(instr(e.text, ?) > 0 OR e.entry_id IN (SELECT entry_id FROM marks WHERE instr(text, ?) > 0))",
        );
        parameters.push(needle, needle);
      }
    }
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

  calendar(unit: "year" | "month" | "day", query: RouterHistoryFilter): RouterHistoryPeriod[] {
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
      .all(format, ...filter.parameters) as RouterHistoryPeriod[];
    return rows.map((row) => ({ ...row }));
  }

  tree(query: TreeSlice) {
    const filter = this.#filter(
      {
        from: query.from,
        until: query.until,
        marked: query.mode === "marked",
        source: query.mode === "user" ? "user" : undefined,
      },
      query.query,
    );
    return treeEntries(this.#db, query, filter);
  }

  search(query: RouterHistoryQuery): HistoryHit[] {
    if (query.limit <= 0) return [];
    const filter = this.#filter(query, query.query);
    const order = query.oldestFirst ? "ASC" : "DESC";
    if (query.cursor !== undefined) {
      filter.sql += ` AND (e.at, e.id) ${query.oldestFirst ? ">" : "<"} (SELECT at, id FROM events WHERE id = ?)`;
      filter.parameters.push(query.cursor);
    }
    const rows = this.#db
      .prepare(`
      SELECT e.event_json FROM events AS e WHERE 1 ${filter.sql}
      ORDER BY e.at ${order}, e.id ${order} LIMIT ?
    `)
      .all(...filter.parameters, query.limit) as EventRow[];
    return withMarks(this.#db, rows.map(eventFromRow));
  }

  close(): void {
    this.#db.close();
  }
}

export function openRouterIndex(path: string): RouterHistoryIndex {
  return new SqliteRouterIndex(path);
}
