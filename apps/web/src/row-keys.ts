import type { TranscriptItem } from "./transcript.ts";

const LIVE_KEY = "streaming";
const OPENING_CHARACTERS = 40;
const RECENT_ROWS = 20;

const opening = (text: string) => text.trimStart().slice(0, OPENING_CHARACTERS);

export function createRowKeys() {
  const adopted = new Map<string, string>();
  let live: { readonly key: string; readonly opening: string } | undefined;
  let count = 0;

  return (prefix: readonly TranscriptItem[], tail: readonly TranscriptItem[]) => {
    const streaming = tail.findLast((item) => item.key === LIVE_KEY);
    const text = streaming?.kind === "assistant" ? opening(streaming.text) : undefined;
    if (live && (text === undefined || !text.startsWith(live.opening))) {
      const { key, opening: started } = live;
      const settled =
        started &&
        [...prefix.slice(-RECENT_ROWS), ...tail].findLast(
          (item) =>
            item.kind === "assistant" &&
            item.key !== LIVE_KEY &&
            !adopted.has(item.key) &&
            opening(item.text).startsWith(started),
        );
      if (settled) adopted.set(settled.key, key);
      live = undefined;
    }
    if (text !== undefined) live = { key: live?.key ?? `live:${++count}`, opening: text };
    const liveKey = live?.key;
    return (key: string) => (key === LIVE_KEY ? (liveKey ?? key) : (adopted.get(key) ?? key));
  };
}
