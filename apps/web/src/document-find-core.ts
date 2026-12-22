import { parseUnifiedDiff } from "./document-quote.ts";
import { searchable } from "./visible-text.ts";

const MATCH_LIMIT = 10_000;

export type FindLine = { readonly text: string; readonly line: number; readonly removed?: true };
export type LineMatch = Omit<FindLine, "text"> & { readonly occurrence: number };

export function sourceLines(content: string): FindLine[] {
  return content.split(/\r\n|\r|\n/).map((text, index) => ({ text, line: index + 1 }));
}

export function patchLines(patch: string): FindLine[] {
  return parseUnifiedDiff(patch).flatMap((line) => {
    if (line.kind === "del") return { text: line.text, line: line.oldLine, removed: true as const };
    return line.kind === "add" || line.kind === "ctx"
      ? { text: line.text, line: line.newLine }
      : [];
  });
}

export function findInLines(lines: readonly FindLine[], query: string): LineMatch[] {
  const needle = searchable(query.trim());
  if (!needle) return [];
  const matches: LineMatch[] = [];
  for (const { text, ...place } of lines) {
    const haystack = searchable(text);
    let occurrence = 0;
    for (
      let at = haystack.indexOf(needle);
      at >= 0;
      at = haystack.indexOf(needle, at + needle.length)
    ) {
      matches.push({ ...place, occurrence });
      if (matches.length >= MATCH_LIMIT) return matches;
      occurrence++;
    }
  }
  return matches;
}

export function expandedPatchLines(patch: string, content: string): FindLine[] {
  const removed = new Map<number, FindLine[]>();
  let next = 1;
  for (const line of parseUnifiedDiff(patch)) {
    if (line.kind === "hunk") next = Number(/\+(\d+)/.exec(line.text)?.[1] ?? next);
    else if (line.kind === "add" || line.kind === "ctx") next = line.newLine + 1;
    else if (line.kind === "del") {
      const before = removed.get(next) ?? [];
      before.push({ text: line.text, line: line.oldLine, removed: true });
      removed.set(next, before);
    }
  }
  const lines = sourceLines(content);
  return [
    ...lines.flatMap((line) => [...(removed.get(line.line) ?? []), line]),
    ...[...removed].flatMap(([at, gone]) => (at > lines.length ? gone : [])),
  ];
}
