import {
  type Cursor,
  type EntryId,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  type SubmissionRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { routerInputData } from "@eevee/protocol";

export type HistoryReader = Pick<Tx, "latestHeadMarker" | "scanEntries">;

export async function visibleRouterInput(tx: Tx, submission: SubmissionRecord | undefined) {
  if (
    submission?.type !== "input" ||
    submission.conversationId !== ROOT_CONVERSATION_ID ||
    !submission.entry
  )
    return;
  if (await latestReset(tx, submission.entry)) return;
  const entry = await tx.entry(submission.entry);
  if (entry?.conversationId !== ROOT_CONVERSATION_ID) return;
  const input = routerInputData(entry);
  if (input && input.requestId === submission.requestId) return { entryId: entry.id, input };
}

export async function latestReset(tx: HistoryReader, since = 1): Promise<number> {
  const head = await tx.latestHeadMarker(ROOT_CONVERSATION_ID);
  if (!head || head.id < since) return 0;
  if (ResetEntry.is(head)) return head.id;

  // A compaction can supersede the reset as the active head without changing history visibility.
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      {
        conversationId: ROOT_CONVERSATION_ID,
        minEntryId: since as EntryId,
        maxEntryId: head.id,
        order: "descending",
      },
      128,
      cursor,
    );
    const reset = page.items.find((entry) => ResetEntry.is(entry));
    if (reset) return reset.id;
    cursor = page.next;
  } while (cursor !== undefined);
  return 0;
}
