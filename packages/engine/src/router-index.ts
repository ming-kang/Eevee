import { DatabaseSync } from "node:sqlite";
import {
  type HistoryHit,
  type HistoryUpdate,
  historyEventBody,
  type RouterHistoryEvent,
  type RouterHistoryFilter,
  type RouterHistoryIndex,
  type RouterHistoryPeriod,
  type RouterHistoryQuery,
  searchTerms,
  type TreeEntry,
  type TreeSlice,
  type TurnWindow,
} from "@eevee/core";
import { type RouterTurnsQuery, TicketId } from "@eevee/protocol";

type EventRow = {
  readonly event_json: string;
};

function assembleTreeGroup(
  items: readonly { event: TreeEntry; exchange: boolean }[],
  all: boolean,
): TreeEntry[] {
  const exchanges = items.filter((item) => item.exchange).map((item) => item.event);
  if (!all) return exchanges;
  const activities = items.filter((item) => !item.exchange).map((item) => item.event);
  if (exchanges.some((event) => event.source === "reply")) return exchanges;
  const tools = activities.flatMap((activity) =>
    "tools" in activity && activity.tools ? activity.tools : [],
  );
  const first = exchanges[0];
  if (first) {
    if (first.source === "assistant" && tools.length > 0) return [{ ...first, tools }];
    return [first];
  }
  return activities;
}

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
        row_id INTEGER PRIMARY KEY,
        exchange_no INTEGER UNIQUE,
        entry_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        at INTEGER NOT NULL,
        text TEXT NOT NULL,
        ticket_id TEXT,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_router_events_entry_id ON events(entry_id, exchange_no);
      CREATE INDEX IF NOT EXISTS idx_router_turns ON events(entry_id) WHERE source = 'user';
      CREATE INDEX IF NOT EXISTS idx_router_events_at ON events(at, exchange_no) WHERE exchange_no IS NOT NULL;
      CREATE TABLE IF NOT EXISTS position (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        through INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO position (id, through) VALUES (1, 0);
    `);
      this.#hasFts =
        this.#db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()
          ?.enabled === 1;
      if (this.#hasFts)
        this.#db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(text, content='events', content_rowid='row_id', tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS index_event AFTER INSERT ON events BEGIN
          INSERT INTO events_fts(rowid, text) VALUES (new.row_id, new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS unindex_event AFTER DELETE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.row_id, old.text);
        END;
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  position(): { through: number; count: number } {
    const row = this.#db
      .prepare(
        "SELECT through, (SELECT coalesce(max(exchange_no) + 1, 0) FROM events) AS count FROM position WHERE id = 1",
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
      if (update?.reset) this.#db.exec("DELETE FROM events;");
      else if (start < count)
        this.#db.prepare("DELETE FROM events WHERE exchange_no >= ?").run(start);
      const insert = this.#db.prepare(
        "INSERT INTO events (exchange_no, entry_id, source, at, text, ticket_id, event_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const event of events) {
        insert.run(
          event.id,
          event.entryId,
          event.source,
          event.at,
          historyEventBody(event).toLowerCase(),
          event.ticketId ?? null,
          JSON.stringify(event),
        );
      }
      for (const activity of update?.activity ?? []) {
        const { searchText, ...stored } = activity;
        insert.run(
          null,
          activity.entryId,
          activity.source,
          activity.at,
          (searchText ?? activity.text).toLowerCase(),
          null,
          JSON.stringify(stored),
        );
      }
      this.#db.prepare("UPDATE position SET through = ? WHERE id = 1").run(through);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  byEntry(entryId: number): RouterHistoryEvent[] {
    const rows = this.#db
      .prepare(
        "SELECT event_json FROM events WHERE entry_id = ? AND exchange_no IS NOT NULL ORDER BY exchange_no",
      )
      .all(entryId) as EventRow[];
    return rows.map(eventFromRow);
  }

  following(id: number, limit: number): RouterHistoryEvent[] {
    const rows = this.#db
      .prepare(
        "SELECT event_json FROM events WHERE exchange_no IS NOT NULL AND exchange_no > ? ORDER BY exchange_no LIMIT ?",
      )
      .all(id, limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  #filter(query: RouterHistoryFilter & Partial<TreeSlice>) {
    const clauses: string[] = [];
    const parameters: (string | number)[] = [];
    if (query.mode !== "all") clauses.push("e.exchange_no IS NOT NULL");
    if (query.mode === "dialogue") clauses.push("e.source IN ('user','assistant')");
    if (query.mode === "user") clauses.push("e.source = 'user'");
    if (query.marked || query.mode === "marked") {
      clauses.push("e.entry_id IN (SELECT value FROM json_each(?))");
      parameters.push(JSON.stringify(query.markedIds ?? []));
    }
    const terms = searchTerms(query.query);
    for (const [i, needle] of terms.entries()) {
      const markParam = JSON.stringify(query.markNeedles?.[i] ?? []);
      const fts = this.#hasFts && [...needle].length >= 3 && !needle.includes("\0");
      if (fts) {
        clauses.push(`(
          (e.row_id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?) AND instr(e.text, ?) > 0)
          OR e.entry_id IN (SELECT value FROM json_each(?))
        )`);
        parameters.push(ftsQuery(needle), needle, markParam);
      } else {
        clauses.push("(instr(e.text, ?) > 0 OR e.entry_id IN (SELECT value FROM json_each(?)))");
        parameters.push(needle, markParam);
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
                 sum(e.source = 'reply') AS replies,
                 min(e.exchange_no) FILTER (WHERE e.source = 'user') AS first_id
          FROM events AS e WHERE 1 ${filter.sql} GROUP BY date
        )
        SELECT date, total, users, replies,
               substr(json_extract(first.event_json, '$.text'), 1, 80) AS firstUser
        FROM periods LEFT JOIN events AS first ON first.exchange_no = periods.first_id
        ORDER BY date DESC
      `)
      .all(format, ...filter.parameters) as RouterHistoryPeriod[];
    return rows.map((row) => ({ ...row }));
  }

  turns({ turn, entryId, limit }: RouterTurnsQuery & { limit: number }): TurnWindow | undefined {
    const { total, firstEntryId } = this.#db
      .prepare(
        "SELECT count(*) AS total, min(entry_id) AS firstEntryId FROM events WHERE source = 'user'",
      )
      .get() as { total: number; firstEntryId: number | null };
    if (firstEntryId === null) return;
    let focus = Math.min(turn ?? total - 1, total - 1);
    if (entryId !== undefined) {
      const row = this.#db
        .prepare("SELECT count(*) AS n FROM events WHERE source = 'user' AND entry_id <= ?")
        .get(entryId) as { n: number };
      focus = Math.max(0, row.n - 1);
    }
    const start = Math.max(0, Math.min(focus - Math.floor(limit / 2), total - limit));
    const rows = this.#db
      .prepare(
        "SELECT event_json FROM events WHERE source = 'user' ORDER BY entry_id LIMIT ? OFFSET ?",
      )
      .all(limit, start) as EventRow[];
    return { total, firstEntryId, focus, start, events: rows.map(eventFromRow) };
  }

  tree(query: TreeSlice): TreeEntry[][] {
    const { before, after, limit } = query;
    const filter = this.#filter(query);
    const order = after === undefined ? "DESC" : "ASC";
    const cursor = before ?? after;
    if (cursor !== undefined) {
      filter.sql += ` AND e.entry_id ${after === undefined ? "<" : ">"} ?`;
      filter.parameters.push(cursor);
    }
    const exchangeOnly = query.mode === "all" ? "" : " AND outer_event.exchange_no IS NOT NULL";
    const rows = this.#db
      .prepare(`
      SELECT outer_event.event_json, outer_event.exchange_no
      FROM events AS outer_event
      WHERE outer_event.entry_id IN (
        SELECT e.entry_id FROM events AS e WHERE 1 ${filter.sql}
        GROUP BY e.entry_id ORDER BY e.entry_id ${order} LIMIT ?
      )${exchangeOnly}
      ORDER BY outer_event.entry_id ${order}, outer_event.exchange_no DESC
    `)
      .all(...filter.parameters, limit) as (EventRow & { exchange_no: number | null })[];
    const groups = new Map<number, { event: TreeEntry; exchange: boolean }[]>();
    for (const row of rows) {
      const event = JSON.parse(row.event_json) as TreeEntry;
      let group = groups.get(event.entryId);
      if (!group) {
        group = [];
        groups.set(event.entryId, group);
      }
      group.push({ event, exchange: row.exchange_no !== null });
    }
    return [...groups.values()].map((group) => assembleTreeGroup(group, query.mode === "all"));
  }

  search(query: RouterHistoryQuery): HistoryHit[] {
    if (query.limit <= 0) return [];
    const filter = this.#filter(query);
    const order = query.oldestFirst ? "ASC" : "DESC";
    if (query.cursor !== undefined) {
      filter.sql += ` AND (e.at, e.exchange_no) ${query.oldestFirst ? ">" : "<"} (SELECT at, exchange_no FROM events WHERE exchange_no = ?)`;
      filter.parameters.push(query.cursor);
    }
    const rows = this.#db
      .prepare(`
      SELECT e.event_json FROM events AS e WHERE 1 ${filter.sql}
      ORDER BY e.at ${order}, e.exchange_no ${order} LIMIT ?
    `)
      .all(...filter.parameters, query.limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  close(): void {
    this.#db.close();
  }
}

export function openRouterIndex(path: string): RouterHistoryIndex {
  return new SqliteRouterIndex(path);
}
