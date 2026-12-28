import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, Storage } from "@earendil-works/pi-durable";
import { computeFileLists, createFileOpsCollector } from "@eevee/agent";
import { type CompactionFiles, isCompactionEntry } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export async function compactionFiles(
  storage: Pick<Storage, "findLatestHeadMarker" | "scanEntries">,
  conversationId: ConversationId,
  entryId: number,
  context: Context,
): Promise<CompactionFiles> {
  const marker = await storage.findLatestHeadMarker(conversationId, entryId as EntryId, context);
  if (
    marker?.id !== entryId ||
    marker.conversationId !== conversationId ||
    !isCompactionEntry(marker) ||
    marker.head >= entryId
  )
    throw new ProjectError("invalid_request", "Expected a compaction entry in this conversation.");

  // A previous background summary can land after the first entry kept by this compaction.
  const previous = await storage.findLatestHeadMarker(
    conversationId,
    (marker.id - 1) as EntryId,
    context,
  );
  const query = {
    conversationId,
    minEntryId: previous?.head,
    maxEntryId: (marker.head - 1) as EntryId,
    order: "ascending",
  } as const;
  const collector = createFileOpsCollector();
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanEntries(query, 32, cursor, context);
    collector.add(
      page.items.filter(
        (entry) => entry.conversationId === conversationId && entry.head === undefined,
      ),
    );
    cursor = page.next;
  } while (cursor !== undefined);
  return computeFileLists(collector.finish());
}
