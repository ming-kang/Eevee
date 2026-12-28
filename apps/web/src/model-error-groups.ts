import type { LiveState } from "@eevee/protocol";
import type { ModelAttempt, Prose, TranscriptItem } from "./transcript.ts";

export type { ModelAttempt } from "./transcript.ts";

type Rows = readonly TranscriptItem[];
type Result = { prefix: Rows; tail: Rows; attempts?: readonly ModelAttempt[] };
type Group = { first: Prose; last: Prose; attempts: ModelAttempt[] };

const settled = new WeakMap<Rows, { taskId?: number; tail: Rows; result: Result }>();
const empty: Rows = [];

export function displayedFailure(live?: LiveState) {
  if (live?.run || !live?.runFailure) return;
  const { reason } = live.runFailure;
  if (reason !== "aborted" && reason !== "reset" && reason !== "nothing_to_answer")
    return live.runFailure;
}

function affectsAttempts(row: TranscriptItem) {
  return row.kind === "error" || (row.kind === "assistant" && !row.streaming);
}

export function groupModelErrorItems(prefix: Rows, tail: Rows, live?: LiveState): Result {
  const failure = displayedFailure(live);
  const taskId = live?.run?.taskId ?? live?.runFailure?.taskId;
  const settledTail = tail.some(affectsAttempts) ? tail : empty;
  let cached = settled.get(prefix);
  if (!cached || cached.taskId !== taskId || cached.tail !== settledTail) {
    cached = { taskId, tail: settledTail, result: group(prefix, settledTail, taskId) };
    settled.set(prefix, cached);
  }
  return {
    prefix: cached.result.prefix,
    tail: settledTail === empty ? tail : cached.result.tail,
    attempts: failure ? cached.result.attempts : undefined,
  };
}

function group(prefix: Rows, tail: Rows, taskId?: number): Result {
  const isError = (row: TranscriptItem) => row.kind === "error";
  if (!prefix.some(isError) && !tail.some(isError)) return { prefix, tail };

  const unresolved = new Map<number | Prose, Group>();
  const pending = new Set<number | Prose>();
  let adjacent: Prose | undefined;
  function visit(row: TranscriptItem) {
    if (row.kind === "error") {
      if (row.resolved) return;
      const key: number | Prose = row.byTaskId ?? adjacent ?? row;
      adjacent = typeof key === "number" ? undefined : key;
      const previous = unresolved.get(key);
      const attempts = previous?.attempts ?? [];
      if (row.attempts) attempts.push(...row.attempts);
      pending.add(key);
      unresolved.set(key, { first: previous?.first ?? row, last: row, attempts });
      return;
    }
    if (
      row.kind === "date" ||
      row.kind === "compaction" ||
      (row.kind === "assistant" && row.failedAttempt)
    )
      return;
    adjacent = undefined;
    if (row.kind === "assistant" && !row.streaming) {
      if (row.byTaskId !== undefined) unresolved.delete(row.byTaskId);
      if (row.completion !== "aborted") for (const key of pending) unresolved.delete(key);
      pending.clear();
    } else if (
      row.kind === "user" ||
      row.kind === "notice" ||
      row.kind === "question" ||
      row.kind === "gap"
    ) {
      pending.clear();
    }
  }
  prefix.forEach(visit);
  tail.forEach(visit);

  const replacements = new Map<Prose, Prose>();
  let attempts: ModelAttempt[] | undefined;
  for (const [key, group] of unresolved) {
    if (key === taskId) attempts = group.attempts;
    else
      replacements.set(group.last, {
        ...group.last,
        key: group.first.key,
        attempts: group.attempts,
      });
  }
  function render(rows: Rows) {
    if (!rows.some((row) => isError(row) || (row.kind === "assistant" && row.failedAttempt)))
      return rows;
    const output: TranscriptItem[] = [];
    for (const row of rows) {
      if (row.kind === "assistant" && row.failedAttempt) continue;
      const visible = row.kind === "error" ? replacements.get(row) : row;
      if (visible) output.push(visible);
    }
    return output;
  }
  return { prefix: render(prefix), tail: render(tail), attempts };
}
