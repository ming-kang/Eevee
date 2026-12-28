import type { Cursor, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { computeFileLists, extractFileOps } from "@eevee/agent";
import { isCompactionEntry } from "@eevee/protocol";

export async function readWorkerEdits(
  pageFor: (cursor: Cursor | undefined) => ReturnType<Tx["scanEntries"]>,
): Promise<string[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await pageFor(cursor);
    entries.push(...page.items.filter((entry) => !isCompactionEntry(entry)));
    cursor = page.next;
  } while (cursor !== undefined);
  return computeFileLists(extractFileOps(entries)).modifiedFiles;
}
