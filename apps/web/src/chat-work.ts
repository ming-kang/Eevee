import type { Prose, TicketSource, TranscriptItem, Worked } from "./transcript.ts";

import { isThoughtStep, isToolStep, replyThoughtKey, toolAnchor } from "./work-steps.ts";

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
        steps: groups.every((group) => group === first || !group.steps.length)
          ? first.steps
          : groups.flatMap((group) => group.steps),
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

export type Turn = {
  id: number;
  /** Undefined when the turn began before the loaded history. */
  asked: boolean | undefined;
  ended: boolean;
  /** The stopped or truncated reply that ended it. */
  endedBy?: string;
  sources: readonly TicketSource[];
};

export function startTurn(): Turn {
  return { id: 0, asked: undefined, ended: false, sources: [] };
}

function nextTurn(turn: Turn, item: TranscriptItem): Turn {
  const fresh = { ...startTurn(), id: turn.id + 1 };
  switch (item.kind) {
    case "gap":
      return fresh;
    case "user":
      return { ...(turn.ended ? fresh : turn), asked: true };
    case "notice": {
      const open = turn.ended ? fresh : turn;
      const sources = [...open.sources];
      for (const source of item.sources ?? [])
        if (!sources.some(({ ticketId }) => ticketId === source.ticketId)) sources.push(source);
      return { ...open, asked: open.asked ?? false, sources };
    }
    case "worked": {
      const steps = item.steps.filter(isToolStep);
      // A stopped reply's own calls follow it. Any others are new work, as after a retry.
      const own = !!turn.endedBy && steps.every(({ entryKey }) => entryKey === turn.endedBy);
      return {
        ...turn,
        ended:
          (turn.ended && own) ||
          steps.some(({ name, status }) => name === "end_turn" && status !== "failed"),
      };
    }
    case "assistant": {
      if (item.interim) return turn;
      const endedBy = item.completion && item.key;
      if (item.text.trim()) return { ...turn, sources: [], ended: true, endedBy };
      return item.completion ? { ...turn, ended: true, endedBy } : turn;
    }
    case "error":
      return { ...turn, ended: true };
    default:
      return turn;
  }
}

export function turnAfter(items: readonly TranscriptItem[], initial = startTurn()): Turn {
  return items.reduce(nextTurn, initial);
}

type ProjectionOptions = { busy?: boolean; reveal?: string };

const directActions = new Set(["edit", "write", "bash", "powershell"]);

function project(items: Rows, initial: Turn, { busy, reveal }: ProjectionOptions, anchor?: string) {
  let last = initial;
  const turns = items.map((item) => {
    last = nextTurn(last, item);
    return last;
  });
  const asked = new Set(turns.flatMap((turn) => (turn.asked ? [turn.id] : [])));
  const rows: TranscriptItem[] = [];
  let group: Worked | undefined;
  let followup: string | undefined;
  function work(key: string) {
    group ??= {
      kind: "worked",
      key: followup ? `worked:followup:${followup}` : anchor ? `worked:turn:${anchor}` : key,
      steps: [],
      autoOpen: false,
      live: false,
      ...(followup && { followup: true }),
    };
    return group;
  }
  function flush(reply = false) {
    if (group && (!group.followup || reply || group.live || group.steps.some(isToolStep)))
      rows.push(group);
    group = undefined;
    followup = undefined;
  }
  for (const [index, item] of items.entries()) {
    const before = turns[index - 1] ?? initial;
    const turn = turns[index] ?? initial;
    const forUser = asked.has(turn.id);
    if (item.kind === "notice" && item.key !== reveal) {
      if (!forUser) followup ??= item.key;
      continue;
    }
    if (item.kind === "worked") {
      const steps = item.steps.filter((step) => {
        if (isThoughtStep(step)) return forUser || !!followup || step.key === reveal;
        if (reveal && toolAnchor(step) === reveal) return true;
        return forUser
          ? step.name !== "end_turn" || step.status === "failed"
          : directActions.has(step.name);
      });
      if (steps.length || item.liveThinking || (followup && item.live)) {
        const current = work(item.key);
        current.steps.push(...steps);
        current.startedAt ??= item.startedAt;
        current.live = item.live;
        current.liveThinking = item.liveThinking;
      }
      continue;
    }
    if (item.kind === "assistant" && !item.failedAttempt) {
      const reply = !item.interim && !!item.text.trim();
      if (item.thinking || item.interim) {
        const current = work(`worked:thought:${item.key}`);
        if (item.thinking) {
          if (item.streaming) {
            current.liveThinking = item.thinking;
            current.live = true;
          } else {
            current.steps.push({
              key: item.key.startsWith("thought:") ? item.key : replyThoughtKey(item.key),
              entryKey: item.key,
              thinking: item.thinking,
              at: item.at,
            });
          }
        }
        if (item.interim)
          current.steps.push({
            key: `narration:${item.key}`,
            entryKey: item.key,
            thinking: item.text,
            narration: true,
            at: item.at,
          });
        if (!reply && !item.completion) continue;
      }
      if (reply && followup) work(`worked:${item.key}`).live = !!item.streaming;
      flush(reply);
      rows.push({
        ...item,
        thinking: undefined,
        ...(reply && before.sources.length && { sources: before.sources }),
      });
    } else {
      flush();
      rows.push(item);
    }
    anchor = item.key;
  }
  if (busy && !last.ended && followup) work(`worked:${followup}`).live = true;
  flush();
  return { rows, turn: last };
}

export function silenceBackgroundCoordination(
  items: Rows,
  initial = startTurn(),
  reveal?: string,
): Rows {
  return project(items, initial, { reveal }).rows;
}

const settled = new WeakMap<
  Rows,
  {
    reveal?: string;
    rows: Rows;
    turn: Turn;
    pending: Rows;
    anchor?: string;
  }
>();

export function projectChatRows(prefix: Rows, tail: Rows, options: ProjectionOptions = {}) {
  let cached = settled.get(prefix);
  if (!cached || cached.reveal !== options.reveal) {
    const cut =
      prefix.findLastIndex(
        (item) =>
          item.kind === "user" ||
          item.kind === "gap" ||
          (item.kind === "assistant" && !item.interim && !item.streaming && !!item.text.trim()),
      ) + 1;
    cached = {
      ...project(prefix.slice(0, cut), startTurn(), { reveal: options.reveal }),
      reveal: options.reveal,
      pending: prefix.slice(cut),
      anchor: prefix[cut - 1]?.key,
    };
    settled.set(prefix, cached);
  }
  const pending = project(cached.pending.concat(tail), cached.turn, options, cached.anchor);
  const background = pending.turn.asked === false;
  if (!tail.length && !options.busy && pending.rows.length)
    return { prefix: cached.rows.concat(pending.rows), tail, background };
  return { prefix: cached.rows, tail: pending.rows, background };
}
