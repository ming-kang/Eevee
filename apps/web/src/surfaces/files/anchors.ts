import {
  type Annotation,
  type FileExchange,
  formatEeveeRef,
  type QuoteAnchor,
  repliedEntry,
} from "@eevee/protocol";
import type { SelectedLineRange } from "@pierre/diffs";
import type { FileRef } from "./tree-model.ts";

export function lineRange(
  line?: string,
  side?: SelectedLineRange["side"],
): SelectedLineRange | undefined {
  if (!line || !/^\d+(-\d+)?$/.test(line)) return;
  const [a = 0, b = a] = line.split("-").map(Number);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1) return;
  return { start: Math.min(a, b), end: Math.max(a, b), ...(side && { side, endSide: side }) };
}
export function lineLabel({ start, end }: { start: number; end: number }) {
  return start === end ? String(start) : `${Math.min(start, end)}-${Math.max(start, end)}`;
}
export type FileAnchor = Extract<QuoteAnchor, { kind: "file" }>;
export function quoteLines(
  file: FileRef,
  range: SelectedLineRange,
  text: string,
  diff = false,
  oldPath?: string,
): Annotation {
  const head = (range.side ?? range.endSide) === "deletions";
  const source: FileAnchor = {
    kind: "file",
    workspace: file.workspace,
    path: head && oldPath ? oldPath : file.path,
    start: Math.min(range.start, range.end),
    end: Math.max(range.start, range.end),
    ...(diff && { diff: true }),
    ...(head && { revision: "HEAD" }),
  };
  return { source, ...(text.trim() && { excerpt: text }) };
}
export function locatePassage(text: string, source: FileAnchor, excerpt?: string) {
  if (!excerpt?.trim())
    return source.start ? { start: source.start, end: source.end ?? source.start } : undefined;
  const plain = text.replace(/\r\n?/g, "\n");
  const needle = excerpt.replace(/\r\n?/g, "\n").trim();
  if (
    source.start &&
    plain
      .split("\n")
      .slice(source.start - 1, source.end ?? source.start)
      .join("\n")
      .includes(needle)
  )
    return { start: source.start, end: source.end ?? source.start };
  const found = plain.indexOf(needle);
  if (found < 0 || plain.indexOf(needle, found + 1) >= 0) return;
  const start = plain.slice(0, found).split("\n").length;
  return { start, end: start + needle.split("\n").length - 1 };
}
export type Thread = {
  id: string;
  source: FileAnchor;
  excerpt?: string;
  entryId: number;
  question: string;
  answer?: string;
  count: number;
};
export function fileThreads(exchanges: readonly FileExchange[], file: FileRef) {
  const byEntry = new Map<number, Thread[]>();
  const threads: Thread[] = [];
  for (const exchange of exchanges) {
    for (const [index, note] of (exchange.annotations ?? []).entries()) {
      const { source, excerpt } = note;
      if (
        source?.kind !== "file" ||
        source.workspace !== file.workspace ||
        source.path !== file.path
      )
        continue;
      const prior = byEntry.get(repliedEntry(note.replyTo) ?? 0);
      const parent =
        prior?.find((item) => item.excerpt === excerpt && item.source.start === source.start) ??
        prior?.[0];
      const thread: Thread = parent ?? {
        id: `${exchange.entryId}:${index}`,
        source,
        excerpt,
        entryId: exchange.entryId,
        question: "",
        count: 0,
      };
      thread.count++;
      thread.entryId = exchange.entryId;
      thread.question = [note.feedback, exchange.text].filter(Boolean).join("\n");
      thread.answer = exchange.replies.at(-1)?.text;
      if (!parent) threads.push(thread);
      const linked = byEntry.get(exchange.entryId) ?? [];
      linked.push(thread);
      byEntry.set(exchange.entryId, linked);
    }
  }
  return threads;
}
export function followUp(thread: Thread): Annotation {
  return {
    source: thread.source,
    ...(thread.excerpt && { excerpt: thread.excerpt }),
    replyTo: formatEeveeRef({ kind: "message", entryId: thread.entryId }),
  };
}
