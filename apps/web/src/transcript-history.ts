import type { EntryRecordPayload, ListEntriesResponse } from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import {
  type HistoryGap,
  reduceSettledTranscript,
  retriedEntries,
  type TranscriptItem,
} from "./transcript.ts";

const PAGE = 60;
const CONTEXT = PAGE / 2;

export type ReadEntries = (options: ListEntriesOptions) => Promise<ListEntriesResponse>;
export type HistoryWindow = {
  readonly before?: number;
  readonly entries: readonly EntryRecordPayload[];
};

export function entryIdFromKey(key: string): number | undefined {
  const match = /^(?:(?:thought|error):)?(\d+):\d+$/.exec(key) ?? /^tool:(\d+):\d+:/.exec(key);
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

const first = (window: HistoryWindow) => window.entries[0]?.id ?? Infinity;
const last = (window: HistoryWindow) => window.entries.at(-1)?.id ?? 0;

const leavesGap = (previous: HistoryWindow, page: HistoryWindow) =>
  page.before !== undefined && last(previous) < page.before;

export function mergeWindow(
  windows: readonly HistoryWindow[],
  incoming: HistoryWindow,
): readonly HistoryWindow[] {
  if (!incoming.entries.length) return windows;
  if (windows.some((page) => first(page) <= first(incoming) && last(page) >= last(incoming)))
    return windows;

  const merged: HistoryWindow[] = [];
  function append(page: HistoryWindow) {
    const previous = merged.at(-1);
    if (!previous || leavesGap(previous, page)) {
      merged.push(page);
    } else if (last(page) > last(previous)) {
      const start = page.entries.findIndex((entry) => entry.id > last(previous));
      merged[merged.length - 1] = {
        before: previous.before,
        entries: [...previous.entries, ...page.entries.slice(start)],
      };
    }
  }

  let pending = true;
  for (const held of windows) {
    if (pending && first(incoming) <= first(held)) {
      append(incoming);
      pending = false;
    }
    append(held);
  }
  if (pending) append(incoming);
  return merged;
}

function descendingWindow(entries: EntryRecordPayload[], limit: number): HistoryWindow {
  return { before: entries[limit]?.id, entries: entries.slice(0, limit).reverse() };
}

export async function readAround(
  read: ReadEntries,
  target: number,
  end: number,
  signal: AbortSignal,
): Promise<HistoryWindow | undefined> {
  if (target > end) return;
  const [older, newer] = await Promise.all([
    read({ maxEntryId: target, order: "descending", limit: CONTEXT + 2, signal }),
    read({ minEntryId: target, maxEntryId: end, order: "ascending", limit: CONTEXT + 1, signal }),
  ]);
  if (older.entries[0]?.id !== target || newer.entries[0]?.id !== target) return;
  const { before, entries } = descendingWindow(older.entries, CONTEXT + 1);
  return { before, entries: [...entries, ...newer.entries.slice(1)] };
}

export async function readEarlier(read: ReadEntries, start: number, signal: AbortSignal) {
  const { entries } = await read({
    maxEntryId: start - 1,
    order: "descending",
    limit: PAGE + 1,
    signal,
  });
  if (!entries.length) throw new Error("Earlier messages are unavailable");
  return descendingWindow(entries, PAGE);
}

export async function readGap(read: ReadEntries, gap: HistoryGap, signal: AbortSignal) {
  const { entries } = await read({
    minEntryId: gap.after + 1,
    maxEntryId: gap.before,
    order: "ascending",
    limit: PAGE,
    signal,
  });
  if (!entries.length) throw new Error("Missing messages are unavailable");
  return { before: gap.after, entries };
}

export function reduceWindows(windows: readonly HistoryWindow[]) {
  const retried = retriedEntries(windows);
  const past: TranscriptItem[] = [];
  for (let i = 0; i < windows.length - 1; i++) {
    const page = windows[i];
    const before = windows[i + 1]?.before;
    if (!page || !before) continue;
    const after = last(page);
    past.push(...reduceSettledTranscript(page.entries, retried).finalItems, {
      kind: "gap",
      key: `gap:${after}:${before}`,
      after,
      before,
    });
  }
  return { past, current: reduceSettledTranscript(windows.at(-1)?.entries ?? [], retried) };
}
