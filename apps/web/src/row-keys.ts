import type { TranscriptItem } from "./transcript.ts";
import { entryIdFromKey } from "./transcript-history.ts";

const LIVE_KEY = "streaming";

export function createRowKeys() {
  const adopted = new Map<string, string>();
  let live: { readonly key: string; readonly text: string; readonly after: number } | undefined;
  let leadingWork: string | undefined;
  let count = 0;

  return (prefix: readonly TranscriptItem[], tail: readonly TranscriptItem[]) => {
    const rows = [...prefix, ...tail];
    const first = rows[0];
    if (leadingWork && first?.key !== leadingWork) {
      const previous = leadingWork;
      const joined = rows.find(
        (row) =>
          row.kind === "worked" && row.steps.some((step) => `worked:${step.key}` === previous),
      );
      if (joined && joined.key !== previous)
        adopted.set(joined.key, adopted.get(previous) ?? previous);
    }
    leadingWork = first?.kind === "worked" ? first.key : undefined;
    const streaming = tail.findLast((item) => item.key === LIVE_KEY);
    const text = streaming?.kind === "assistant" ? streaming.text.trimStart() : undefined;
    if (live) {
      const { key, text: shown, after } = live;
      const settled =
        shown &&
        rows.find(
          (item) =>
            item.kind === "assistant" &&
            (entryIdFromKey(item.key) ?? 0) > after &&
            item.text.trimStart().startsWith(shown.trimEnd()),
        );
      if (settled) adopted.set(settled.key, key);
      if (settled || !text?.startsWith(shown)) live = undefined;
    }
    if (text !== undefined)
      live = {
        key: live?.key ?? `live:${++count}`,
        text,
        after: live?.after ?? Math.max(0, ...rows.map(({ key }) => entryIdFromKey(key) ?? 0)),
      };
    const liveKey = live?.key;
    return (key: string) => (key === LIVE_KEY ? (liveKey ?? key) : (adopted.get(key) ?? key));
  };
}
