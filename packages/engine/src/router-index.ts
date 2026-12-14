import { DatabaseSync } from "node:sqlite";
import {
  type Episode,
  type MemoryEvent,
  type MemoryIndex,
  type MemoryQuery,
  memoryDay,
} from "@eevee/core";

type EventRow = {
  readonly event_json: string;
};

function hitTime(hit: MemoryEvent | Episode): number {
  return "at" in hit ? hit.at : hit.toAt;
}

function hitOrder(hit: MemoryEvent | Episode): number {
  return "id" in hit ? hit.id : hit.end - 0.5;
}

function eventFromRow(row: EventRow): MemoryEvent {
  return JSON.parse(row.event_json) as MemoryEvent;
}

function normalized(value: string): string {
  return value.toLowerCase();
}

function matchesText(values: readonly string[], query: string): boolean {
  return values.some((value) => normalized(value).includes(query));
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
        day TEXT NOT NULL,
        text TEXT NOT NULL,
        ticket_id TEXT,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_router_events_entry_id ON events(entry_id);
      CREATE INDEX IF NOT EXISTS idx_router_events_at ON events(at);
      CREATE INDEX IF NOT EXISTS idx_router_days ON events(day);
      CREATE TABLE IF NOT EXISTS position (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        through INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO position (id, through) VALUES (1, 0);
    `);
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
        "INSERT INTO events (id, entry_id, source, at, day, text, ticket_id, event_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = this.#hasFts
        ? this.#db.prepare("INSERT INTO events_fts (rowid, text) VALUES (?, ?)")
        : undefined;
      for (const event of events) {
        insert.run(
          event.id,
          event.entryId,
          event.source,
          event.at,
          memoryDay(event.at),
          normalized(event.text),
          event.ticketId ?? null,
          JSON.stringify(event),
        );
        insertFts?.run(event.id, normalized(event.text));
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

  #filter(query: MemoryQuery): { sql: string; parameters: (string | number)[] } {
    const clauses: string[] = [];
    const parameters: (string | number)[] = [];
    if (query.source !== undefined) {
      clauses.push("e.source = ?");
      parameters.push(query.source);
    }
    if (query.ticketId !== undefined) {
      clauses.push("(e.ticket_id = ? OR instr(e.text, ?) > 0)");
      parameters.push(query.ticketId, query.ticketId);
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

  search(query: MemoryQuery, episodes: readonly Episode[]): (MemoryEvent | Episode)[] {
    if (query.limit <= 0) return [];
    const needle = normalized(query.query);
    const filter = this.#filter(query);
    const fts = this.#hasFts && [...needle].length >= 3 && !needle.includes("\0");
    const rows = this.#db
      .prepare(`
      SELECT e.event_json FROM events AS e
      ${fts ? "JOIN events_fts ON e.id = events_fts.rowid" : ""}
      WHERE ${fts ? "events_fts MATCH ? AND" : ""} instr(e.text, ?) > 0 ${filter.sql}
      ORDER BY e.at DESC, e.id DESC LIMIT ?
    `)
      .all(
        ...(fts ? [ftsQuery(needle)] : []),
        needle,
        ...filter.parameters,
        query.limit,
      ) as EventRow[];
    const hits: (MemoryEvent | Episode)[] = rows.map(eventFromRow);
    const coversMatch = filter.sql
      ? this.#db.prepare(
          `SELECT 1 FROM events AS e WHERE e.id >= ? AND e.id < ? ${filter.sql} LIMIT 1`,
        )
      : undefined;
    for (const episode of episodes) {
      if (!matchesText([episode.title, episode.brief, episode.detailed], needle)) continue;
      if (coversMatch && !coversMatch.get(episode.start, episode.end, ...filter.parameters))
        continue;
      hits.push(episode);
    }
    hits.sort((a, b) => hitTime(b) - hitTime(a) || hitOrder(b) - hitOrder(a));
    return hits.slice(0, query.limit);
  }

  activeDays(limit: number): string[] {
    return this.#db
      .prepare("SELECT DISTINCT day FROM events ORDER BY day DESC LIMIT ?")
      .all(Math.max(0, limit))
      .map((row) => String(row.day));
  }

  close(): void {
    this.#db.close();
  }
}

export function openRouterIndex(path: string): MemoryIndex {
  return new SqliteRouterIndex(path);
}
