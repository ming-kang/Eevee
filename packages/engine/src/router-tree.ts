import type { DatabaseSync } from "node:sqlite";
import type { HistoryUpdate, TreeEntry, TreeSlice } from "@eevee/core";
import type { HistoryMark } from "@eevee/protocol";

export function updateTree(db: DatabaseSync, update: HistoryUpdate) {
  if (update.reset) db.exec("DELETE FROM marks; DELETE FROM activity;");
  if (update.marks.length) {
    const put = db.prepare(
      "INSERT OR REPLACE INTO marks (entry_id, author, text, mark_json) VALUES (?, ?, ?, ?)",
    );
    const clear = db.prepare("DELETE FROM marks WHERE entry_id = ? AND author = ?");
    for (const { entryId, author, text = "", references = [], remove } of update.marks) {
      if (remove) clear.run(entryId, author);
      else
        put.run(entryId, author, text.toLowerCase(), JSON.stringify({ author, text, references }));
    }
  }
  if (update.activity.length) {
    const insert = db.prepare(
      "INSERT INTO activity (entry_id, at, text, event_json) VALUES (?, ?, ?, ?)",
    );
    for (const row of update.activity)
      insert.run(row.entryId, row.at, row.text.toLowerCase(), JSON.stringify(row));
  }
  if (update.hidden.length) {
    const hidden = JSON.stringify(update.hidden);
    db.prepare("DELETE FROM marks WHERE entry_id IN (SELECT value FROM json_each(?))").run(hidden);
    db.prepare("DELETE FROM activity WHERE entry_id IN (SELECT value FROM json_each(?))").run(
      hidden,
    );
  }
}

export function withMarks<T extends TreeEntry>(db: DatabaseSync, events: T[]): T[] {
  if (!events.length) return events;
  const rows = db
    .prepare(`
    SELECT entry_id, mark_json FROM marks
    WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY author DESC
  `)
    .all(JSON.stringify(events.map((event) => event.entryId)));
  if (!rows.length) return events;
  const byEntry = new Map(events.map((event) => [event.entryId, event]));
  const visible = db.prepare(
    "SELECT 1 FROM events WHERE entry_id = ? AND source IN ('user', 'assistant')",
  );
  for (const row of rows) {
    const event = byEntry.get(Number(row.entry_id));
    if (!event) continue;
    const mark = JSON.parse(String(row.mark_json)) as HistoryMark;
    mark.references = mark.references.filter((id) => visible.get(id));
    event.marks ??= [];
    event.marks.push(mark);
  }
  return events;
}

type Filter = { sql: string; parameters: (string | number)[] };

export function treeEntries(db: DatabaseSync, query: TreeSlice, filter: Filter): TreeEntry[] {
  const { before, after, limit, mode } = query;
  const order = after === undefined ? "DESC" : "ASC";
  const boundary =
    before !== undefined ? " AND e.entry_id < ?" : after !== undefined ? " AND e.entry_id > ?" : "";
  const tail = [before ?? after, limit].filter((value) => value !== undefined);
  const sources = mode === "dialogue" ? " AND e.source IN ('user','assistant')" : "";
  const rows = db
    .prepare(`
    SELECT e.entry_id, e.event_json, min(e.id) FROM events e
    WHERE 1 ${filter.sql}${sources}${boundary}
    GROUP BY e.entry_id ORDER BY e.entry_id ${order} LIMIT ?
  `)
    .all(...filter.parameters, ...tail);
  const entries = rows.map((row) => JSON.parse(String(row.event_json)) as TreeEntry);
  if (mode === "all") {
    const { from, until } = query;
    const needle = query.query?.toLowerCase();
    const activity = db
      .prepare(`
      SELECT entry_id, event_json FROM activity e WHERE 1
      ${from !== undefined ? "AND at >= ?" : ""} ${until !== undefined ? "AND at < ?" : ""}
      ${needle ? "AND instr(text, ?) > 0" : ""}${boundary}
      ORDER BY entry_id ${order} LIMIT ?
    `)
      .all(...[from, until, needle || undefined].filter((x) => x !== undefined), ...tail);
    const byEntry = new Map(entries.map((entry) => [entry.entryId, entry]));
    for (const row of activity) {
      const item = JSON.parse(String(row.event_json)) as TreeEntry;
      const exchange = byEntry.get(item.entryId);
      if (exchange) exchange.text = `[${item.text}] ${exchange.text}`;
      else entries.push(item);
    }
    entries.sort((a, b) => (a.entryId - b.entryId) * (after === undefined ? -1 : 1));
  }
  return withMarks(db, entries.slice(0, limit));
}
