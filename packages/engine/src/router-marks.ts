import type { DatabaseSync } from "node:sqlite";
import type { HistoryUpdate, TreeEntry } from "@eevee/core";
import { type Actor, isHistoryMessage } from "@eevee/protocol";

export function updateMarks(db: DatabaseSync, changes: HistoryUpdate["marks"]) {
  const put = db.prepare(
    "INSERT OR REPLACE INTO marks (entry_id, author, text, body, refs) VALUES (?, ?, ?, ?, ?)",
  );
  const clear = db.prepare("DELETE FROM marks WHERE entry_id = ? AND author = ?");
  for (const { entryId, author, text = "", references = [], remove } of changes) {
    if (remove) clear.run(entryId, author);
    else put.run(entryId, author, text.toLowerCase(), text, JSON.stringify(references));
  }
}

export function withMarks<T extends TreeEntry>(db: DatabaseSync, events: T[]): T[] {
  const messages = new Map<number, T>();
  for (const event of events) {
    if (isHistoryMessage(event)) messages.set(event.entryId, event);
  }
  if (!messages.size) return events;
  const rows = db
    .prepare(`
    SELECT entry_id, author, body, (
      SELECT json_group_array(ref.value ORDER BY ref.key)
      FROM json_each(m.refs) ref JOIN events e ON e.entry_id = ref.value
      WHERE e.source IN ('user', 'assistant')
    ) AS refs
    FROM marks m WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY author DESC
  `)
    .all(JSON.stringify([...messages.keys()]));
  for (const row of rows) {
    const message = messages.get(Number(row.entry_id));
    if (!message) continue;
    message.marks ??= [];
    message.marks.push({
      author: row.author as Actor,
      text: String(row.body),
      references: JSON.parse(String(row.refs)) as number[],
    });
  }
  return events;
}
