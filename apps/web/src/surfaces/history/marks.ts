import {
  type HistoryMark,
  isHistoryMessage,
  MARK_REFERENCE_LIMIT,
  type MarkRequest,
  type ProjectId,
  type TreeRow,
} from "@eevee/protocol";

export function messageAt(rows: readonly TreeRow[], entryId: number) {
  return rows.find((row) => row.entryId === entryId && isHistoryMessage(row));
}

export function toggleLink(target: number, linked: number[], entryId: number) {
  if (entryId === target) return linked;
  if (linked.includes(entryId)) return linked.filter((id) => id !== entryId);
  return linked.length < MARK_REFERENCE_LIMIT ? [...linked, entryId] : linked;
}

export function applyMark(marks: readonly HistoryMark[], input: MarkRequest): HistoryMark[] {
  const others = marks.filter((mark) => mark.author !== "user");
  if (input.remove) return others;
  return [
    { author: "user", text: input.text?.trim() ?? "", references: input.references ?? [] },
    ...others,
  ];
}

type Change = {
  projectId: ProjectId;
  entryId: number;
  marks: HistoryMark[];
  kind: "read" | "write";
};
const listeners = new Set<(change: Change) => void>();
const known = new Map<string, HistoryMark[]>();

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
  const oldest = known.keys().next().value;
  if (known.size > 256 && oldest) known.delete(oldest);
  for (const listener of listeners) listener({ projectId, entryId, marks, kind });
}
