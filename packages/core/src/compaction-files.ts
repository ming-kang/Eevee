import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { Conversation, Cursor, EntryId } from "@earendil-works/pi-durable";
import { computeFileLists, createFileOpsCollector } from "@eevee/agent";
import { type CompactionFiles, isCompactionEntry, parseCompaction } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export async function compactionFiles(
  conversation: Pick<Conversation, "entries">,
  entryId: number,
  context: Context,
): Promise<CompactionFiles> {
  const id = entryId as EntryId;
  const {
    items: [marker],
  } = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
  const message = marker?.model?.[0];
  if (!marker?.head || !isCompactionEntry(marker) || message?.role !== "user" || marker.head >= id)
    throw new ProjectError("invalid_request", "Expected a compaction entry in this conversation.");
  const files = parseCompaction(contentText(message.content)).files;
  if (!files || files.from >= marker.head)
    throw new ProjectError("invalid_request", "No file record for this compaction.");

  const query = {
    minEntryId: files.from as EntryId,
    maxEntryId: (marker.head - 1) as EntryId,
    order: "ascending",
  } as const;
  const collector = createFileOpsCollector();
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries(query, 32, cursor, context);
    if (
      (!cursor && (page.items[0]?.id !== files.from || page.items[0].head !== undefined)) ||
      page.items.some((entry) => entry.head !== undefined && entry.head > files.from)
    )
      throw new ProjectError("invalid_request", "Invalid compaction file range.");
    collector.add(page.items.filter((entry) => !isCompactionEntry(entry)));
    cursor = page.next;
  } while (cursor !== undefined);
  const result = computeFileLists(collector.finish());
  if (result.readFiles.length !== files.read || result.modifiedFiles.length !== files.modified)
    throw new ProjectError("invalid_request", "File record does not match this compaction.");
  return result;
}
