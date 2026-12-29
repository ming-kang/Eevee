import type { TranscriptItem } from "./transcript.ts";
import { entryIdFromKey } from "./transcript-history.ts";

const LIVE_KEY = "streaming";

function containsWork(row: TranscriptItem, key: string) {
  return (
    row.kind === "worked" &&
    (row.key === key || row.steps.some((step) => `worked:${step.key}` === key))
  );
}

export function createRowKeys() {
  const adopted = new Map<string, string>();
  let live: { readonly key: string; readonly text: string; readonly after: number } | undefined;
  let leadingWork: { key: string; identity: string } | undefined;
  let count = 0;
  let previousPrefix: readonly TranscriptItem[] | undefined;

  return (prefix: readonly TranscriptItem[], tail: readonly TranscriptItem[]) => {
    const first = prefix[0] ?? tail[0];
    if (leadingWork && first?.key !== leadingWork.key) {
      const previous = leadingWork.identity;
      const includesPrevious = (row: TranscriptItem) => containsWork(row, previous);
      const joined = prefix.find(includesPrevious) ?? tail.find(includesPrevious);
      if (joined && joined.key !== previous) adopted.set(joined.key, previous);
    }
    const streaming = tail.findLast((item) => item.key === LIVE_KEY);
    const text = streaming?.kind === "assistant" ? streaming.text.trimStart() : undefined;
    if (live) {
      const { key, text: shown, after } = live;
      const matches = (item: TranscriptItem) =>
        item.kind === "assistant" &&
        (entryIdFromKey(item.key) ?? 0) > after &&
        item.text.trimStart().startsWith(shown.trimEnd());
      const committed = prefix !== previousPrefix ? prefix.find(matches) : undefined;
      const settled = shown && (committed ?? tail.find(matches));
      if (settled) adopted.set(settled.key, key);
      if (settled || !text?.startsWith(shown)) live = undefined;
    }
    if (text !== undefined)
      live = {
        key: live?.key ?? `live:${++count}`,
        text,
        after:
          live?.after ??
          Math.max(0, ...[...prefix, ...tail].map(({ key }) => entryIdFromKey(key) ?? 0)),
      };
    previousPrefix = prefix;
    const liveKey = live?.key;
    function rowKey(row: TranscriptItem) {
      if (row.key === LIVE_KEY) return liveKey ?? row.key;
      const alias = adopted.get(row.key);
      if (!alias || (row.kind === "worked" && !containsWork(row, alias))) return row.key;
      return alias;
    }
    leadingWork =
      first?.kind === "worked" ? { key: first.key, identity: rowKey(first) } : undefined;
    return rowKey;
  };
}
