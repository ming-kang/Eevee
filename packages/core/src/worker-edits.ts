import {
  CompactionEntry,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { computeFileLists, extractFileOps } from "@eevee/agent";

export async function readWorkerEdits(
  conversationId: ConversationId,
  pageFor: (cursor: Cursor | undefined) => ReturnType<Tx["scanEntries"]>,
): Promise<string[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await pageFor(cursor);
    entries.push(
      ...page.items.filter(
        (entry) => entry.conversationId === conversationId && !CompactionEntry.is(entry),
      ),
    );
    cursor = page.next;
  } while (cursor !== undefined);
  return computeFileLists(extractFileOps(entries)).modifiedFiles;
}
