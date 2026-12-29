import { extractContentText, isCompactionEntry, parseCompaction } from "@eevee/protocol";
import type { ReadEntries } from "./transcript-history.ts";

export async function loadHistorySummary(
  read: ReadEntries,
  entryId: number,
  conversationId: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { entries } = await read({
    minEntryId: entryId,
    maxEntryId: entryId,
    order: "ascending",
    limit: 1,
    signal,
  });
  signal.throwIfAborted();
  const entry = entries.find(
    (item) => item.id === entryId && item.conversationId === conversationId,
  );
  if (!entry || !isCompactionEntry(entry)) return;
  const text = extractContentText(entry.model?.[0]?.content);
  if (!text.trim()) return;
  return { key: `${entry.id}:0`, ...parseCompaction(text) };
}
