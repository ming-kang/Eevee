import type { Prose, TranscriptItem, Worked } from "./transcript.ts";

type Rows = readonly TranscriptItem[];

function streamingNote(item?: TranscriptItem): item is Prose {
  return item?.kind === "assistant" && !!item.streaming && !item.text && !!item.thinking;
}

export function groupChatWork(rows: Rows): Rows {
  const result: TranscriptItem[] = [];
  let groups: Worked[] = [];
  let note: Prose | undefined;
  function flush() {
    const first = groups[0];
    if (!first) {
      if (note) result.push(note);
    } else if (groups.length === 1 && !note) result.push(first);
    else {
      const last = groups.at(-1) ?? first;
      result.push({
        ...first,
        steps: groups.length === 1 ? first.steps : groups.flatMap((group) => group.steps),
        live: last.live || !!note?.thinkingActive,
        liveThinking: note?.thinking ?? last.liveThinking,
        thinkingSources: note?.sources ?? last.thinkingSources,
        durationMs: undefined,
      });
    }
    groups = [];
    note = undefined;
  }
  for (const item of rows) {
    if (item.kind === "worked") groups.push(item);
    else if (streamingNote(item)) note = item;
    else {
      flush();
      result.push(item);
    }
  }
  flush();
  return result;
}

export function chatTail(prefix: Rows) {
  const last = prefix.at(-1);
  const head = last?.kind === "worked" ? prefix.slice(0, -1) : prefix;
  return (tail: Rows) => {
    if (last?.kind !== "worked" || (tail[0]?.kind !== "worked" && !streamingNote(tail[0])))
      return { prefix, tail };
    return { prefix: head, tail: groupChatWork([last, ...tail]) };
  };
}
