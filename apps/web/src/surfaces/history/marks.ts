import {
  type HistoryMark,
  isHistoryMessage,
  MARK_REFERENCE_LIMIT,
  type MarkRequest,
  type ProjectId,
  type TreePage,
  type TreeRow,
} from "@eevee/protocol";

export type MarkValue = { text: string; references: number[] };

export function personalMark(marks: readonly HistoryMark[]): MarkValue | null {
  const mine = marks.find((mark) => mark.author === "user");
  return mine ? { text: mine.text, references: mine.references } : null;
}

export function sameMark(a: MarkValue | null, b: MarkValue | null) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.text === b.text &&
      a.references.length === b.references.length &&
      a.references.every((n, i) => n === b.references[i]))
  );
}

export function markRequest(
  entryId: number,
  expected: MarkValue | null,
  next: MarkValue | null,
): MarkRequest {
  return next
    ? { entryId, expected, text: next.text.trim(), references: next.references }
    : { entryId, expected, remove: true };
}

export function messageAt(rows: readonly TreeRow[], entryId: number) {
  return rows.find((row) => row.entryId === entryId && isHistoryMessage(row));
}

export function toggleLink(target: number, linked: number[], entryId: number) {
  if (entryId === target) return linked;
  if (linked.includes(entryId)) return linked.filter((id) => id !== entryId);
  return linked.length < MARK_REFERENCE_LIMIT ? [...linked, entryId] : linked;
}

type Change = {
  projectId: ProjectId;
  entryId: number;
  marks: HistoryMark[];
  kind: "read" | "write";
};
const listeners = new Set<(change: Change) => void>();
const known = new Map<string, HistoryMark[]>();
const watched = new Map<string, Set<() => void>>();

export function watchMessage(projectId: ProjectId, entryId: number, listener: () => void) {
  const key = `${projectId}:${entryId}`;
  const observers = watched.get(key) ?? new Set<() => void>();
  watched.set(key, observers);
  observers.add(listener);
  return () => {
    observers.delete(listener);
    if (!observers.size) {
      watched.delete(key);
      if (known.size > 256) known.delete(key);
    }
  };
}

export function observeMarks(listener: (change: Change) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function knownMarks(projectId: ProjectId, entryId: number) {
  return known.get(`${projectId}:${entryId}`);
}

export function shareMarks(
  projectId: ProjectId,
  entryId: number,
  marks: HistoryMark[],
  kind: Change["kind"] = "write",
) {
  const key = `${projectId}:${entryId}`;
  known.delete(key);
  known.set(key, marks);
  if (known.size > 256) {
    for (const candidate of known.keys()) {
      if (!watched.has(candidate) && candidate !== key) {
        known.delete(candidate);
        break;
      }
    }
  }
  for (const listener of watched.get(key) ?? []) listener();
  if (kind === "read") return;
  for (const listener of listeners) listener({ projectId, entryId, marks, kind });
}

export function replaceMarked(
  page: TreePage,
  entryId: number,
  match?: TreeRow,
  restoring = false,
): TreePage {
  const index = page.rows.findIndex((row) => row.entryId === entryId);
  if (index < 0 && !match) return page;
  if (
    index < 0 &&
    !restoring &&
    ((page.newer && entryId > (page.rows[0]?.entryId ?? Infinity)) ||
      (page.older && entryId < (page.rows.at(-1)?.entryId ?? 0)))
  )
    return page;
  const rows = page.rows.filter((row) => row.entryId !== entryId);
  if (match) {
    const at = rows.findIndex((row) => row.entryId < entryId);
    rows.splice(at < 0 ? rows.length : at, 0, match);
  }
  return { ...page, rows };
}
