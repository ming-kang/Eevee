type Entry = Pick<NavigationHistoryEntry, "key" | "url">;
type EntryList = readonly Pick<NavigationHistoryEntry, "key" | "url" | "sameDocument">[];

export type HistoryReturnOrigin = { origin: Entry; search: Entry };

export function captureHistoryOrigin(
  alreadyInHistory: boolean,
  before?: Entry | null,
  after?: Entry | null,
): HistoryReturnOrigin | undefined {
  if (alreadyInHistory || !before || !after || before.key === after.key) return undefined;
  return { origin: before, search: after };
}

export function adjacentHistoryOriginKey(
  saved: HistoryReturnOrigin,
  entries: EntryList,
  current?: Entry | null,
): string | undefined {
  if (!current || current.key !== saved.search.key || current.url !== saved.search.url)
    return undefined;
  const index = entries.findIndex((entry) => entry.key === current.key);
  const previous = index > 0 ? entries[index - 1] : undefined;
  return previous?.sameDocument &&
    previous.key === saved.origin.key &&
    previous.url === saved.origin.url
    ? previous.key
    : undefined;
}
