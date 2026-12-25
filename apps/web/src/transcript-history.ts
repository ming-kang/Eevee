import type {
  TranscriptItem as DurableItem,
  EntryRecordPayload,
  ListEntriesResponse,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { reduceSettledTranscript, retriedEntries, type TranscriptItem } from "./transcript.ts";

const CONTEXT = 30;

export type ReadEntries = (options: ListEntriesOptions) => Promise<ListEntriesResponse>;
export type AroundWindow = {
  readonly before?: number;
  readonly entries: readonly EntryRecordPayload[];
};
type DurableGap = Extract<DurableItem, { kind: "gap" }>;

export function entryIdFromKey(key: string): number | undefined {
  const match = /^(?:(?:thought|error):)?(\d+):\d+$/.exec(key) ?? /^tool:(\d+):\d+:/.exec(key);
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export const gapItemKey = (gap: { readonly after: number; readonly upTo: number }) =>
  `gap:${gap.after}:${gap.upTo}`;

function descendingWindow(entries: readonly EntryRecordPayload[], limit: number): AroundWindow {
  return { before: entries[limit]?.id, entries: entries.slice(0, limit).reverse() };
}

export async function readAround(
  read: ReadEntries,
  target: number,
  end: number,
  signal: AbortSignal,
): Promise<AroundWindow | undefined> {
  if (target > end) return;
  const [older, newer] = await Promise.all([
    read({ maxEntryId: target, order: "descending", limit: CONTEXT + 2, signal }),
    read({ minEntryId: target, maxEntryId: end, order: "ascending", limit: CONTEXT + 1, signal }),
  ]);
  if (older.entries[0]?.id !== target || newer.entries[0]?.id !== target) return;
  const { before, entries } = descendingWindow(older.entries, CONTEXT + 1);
  return { before, entries: [...entries, ...newer.entries.slice(1)] };
}

export function reduceTranscriptItems(items: readonly DurableItem[]) {
  const groups: { entries: EntryRecordPayload[]; gap?: DurableGap }[] = [];
  const allEntries: EntryRecordPayload[] = [];
  const entryIds = new Set<number>();
  let latestEntryId: number | undefined;
  let run: EntryRecordPayload[] = [];
  for (const item of items) {
    if (item.kind === "entry") {
      const entry = item.entry as unknown as EntryRecordPayload;
      run.push(entry);
      allEntries.push(entry);
      entryIds.add(entry.id);
      latestEntryId = entry.id;
    } else if (item.kind === "gap") {
      groups.push({ entries: run, gap: item });
      run = [];
    }
  }
  groups.push({ entries: run });

  const retried = retriedEntries([{ entries: allEntries }]);
  const past: TranscriptItem[] = [];
  for (let i = 0; i < groups.length - 1; i++) {
    const group = groups[i];
    if (!group) continue;
    if (group.entries.length)
      past.push(...reduceSettledTranscript(group.entries, retried).finalItems);
    if (group.gap) {
      past.push({
        kind: "gap",
        key: gapItemKey(group.gap),
        after: Number(group.gap.after),
        before: Number(group.gap.upTo),
      });
    }
  }
  const last = groups.at(-1)?.entries ?? [];
  return {
    past,
    current: reduceSettledTranscript(last, retried),
    hasGaps: groups.length > 1,
    entryIds,
    latestEntryId,
    hasEntries: entryIds.size > 0,
  };
}
